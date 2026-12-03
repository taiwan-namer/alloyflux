/**
 * wp-sec8-f6-headers-local｜F6 安全標頭離線驗收。
 * 經產品 proxy／security-headers／next.config 契約；合成身分；攔截外連。
 * 無已安裝離線瀏覽器 → 不跑頁面載入互動（報告標未驗證）。
 */
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import {
  FORBIDDEN_SECURITY_HEADERS,
  SECURITY_HEADERS_CONTRACT,
  assertNoEnforcedCspOrHsts,
  securityHeadersForNextConfig,
} from "@/lib/security-headers";
import { proxy } from "../proxy";
import { handleLoginPost } from "@/app/api/auth/login/route";
import { handleMeGet } from "@/app/api/auth/me/route";
import type { User } from "@/lib/auth";
import {
  MemoryLoginRateLimitStore,
  TEST_LOGIN_RATE_LIMIT_POLICY,
} from "@/lib/login-rate-limit";

const networkAttempts: { channel: string; detail: string }[] = [];
const originalFetch = globalThis.fetch;
const originalLookup = dns.lookup;
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
const originalNetConnect = net.connect;
const prevAppSecret = process.env.APP_SECRET;

function installNetworkGuards(): void {
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const label = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    networkAttempts.push({ channel: "fetch", detail: label });
    throw new Error(`NETWORK_GUARD: blocked fetch → ${label}`);
  }) as typeof fetch;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (dns as any).lookup = (...args: unknown[]) => {
    networkAttempts.push({ channel: "dns.lookup", detail: String(args[0]) });
    const cb = args[args.length - 1];
    if (typeof cb === "function") {
      (cb as (err: Error) => void)(new Error("NETWORK_GUARD: blocked dns"));
      return;
    }
    throw new Error("NETWORK_GUARD: blocked dns");
  };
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
  dns.lookup = originalLookup;
  http.request = originalHttpRequest;
  https.request = originalHttpsRequest;
  net.connect = originalNetConnect;
}

installNetworkGuards();

type CaseRow = {
  id: string;
  path: string;
  applicable: boolean;
  naSource?: string;
  expected: Record<string, string> | null;
  actual: Record<string, string | null> | null;
  forbiddenAbsent: boolean;
  networkAttempts: number;
  notes?: string;
};

const caseLog: CaseRow[] = [];

function readContractHeaders(h: Headers): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const name of Object.keys(SECURITY_HEADERS_CONTRACT)) {
    out[name] = h.get(name);
  }
  for (const name of FORBIDDEN_SECURITY_HEADERS) {
    out[name] = h.get(name);
  }
  return out;
}

function assertContractOnHeaders(h: Headers, caseId: string): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS_CONTRACT)) {
    assert.equal(h.get(name), value, `${caseId} missing/mismatch ${name}`);
  }
  const forbidden = assertNoEnforcedCspOrHsts(h);
  assert.equal(forbidden.hasEnforcedCsp, false, `${caseId} must not set enforced CSP`);
  assert.equal(forbidden.hasHsts, false, `${caseId} must not set HSTS`);
  const cspRo = h.get("Content-Security-Policy-Report-Only") || "";
  assert.equal(/report-uri|report-to/i.test(cspRo), false, `${caseId} CSP-RO must not exfiltrate`);
}

