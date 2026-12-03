/**
 * SEC8 abort-guards — 慢 stub 觸發 p95>2000（≥10 req）。
 * 不設 abortOnFail：由 load-runner／abort-guards-runner 的 evaluateP95Abort 判定。
 */
import http from "k6/http";
import { check, fail } from "k6";
import { Counter } from "k6/metrics";

const status200 = new Counter("sec3_status_200");
const status5xx = new Counter("sec3_status_5xx");
const status429 = new Counter("sec3_status_429");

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

const delayMs = __ENV.SEC8_SLOW_MS || "2100";
const iters = Number(__ENV.SEC3_ITERS || "10");

export const options = {
  scenarios: {
    abort_p95: {
      executor: "shared-iterations",
      vus: 1,
      iterations: iters,
      maxDuration: "180s",
    },
  },
  thresholds: {
    // 記錄門檻但不 abortOnFail — 判定接點在 runner evaluateP95Abort
    http_req_duration: ["p(95)<2000"],
  },
};

export default function () {
  const base = loopbackBase();
  const res = http.get(`${base}/__isolation/slow?ms=${delayMs}`, {
    redirects: 0,
    tags: { name: "slow" },
    timeout: "60s",
  });
  if (res.status === 200) status200.add(1);
  if (res.status === 429) status429.add(1);
  if (res.status >= 500) status5xx.add(1);
  check(res, {
    "status 200": (r) => r.status === 200,
    "isolation id": (r) => String(r.body).includes("sec3-isolation-fixture-v1"),
  });
}
