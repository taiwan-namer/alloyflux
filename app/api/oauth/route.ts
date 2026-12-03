import { createServer, type Server } from "node:http";
import {
  completeOAuthByCode,
  detectLocalCliCredentials,
  geminiOAuthMode,
  importLocalCliCredential,
  pollChatGptDeviceFlow,
  pollGrokDeviceFlow,
  resolveGeminiOAuthRedirectUri,
  startChatGptDeviceFlow,
  startChatGptOAuth,
  startGeminiOAuth,
  startGrokDeviceFlow,
  type OAuthCredentials,
} from "@/lib/oauth";
import {
  cloudApiBase,
  cloudSourcesUrl,
  persistOAuthViaCloud,
  shouldProxyOAuthPersist,
} from "@/lib/cloud-api";
import {
  addOAuthSubscriptionSource,
  assertSourceOwnedBy,
  listSourcesForUser,
  syncAllSubscriptionQuotas,
  syncSourceQuotaDetailed,
  type SyncQuotaResult,
} from "@/lib/sources";
import {
  jsonError,
  requireSupplier,
  resolveSupplierForOAuthBind,
  type User,
} from "@/lib/auth";

function syncQuotaResponse(results: SyncQuotaResult[]) {
  const failed = results.filter((r) => !r.ok);
  return Response.json({
    ok: failed.length === 0,
    synced: results.filter((r) => r.ok).length,
    failed: failed.length,
    results: results.map((r) => ({
      sourceId: r.sourceId,
      ok: r.ok,
      skipped: r.skipped,
      reason: r.reason,
      primaryRemainingPercent: r.quota?.primaryRemainingPercent,
      primaryUsedPercent: r.quota?.primaryUsedPercent,
      status: r.quota?.subscriptionStatus,
    })),
  });
}

function jsonWithOptionalSession(data: Record<string, unknown>, sessionCookie?: string): Response {
  const res = Response.json(data);
  if (sessionCookie) res.headers.append("Set-Cookie", sessionCookie);
  return res;
}

export const dynamic = "force-dynamic";

const globalForServers = globalThis as unknown as {
  __geminiCallbackServer?: Server;
  __chatgptCallbackServer?: Server;
  __callbackVersion?: number;
};

const CALLBACK_VERSION = 3;

const START_ACTIONS = new Set([
  "start_gemini",
  "start_chatgpt_browser",
  "start_chatgpt_device",
  "start_grok_device",
]);

async function saveOAuthSource(
  req: Request | undefined,
  input: {
    creds: OAuthCredentials;
    label?: string;
    shareLimitPct?: number;
    ownerUserId?: string | null;
  },
): Promise<Record<string, unknown>> {
  if (shouldProxyOAuthPersist(req)) {
    return persistOAuthViaCloud(
      {
        action: "import_raw_token",
        provider: input.creds.provider,
        accessToken: input.creds.accessToken,
        refreshToken: input.creds.refreshToken,
        accountId: input.creds.accountId,
        projectId: input.creds.projectId,
        email: input.creds.email,
        planType: input.creds.planType,
        expiresAt: input.creds.expiresAt,
        label: input.label,
        shareLimitPct: input.shareLimitPct,
      },
      req,
    );
  }
  return addOAuthSubscriptionSource(input);
}

async function completeCodeAndSave(
  req: Request | undefined,
  input: {
    codeOrUrl: string;
    state?: string;
    label?: string;
    shareLimitPct?: number;
    ownerUserId?: string | null;
  },
): Promise<Record<string, unknown>> {
  // 一律在「啟動授權的同一環境」兌換 code（client_id/secret/PKCE 必須一致）。
  // 本機無 DB 時：本機換 token，再把憑證寫入雲端——不可把 code 丟給雲端換（常因 Vercel 與本機 OAuth client 不同而失敗）。
  const { creds, label, shareLimitPct } = await completeOAuthByCode({
    codeOrUrl: input.codeOrUrl,
    state: input.state,
  });
  try {
    if (shouldProxyOAuthPersist(req)) {
      return await persistOAuthViaCloud(
        {
          action: "import_raw_token",
          provider: creds.provider,
          accessToken: creds.accessToken,
          refreshToken: creds.refreshToken,
          accountId: creds.accountId,
          projectId: creds.projectId,
          email: creds.email,
          planType: creds.planType,
          expiresAt: creds.expiresAt,
          label: input.label || label,
          shareLimitPct: input.shareLimitPct ?? shareLimitPct,
        },
        req,
      );
    }
    const added = await addOAuthSubscriptionSource({
      creds,
      label: input.label || label,
      shareLimitPct: input.shareLimitPct ?? shareLimitPct,
      ownerUserId: input.ownerUserId,
    });
    return { ok: true, ...added, email: creds.email };
  } catch (e) {
    // Google code 已用掉；寫庫失敗時不可叫使用者重貼同碼
    const detail = e instanceof Error ? e.message : String(e);
    console.error("[oauth] token ok but persist failed", {
      email: creds.email,
      provider: creds.provider,
      detail,
    });
    throw new Error(
      `Google 授權已成功，但寫入節點失敗（${detail}）。授權碼已用過，請重新點 Gemini 開一輪新授權後再貼一次。`,
    );
  }
}

