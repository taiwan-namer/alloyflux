/**
 * wp-sec2-auth-hardening 離線驗收（修正版：來源額度＋授權鏈）。
 * - 不載入真實 .env*；合成環境僅在本檔設定。
 * - 載入產品模組前安裝外連拒絕守衛。
 * - helper／可注入 handler 測試，**明示非 HTTP e2e**。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";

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
    "OAUTH_CLOUD_API_BASE",
    "NEXT_PUBLIC_APP_URL",
    "PLATFORM_API_KEYS",
    "PLATFORM_API_KEY_BINDINGS",
    "ADMIN_EMAILS",
    "E2E_ISOLATION",
    "LOGIN_TRUST_PROXY_SOURCE",
  ] as const;
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  const prevAppSecret = process.env.APP_SECRET;
  process.env.E2E_ISOLATION = "1";
  process.env.ADMIN_EMAILS = "admin@example.test";
  process.env.APP_SECRET = "sec2-test-app-secret-not-production-32b";
  process.env.LOGIN_TRUST_PROXY_SOURCE = "0";
  return () => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    if (prevAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = prevAppSecret;
  };
}

installNetworkGuards();
const restoreEnv = applySyntheticEnv();

type User = import("@/lib/auth").User;

function synthUser(partial: Partial<User> & Pick<User, "id" | "email">): User {
  const email = partial.email;
  const isAdmin = email.trim().toLowerCase() === "admin@example.test";
  return {
    id: partial.id,
    email,
    name: partial.name ?? email,
    apiKey: partial.apiKey ?? "",
    apiKeyHint: partial.apiKeyHint ?? "",
    role: partial.role ?? "buyer",
    createdAt: partial.createdAt ?? 1,
    isAdmin: partial.isAdmin ?? isAdmin,
    isSupplier: partial.isSupplier ?? isAdmin,
    isBuyer: partial.isBuyer ?? true,
  };
}

const FULL_KEY_A = "sk_live_SEC2_TEST_FULL_KEY_AAA_DO_NOT_LEAK";
const FULL_KEY_LEGACY = "sk_live_SEC2_LEGACY_UNMAPPED_KEY";
const KEY_A_REVEAL = "sk_live_SEC2_REVEAL_A_SECRET";
const KEY_B_REVEAL = "sk_live_SEC2_REVEAL_B_SECRET";

/** 測試用可信來源解析：只認注入標頭 x-test-trusted-source（非客戶端 XFF） */
function testTrustedSourceResolver(req: Request): {
  sourceId: string;
  kind: "trusted" | "fallback";
} {
  const sid = req.headers.get("x-test-trusted-source")?.trim();
  if (sid) return { sourceId: `source:trusted:${sid}`, kind: "trusted" };
  return { sourceId: "source:fallback:untrusted", kind: "fallback" };
}

