/**
 * wp-sec9-two-process-quota｜僅測試用 loopback 共享額度服務。
 * - 綁 127.0.0.1；tryConsume 經佇列串行化（原子檢查＋扣用）
 * - 不得以各程序本地 Map 冒充共享
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type {
  SharedConsumeInput,
  SharedConsumeResult,
} from "../../lib/shared-rate-limiter";

type Bucket = { windowStart: number; count: number };

export type Sec9SharedQuotaService = {
  baseUrl: string;
  port: number;
  close(): Promise<void>;
};

function consumeSync(
  buckets: Map<string, Bucket>,
  input: SharedConsumeInput & { nowMs: number },
): SharedConsumeResult {
  const cost = input.cost ?? 1;
  const used = input.used ?? 0;
  let st = buckets.get(input.key);
  if (!st || input.nowMs - st.windowStart >= input.windowMs) {
    st = { windowStart: input.nowMs, count: 0 };
    buckets.set(input.key, st);
  }
  const total = used + st.count;
  if (total + cost > input.limit) {
    return {
      ok: false,
      reason: "limit",
      remaining: Math.max(0, input.limit - total),
      resetAtMs: st.windowStart + input.windowMs,
    };
  }
  st.count += cost;
  return {
    ok: true,
    remaining: Math.max(0, input.limit - used - st.count),
    resetAtMs: st.windowStart + input.windowMs,
  };
}

function releaseSync(
  buckets: Map<string, Bucket>,
  input: { key: string; cost?: number; nowMs: number; windowMs: number },
): void {
  const st = buckets.get(input.key);
  if (!st) return;
  if (input.nowMs - st.windowStart >= input.windowMs) {
    buckets.delete(input.key);
    return;
  }
  st.count = Math.max(0, st.count - (input.cost ?? 1));
  if (st.count <= 0) buckets.delete(input.key);
}

/** 串行化異步工作，避免 await 間隙破壞原子扣用 */
function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return function enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

export async function startSec9SharedQuotaService(
  preferredPort = 0,
): Promise<Sec9SharedQuotaService> {
  const buckets = new Map<string, Bucket>();
  const serial = createSerialQueue();
  let faultUnavailable = false;

  type Waiter = { resolve: () => void };
  const arrived = new Set<string>();
  const waiters: Waiter[] = [];
  let barrierReleased = false;
  let expectedArrivals = 2;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const send = (status: number, body: unknown) => {
      const raw = JSON.stringify(body);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(raw),
      });
      res.end(raw);
    };

    const readBody = async (): Promise<unknown> => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (chunks.length === 0) return {};
      try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return {};
      }
    };

    void (async () => {
      try {
        if (req.method === "GET" && url.pathname === "/health") {
          send(200, {
            ok: true,
            isolationId: "sec9-shared-quota-v1",
            faultUnavailable,
            arrived: [...arrived],
            barrierReleased,
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/admin/reset") {
          await serial(async () => {
            buckets.clear();
            faultUnavailable = false;
            arrived.clear();
            barrierReleased = false;
            waiters.length = 0;
          });
          send(200, { ok: true });
          return;
        }

        if (req.method === "POST" && url.pathname === "/admin/fault") {
          const body = (await readBody()) as { unavailable?: boolean };
          faultUnavailable = Boolean(body.unavailable);
          send(200, { ok: true, faultUnavailable });
          return;
        }

        if (req.method === "POST" && url.pathname === "/barrier/config") {
          const body = (await readBody()) as { expected?: number };
          expectedArrivals = Math.max(1, Number(body.expected) || 2);
          arrived.clear();
          barrierReleased = false;
          waiters.length = 0;
          send(200, { ok: true, expectedArrivals });
          return;
        }

        if (req.method === "POST" && url.pathname === "/barrier/arrive") {
          const body = (await readBody()) as { id?: string };
          const id = String(body.id || "");
          if (!id) {
            send(400, { error: "id required" });
            return;
          }
          arrived.add(id);
          if (!barrierReleased) {
            await new Promise<void>((resolve) => {
              if (barrierReleased) {
                resolve();
                return;
              }
              waiters.push({ resolve });
            });
          }
          send(200, { ok: true, released: true, arrived: arrived.size });
          return;
        }

        if (req.method === "GET" && url.pathname === "/barrier/status") {
          send(200, {
            ok: true,
            arrived: arrived.size,
            expectedArrivals,
            ready: arrived.size >= expectedArrivals,
            barrierReleased,
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/barrier/release") {
          barrierReleased = true;
          for (const w of waiters.splice(0)) w.resolve();
          send(200, { ok: true, arrived: arrived.size });
          return;
        }

        if (req.method === "POST" && url.pathname === "/v1/tryConsume") {
          if (faultUnavailable) {
            send(503, { error: "shared quota unavailable" });
            return;
          }
          const body = (await readBody()) as SharedConsumeInput & { nowMs: number };
          const result = await serial(() =>
            consumeSync(buckets, {
              key: String(body.key),
              limit: Number(body.limit),
              windowMs: Number(body.windowMs),
              cost: body.cost,
              used: body.used,
              nowMs: Number(body.nowMs),
            }),
          );
          send(200, result);
          return;
        }

        if (req.method === "POST" && url.pathname === "/v1/release") {
          if (faultUnavailable) {
            send(503, { error: "shared quota unavailable" });
            return;
          }
          const body = (await readBody()) as {
            key: string;
            cost?: number;
            nowMs: number;
            windowMs: number;
          };
          await serial(() =>
            releaseSync(buckets, {
              key: String(body.key),
              cost: body.cost,
              nowMs: Number(body.nowMs),
              windowMs: Number(body.windowMs),
            }),
          );
          send(200, { ok: true });
          return;
        }

        if (req.method === "GET" && url.pathname === "/v1/peek") {
          const key = url.searchParams.get("key") || "";
          send(200, { key, count: buckets.get(key)?.count ?? 0 });
          return;
        }

        send(404, { error: "not found" });
      } catch (e) {
        send(500, { error: e instanceof Error ? e.message : "service error" });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(preferredPort, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const isDirect =
  process.argv[1]?.replace(/\\/g, "/").endsWith("sec9-shared-quota-service.mts");

if (isDirect) {
  startSec9SharedQuotaService(0)
    .then((svc) => {
      console.log(JSON.stringify({ ok: true, baseUrl: svc.baseUrl, port: svc.port }));
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
