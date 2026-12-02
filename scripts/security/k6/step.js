/**
 * 舊多情境腳本（保留）。SEC4 外層執行器改用 step-stage.js 分階循序跑 2／5／10。
 */
import http from "k6/http";
import { check, fail } from "k6";

function loopbackBase() {
  const port = __ENV.SEC3_PORT;
  if (!port || !/^\d+$/.test(port)) {
    fail("SEC3_PORT must be a numeric loopback service port");
  }
  return `http://127.0.0.1:${port}`;
}

export const options = {
  scenarios: {
    step2: {
      executor: "shared-iterations",
      vus: 2,
      iterations: 100,
      maxDuration: "30s",
      startTime: "0s",
      exec: "hitHealth",
    },
    step5: {
      executor: "shared-iterations",
      vus: 5,
      iterations: 100,
      maxDuration: "30s",
      startTime: "31s",
      exec: "hitHealth",
    },
    step10: {
      executor: "shared-iterations",
      vus: 10,
      iterations: 100,
      maxDuration: "30s",
      startTime: "62s",
      exec: "hitHealth",
    },
  },
  thresholds: {
    http_req_duration: ["p(95)<500"],
    "http_req_failed{type:sec3}": ["rate==0"],
  },
};

export function hitHealth() {
  const base = loopbackBase();
  const res = http.get(`${base}/__isolation/health`, {
    redirects: 0,
    tags: { name: "health", type: "sec3" },
  });
  check(res, {
    "status 200": (r) => r.status === 200,
    "no 5xx": (r) => r.status < 500,
    "no 429": (r) => r.status !== 429,
  });
}

export default hitHealth;
