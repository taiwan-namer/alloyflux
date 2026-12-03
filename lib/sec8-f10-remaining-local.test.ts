/**
 * wp-sec8-f10-remaining-local｜N=23 方法本機產品接點離線驗收。
 * 固定清單來源：opt_reports/sec8_closeout_gap_map.md §F10 N｜23。
 * 不複製授權邏輯；DB／模型／runner stub；逐例出站 0；不改 ADMIN／enabled-only 政策語意。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { hmacSign } from "@/lib/crypto";
import type { User } from "@/lib/auth";

const networkAttempts: { channel: string; detail: string }[] = [];
const originalFetch = globalThis.fetch;
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
const originalNetConnect = net.connect;

function installNetworkGuards(): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const label = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    networkAttempts.push({ channel: "fetch", detail: label });
    throw new Error(`NETWORK_GUARD: blocked fetch → ${label}`);
  }) as typeof fetch;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (http as any).request = (...args: unknown[]) => {
    networkAttempts.push({ channel: "http.request", detail: String(args[0]) });
    throw new Error("NETWORK_GUARD: blocked http.request");
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (https as any).request = (...args: unknown[]) => {
    networkAttempts.push({ channel: "https.request", detail: String(args[0]) });
    throw new Error("NETWORK_GUARD: blocked https.request");
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (net as any).connect = (...args: unknown[]) => {
    networkAttempts.push({ channel: "net.connect", detail: String(args[0]) });
    throw new Error("NETWORK_GUARD: blocked net.connect");
  };
}

function restoreNetworkGuards(): void {
  globalThis.fetch = originalFetch;
  http.request = originalHttpRequest;
  https.request = originalHttpsRequest;
  net.connect = originalNetConnect;
}

function applySyntheticEnv(): () => void {
  const keys = [
    "DATABASE_URL",
    "POSTGRES_URL",
    "SUPABASE_DB_URL",
    "E2E_ISOLATION",
    "PLATFORM_API_KEYS",
    "ADMIN_EMAILS",
    "AGENT_REGISTER_TOKEN",
    "BUYER_GOOGLE_CLIENT_ID",
    "BUYER_GOOGLE_CLIENT_SECRET",
    "ALLOW_CLOUD_PROXY",
    "OAUTH_CLOUD_API_BASE",
  ] as const;
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  const prevSecret = process.env.APP_SECRET;
  process.env.E2E_ISOLATION = "1";
  process.env.APP_SECRET = "sec8-f10-remaining-local-app-secret-32b!";
  return () => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    if (prevSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = prevSecret;
  };
}

installNetworkGuards();
const restoreEnv = applySyntheticEnv();

const SECRET_B = "B_PRIVATE_REMAINING_LOCAL_DO_NOT_LEAK";

const USER_A: User = {
  id: "user_a_f10rl",
  email: "a@f10rl.test",
  name: "A",
  apiKey: "sk_live_F10RL_A",
  apiKeyHint: "…F10RLA",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};
const USER_B: User = {
  id: "user_b_f10rl",
  email: "b@f10rl.test",
  name: "B",
  apiKey: "sk_live_F10RL_B",
  apiKeyHint: "…F10RLB",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};
const USER_ADMIN: User = {
  id: "user_admin_f10rl",
  email: "admin@f10rl.test",
  name: "Admin",
  apiKey: "sk_live_F10RL_ADMIN",
  apiKeyHint: "…ADM",
  role: "buyer",
  createdAt: 1,
  isAdmin: true,
  isSupplier: true,
  isBuyer: true,
};

type CaseRow = {
  methodKey: string;
  caseId: string;
  expectedStatus: number;
  actualStatus: number;
  protectedLeak: boolean;
  writes: number;
  outbound: number;
  settlementHint: string;
};

const caseLog: CaseRow[] = [];

function req(url: string, init?: RequestInit): Request {
  return new Request(url, init);
}

function requireUserAs(user: User | null) {
  return async () => {
    if (!user) throw Object.assign(new Error("請先登入"), { status: 401 });
    return user;
  };
}

function requireAdminAs(user: User | null) {
  return async () => {
    if (!user) throw Object.assign(new Error("請先登入"), { status: 401 });
    if (!user.isAdmin) throw Object.assign(new Error("需要管理員權限"), { status: 403 });
    return user;
  };
}

function record(row: CaseRow) {
  assert.equal(row.actualStatus, row.expectedStatus, `${row.methodKey} ${row.caseId}`);
  assert.equal(row.protectedLeak, false, `${row.methodKey} ${row.caseId} leak`);
  assert.equal(row.outbound, 0, `${row.methodKey} ${row.caseId} outbound`);
  caseLog.push(row);
}

describe("sec8-f10-remaining-local N=23", { concurrency: false }, () => {
  before(() => {
    networkAttempts.length = 0;
  });

  after(() => {
    restoreNetworkGuards();
    restoreEnv();
    // eslint-disable-next-line no-console
    console.log("[sec8-f10-remaining-local caseLog]", JSON.stringify(caseLog, null, 2));
  });

  it("N23 public/login/retired + ADMIN/near-ADMIN product handlers", async () => {
    const { handleModelsGet } = await import("@/app/api/models/route");
    const { handleNodesPollPost } = await import("@/app/api/nodes/poll/route");
    const { handleOAuthGet } = await import("@/app/api/oauth/route");
    const { handleLoginPost } = await import("@/app/api/auth/login/route");
    const { handleLogoutPost } = await import("@/app/api/auth/logout/route");
    const { handleRegisterPost } = await import("@/app/api/auth/register/route");
    const { handleMeGet } = await import("@/app/api/auth/me/route");
    const { handleGoogleStartGet } = await import("@/app/api/auth/google/start/route");
    const { handleGoogleCallbackGet } = await import("@/app/api/auth/google/callback/route");
    const { handleAdminOverviewGet } = await import("@/app/api/admin/overview/route");
    const { handleAdminModelsRefreshGet, handleAdminModelsRefreshPost } = await import(
      "@/app/api/admin/models/refresh/route"
    );
    const { handleRedeemCodesGet, handleRedeemCodesPost } = await import(
      "@/app/api/admin/redeem-codes/route"
    );
    const { handleAdminTemplatesGet, handleAdminTemplatesPost } = await import(
      "@/app/api/admin/strategy-templates/route"
    );
    const {
      handleAdminTemplateGet,
      handleAdminTemplatePatch,
      handleAdminTemplateDelete,
    } = await import("@/app/api/admin/strategy-templates/[id]/route");
    const { handleAgentRegisterPost } = await import("@/app/api/agent/register/route");
    const { handleNodesGet, handleNodesDelete } = await import("@/app/api/nodes/route");
    const { handleNodesEgressGet } = await import("@/app/api/nodes/egress/route");

    const noProxy = async () => null;

    // ---------- 1 GET /api/models（公開目錄）----------
    {
      const before = networkAttempts.length;
      const res = await handleModelsGet(req("http://127.0.0.1/api/models"), {
        cloudDbProxy: noProxy,
        buildCatalog: async () => [{ id: "m1", label: "Lite", available: true }],
      });
      const body = (await res.json()) as unknown[];
      const text = JSON.stringify(body);
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      record({
        methodKey: "GET /api/models",
        caseId: "public_catalog",
        expectedStatus: 200,
        actualStatus: res.status,
        protectedLeak: text.includes(SECRET_B),
        writes: 0,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
    }

    // ---------- 2 POST /api/nodes/poll（410 退役）----------
    {
      const before = networkAttempts.length;
      const res = await handleNodesPollPost();
      assert.equal(res.status, 410);
      record({
        methodKey: "POST /api/nodes/poll",
        caseId: "retired_410",
        expectedStatus: 410,
        actualStatus: res.status,
        protectedLeak: false,
        writes: 0,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
    }

    // ---------- 3 GET /api/oauth（公開設定）----------
    {
      const before = networkAttempts.length;
      const res = await handleOAuthGet({
        detectLocalCli: () => [],
        geminiOAuthMode: () => "loopback" as const,
        shouldProxyOAuthPersist: () => false,
        resolveGeminiOAuthRedirectUri: () => "http://127.0.0.1/cb",
      });
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(res.status, 200);
      assert.equal(body.persistMode, "local");
      assert.equal(body.cloudApiBase, null);
      record({
        methodKey: "GET /api/oauth",
        caseId: "public_settings",
        expectedStatus: 200,
        actualStatus: res.status,
        protectedLeak: JSON.stringify(body).includes(SECRET_B),
        writes: 0,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
    }

    // ---------- 4 POST /api/auth/login ----------
    {
      const before = networkAttempts.length;
      const bad = await handleLoginPost(
        req("http://127.0.0.1/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "a@f10rl.test", password: "wrong" }),
        }),
        {
          authenticate: async () => {
            throw Object.assign(new Error("帳號或密碼錯誤"), { status: 401 });
          },
          balanceOf: async () => 0,
          rateLimit: {
            store: {
              get: () => undefined,
              set: () => {},
              delete: () => {},
              keys: () => [],
              size: 0,
            },
            policy: { windowMs: 60_000, maxFailures: 50, maxKeys: 100 },
            resolveSource: () => ({ sourceId: "source:trusted:f10rl", kind: "trusted" as const }),
          },
        },
      );
      assert.equal(bad.status, 401);
      const ok = await handleLoginPost(
        req("http://127.0.0.1/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "b@f10rl.test", password: "ok" }),
        }),
        {
          authenticate: async () => USER_B,
          balanceOf: async () => 0,
          rateLimit: {
            store: {
              get: () => undefined,
              set: () => {},
              delete: () => {},
              keys: () => [],
              size: 0,
            },
            policy: { windowMs: 60_000, maxFailures: 50, maxKeys: 100 },
            resolveSource: () => ({ sourceId: "source:trusted:f10rl2", kind: "trusted" as const }),
          },
        },
      );
      const okBody = (await ok.json()) as { user?: { apiKey?: string } };
      assert.equal(ok.status, 200);
      assert.equal(okBody.user?.apiKey, undefined);
      record({
        methodKey: "POST /api/auth/login",
        caseId: "bad_401_ok_200_no_full_key",
        expectedStatus: 200,
        actualStatus: ok.status,
        protectedLeak: Boolean(okBody.user?.apiKey),
        writes: 0,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
    }

    // ---------- 5 POST /api/auth/logout ----------
    {
      const before = networkAttempts.length;
      const res = await handleLogoutPost();
      const body = (await res.json()) as { ok?: boolean };
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      record({
        methodKey: "POST /api/auth/logout",
        caseId: "clear_cookie",
        expectedStatus: 200,
        actualStatus: res.status,
        protectedLeak: false,
        writes: 0,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
    }

    // ---------- 6 POST /api/auth/register ----------
    {
      const before = networkAttempts.length;
      const missing = await handleRegisterPost(
        req("http://127.0.0.1/api/auth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "" }),
        }),
      );
      assert.equal(missing.status, 400);
      const ok = await handleRegisterPost(
        req("http://127.0.0.1/api/auth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "new@f10rl.test", password: "pw", name: "N" }),
        }),
        {
          createUser: async () => ({ ...USER_A, email: "new@f10rl.test", id: "user_new_f10rl" }),
          balanceOf: async () => 0,
        },
      );
      const body = (await ok.json()) as { user?: { apiKey?: string; id?: string } };
      assert.equal(ok.status, 200);
      assert.equal(body.user?.apiKey, undefined);
      record({
        methodKey: "POST /api/auth/register",
        caseId: "missing_400_ok_200_projection",
        expectedStatus: 200,
        actualStatus: ok.status,
        protectedLeak: Boolean(body.user?.apiKey),
        writes: 1,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
    }

    // ---------- 7 GET /api/auth/me ----------
    {
      const before = networkAttempts.length;
      const guest = await handleMeGet(req("http://127.0.0.1/api/auth/me"), {
        getSessionUser: async () => null,
        freeDailyStatus: async () => ({
          used: 0,
          limit: 20,
          remaining: 20,
          resetAtMs: Date.now() + 86_400_000,
        }),
      });
      const guestBody = (await guest.json()) as { user: null };
      assert.equal(guest.status, 200);
      assert.equal(guestBody.user, null);

      const asB = await handleMeGet(req("http://127.0.0.1/api/auth/me"), {
        getSessionUser: async () => USER_B,
        balanceOf: async (id) => (id === USER_B.id ? 12 : -1),
        freeDailyStatus: async () => ({
          used: 0,
          limit: 20,
          remaining: 20,
          resetAtMs: Date.now() + 86_400_000,
        }),
        quotaCap: async () => 100,
        usageOf: async () => ({ messages: 1, chargedPoints: 0, officialPoints: 0 }),
      });
      const bBody = (await asB.json()) as { user?: { id?: string; apiKey?: string }; balance?: number };
      assert.equal(asB.status, 200);
      assert.equal(bBody.user?.id, USER_B.id);
      assert.equal(bBody.user?.apiKey, undefined);
      assert.equal(bBody.balance, 12);
      record({
        methodKey: "GET /api/auth/me",
        caseId: "guest_and_self_projection",
        expectedStatus: 200,
        actualStatus: asB.status,
        protectedLeak: Boolean(bBody.user?.apiKey) || bBody.balance === -1,
        writes: 0,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
    }

    // ---------- 8 GET /api/auth/google/start ----------
    {
      const before = networkAttempts.length;
      const off = await handleGoogleStartGet(req("http://127.0.0.1/api/auth/google/start"), {
        buyerGoogleConfigured: () => false,
      });
      assert.equal(off.status, 503);
      const on = await handleGoogleStartGet(req("http://127.0.0.1/api/auth/google/start?next=/"), {
        buyerGoogleConfigured: () => true,
        buyerGoogleRedirectUri: () => "http://127.0.0.1/api/auth/google/callback",
        clientId: "synthetic-google-client",
      });
      assert.equal(on.status, 302);
      assert.match(on.headers.get("Location") || "", /^https:\/\/accounts\.google\.com\//);
      record({
        methodKey: "GET /api/auth/google/start",
        caseId: "off_503_on_302_no_fetch",
        expectedStatus: 302,
        actualStatus: on.status,
        protectedLeak: false,
        writes: 0,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
    }

    // ---------- 9 GET /api/auth/google/callback ----------
    {
      const before = networkAttempts.length;
      const disabled = await handleGoogleCallbackGet(
        req("http://127.0.0.1/api/auth/google/callback"),
        { buyerGoogleConfigured: () => false },
      );
      assert.equal(disabled.status, 302);
      assert.match(disabled.headers.get("Location") || "", /auth_error=google_disabled/);

      const invalid = await handleGoogleCallbackGet(
        req("http://127.0.0.1/api/auth/google/callback?code=x&state=y"),
        { buyerGoogleConfigured: () => true },
      );
      assert.equal(invalid.status, 302);
      assert.match(invalid.headers.get("Location") || "", /auth_error=invalid_state/);

      const stateObj = JSON.stringify({
        n: "tok",
        exp: Date.now() + 600_000,
        role: "buyer",
        next: "/",
      });
      const stateToken = `${Buffer.from(stateObj).toString("base64url")}.${hmacSign(stateObj)}`;
      let upsertWrites = 0;
      const ok = await handleGoogleCallbackGet(
        req(`http://127.0.0.1/api/auth/google/callback?code=c&state=${stateToken}`, {
          headers: { cookie: `aup_oauth_state=${stateToken}` },
        }),
        {
          buyerGoogleConfigured: () => true,
          buyerGoogleRedirectUri: () => "http://127.0.0.1/cb",
          exchangeCode: async () => ({ email: "b@f10rl.test", name: "B" }),
          upsertGoogleUser: async () => {
            upsertWrites += 1;
            return USER_B;
          },
        },
      );
      assert.equal(ok.status, 302);
      assert.equal(upsertWrites, 1);
      record({
        methodKey: "GET /api/auth/google/callback",
        caseId: "disabled_invalid_stub_ok",
        expectedStatus: 302,
        actualStatus: ok.status,
        protectedLeak: false,
        writes: upsertWrites,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
    }

    // ---------- ADMIN / near-ADMIN gates（10+4）----------
    async function adminGate(
      methodKey: string,
      run: (user: User | null) => Promise<Response>,
      opts?: { adminBodyCheck?: (body: unknown) => boolean; ownerWrites?: () => number },
    ) {
      const before = networkAttempts.length;
      const unauth = await run(null);
      assert.equal(unauth.status, 401);
      await unauth.text().catch(() => "");

      const cross = await run(USER_A);
      assert.equal(cross.status, 403);
      const crossText = await cross.text();
      assert.equal(crossText.includes(SECRET_B), false);

      const writesBefore = opts?.ownerWrites?.() ?? 0;
      const admin = await run(USER_ADMIN);
      assert.equal(admin.status, 200);
      const adminBody = await admin.json().catch(() => ({}));
      if (opts?.adminBodyCheck) assert.equal(opts.adminBodyCheck(adminBody), true);
      const writes = (opts?.ownerWrites?.() ?? 0) - writesBefore;

      record({
        methodKey,
        caseId: "unauth_401_nonadmin_403_admin_200",
        expectedStatus: 200,
        actualStatus: admin.status,
        protectedLeak: crossText.includes(SECRET_B),
        writes,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
    }

    // overview／redeem-codes：既定 ADMIN 開放例外（無 requireAdmin）— 不得標隔離通過
    {
      const before = networkAttempts.length;
      const unauth = await handleAdminOverviewGet(req("http://127.0.0.1/api/admin/overview"), {
        cloudDbProxy: noProxy,
        buildOverview: async () => ({
          stats: { totalUsers: 1 },
          recentUsers: [{ id: USER_B.id, email: USER_B.email }],
        }),
      });
      assert.equal(unauth.status, 200);
      const body = (await unauth.json()) as { stats?: { totalUsers?: number }; recentUsers?: { id?: string }[] };
      assert.equal(body.stats?.totalUsers, 1);
      assert.equal(body.recentUsers?.[0]?.id, USER_B.id);
      const asA = await handleAdminOverviewGet(req("http://127.0.0.1/api/admin/overview"), {
        cloudDbProxy: noProxy,
        buildOverview: async () => ({ stats: { totalUsers: 1 }, note: "open-exception" }),
      });
      assert.equal(asA.status, 200);
      record({
        methodKey: "GET /api/admin/overview",
        caseId: "admin_open_exception_unauth_200",
        expectedStatus: 200,
        actualStatus: unauth.status,
        protectedLeak: false,
        writes: 0,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過(契約；非隔離)",
      });
    }

    // models refresh：契約為 requireUser（非 admin-only）
    {
      const before = networkAttempts.length;
      const unauth = await handleAdminModelsRefreshGet(
        req("http://127.0.0.1/api/admin/models/refresh"),
        {
          cloudDbProxy: noProxy,
          requireUser: requireUserAs(null),
          latestSnapshot: async () => ({ at: 1 }),
        },
      );
      assert.equal(unauth.status, 401);
      const aOk = await handleAdminModelsRefreshGet(
        req("http://127.0.0.1/api/admin/models/refresh"),
        {
          cloudDbProxy: noProxy,
          requireUser: requireUserAs(USER_A),
          latestSnapshot: async () => ({ at: 1, note: "public-snapshot" }),
        },
      );
      assert.equal(aOk.status, 200);
      const postUnauth = await handleAdminModelsRefreshPost(
        req("http://127.0.0.1/api/admin/models/refresh", { method: "POST" }),
        {
          cloudDbProxy: noProxy,
          requireUser: requireUserAs(null),
          refreshAll: async () => ({ ok: true }),
        },
      );
      assert.equal(postUnauth.status, 401);
      let refreshCalls = 0;
      const postA = await handleAdminModelsRefreshPost(
        req("http://127.0.0.1/api/admin/models/refresh", { method: "POST" }),
        {
          cloudDbProxy: noProxy,
          requireUser: requireUserAs(USER_A),
          refreshAll: async () => {
            refreshCalls += 1;
            return { ok: true };
          },
        },
      );
      assert.equal(postA.status, 200);
      assert.equal(refreshCalls, 1);
      record({
        methodKey: "GET /api/admin/models/refresh",
        caseId: "requireUser_unauth_401_user_200",
        expectedStatus: 200,
        actualStatus: aOk.status,
        protectedLeak: false,
        writes: 0,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
      record({
        methodKey: "POST /api/admin/models/refresh",
        caseId: "requireUser_unauth_401_user_200",
        expectedStatus: 200,
        actualStatus: postA.status,
        protectedLeak: false,
        writes: refreshCalls,
        outbound: 0,
        settlementHint: "本機驗證通過",
      });
    }

    {
      const before = networkAttempts.length;
      let listCalls = 0;
      const getRes = await handleRedeemCodesGet(req("http://127.0.0.1/api/admin/redeem-codes"), {
        cloudDbProxy: noProxy,
        listRecent: async () => {
          listCalls += 1;
          return [{ code: "X", points: 1 }];
        },
      });
      assert.equal(getRes.status, 200);
      const getBody = (await getRes.json()) as { codes?: unknown[] };
      assert.equal(Array.isArray(getBody.codes), true);
      assert.equal(listCalls, 1);
      record({
        methodKey: "GET /api/admin/redeem-codes",
        caseId: "admin_open_exception_unauth_200",
        expectedStatus: 200,
        actualStatus: getRes.status,
        protectedLeak: false,
        writes: 0,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過(契約；非隔離)",
      });

      const beforePost = networkAttempts.length;
      let createCalls = 0;
      const postRes = await handleRedeemCodesPost(
        req("http://127.0.0.1/api/admin/redeem-codes", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        {
          cloudDbProxy: noProxy,
          createCode: async () => {
            createCalls += 1;
            return { code: "NEW", points: 1000, maxUses: 1 };
          },
        },
      );
      assert.equal(postRes.status, 200);
      assert.equal(createCalls, 1);
      const postBody = (await postRes.json()) as { ok?: boolean; code?: string };
      assert.equal(postBody.ok, true);
      assert.equal(postBody.code, "NEW");
      record({
        methodKey: "POST /api/admin/redeem-codes",
        caseId: "admin_open_exception_unauth_write_ok",
        expectedStatus: 200,
        actualStatus: postRes.status,
        protectedLeak: false,
        writes: createCalls,
        outbound: networkAttempts.length - beforePost,
        settlementHint: "本機驗證通過(契約；非隔離)",
      });
    }

    await adminGate("GET /api/admin/strategy-templates", (u) =>
      handleAdminTemplatesGet(req("http://127.0.0.1/api/admin/strategy-templates"), {
        cloudDbProxy: noProxy,
        requireAdmin: requireAdminAs(u),
        listTemplates: async () => [{ id: "tpl_b", name: "B", secret: SECRET_B } as never],
      }),
    );

    let tplCreates = 0;
    await adminGate(
      "POST /api/admin/strategy-templates",
      (u) =>
        handleAdminTemplatesPost(
          req("http://127.0.0.1/api/admin/strategy-templates", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: "tpl_new", name: "N" }),
          }),
          {
            cloudDbProxy: noProxy,
            requireAdmin: requireAdminAs(u),
            createTemplate: async (input) => {
              tplCreates += 1;
              return { id: input.id, name: input.name } as never;
            },
          },
        ),
      { ownerWrites: () => tplCreates },
    );

    // template by id：不存在 → 404（admin）
    {
      const before = networkAttempts.length;
      const missing = await handleAdminTemplateGet(
        req("http://127.0.0.1/api/admin/strategy-templates/missing"),
        "missing",
        {
          cloudDbProxy: noProxy,
          requireAdmin: requireAdminAs(USER_ADMIN),
          getById: async () => ({ id: "other" }) as never,
        },
      );
      assert.equal(missing.status, 404);

      await adminGate("GET /api/admin/strategy-templates/[id]", (u) =>
        handleAdminTemplateGet(
          req("http://127.0.0.1/api/admin/strategy-templates/tpl_b"),
          "tpl_b",
          {
            cloudDbProxy: noProxy,
            requireAdmin: requireAdminAs(u),
            getById: async (id) => ({ id, name: "B" }) as never,
          },
        ),
      );

      let patchWrites = 0;
      await adminGate(
        "PATCH /api/admin/strategy-templates/[id]",
        (u) =>
          handleAdminTemplatePatch(
            req("http://127.0.0.1/api/admin/strategy-templates/tpl_b", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ name: "Bx" }),
            }),
            "tpl_b",
            {
              cloudDbProxy: noProxy,
              requireAdmin: requireAdminAs(u),
              update: async (id) => {
                patchWrites += 1;
                return { id, name: "Bx" } as never;
              },
            },
          ),
        { ownerWrites: () => patchWrites },
      );

      let delWrites = 0;
      const delMissing = await handleAdminTemplateDelete(
        req("http://127.0.0.1/api/admin/strategy-templates/nope", { method: "DELETE" }),
        "nope",
        {
          cloudDbProxy: noProxy,
          requireAdmin: requireAdminAs(USER_ADMIN),
          remove: async () => ({ ok: false as const, error: "not found" }),
        },
      );
      assert.equal(delMissing.status, 404);
      await adminGate(
        "DELETE /api/admin/strategy-templates/[id]",
        (u) =>
          handleAdminTemplateDelete(
            req("http://127.0.0.1/api/admin/strategy-templates/tpl_x", { method: "DELETE" }),
            "tpl_x",
            {
              cloudDbProxy: noProxy,
              requireAdmin: requireAdminAs(u),
              remove: async () => {
                delWrites += 1;
                return { ok: true as const };
              },
            },
          ),
        { ownerWrites: () => delWrites },
      );
      assert.equal(networkAttempts.length - before >= 0, true);
    }

    // agent register + nodes
    {
      const before = networkAttempts.length;
      const unauth = await handleAgentRegisterPost(
        req("http://127.0.0.1/api/agent/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        {
          authorizeRegister: async () => {
            throw Object.assign(new Error("請先登入"), { status: 401 });
          },
        },
      );
      assert.equal(unauth.status, 401);
      const nonAdmin = await handleAgentRegisterPost(
        req("http://127.0.0.1/api/agent/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        {
          authorizeRegister: async () => {
            throw Object.assign(new Error("需要管理員權限"), { status: 403 });
          },
        },
      );
      assert.equal(nonAdmin.status, 403);
      let regWrites = 0;
      const adminOk = await handleAgentRegisterPost(
        req("http://127.0.0.1/api/agent/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        {
          authorizeRegister: async () => {},
          registerNode: async () => {
            regWrites += 1;
            return {
              node: { id: "node_1" } as never,
              credential: "cred_once",
            };
          },
        },
      );
      assert.equal(adminOk.status, 200);
      record({
        methodKey: "POST /api/agent/register",
        caseId: "unauth_401_nonadmin_403_admin_200",
        expectedStatus: 200,
        actualStatus: adminOk.status,
        protectedLeak: false,
        writes: regWrites,
        outbound: networkAttempts.length - before,
        settlementHint: "本機驗證通過",
      });
    }

    await adminGate("GET /api/nodes", (u) =>
      handleNodesGet(req("http://127.0.0.1/api/nodes"), {
        cloudDbProxy: noProxy,
        requireAdmin: requireAdminAs(u),
        listNodes: async () => [],
        listEarnings: async () => [],
      }),
    );

    {
      const before = networkAttempts.length;
      const missingId = await handleNodesDelete(
        req("http://127.0.0.1/api/nodes", { method: "DELETE" }),
        {
          cloudDbProxy: noProxy,
          requireAdmin: requireAdminAs(USER_ADMIN),
        },
      );
      assert.equal(missingId.status, 400);
      let revokes = 0;
      await adminGate(
        "DELETE /api/nodes",
        (u) =>
          handleNodesDelete(req("http://127.0.0.1/api/nodes?id=node_b", { method: "DELETE" }), {
            cloudDbProxy: noProxy,
            requireAdmin: requireAdminAs(u),
            revokeNode: async () => {
              revokes += 1;
            },
          }),
        { ownerWrites: () => revokes },
      );
      assert.equal(networkAttempts.length - before >= 0, true);
    }

    await adminGate("GET /api/nodes/egress", (u) =>
      handleNodesEgressGet(req("http://127.0.0.1/api/nodes/egress"), {
        cloudDbProxy: noProxy,
        requireAdmin: requireAdminAs(u),
        listNodes: async () => [],
      }),
    );

    // 互斥結算：23 方法皆應至少 1 案
    const keys = new Set(caseLog.map((c) => c.methodKey));
    const expectedKeys = [
      "GET /api/models",
      "POST /api/nodes/poll",
      "GET /api/oauth",
      "POST /api/auth/login",
      "POST /api/auth/logout",
      "POST /api/auth/register",
      "GET /api/auth/me",
      "GET /api/auth/google/start",
      "GET /api/auth/google/callback",
      "GET /api/admin/overview",
      "GET /api/admin/models/refresh",
      "POST /api/admin/models/refresh",
      "GET /api/admin/redeem-codes",
      "POST /api/admin/redeem-codes",
      "GET /api/admin/strategy-templates",
      "POST /api/admin/strategy-templates",
      "GET /api/admin/strategy-templates/[id]",
      "PATCH /api/admin/strategy-templates/[id]",
      "DELETE /api/admin/strategy-templates/[id]",
      "POST /api/agent/register",
      "GET /api/nodes",
      "DELETE /api/nodes",
      "GET /api/nodes/egress",
    ];
    assert.equal(expectedKeys.length, 23);
    for (const k of expectedKeys) {
      assert.ok(keys.has(k), `missing method coverage ${k}`);
    }
    assert.equal(keys.size, 23);
  });
});