describe("sec8-f6 headers local", { concurrency: false }, () => {
  before(() => {
    // 合成密鑰（非讀憑證檔）；僅供 cookie／session HMAC
    process.env.APP_SECRET = "sec8-f6-headers-local-app-secret-32b!!";
  });

  after(() => {
    restoreNetworkGuards();
    if (prevAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = prevAppSecret;
    console.log(
      "[sec8-f6] cases=",
      caseLog.length,
      "networkAttempts=",
      networkAttempts.length,
      JSON.stringify({ caseLog, networkAttempts }),
    );
  });

  it("fixed paths via product proxy + login/me contracts; outbound 0", async () => {
    // --- next.config 契約與 proxy 同源 ---
    const cfg = securityHeadersForNextConfig();
    assert.equal(cfg.length, 1);
    const cfgMap = Object.fromEntries(cfg[0]!.headers.map((e) => [e.key, e.value]));
    assert.deepEqual(cfgMap, { ...SECURITY_HEADERS_CONTRACT });
    assert.equal("Content-Security-Policy" in cfgMap, false);
    assert.equal("Strict-Transport-Security" in cfgMap, false);

    // ========== HOME `/` ==========
    {
      networkAttempts.length = 0;
      const req = new NextRequest("http://127.0.0.1/");
      const res = proxy(req);
      assertContractOnHeaders(res.headers, "HOME");
      caseLog.push({
        id: "HOME",
        path: "/",
        applicable: true,
        expected: { ...SECURITY_HEADERS_CONTRACT },
        actual: readContractHeaders(res.headers),
        forbiddenAbsent: true,
        networkAttempts: networkAttempts.length,
        notes: "app/page.tsx 首頁；登入 modal／會議室 UI 同文件",
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== LOGIN 頁：無獨立路由 ==========
    {
      caseLog.push({
        id: "LOGIN_PAGE",
        path: "/login",
        applicable: false,
        naSource:
          "無 app/login/page.tsx；登入 UI＝app/page.tsx authModal（路徑／）；Google＝/api/auth/google/start",
        expected: null,
        actual: null,
        forbiddenAbsent: true,
        networkAttempts: 0,
        notes: "頁級標頭以 HOME／同文件為準；下方另驗 POST /api/auth/login 響應契約",
      });
    }

    // ========== 會議室頁：無獨立路由 ==========
    {
      caseLog.push({
        id: "MEETING_ROOM_PAGE",
        path: "/strategy/sessions/[id]",
        applicable: false,
        naSource:
          "無獨立會議室 page.tsx；主會議室 UI＝app/page.tsx viewMode strategy（路徑／）",
        expected: null,
        actual: null,
        forbiddenAbsent: true,
        networkAttempts: 0,
        notes: "頁級標頭以 HOME 為準",
      });
    }

    // ========== API GET /api/auth/me ==========
    {
      networkAttempts.length = 0;
      const proxyReq = new NextRequest("http://127.0.0.1/api/auth/me");
      const proxyRes = proxy(proxyReq);
      assertContractOnHeaders(proxyRes.headers, "API_ME_PROXY");

      const meReq = new Request("http://127.0.0.1/api/auth/me", {
        headers: { "x-forwarded-for": "203.0.113.50" },
      });
      const meRes = await handleMeGet(meReq, {
        getSessionUser: async () => null,
        freeDailyStatus: async () => ({
          used: 0,
          limit: 20,
          remaining: 20,
          resetAtMs: Date.now() + 86_400_000,
        }),
      });
      assert.equal(meRes.status, 200);
      const meBody = (await meRes.json()) as { user?: unknown; guest?: boolean };
      assert.ok(meBody);
      // 產品 handler 本身不掛 F6 標頭（由 proxy／next.config 掛）；此處斷言既有 200 契約
      caseLog.push({
        id: "API_AUTH_ME",
        path: "GET /api/auth/me",
        applicable: true,
        expected: { ...SECURITY_HEADERS_CONTRACT },
        actual: readContractHeaders(proxyRes.headers),
        forbiddenAbsent: true,
        networkAttempts: networkAttempts.length,
        notes: `proxy 標頭 OK；handleMeGet status=${meRes.status}（既有訪客／session 契約）`,
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== 既有登入成功導向契約（非獨立登入頁）==========
    {
      networkAttempts.length = 0;
      const buyer: User = {
        id: "u-f6-buyer",
        email: "buyer@test.invalid",
        name: "F6",
        apiKey: "sk_f6_test_key",
        apiKeyHint: "sk_f6…",
        role: "buyer",
        createdAt: Date.now(),
        isAdmin: false,
        isSupplier: false,
        isBuyer: true,
      };
      const loginReq = new Request("http://127.0.0.1/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: buyer.email, password: "x" }),
      });
      const loginRes = await handleLoginPost(loginReq, {
        authenticate: async () => buyer,
        balanceOf: async () => 0,
        rateLimit: {
          store: new MemoryLoginRateLimitStore(),
          clock: { now: () => 1_700_000_000_000 },
          policy: TEST_LOGIN_RATE_LIMIT_POLICY,
          resolveSource: () => ({ sourceId: "f6-test-src", kind: "fallback" }),
        },
      });
      assert.equal(loginRes.status, 200);
      const loginBody = (await loginRes.json()) as { ok?: boolean; redirect?: string };
      assert.equal(loginBody.ok, true);
      assert.equal(loginBody.redirect, "/");
      // 登入 API 路徑亦經 proxy 掛標頭
      const loginProxy = proxy(new NextRequest("http://127.0.0.1/api/auth/login"));
      assertContractOnHeaders(loginProxy.headers, "LOGIN_API_PROXY");
      caseLog.push({
        id: "LOGIN_API_CONTRACT",
        path: "POST /api/auth/login",
        applicable: true,
        expected: { ...SECURITY_HEADERS_CONTRACT },
        actual: readContractHeaders(loginProxy.headers),
        forbiddenAbsent: true,
        networkAttempts: networkAttempts.length,
        notes: `既有成功契約 status=200 ok redirect=${loginBody.redirect}；未改認證政策`,
      });
      assert.equal(networkAttempts.length, 0);
    }

    assert.equal(caseLog.some((c) => c.id === "HOME" && c.applicable), true);
    assert.equal(caseLog.some((c) => c.id === "LOGIN_PAGE" && !c.applicable && c.naSource), true);
    assert.equal(caseLog.some((c) => c.id === "MEETING_ROOM_PAGE" && !c.applicable && c.naSource), true);
    assert.equal(caseLog.some((c) => c.id === "API_AUTH_ME" && c.applicable), true);
    assert.equal(
      caseLog.filter((c) => c.applicable).every((c) => c.networkAttempts === 0),
      true,
    );
    assert.equal(networkAttempts.length, 0);
  });
});