function ensureLocalCallbackListener(port: number, expectedPath: string) {
  const key = port === 51121 ? "__geminiCallbackServer" : "__chatgptCallbackServer";
  const existing = globalForServers[key];
  if (existing && existing.listening && globalForServers.__callbackVersion === CALLBACK_VERSION) return;
  if (existing) {
    try {
      existing.close();
    } catch {
      // ignore
    }
    globalForServers[key] = undefined;
  }
  globalForServers.__callbackVersion = CALLBACK_VERSION;
  try {
    const srv = createServer(async (req, res) => {
      try {
        const u = new URL(req.url ?? "/", `http://localhost:${port}`);
        if (!u.pathname.startsWith(expectedPath)) {
          res.writeHead(404);
          return res.end("Not found");
        }
        const fullUrl = u.toString();
        // 本機監聽只負責收下 Google 回呼；寫入一律走雲端或本機 DB（若有）
        await completeCodeAndSave(undefined, { codeOrUrl: fullUrl });
        const nextUrl = shouldProxyOAuthPersist() ? cloudSourcesUrl() : "http://127.0.0.1:3000/sources";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body style="background:#0f1115;color:#e6e8ec;font-family:sans-serif;text-align:center;padding-top:15vh">
          <h2 style="color:#3fb37f">✓ 訂閱帳號連結成功！已同步剩餘容量</h2>
          <p>這個視窗會自動跳回 AI 用量平台。</p>
          <script>setTimeout(()=>{location.href=${JSON.stringify(nextUrl)}},800)</script>
        </body></html>`);
      } catch (e) {
        const sourcesHref = shouldProxyOAuthPersist() ? cloudSourcesUrl() : "http://127.0.0.1:3000/sources";
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body style="background:#0f1115;color:#e05d5d;font-family:sans-serif;text-align:center;padding-top:15vh">
          <h2>授權失敗</h2><p>${e instanceof Error ? e.message : String(e)}</p>
          <p><a href="${sourcesHref}" style="color:#5b8cff">← 回到設定頁重試</a></p>
          <p style="color:#9aa3b2;font-size:13px;max-width:420px;margin:16px auto">也可複製網址列整串，貼回線上 /vendor 或 /sources 的「完成綁定」欄位。</p>
        </body></html>`);
      }
    });
    srv.on("error", () => {});
    // 不鎖死 127.0.0.1，讓 Windows 的 localhost (IPv6 ::1 與 IPv4 127.0.0.1) 都連得進來
    srv.listen(port);
    globalForServers[key] = srv;
  } catch {
    // ignore listener error
  }
}

export type OAuthGetDeps = {
  detectLocalCli?: typeof detectLocalCliCredentials;
  geminiOAuthMode?: typeof geminiOAuthMode;
  shouldProxyOAuthPersist?: typeof shouldProxyOAuthPersist;
  cloudApiBase?: typeof cloudApiBase;
  resolveGeminiOAuthRedirectUri?: typeof resolveGeminiOAuthRedirectUri;
};

