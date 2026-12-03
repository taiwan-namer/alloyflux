/**
 * 隔離 HTTP adapter：綁 127.0.0.1，將請求轉成 Fetch Request 後呼叫實際產品 handler（可注入 mock）。
 * 逐路由標記 REAL／MOCK 邊界見 opt_reports/security_sec3_isolation.md。
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { handleLoginPost } from "../../app/api/auth/login/route";
import { handleMeGet } from "../../app/api/auth/me/route";
import { handleGetApiKeyReveal } from "../../app/api/account/api-keys/[id]/route";
import {
  issueSessionToken,
  parseSessionToken,
  readCookie,
  requireSessionUserId,
  SESSION_COOKIE,
  type User,
} from "../../lib/auth";
import {
  MemoryLoginRateLimitStore,
  TEST_LOGIN_RATE_LIMIT_POLICY,
  createTrustedProxySourceResolver,
} from "../../lib/login-rate-limit";
import { resolvePlatformApiKeyUser } from "../../lib/platform-api-auth";
import { SEC3_ISOLATION_ID } from "./env-bootstrap.mjs";
import { assertNoExternalAttempts, guardAttempts } from "./network-guard.mjs";
import {
  FIXTURE_API_KEYS,
  FIXTURE_SESSIONS,
  FIXTURE_USERS,
  REPORT_MAX_CHARS,
  findUserByApiKey,
  findUserByEmail,
  findUserById,
  getSessionOwned,
  resetFixtureReports,
  toAuthUser,
} from "./fixtures.mjs";

export type RouteBoundary = "REAL_PRODUCT" | "MOCK_FIXTURE" | "HARNESS_ONLY";

export const ROUTE_BOUNDARIES: Record<string, { boundary: RouteBoundary; note: string }> = {
  "GET /__isolation/health": {
    boundary: "HARNESS_ONLY",
    note: "合成隔離識別；非產品路由",
  },
  "GET /__isolation/mock-redirect": {
    boundary: "HARNESS_ONLY",
    note: "本機 mock 重新導向，驗證客戶端拒外部 Location",
  },
  "POST /__isolation/reset-rate-limit": {
    boundary: "HARNESS_ONLY",
    note: "清空記憶體限流桶；限流階前由外層呼叫",
  },
  "GET /__isolation/slow": {
    boundary: "HARNESS_ONLY",
    note: "SEC8 abort-guards：固定延遲 stub，供 p95 中止觸發（非產品路由）",
  },
  "POST /api/auth/login": {
    boundary: "REAL_PRODUCT",
    note: "handleLoginPost；authenticate／balance／rateLimit store 為 mock 注入",
  },
  "GET /api/auth/me": {
    boundary: "REAL_PRODUCT",
    note: "handleMeGet＋publicUser；getSession／balance／freeQuota 為 mock",
  },
  "GET /api/account/api-keys/:id": {
    boundary: "REAL_PRODUCT",
    note: "handleGetApiKeyReveal；getSecret／session 為 mock",
  },
  "GET /api/strategy/sessions": {
    boundary: "REAL_PRODUCT",
    note: "requireSessionUserId 真實；列表本體為記憶體 fixture（非 DB）",
  },
  "GET /api/strategy/sessions/:id": {
    boundary: "MOCK_FIXTURE",
    note: "ownership 謂詞對齊 id+user_id；未呼叫 strategy-loop.getStrategySession(DB)",
  },
  "POST /api/strategy/sessions/:id/report": {
    boundary: "MOCK_FIXTURE",
    note: "resolvePlatformApiKeyUser 真實＋fixture ownership／reportMaxChars；非完整 report/route.ts",
  },
};

const rateStore = new MemoryLoginRateLimitStore();
const rateClock = { now: () => Date.now() };

function sourceResolver(req: Request) {
  // 測試／就緒：以 x-sec3-source 作為可信合成來源（非客戶端 XFF）
  const create = createTrustedProxySourceResolver({
    enabled: true,
    getCleanedClientIp: (r) => r.headers.get("x-sec3-source"),
  });
  return create(req);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

function toFetchRequest(req: http.IncomingMessage, body: Buffer, port: number): Request {
  const host = "127.0.0.1";
  const url = new URL(req.url || "/", `http://${host}:${port}`);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  const method = (req.method || "GET").toUpperCase();
  const init: RequestInit = { method, headers };
  if (method !== "GET" && method !== "HEAD") {
    init.body = body;
  }
  return new Request(url, init);
}

async function dispatch(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === "GET" && path === "/__isolation/health") {
    const external = assertNoExternalAttempts(true);
    return Response.json({
      ok: true,
      isolationId: SEC3_ISOLATION_ID,
      e2e: process.env.E2E_ISOLATION === "1",
      // 觀測用：守衛攔截／外部嘗試計數（不洩漏環境值／連線字串）
      guardAttemptCount: guardAttempts.length,
      externalOutboundCount: external.length,
    });
  }

  if (req.method === "GET" && path === "/__isolation/mock-redirect") {
    const to = url.searchParams.get("to") || "/__isolation/health";
    return new Response(null, {
      status: 302,
      headers: { location: to },
    });
  }

  if (req.method === "POST" && path === "/__isolation/reset-rate-limit") {
    for (const k of [...rateStore.keys()]) rateStore.delete(k);
    return Response.json({ ok: true, reset: true, isolationId: SEC3_ISOLATION_ID });
  }

  if (req.method === "GET" && path === "/__isolation/slow") {
    const rawMs = Number(url.searchParams.get("ms") ?? "0");
    const ms = Number.isFinite(rawMs) ? Math.min(5_000, Math.max(0, Math.floor(rawMs))) : 0;
    if (ms > 0) {
      await new Promise((r) => setTimeout(r, ms));
    }
    return Response.json({
      ok: true,
      slowMs: ms,
      isolationId: SEC3_ISOLATION_ID,
      e2e: process.env.E2E_ISOLATION === "1",
    });
  }

  if (req.method === "POST" && path === "/api/auth/login") {
    return handleLoginPost(req, {
      authenticate: async (email, password) => {
        const u = findUserByEmail(email);
        if (!u || u.password !== password) {
          throw Object.assign(new Error("帳號或密碼錯誤"), { status: 401 });
        }
        return toAuthUser(u) as User;
      },
      balanceOf: async () => 0,
      rateLimit: {
        store: rateStore,
        clock: rateClock,
        policy: TEST_LOGIN_RATE_LIMIT_POLICY,
        resolveSource: sourceResolver,
      },
    });
  }

  if (req.method === "GET" && path === "/api/auth/me") {
    return handleMeGet(req, {
      getSessionUser: async (r) => {
        const token = readCookie(r, SESSION_COOKIE);
        if (!token) return null;
        const uid = parseSessionToken(token);
        if (!uid) return null;
        const u = findUserById(uid);
        return u ? (toAuthUser(u) as User) : null;
      },
      balanceOf: async () => 0,
      freeDailyStatus: async () => ({
        used: 0,
        limit: 10,
        remaining: 10,
        resetAtMs: Date.now() + 86_400_000,
      }),
      quotaCap: async () => 1000,
      usageOf: async () => ({ messages: 0, chargedPoints: 0, officialPoints: 0 }),
    });
  }

  const keyMatch = path.match(/^\/api\/account\/api-keys\/([^/]+)$/);
  if (req.method === "GET" && keyMatch) {
    const id = decodeURIComponent(keyMatch[1]);
    return handleGetApiKeyReveal(
      req,
      { params: Promise.resolve({ id }) },
      {
        cloudProxy: async () => null,
        requireSessionUserId: (r) => requireSessionUserId(r),
        getSecret: async (userId, keyId) => {
          const row = FIXTURE_API_KEYS[keyId as keyof typeof FIXTURE_API_KEYS];
          if (!row || row.ownerId !== userId) return null;
          return row.secret;
        },
      },
    );
  }

  if (req.method === "GET" && path === "/api/strategy/sessions") {
    try {
      const userId = requireSessionUserId(req);
      const list = Object.values(FIXTURE_SESSIONS)
        .filter((s) => s.userId === userId)
        .map((s) => ({ id: s.id, userId: s.userId }));
      return Response.json({ sessions: list });
    } catch (e) {
      const status =
        typeof e === "object" && e && "status" in e ? Number((e as { status: number }).status) : 401;
      return Response.json({ error: e instanceof Error ? e.message : "Unauthorized" }, { status });
    }
  }

  const sessMatch = path.match(/^\/api\/strategy\/sessions\/([^/]+)$/);
  if (req.method === "GET" && sessMatch) {
    try {
      const userId = requireSessionUserId(req);
      const sid = decodeURIComponent(sessMatch[1]);
      const owned = getSessionOwned(userId, sid);
      if (!owned) return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json({ session: { id: owned.id, summary: owned.summary } });
    } catch (e) {
      const status =
        typeof e === "object" && e && "status" in e ? Number((e as { status: number }).status) : 401;
      return Response.json({ error: e instanceof Error ? e.message : "Unauthorized" }, { status });
    }
  }

  const reportMatch = path.match(/^\/api\/strategy\/sessions\/([^/]+)\/report$/);
  if (req.method === "POST" && reportMatch) {
    const sid = decodeURIComponent(reportMatch[1]);
    const h = req.headers.get("authorization") || "";
    const m = h.match(/^Bearer\s+(.+)$/i);
    const raw = m?.[1]?.trim() || "";
    const auth = await resolvePlatformApiKeyUser(raw, {
      lookup: {
        findUserByApiKey: async (k) => {
          const u = findUserByApiKey(k);
          return u ? (toAuthUser(u) as User) : null;
        },
        findUserByEmail: async (email) => {
          const u = findUserByEmail(email);
          return u ? { ...(toAuthUser(u) as User), passwordHash: null } : null;
        },
      },
      legacyKeysRaw: process.env.PLATFORM_API_KEYS || "",
      bindingsRaw: process.env.PLATFORM_API_KEY_BINDINGS || "",
    });
    if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const session = getSessionOwned(auth.user.id, sid);
    if (!session) return Response.json({ error: "Not found" }, { status: 404 });
    const body = (await req.json().catch(() => ({}))) as { title?: string; content?: string };
    const content = (body.content || "").trim();
    if (!content) return Response.json({ error: "content required" }, { status: 400 });
    if (content.length > REPORT_MAX_CHARS) {
      return Response.json(
        { error: `報告超過上限 ${REPORT_MAX_CHARS}` },
        { status: 413 },
      );
    }
    session.reports.push({ title: body.title || "report", content });
    return Response.json({ ok: true, count: session.reports.length });
  }

  return Response.json({ error: "not found in isolation adapter" }, { status: 404 });
}

export type IsolationServer = {
  baseUrl: string;
  port: number;
  close: () => Promise<void>;
  issueCookieFor: (userId: string) => string;
  resetRateLimit: () => void;
  resetReports: () => void;
};

export async function startIsolationHttpServer(
  preferredPort = 0,
): Promise<IsolationServer> {
  if (process.env.E2E_ISOLATION !== "1") {
    throw new Error("SEC3_HARNESS_REFUSED: E2E_ISOLATION must be exactly 1");
  }

  const server = http.createServer(async (req, res) => {
    try {
      const port = (server.address() as AddressInfo).port;
      const body = await readBody(req);
      const fetchReq = toFetchRequest(req, body, port);
      const response = await dispatch(fetchReq);
      const buf = Buffer.from(await response.arrayBuffer());
      res.statusCode = response.status;
      response.headers.forEach((v, k) => {
        if (k.toLowerCase() === "transfer-encoding") return;
        res.setHeader(k, v);
      });
      res.end(buf);
    } catch (e) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: e instanceof Error ? e.message : "adapter error",
        }),
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(preferredPort, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    port: addr.port,
    issueCookieFor: (userId: string) => {
      const token = issueSessionToken(userId);
      return `${SESSION_COOKIE}=${token}`;
    },
    resetRateLimit: () => {
      for (const k of [...rateStore.keys()]) rateStore.delete(k);
    },
    resetReports: () => resetFixtureReports(),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export { FIXTURE_USERS, FIXTURE_SESSIONS, FIXTURE_API_KEYS };
