/**
 * wp-sec8-f8-local｜F8 雲代理顯式 opt-in 離線驗收。
 * - 經產品 `cloudDbProxy`／`shouldProxyToCloudDb` 判斷，不複製代理邏輯。
 * - mock 攔截 fetch；不連正式 DB／公網／付費模型；不讀 .env* 實值。
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

type FetchFn = typeof globalThis.fetch;

const ENV_KEYS = [
  "DATABASE_URL",
  "POSTGRES_URL",
  "SUPABASE_DB_URL",
  "ALLOW_CLOUD_PROXY",
  "E2E_ISOLATION",
  "OAUTH_CLOUD_API_BASE",
  "NEXT_PUBLIC_APP_URL",
] as const;

type CaseResult = {
  id: string;
  httpOrResult: string;
  cloudFetchCount: number;
  surface: string;
};

const caseLog: CaseResult[] = [];

describe("sec8-f8 cloud proxy opt-in", { concurrency: false }, () => {
  const prev: Record<string, string | undefined> = {};
  let originalFetch: FetchFn;
  let cloudFetchCount = 0;
  let lastFetchUrl: string | null = null;

  before(() => {
    for (const k of ENV_KEYS) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
    // 合成非密鑰公開基底，供 opt-in 路徑組 URL；fetch 已被 mock
    process.env.OAUTH_CLOUD_API_BASE = "https://cloud-proxy.test.invalid";
    originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      cloudFetchCount += 1;
      lastFetchUrl = url;
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, mock: "cloud-proxy" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as FetchFn;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    for (const k of ENV_KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  function clearDbEnv(): void {
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    delete process.env.SUPABASE_DB_URL;
  }

  function resetFetchCounter(): void {
    cloudFetchCount = 0;
    lastFetchUrl = null;
  }

  it("五案：缺DB±opt-in／隔離優先／有DB本機路徑", async () => {
    const {
      cloudDbProxy,
      shouldProxyToCloudDb,
      isCloudDbProxyOptInActive,
      hasLocalDatabaseUrl,
    } = await import("@/lib/cloud-api");

    const req = () => new Request("http://127.0.0.1/api/sec8-f8-probe");

    // --- 1 缺 DB＋旗標未設 → 不代理；fetch 0 ---
    {
      clearDbEnv();
      delete process.env.ALLOW_CLOUD_PROXY;
      delete process.env.E2E_ISOLATION;
      resetFetchCounter();
      assert.equal(hasLocalDatabaseUrl(), false);
      assert.equal(isCloudDbProxyOptInActive(), false);
      assert.equal(shouldProxyToCloudDb(req()), false);
      const res = await cloudDbProxy(req());
      assert.equal(res, null, "case1: no proxy response (既有 null＝不代理契約)");
      assert.equal(cloudFetchCount, 0);
      caseLog.push({
        id: "1_missing_db_flag_unset",
        httpOrResult: "null(local-continue;無獨立拒代理HTTP契約)",
        cloudFetchCount,
        surface: "cloudDbProxy→shouldProxyToCloudDb",
      });
    }

    // --- 2 缺 DB＋false → 不代理；fetch 0 ---
    {
      clearDbEnv();
      process.env.ALLOW_CLOUD_PROXY = "false";
      delete process.env.E2E_ISOLATION;
      resetFetchCounter();
      assert.equal(isCloudDbProxyOptInActive(), false);
      assert.equal(shouldProxyToCloudDb(req()), false);
      const res = await cloudDbProxy(req());
      assert.equal(res, null);
      assert.equal(cloudFetchCount, 0);
      caseLog.push({
        id: "2_missing_db_flag_false",
        httpOrResult: "null(local-continue)",
        cloudFetchCount,
        surface: "cloudDbProxy→shouldProxyToCloudDb",
      });
    }

    // --- 3 缺 DB＋true → 僅 mock 雲代理（fetch 經 proxyRequestToCloud）---
    {
      clearDbEnv();
      process.env.ALLOW_CLOUD_PROXY = "1";
      delete process.env.E2E_ISOLATION;
      resetFetchCounter();
      assert.equal(isCloudDbProxyOptInActive(), true);
      assert.equal(shouldProxyToCloudDb(req()), true);
      const res = await cloudDbProxy(req());
      assert.ok(res);
      assert.equal(res!.status, 200);
      const body = (await res!.json()) as { mock?: string };
      assert.equal(body.mock, "cloud-proxy");
      assert.equal(cloudFetchCount, 1, "case3: exactly one mock cloud proxy fetch");
      assert.ok(
        lastFetchUrl?.startsWith("https://cloud-proxy.test.invalid/"),
        `case3 url via product proxy: ${lastFetchUrl}`,
      );
      caseLog.push({
        id: "3_missing_db_flag_true",
        httpOrResult: "200(mock cloud)",
        cloudFetchCount,
        surface: "cloudDbProxy→proxyRequestToCloud→fetch",
      });
    }

    // --- 4 隔離＋true → 503；fetch 0（隔離優先於 opt-in）---
    {
      clearDbEnv();
      process.env.ALLOW_CLOUD_PROXY = "1";
      process.env.E2E_ISOLATION = "1";
      resetFetchCounter();
      // shouldProxy 仍可能為 true，但 cloudDbProxy 入口先擋
      assert.equal(shouldProxyToCloudDb(req()), true);
      const res = await cloudDbProxy(req());
      assert.ok(res);
      assert.equal(res!.status, 503);
      const body = (await res!.json()) as { error?: string };
      assert.equal(body.error, "E2E_ISOLATION blocked: cloud-api.cloudDbProxy");
      assert.equal(cloudFetchCount, 0);
      caseLog.push({
        id: "4_isolation_plus_optin_true",
        httpOrResult: "503",
        cloudFetchCount,
        surface: "cloudDbProxy E2E branch",
      });
    }

    // --- 5 已有 DB＋旗標未設 → 本機路徑（null）；fetch 0 ---
    {
      process.env.DATABASE_URL = "postgresql://sec8-f8-local-only.invalid:5432/app";
      delete process.env.POSTGRES_URL;
      delete process.env.SUPABASE_DB_URL;
      delete process.env.ALLOW_CLOUD_PROXY;
      delete process.env.E2E_ISOLATION;
      resetFetchCounter();
      assert.equal(hasLocalDatabaseUrl(), true);
      assert.equal(shouldProxyToCloudDb(req()), false);
      const res = await cloudDbProxy(req());
      assert.equal(res, null, "case5: local path (cloudDbProxy null)");
      assert.equal(cloudFetchCount, 0);
      caseLog.push({
        id: "5_has_db_flag_unset",
        httpOrResult: "null(local-path)",
        cloudFetchCount,
        surface: "cloudDbProxy→shouldProxyToCloudDb",
      });
    }

    assert.equal(caseLog.length, 5);
    // 供報告摘錄（非秘密）
    console.log(JSON.stringify({ sec8_f8_cases: caseLog }, null, 2));
  });
});