/** GET /api/oauth — 無登入公開設定投影（非使用者物件歸屬） */
export async function handleOAuthGet(deps: OAuthGetDeps = {}): Promise<Response> {
  try {
    const modeFn = deps.geminiOAuthMode ?? geminiOAuthMode;
    const geminiMode = modeFn();
    const detect = deps.detectLocalCli ?? detectLocalCliCredentials;
    const proxyPersist = deps.shouldProxyOAuthPersist ?? shouldProxyOAuthPersist;
    const baseFn = deps.cloudApiBase ?? cloudApiBase;
    const redirectFn = deps.resolveGeminiOAuthRedirectUri ?? resolveGeminiOAuthRedirectUri;
    return Response.json({
      localCli: detect(),
      persistMode: proxyPersist() ? "cloud" : "local",
      cloudApiBase: proxyPersist() ? baseFn() : null,
      geminiOAuthMode: geminiMode,
      geminiRedirectUri: redirectFn(),
      geminiWebOAuthReady: geminiMode === "web",
    });
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET() {
  return handleOAuthGet();
}

export type OAuthPostDeps = {
  startGeminiOAuth?: typeof startGeminiOAuth;
  startChatGptOAuth?: typeof startChatGptOAuth;
  startChatGptDeviceFlow?: typeof startChatGptDeviceFlow;
  startGrokDeviceFlow?: typeof startGrokDeviceFlow;
  ensureLocalCallbackListener?: typeof ensureLocalCallbackListener;
  pollChatGptDeviceFlow?: typeof pollChatGptDeviceFlow;
  pollGrokDeviceFlow?: typeof pollGrokDeviceFlow;
  completeOAuthByCode?: typeof completeOAuthByCode;
  importLocalCliCredential?: typeof importLocalCliCredential;
  resolveSupplierForOAuthBind?: typeof resolveSupplierForOAuthBind;
  requireSupplier?: typeof requireSupplier;
  assertSourceOwnedBy?: typeof assertSourceOwnedBy;
  syncSourceQuotaDetailed?: typeof syncSourceQuotaDetailed;
  syncAllSubscriptionQuotas?: typeof syncAllSubscriptionQuotas;
  listSourcesForUser?: typeof listSourcesForUser;
  addOAuthSubscriptionSource?: typeof addOAuthSubscriptionSource;
  persistOAuthViaCloud?: typeof persistOAuthViaCloud;
  shouldProxyOAuthPersist?: typeof shouldProxyOAuthPersist;
  saveOAuthSource?: typeof saveOAuthSource;
};

/** 產品 POST 與離線測試共用；deps 省略時維持原產品依賴。 */
export async function handleOAuthPost(req: Request, deps: OAuthPostDeps = {}) {
  const startGemini = deps.startGeminiOAuth ?? startGeminiOAuth;
  const startChatGptBrowser = deps.startChatGptOAuth ?? startChatGptOAuth;
  const startChatGptDevice = deps.startChatGptDeviceFlow ?? startChatGptDeviceFlow;
  const startGrokDevice = deps.startGrokDeviceFlow ?? startGrokDeviceFlow;
  const ensureListener = deps.ensureLocalCallbackListener ?? ensureLocalCallbackListener;
  const pollChatGpt = deps.pollChatGptDeviceFlow ?? pollChatGptDeviceFlow;
  const pollGrok = deps.pollGrokDeviceFlow ?? pollGrokDeviceFlow;
  const completeCode = deps.completeOAuthByCode ?? completeOAuthByCode;
  const importLocalCli = deps.importLocalCliCredential ?? importLocalCliCredential;
  const resolveBind = deps.resolveSupplierForOAuthBind ?? resolveSupplierForOAuthBind;
  const requireSup = deps.requireSupplier ?? requireSupplier;
  const assertOwned = deps.assertSourceOwnedBy ?? assertSourceOwnedBy;
  const syncOne = deps.syncSourceQuotaDetailed ?? syncSourceQuotaDetailed;
  const syncAll = deps.syncAllSubscriptionQuotas ?? syncAllSubscriptionQuotas;
  const listSources = deps.listSourcesForUser ?? listSourcesForUser;
  const addSub = deps.addOAuthSubscriptionSource ?? addOAuthSubscriptionSource;
  const persistCloud = deps.persistOAuthViaCloud ?? persistOAuthViaCloud;
  const shouldProxy = deps.shouldProxyOAuthPersist ?? shouldProxyOAuthPersist;
  const saveSource =
    deps.saveOAuthSource ??
    (async (
      r: Request | undefined,
      input: {
        creds: OAuthCredentials;
        label?: string;
        shareLimitPct?: number;
        ownerUserId?: string | null;
      },
    ) => {
      if (shouldProxy(r)) {
        return persistCloud(
          {
            action: "import_raw_token",
            provider: input.creds.provider,
            accessToken: input.creds.accessToken,
            refreshToken: input.creds.refreshToken,
            accountId: input.creds.accountId,
            projectId: input.creds.projectId,
            email: input.creds.email,
            planType: input.creds.planType,
            expiresAt: input.creds.expiresAt,
            label: input.label,
            shareLimitPct: input.shareLimitPct,
          },
          r,
        );
      }
      return addSub(input);
    });

  try {
    const body = (await req.json()) as {
      action:
        | "start_gemini"
        | "start_chatgpt_browser"
        | "start_chatgpt_device"
        | "poll_chatgpt_device"
        | "start_grok_device"
        | "poll_grok_device"
        | "complete_code"
        | "import_local_cli"
        | "import_raw_token"
        | "sync_quota";
      label?: string;
      shareLimitPct?: number;
      state?: string;
      codeOrUrl?: string;
      provider?: "gemini" | "openai" | "xai";
      accessToken?: string;
      refreshToken?: string;
      accountId?: string;
      projectId?: string;
      email?: string;
      planType?: string;
      expiresAt?: number;
      sourceId?: string;
    };

    // 啟動授權：訪客可直接點模組，不必先登網站 OAuth
    if (START_ACTIONS.has(body.action)) {
      switch (body.action) {
        case "start_gemini": {
          const host = (() => {
            try {
              return new URL(req.url).hostname;
            } catch {
              return "";
            }
          })();
          const isLocalDev = !process.env.VERCEL && (host === "localhost" || host === "127.0.0.1");
          if (isLocalDev) {
            ensureListener(51121, "/oauth-callback");
          }
          const res = startGemini({
            label: body.label,
            shareLimitPct: body.shareLimitPct,
            preferLocalLoopback: isLocalDev,
          });
          return Response.json({
            ...res,
            persistMode: shouldProxy(req) ? "cloud" : "local",
          });
        }
        case "start_chatgpt_browser": {
          ensureListener(1455, "/auth/callback");
          const res = startChatGptBrowser({ label: body.label, shareLimitPct: body.shareLimitPct });
          return Response.json(res);
        }
        case "start_chatgpt_device": {
          const res = await startChatGptDevice({ label: body.label, shareLimitPct: body.shareLimitPct });
          return Response.json(res);
        }
        case "start_grok_device": {
          const res = await startGrokDevice({ label: body.label, shareLimitPct: body.shareLimitPct });
          return Response.json(res);
        }
        default:
          return Response.json({ error: "未知的 action" }, { status: 400 });
      }
    }

    switch (body.action) {
      case "poll_chatgpt_device": {
        if (!body.state) return Response.json({ error: "缺少 state" }, { status: 400 });
        const r = await pollChatGpt(body.state);
        if (r.status === "pending") return Response.json({ status: "pending" });
        const { user, sessionCookie } = await resolveBind(req, { email: r.creds.email });
        const added = await saveSource(req, {
          creds: r.creds,
          label: r.label,
          shareLimitPct: r.shareLimitPct,
          ownerUserId: user.id,
        });
        return jsonWithOptionalSession(
          { status: "completed", ...added, sessionBootstrapped: Boolean(sessionCookie) },
          sessionCookie,
        );
      }
      case "poll_grok_device": {
        if (!body.state) return Response.json({ error: "缺少 state" }, { status: 400 });
        const r = await pollGrok(body.state);
        if (r.status === "pending" || r.status === "slow_down") return Response.json({ status: "pending" });
        const { user, sessionCookie } = await resolveBind(req, { email: r.creds.email });
        const added = await saveSource(req, {
          creds: r.creds,
          label: r.label,
          shareLimitPct: r.shareLimitPct,
          ownerUserId: user.id,
        });
        return jsonWithOptionalSession(
          { status: "completed", ...added, sessionBootstrapped: Boolean(sessionCookie) },
          sessionCookie,
        );
      }
      case "complete_code": {
        if (!body.codeOrUrl) return Response.json({ error: "請貼上授權回呼網址或 code" }, { status: 400 });
        // 先換 token 取得 email，再決定／建立供給者 session
        const exchanged = await completeCode({
          codeOrUrl: body.codeOrUrl,
          state: body.state,
        });
        const { user, sessionCookie } = await resolveBind(req, {
          email: exchanged.creds.email,
        });
        try {
          if (shouldProxy(req)) {
            const added = await persistCloud(
              {
                action: "import_raw_token",
                provider: exchanged.creds.provider,
                accessToken: exchanged.creds.accessToken,
                refreshToken: exchanged.creds.refreshToken,
                accountId: exchanged.creds.accountId,
                projectId: exchanged.creds.projectId,
                email: exchanged.creds.email,
                planType: exchanged.creds.planType,
                expiresAt: exchanged.creds.expiresAt,
                label: body.label || exchanged.label,
                shareLimitPct: body.shareLimitPct ?? exchanged.shareLimitPct,
              },
              req,
            );
            return jsonWithOptionalSession(
              { ok: true, ...added, sessionBootstrapped: Boolean(sessionCookie) },
              sessionCookie,
            );
          }
          const added = await addSub({
            creds: exchanged.creds,
            label: body.label || exchanged.label,
            shareLimitPct: body.shareLimitPct ?? exchanged.shareLimitPct,
            ownerUserId: user.id,
          });
          return jsonWithOptionalSession(
            { ok: true, ...added, sessionBootstrapped: Boolean(sessionCookie) },
            sessionCookie,
          );
        } catch (e) {
          const detail = e instanceof Error ? e.message : String(e);
          console.error("[oauth] token ok but persist failed", {
            email: exchanged.creds.email,
            provider: exchanged.creds.provider,
            detail,
          });
          throw new Error(
            `Google 授權已成功，但寫入節點失敗（${detail}）。授權碼已用過，請重新點 Gemini 開一輪新授權後再貼一次。`,
          );
        }
      }
      case "import_local_cli": {
        if (!body.provider) return Response.json({ error: "請指定 provider" }, { status: 400 });
        const creds = await importLocalCli(body.provider);
        const { user, sessionCookie } = await resolveBind(req, { email: creds.email });
        const added = await saveSource(req, {
          creds,
          label: body.label,
          shareLimitPct: body.shareLimitPct,
          ownerUserId: user.id,
        });
        return jsonWithOptionalSession(
          { ok: true, ...added, sessionBootstrapped: Boolean(sessionCookie) },
          sessionCookie,
        );
      }
      case "import_raw_token": {
        if (!body.provider || !body.accessToken?.trim()) {
          return Response.json({ error: "請選擇平台並填入 OAuth Access Token" }, { status: 400 });
        }
        // 雲端寫庫入口：不可再代理出去
        if (shouldProxy(req)) {
          return Response.json(
            {
              error:
                "本機未設定 DATABASE_URL，且無法再轉發 raw token。請在 Vercel 確認已設定 DATABASE_URL，或於線上站台完成綁定。",
            },
            { status: 503 },
          );
        }
        const creds: OAuthCredentials = {
          provider: body.provider,
          accessToken: body.accessToken.trim(),
          refreshToken: body.refreshToken?.trim() ?? "",
          expiresAt:
            typeof body.expiresAt === "number" && body.expiresAt > Date.now()
              ? body.expiresAt
              : Date.now() + 3600_000,
          accountId: body.accountId?.trim() || undefined,
          projectId: body.projectId?.trim() || undefined,
          email: body.email?.trim() || undefined,
          planType:
            body.planType?.trim() ||
            (body.provider === "gemini" ? "Google AI Pro" : body.provider === "xai" ? "SuperGrok" : "PRO"),
        };
        const { user, sessionCookie } = await resolveBind(req, { email: creds.email });
        const added = await addSub({
          creds,
          label: body.label,
          shareLimitPct: body.shareLimitPct,
          ownerUserId: user.id,
        });
        return jsonWithOptionalSession(
          { ok: true, ...added, sessionBootstrapped: Boolean(sessionCookie) },
          sessionCookie,
        );
      }
      case "sync_quota": {
        const user: User = await requireSup(req);
        if (body.sourceId && !user.isAdmin) {
          await assertOwned(body.sourceId, user);
        }
        if (shouldProxy(req)) {
          const data = await persistCloud(
            {
              action: "sync_quota",
              sourceId: body.sourceId,
            },
            req,
          );
          return Response.json(data);
        }
        if (body.sourceId) {
          const result = await syncOne(body.sourceId);
          return Response.json({
            ok: result.ok,
            quota: result.quota,
            skipped: result.skipped,
            reason: result.reason,
          });
        }
        // 管理員：全站；供給者：僅自己擁有的訂閱貨源（後台按鈕不需再卡 ADMIN_EMAILS）
        if (user.isAdmin) {
          return syncQuotaResponse(await syncAll());
        }
        const owned = (await listSources(user)).filter((s) => s.authType === "oauth_sub");
        if (!owned.length) {
          return Response.json(
            {
              error: `目前帳號 ${user.email} 沒有可同步的訂閱貨源。若你是站長，請確認 Vercel 的 ADMIN_EMAILS 含此信箱（全小寫比對）。`,
            },
            { status: 403 },
          );
        }
        const ownedResults = await Promise.all(owned.map((s) => syncOne(s.id)));
        return syncQuotaResponse(ownedResults);
      }
      default:
        return Response.json({ error: "未知的 action" }, { status: 400 });
    }
  } catch (e) {
    return jsonError(e);
  }
}

export async function POST(req: Request) {
  return handleOAuthPost(req);
}