describe("sec2 auth hardening (offline)", { concurrency: false }, () => {
  let publicUser: typeof import("@/lib/auth").publicUser;
  let assertAdminUser: typeof import("@/lib/auth").assertAdminUser;
  let isAdminEmail: typeof import("@/lib/auth").isAdminEmail;
  let resolvePlatformApiKeyUser: typeof import("@/lib/platform-api-auth").resolvePlatformApiKeyUser;
  let authenticatePlatformApiKey: typeof import("@/lib/platform-api-auth").authenticatePlatformApiKey;
  let handleLoginPost: typeof import("@/app/api/auth/login/route").handleLoginPost;
  let handleGetApiKeyReveal: typeof import("@/app/api/account/api-keys/[id]/route").handleGetApiKeyReveal;
  let rateLimit: typeof import("@/lib/login-rate-limit");

  before(async () => {
    ({ publicUser, assertAdminUser, isAdminEmail } = await import("@/lib/auth"));
    ({ resolvePlatformApiKeyUser, authenticatePlatformApiKey } = await import(
      "@/lib/platform-api-auth"
    ));
    ({ handleLoginPost } = await import("@/app/api/auth/login/route"));
    ({ handleGetApiKeyReveal } = await import("@/app/api/account/api-keys/[id]/route"));
    rateLimit = await import("@/lib/login-rate-limit");
  });

  after(() => {
    restoreNetworkGuards();
    restoreEnv();
  });

  it("network guards: fetch/http/https/net blocked (evidence)", async () => {
    const before = networkAttempts.length;
    await assert.rejects(() => fetch("https://example.invalid/sec2-guard"), /NETWORK_GUARD/);
    assert.throws(() => http.request("http://example.invalid/x"), /NETWORK_GUARD/);
    assert.throws(() => https.request("https://example.invalid/x"), /NETWORK_GUARD/);
    assert.throws(() => net.connect(443, "example.invalid"), /NETWORK_GUARD/);
    assert.ok(networkAttempts.length >= before + 4);
  });

  it("F1: publicUser / login serialization omit full test key", async () => {
    const userA = synthUser({
      id: "user_a",
      email: "a@example.test",
      apiKey: FULL_KEY_A,
      apiKeyHint: "…LEAK",
      isAdmin: false,
    });
    const pub = publicUser(userA);
    assert.equal("apiKey" in pub, false);
    assert.equal(JSON.stringify(pub).includes(FULL_KEY_A), false);

    const store = new rateLimit.MemoryLoginRateLimitStore();
    const clock = { now: () => 1_700_000_000_000 };
    const res = await handleLoginPost(
      new Request("http://127.0.0.1:3000/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-trusted-source": "src-a" },
        body: JSON.stringify({ email: "a@example.test", password: "ok" }),
      }),
      {
        authenticate: async () => userA,
        balanceOf: async () => 0,
        rateLimit: {
          store,
          clock,
          policy: rateLimit.TEST_LOGIN_RATE_LIMIT_POLICY,
          resolveSource: testTrustedSourceResolver,
        },
      },
    );
    const bodyText = await res.text();
    assert.equal(res.status, 200, bodyText);
    const body = JSON.parse(bodyText) as { user: Record<string, unknown> };
    assert.equal(JSON.stringify(body).includes(FULL_KEY_A), false);
    assert.equal("apiKey" in body.user, false);
    assert.equal(body.user.hasApiKey, true);
  });

  it("F1: create/reveal paths — HEAD existed; reveal is repeatable & ownership-bound", async () => {
    // 修補前證據：git show HEAD 已有 POST create（一次性回傳）與 GET [id] reveal
    // 本測試層級：可注入 handler（非 HTTP e2e）
    const secrets = new Map<string, { ownerId: string; secret: string }>([
      ["key_a", { ownerId: "user_a", secret: KEY_A_REVEAL }],
      ["key_b", { ownerId: "user_b", secret: KEY_B_REVEAL }],
    ]);
    const getSecret = async (userId: string, keyId: string) => {
      const row = secrets.get(keyId);
      if (!row || row.ownerId !== userId) return null;
      return row.secret;
    };
    const cloudProxy = async () => null;

    // 未登入
    const unauth = await handleGetApiKeyReveal(
      new Request("http://127.0.0.1:3000/api/account/api-keys/key_a"),
      { params: Promise.resolve({ id: "key_a" }) },
      {
        cloudProxy,
        requireSessionUserId: () => {
          throw Object.assign(new Error("請先登入"), { status: 401 });
        },
        getSecret,
      },
    );
    assert.equal(unauth.status, 401);

    // A 讀 A → 200；可重複揭示（非一次性）
    const reqA = new Request("http://127.0.0.1:3000/api/account/api-keys/key_a");
    const a1 = await handleGetApiKeyReveal(
      reqA,
      { params: Promise.resolve({ id: "key_a" }) },
      { cloudProxy, requireSessionUserId: () => "user_a", getSecret },
    );
    const a2 = await handleGetApiKeyReveal(
      reqA,
      { params: Promise.resolve({ id: "key_a" }) },
      { cloudProxy, requireSessionUserId: () => "user_a", getSecret },
    );
    assert.equal(a1.status, 200);
    assert.equal(a2.status, 200);
    const body1 = (await a1.json()) as { apiKey: string };
    const body2 = (await a2.json()) as { apiKey: string };
    assert.equal(body1.apiKey, KEY_A_REVEAL);
    assert.equal(body2.apiKey, KEY_A_REVEAL);

    // A 讀 B → 404（歸屬）
    const cross = await handleGetApiKeyReveal(
      reqA,
      { params: Promise.resolve({ id: "key_b" }) },
      { cloudProxy, requireSessionUserId: () => "user_a", getSecret },
    );
    assert.equal(cross.status, 404);
    assert.equal(JSON.stringify(await cross.json()).includes(KEY_B_REVEAL), false);
  });

  it("F2 auth chain: legacy denied → 401 path; buyer key ok but admin gate 403; admin ok", async () => {
    const buyer = synthUser({
      id: "buyer_1",
      email: "buyer@example.test",
      apiKey: "sk_live_buyer_key",
      isAdmin: false,
    });
    const admin = synthUser({
      id: "admin_1",
      email: "admin@example.test",
      apiKey: "sk_live_admin_key",
      isAdmin: true,
    });
    const lookup = {
      findUserByApiKey: async (k: string) => {
        if (k === buyer.apiKey) return buyer;
        if (k === admin.apiKey) return admin;
        return null;
      },
      findUserByEmail: async (email: string) =>
        email === "admin@example.test" ? { ...admin, passwordHash: null } : null,
    };

    // 授權鏈：Bearer → resolve →（API 路由）null 則 401；有 user 再 assertAdminUser
    async function apiKeyThenAdmin(rawKey: string): Promise<{ status: number; user?: User }> {
      const resolved = await resolvePlatformApiKeyUser(rawKey, {
        lookup,
        legacyKeysRaw: FULL_KEY_LEGACY,
        bindingsRaw: "",
      });
      if (!resolved) return { status: 401 };
      try {
        return { status: 200, user: assertAdminUser(resolved.user) };
      } catch (e) {
        const status =
          typeof e === "object" && e && "status" in e ? Number((e as { status: number }).status) : 500;
        return { status };
      }
    }

    assert.equal((await apiKeyThenAdmin(FULL_KEY_LEGACY)).status, 401);
    // 即使舊實作會查 ADMIN_EMAILS[0]，現在 resolve 必須為 null（無隱含映射）
    assert.equal(
      await resolvePlatformApiKeyUser(FULL_KEY_LEGACY, {
        lookup,
        legacyKeysRaw: FULL_KEY_LEGACY,
        bindingsRaw: "",
      }),
      null,
    );

    const buyerChain = await apiKeyThenAdmin(buyer.apiKey);
    assert.equal(buyerChain.status, 403);

    const adminChain = await apiKeyThenAdmin(admin.apiKey);
    assert.equal(adminChain.status, 200);
    assert.equal(adminChain.user?.isAdmin, true);
    assert.equal(isAdminEmail("admin@example.test"), true);

    // authenticatePlatformApiKey 真實函式（合成 Request）
    const bearerReq = new Request("http://127.0.0.1/x", {
      headers: { authorization: `Bearer ${buyer.apiKey}` },
    });
    // 無 inject 的 authenticate 會打 DB；改測 resolve＋header 解析等價鏈
    const h = bearerReq.headers.get("authorization") || "";
    const m = h.match(/^Bearer\s+(.+)$/i);
    assert.ok(m);
    const viaResolve = await resolvePlatformApiKeyUser(m![1], { lookup });
    assert.equal(viaResolve?.user.isAdmin, false);
    void authenticatePlatformApiKey;
  });

  it("F3: same source × 5 emails → 5×401 then 429; forged XFF ignored; other source intact", async () => {
    const store = new rateLimit.MemoryLoginRateLimitStore();
    let now = 1_700_000_000_000;
    const clock = { now: () => now };
    const policy = rateLimit.TEST_LOGIN_RATE_LIMIT_POLICY;
    const rateDeps = {
      store,
      clock,
      policy,
      resolveSource: testTrustedSourceResolver,
    };
    const failAuth = {
      authenticate: async () => {
        throw Object.assign(new Error("帳號或密碼錯誤"), { status: 401 });
      },
      balanceOf: async () => 0,
      rateLimit: rateDeps,
    };

    const emails = [
      "e1@example.test",
      "e2@example.test",
      "e3@example.test",
      "e4@example.test",
      "e5@example.test",
    ];
    for (let i = 0; i < 5; i++) {
      const res = await handleLoginPost(
        new Request("http://127.0.0.1:3000/api/auth/login", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-test-trusted-source": "src-1",
            "x-forwarded-for": `198.51.100.${i + 1}`,
          },
          body: JSON.stringify({ email: emails[i], password: "wrong" }),
        }),
        failAuth,
      );
      assert.equal(res.status, 401, `src1 attempt ${i + 1}`);
      assert.equal(((await res.json()) as { error: string }).error, "帳號或密碼錯誤");
    }

    const sixth = await handleLoginPost(
      new Request("http://127.0.0.1:3000/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-trusted-source": "src-1",
          "x-forwarded-for": "203.0.113.99",
        },
        body: JSON.stringify({ email: "e6@example.test", password: "wrong" }),
      }),
      failAuth,
    );
    assert.equal(sixth.status, 429);
    assert.ok(Number(sixth.headers.get("Retry-After")) >= 1);

    // 另一可信來源不消耗 src-1 額度
    const other = await handleLoginPost(
      new Request("http://127.0.0.1:3000/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-trusted-source": "src-2",
        },
        body: JSON.stringify({ email: "other@example.test", password: "wrong" }),
      }),
      failAuth,
    );
    assert.equal(other.status, 401);

    // 未知來源共用 fallback：兩次無 trusted 標頭應進同一 fallback
    const fbStore = new rateLimit.MemoryLoginRateLimitStore();
    const fbDeps = {
      authenticate: failAuth.authenticate,
      balanceOf: failAuth.balanceOf,
      rateLimit: {
        store: fbStore,
        clock,
        policy,
        resolveSource: rateLimit.defaultLoginSourceResolver,
      },
    };
    for (let i = 0; i < 5; i++) {
      const r = await handleLoginPost(
        new Request("http://127.0.0.1:3000/api/auth/login", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `203.0.113.${i}`,
          },
          body: JSON.stringify({ email: `fb${i}@example.test`, password: "x" }),
        }),
        fbDeps,
      );
      assert.equal(r.status, 401);
    }
    const fb6 = await handleLoginPost(
      new Request("http://127.0.0.1:3000/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.7" },
        body: JSON.stringify({ email: "fb9@example.test", password: "x" }),
      }),
      fbDeps,
    );
    assert.equal(fb6.status, 429);

    now += policy.windowMs + 1;
    const afterClock = await handleLoginPost(
      new Request("http://127.0.0.1:3000/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-trusted-source": "src-1",
        },
        body: JSON.stringify({ email: "fresh@example.test", password: "wrong" }),
      }),
      failAuth,
    );
    assert.equal(afterClock.status, 401);
  });

  it("F3: parallel reserves cannot bypass maxFailures (not HTTP e2e)", async () => {
    const store = new rateLimit.MemoryLoginRateLimitStore();
    const clock = { now: () => 1_710_000_000_000 };
    const policy = rateLimit.TEST_LOGIN_RATE_LIMIT_POLICY;
    const rateDeps = {
      store,
      clock,
      policy,
      resolveSource: () => ({ sourceId: "source:trusted:parallel", kind: "trusted" as const }),
    };

    const jobs = Array.from({ length: 12 }, (_, i) =>
      handleLoginPost(
        new Request("http://127.0.0.1:3000/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: `p${i}@example.test`, password: "wrong" }),
        }),
        {
          authenticate: async () => {
            await new Promise((r) => setTimeout(r, 15));
            throw Object.assign(new Error("帳號或密碼錯誤"), { status: 401 });
          },
          balanceOf: async () => 0,
          rateLimit: rateDeps,
        },
      ),
    );
    const results = await Promise.all(jobs);
    const c401 = results.filter((r) => r.status === 401).length;
    const c429 = results.filter((r) => r.status === 429).length;
    assert.equal(c401, policy.maxFailures, `401 count=${c401}`);
    assert.equal(c429, 12 - policy.maxFailures, `429 count=${c429}`);
  });

  it("F3: capacity cap — keys do not exceed maxKeys", () => {
    const store = new rateLimit.MemoryLoginRateLimitStore();
    const clock = { now: () => 1_800_000_000_000 };
    const policy = { ...rateLimit.TEST_LOGIN_RATE_LIMIT_POLICY, maxKeys: 32 };
    for (let i = 0; i < 200; i++) {
      rateLimit.recordLoginFailure(`flood-${i}@example.test`, { store, clock, policy });
    }
    assert.ok(store.size <= policy.maxKeys, `size=${store.size}`);
  });

  it("evidence: no real DB/model/cloud host calls", () => {
    const bad = networkAttempts.filter(
      (a) =>
        /supabase|vercel\.app|openai|anthropic|googleapis|alloyflux/i.test(a.detail) &&
        !/example\.invalid/.test(a.detail),
    );
    assert.deepEqual(bad, []);
  });
});
