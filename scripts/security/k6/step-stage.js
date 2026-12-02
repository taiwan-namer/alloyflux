/**
 * SEC4 單階階梯 — SEC3_VUS / SEC3_ITERS（預設 2／100）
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

const vus = Number(__ENV.SEC3_VUS || "2");
const iterations = Number(__ENV.SEC3_ITERS || "100");

export const options = {
  scenarios: {
    step: {
      executor: "shared-iterations",
      vus,
      iterations,
      maxDuration: "30s",
    },
  },
  thresholds: {
    http_req_duration: [
      "p(95)<500",
      { threshold: "p(95)<2000", abortOnFail: true, delayAbortEval: "3s" },
    ],
    http_req_failed: ["rate==0"],
    checks: ["rate==1"],
  },
};

export default function () {
  const base = loopbackBase();
  const res = http.get(`${base}/__isolation/health`, {
    redirects: 0,
    tags: { name: "health" },
  });
  if (res.status === 200) status200.add(1);
  if (res.status === 429) status429.add(1);
  if (res.status >= 500) status5xx.add(1);
  check(res, {
    "status 200": (r) => r.status === 200,
    "isolation id": (r) => String(r.body).includes("sec3-isolation-fixture-v1"),
    "no 5xx": (r) => r.status < 500,
    "no 429": (r) => r.status !== 429,
  });
}
