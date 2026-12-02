/**
 * SEC4 smoke — 1 VU / 10 shared-iterations / maxDuration 30s
 * 僅 http://127.0.0.1:$SEC3_PORT；redirects=0；禁止任意 BASE_URL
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

export const options = {
  scenarios: {
    smoke: {
      executor: "shared-iterations",
      vus: 1,
      iterations: 10,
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
    "synthetic ok": (r) => String(r.body).includes('"ok":true'),
    "no 5xx": (r) => r.status < 500,
    "no 429": (r) => r.status !== 429,
  });
}
