/**
 * SEC4 限流 — 20 VU / 100 iter；來源 x-sec3-source=k6-rate-src
 * 產品：handleLoginPost → reserveLoginFailureSlot（TEST_LOGIN_RATE_LIMIT_POLICY）
 * auth mock＝fixture 錯密；預期 ~5×401 + ~95×429 + Retry-After
 */
import http from "k6/http";
import { check, fail } from "k6";
import { Counter } from "k6/metrics";

const c401 = new Counter("sec3_login_401");
const c429 = new Counter("sec3_login_429");

function loopbackBase() {
  const port = __ENV.SEC3_PORT;
  if (!port || !/^\d+$/.test(port)) {
    fail("SEC3_PORT must be a numeric loopback service port");
  }
  if (__ENV.BASE_URL) {
    fail("BASE_URL override is forbidden; use SEC3_PORT only");
  }
  return `http://127.0.0.1:${port}`;
}

export const options = {
  scenarios: {
    rateLimit: {
      executor: "shared-iterations",
      vus: 20,
      iterations: 100,
      maxDuration: "30s",
    },
  },
  thresholds: {
    checks: ["rate>0.99"],
    sec3_login_401: ["count>=5"],
    sec3_login_429: ["count>=90"],
    http_req_duration: [
      { threshold: "p(95)<2000", abortOnFail: true, delayAbortEval: "3s" },
    ],
  },
};

export default function () {
  const base = loopbackBase();
  const email = `k6_${__ITER}_${__VU}@example.test`;
  const res = http.post(
    `${base}/api/auth/login`,
    JSON.stringify({ email, password: "Wrong!" }),
    {
      redirects: 0,
      headers: {
        "content-type": "application/json",
        "x-sec3-source": "k6-rate-src",
      },
      tags: { name: "login_fail" },
    },
  );

  if (res.status === 401) c401.add(1);
  if (res.status === 429) c429.add(1);

  const retry =
    res.headers["Retry-After"] ||
    res.headers["retry-after"] ||
    res.headers["Retry-after"];

  check(res, {
    "401 or 429 only": (r) => r.status === 401 || r.status === 429,
    "no 5xx": (r) => r.status < 500,
    "429 has Retry-After": (r) => r.status !== 429 || Boolean(retry),
    "401 generic": (r) => r.status !== 401 || String(r.body).includes("帳號或密碼錯誤"),
    "429 generic": (r) =>
      r.status !== 429 || String(r.body).includes("登入嘗試過於頻繁"),
  });
}
