/**
 * SEC3 隔離 harness 單元／就緒測試（非 k6 壓測）。
 * 載入產品模組前安裝守衛與合成環境。
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  installNetworkGuard,
  guardAttempts,
  assertNoExternalAttempts,
} = require("../scripts/security/network-guard.mjs") as typeof import("../scripts/security/network-guard.mjs");
const {
  bootstrapIsolationEnv,
  assertIsolationFlagOrThrow,
  SEC3_ISOLATION_ID,
} = require("../scripts/security/env-bootstrap.mjs") as typeof import("../scripts/security/env-bootstrap.mjs");
const {
  loopbackFetch,
  LoopbackClientError,
  assertLoopbackTarget,
} = require("../scripts/security/loopback-client.mjs") as typeof import("../scripts/security/loopback-client.mjs");

const boot = bootstrapIsolationEnv();
installNetworkGuard({ allowLoopbackHttp: true });

describe("sec3 isolation harness", { concurrency: false }, () => {
  let startIsolationHttpServer: typeof import("../scripts/security/http-adapter.mts").startIsolationHttpServer;
  let FIXTURE_USERS: typeof import("../scripts/security/fixtures.mjs").FIXTURE_USERS;
  let FIXTURE_SESSIONS: typeof import("../scripts/security/fixtures.mjs").FIXTURE_SESSIONS;

  before(async () => {
    assertIsolationFlagOrThrow();
    ({ startIsolationHttpServer } = await import("../scripts/security/http-adapter.mts"));
    ({ FIXTURE_USERS, FIXTURE_SESSIONS } = await import("../scripts/security/fixtures.mjs"));
  });

  after(() => {
    boot.restore();
  });

  it("refuses start when E2E_ISOLATION cleared", async () => {
    const prev = process.env.E2E_ISOLATION;
    process.env.E2E_ISOLATION = "0";
    await assert.rejects(() => startIsolationHttpServer(0), /SEC3_HARNESS_REFUSED|E2E_ISOLATION/);
    process.env.E2E_ISOLATION = prev;
  });

  it("negative: external URL / non-loopback / external redirect rejected before send", async () => {
    assert.throws(() => assertLoopbackTarget("http://example.invalid:80", "/"), LoopbackClientError);
    assert.throws(() => assertLoopbackTarget("http://8.8.8.8:80", "/"), LoopbackClientError);
    await assert.rejects(() => fetch("https://example.invalid/sec3"), /SEC3_NETWORK_GUARD|NETWORK_GUARD/);
  });

  it("ready sequence ≤30 loopback HTTP hits", async () => {
    process.env.E2E_ISOLATION = "1";
    const server = await startIsolationHttpServer(0);
    let n = 0;
    const bump = () => {
      n += 1;
      assert.ok(n <= 30, `request budget exceeded: ${n}`);
    };
    try {
      bump();
      const health = await loopbackFetch(server.baseUrl, "/__isolation/health");
      assert.equal(health.status, 200);
      const hj = (await health.json()) as { isolationId: string; e2e: boolean };
      assert.equal(hj.isolationId, SEC3_ISOLATION_ID);
      assert.equal(hj.e2e, true);

      bump();
      const unauth = await loopbackFetch(server.baseUrl, "/api/strategy/sessions");
      assert.equal(unauth.status, 401);

      const cookieA = server.issueCookieFor(FIXTURE_USERS.A.id);
      bump();
      const list = await loopbackFetch(server.baseUrl, "/api/strategy/sessions", {
        headers: { cookie: cookieA },
      });
      assert.equal(list.status, 200);

      bump();
      const cross = await loopbackFetch(
        server.baseUrl,
        `/api/strategy/sessions/${FIXTURE_SESSIONS.sess_b.id}`,
        { headers: { cookie: cookieA } },
      );
      assert.equal(cross.status, 404);

      bump();
      const reveal = await loopbackFetch(server.baseUrl, "/api/account/api-keys/key_a", {
        headers: { cookie: cookieA },
      });
      assert.equal(reveal.status, 200);

      bump();
      try {
        await loopbackFetch(
          server.baseUrl,
          "/__isolation/mock-redirect?to=https://evil.example/",
          { maxRedirects: 1 },
        );
        assert.fail("expected redirect reject");
      } catch (e) {
        assert.ok(e instanceof LoopbackClientError);
      }

      assert.ok(n <= 30);
      assert.deepEqual(assertNoExternalAttempts(), []);
    } finally {
      await server.close();
    }
  });

  it("DB/model surfaces stay mocked — no cloud host in guard log", () => {
    const bad = guardAttempts.filter((a) =>
      /supabase|openai|anthropic|googleapis|alloyflux\.vercel/i.test(a.detail),
    );
    assert.deepEqual(bad, []);
  });
});
