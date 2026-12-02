/**
 * 最多 30 次循序 loopback HTTP 就緒請求（非 k6 壓測）。
 * E2E_ISOLATION=1 node_modules\.bin\tsx scripts/security/ready-check.mts
 */
import { installNetworkGuard, guardAttempts } from "./network-guard.mjs";
import { bootstrapIsolationEnv, assertIsolationFlagOrThrow } from "./env-bootstrap.mjs";
import { loopbackFetch, LoopbackClientError } from "./loopback-client.mjs";
import { FIXTURE_USERS, FIXTURE_SESSIONS } from "./fixtures.mjs";

const MAX_REQUESTS = 30;

const boot = bootstrapIsolationEnv();
assertIsolationFlagOrThrow();
installNetworkGuard({ allowLoopbackHttp: true });

const { startIsolationHttpServer } = await import("./http-adapter.mts");

type CaseResult = {
  name: string;
  status: number | "CLIENT_REJECT";
  ok: boolean;
  detail?: string;
};

const results: CaseResult[] = [];
let requestCount = 0;

async function hit(
  name: string,
  baseUrl: string,
  path: string,
  init?: RequestInit,
  expect?: (res: Response, body: string) => boolean,
): Promise<void> {
  if (requestCount >= MAX_REQUESTS) {
    throw new Error(`exceeded MAX_REQUESTS=${MAX_REQUESTS}`);
  }
  requestCount += 1;
  const res = await loopbackFetch(baseUrl, path, { ...init, maxRedirects: 0 });
  const body = await res.text();
  const ok = expect ? expect(res, body) : res.status < 500;
  results.push({ name, status: res.status, ok, detail: body.slice(0, 160) });
  if (!ok) throw new Error(`case failed: ${name} status=${res.status} body=${body.slice(0, 200)}`);
}

async function main() {
  const server = await startIsolationHttpServer(0);
  const { baseUrl } = server;
  server.resetRateLimit();
  server.resetReports();

  try {
    await hit("health", baseUrl, "/__isolation/health", undefined, (res, body) => {
      if (res.status !== 200) return false;
      const j = JSON.parse(body) as { isolationId?: string; e2e?: boolean };
      return j.isolationId === boot.isolationId && j.e2e === true && !/DATABASE_URL|APP_SECRET/i.test(body);
    });

    await hit("P-01 unauth sessions", baseUrl, "/api/strategy/sessions", undefined, (res) => res.status === 401);

    const cookieA = server.issueCookieFor(FIXTURE_USERS.A.id);
    await hit(
      "A list sessions",
      baseUrl,
      "/api/strategy/sessions",
      { headers: { cookie: cookieA } },
      (res, body) => {
        if (res.status !== 200) return false;
        const j = JSON.parse(body) as { sessions: { id: string }[] };
        return j.sessions.length === 1 && j.sessions[0].id === FIXTURE_SESSIONS.sess_a.id;
      },
    );

    await hit(
      "P-03 A read B session",
      baseUrl,
      `/api/strategy/sessions/${FIXTURE_SESSIONS.sess_b.id}`,
      { headers: { cookie: cookieA } },
      (res, body) => res.status === 404 && !body.includes("B private"),
    );

    await hit(
      "A reveal own key",
      baseUrl,
      "/api/account/api-keys/key_a",
      { headers: { cookie: cookieA } },
      (res, body) => res.status === 200 && body.includes("sk_live_SEC3_REVEAL_A"),
    );

    await hit(
      "A reveal B key denied",
      baseUrl,
      "/api/account/api-keys/key_b",
      { headers: { cookie: cookieA } },
      (res, body) => res.status === 404 && !body.includes("REVEAL_B"),
    );

    await hit("unauth reveal", baseUrl, "/api/account/api-keys/key_a", undefined, (res) => res.status === 401);

    const cookieB = server.issueCookieFor(FIXTURE_USERS.B.id);
    await hit(
      "B read B session",
      baseUrl,
      `/api/strategy/sessions/${FIXTURE_SESSIONS.sess_b.id}`,
      { headers: { cookie: cookieB } },
      (res, body) => res.status === 200 && body.includes("B private"),
    );

    await hit(
      "P-04 A key write B report",
      baseUrl,
      `/api/strategy/sessions/${FIXTURE_SESSIONS.sess_b.id}/report`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${FIXTURE_USERS.A.apiKey}`,
        },
        body: JSON.stringify({ title: "t", content: "x" }),
      },
      (res) => res.status === 404,
    );

    await hit(
      "P-05 oversize report",
      baseUrl,
      `/api/strategy/sessions/${FIXTURE_SESSIONS.sess_a.id}/report`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${FIXTURE_USERS.A.apiKey}`,
        },
        body: JSON.stringify({ title: "t", content: "y".repeat(30001) }),
      },
      (res) => res.status === 413,
    );

    await hit(
      "login success A",
      baseUrl,
      "/api/auth/login",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-sec3-source": "ready-src" },
        body: JSON.stringify({ email: FIXTURE_USERS.A.email, password: FIXTURE_USERS.A.password }),
      },
      (res, body) => {
        if (res.status !== 200) return false;
        return !body.includes(FIXTURE_USERS.A.apiKey) && body.includes("apiKeyHint");
      },
    );

    await hit(
      "me with cookie",
      baseUrl,
      "/api/auth/me",
      { headers: { cookie: cookieA } },
      (res, body) => res.status === 200 && !body.includes(FIXTURE_USERS.A.apiKey),
    );

    // 負向：客戶端拒絕外部重新導向（不發出第三方請求）
    requestCount += 1;
    try {
      await loopbackFetch(baseUrl, "/__isolation/mock-redirect?to=https://evil.example/phish", {
        maxRedirects: 1,
      });
      results.push({ name: "external redirect", status: "CLIENT_REJECT", ok: false });
      throw new Error("external redirect should be refused");
    } catch (e) {
      const ok = e instanceof LoopbackClientError || (e instanceof Error && /redirect|blocked/i.test(e.message));
      results.push({
        name: "external redirect blocked",
        status: "CLIENT_REJECT",
        ok,
        detail: e instanceof Error ? e.message : String(e),
      });
      if (!ok) throw e;
    }

    // 負向：非 loopback base
    requestCount += 1;
    try {
      await loopbackFetch("http://example.invalid:9", "/");
      results.push({ name: "non-loopback base", status: "CLIENT_REJECT", ok: false });
      throw new Error("non-loopback should fail");
    } catch (e) {
      const ok = e instanceof LoopbackClientError;
      results.push({
        name: "non-loopback base rejected",
        status: "CLIENT_REJECT",
        ok,
        detail: e instanceof Error ? e.message : String(e),
      });
      if (!ok) throw e;
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          requestCount,
          maxRequests: MAX_REQUESTS,
          results,
          guardAttempts: guardAttempts.length,
        },
        null,
        2,
      ),
    );
  } finally {
    await server.close();
    boot.restore();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
