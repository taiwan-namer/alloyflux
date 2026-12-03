/**
 * wp-sec9-two-process-quota｜兩 OS 程序經產品接點共用 loopback 共享額度服務。
 * - 原子後端＝sec9-shared-quota-service（非各程序本地計數）
 * - 產品入口＝handleChatPost＋SharedRateLimitBackend 測試 adapter
 */
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { startSec9SharedQuotaService } from "../scripts/security/sec9-shared-quota-service.mts";

const ROOT = process.cwd();
const OUT_DIR = join(ROOT, "tmp", "sec9-two-process-quota");
const WORKER = join(ROOT, "scripts", "security", "sec9-two-process-worker.mts");
const TSX = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");

type WorkerInfo = {
  id: string;
  proc: ChildProcess;
  pid: number;
  controlUrl: string;
  port: number;
};

type WorkerExecResult = {
  ok: true;
  caseId: string;
  pid: number;
  workerId: string;
  statuses: number[];
  codes: string[];
  upstream: number;
  admit: number;
  reject: number;
  outboundNonLoopback: number;
};

type CaseRow = {
  id: string;
  pids: number[];
  identity: string;
  windowMs: number;
  admit: number;
  reject: number;
  statuses: number[];
  codes: string[];
  upstream: number;
  outboundNonLoopback: number;
  expected: Record<string, unknown>;
  actual: Record<string, unknown>;
};

const caseLog: CaseRow[] = [];
const trackedPids = new Set<number>();
const trackedPorts = new Set<number>();

function pidAlive(pid: number): boolean {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { '1' } else { '0' }`,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      return String(out).trim() === "1";
    }
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function portListening(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
    socket.setTimeout(400, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function killPid(pid: number): void {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    /* */
  }
}

async function waitJsonReady(
  proc: ChildProcess,
  timeoutMs: number,
): Promise<{ pid: number; controlUrl: string; controlPort: number; workerId: string }> {
  return await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("worker ready timeout")), timeoutMs);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (const line of buf.split(/\r?\n/)) {
        const s = line.trim();
        if (!s.startsWith("{")) continue;
        try {
          const j = JSON.parse(s) as {
            ok?: boolean;
            ready?: boolean;
            pid?: number;
            controlUrl?: string;
            controlPort?: number;
            workerId?: string;
          };
          if (j.ok && j.ready && j.controlUrl && j.pid && j.controlPort) {
            clearTimeout(t);
            proc.stdout?.off("data", onData);
            resolve({
              pid: j.pid,
              controlUrl: j.controlUrl,
              controlPort: j.controlPort,
              workerId: j.workerId || "worker",
            });
            return;
          }
        } catch {
          /* continue */
        }
      }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", (c) => {
      buf += c.toString("utf8");
    });
    proc.on("exit", (code) => {
      clearTimeout(t);
      reject(new Error(`worker exited early code=${code} log=${buf.slice(0, 500)}`));
    });
  });
}

async function fetchJson<T>(
  url: string,
  init?: RequestInit,
  timeoutMs = 60_000,
): Promise<T> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    const body = (await res.json()) as T & { error?: string };
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${url} ${body.error || ""}`);
    }
    return body;
  } finally {
    clearTimeout(t);
  }
}

async function waitBarrierReady(serviceUrl: string, expected: number, timeoutMs: number) {
  const start = Date.now();
  for (;;) {
    const st = await fetchJson<{ ready: boolean; arrived: number }>(
      `${serviceUrl}/barrier/status`,
    );
    if (st.ready && st.arrived >= expected) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`barrier ready timeout arrived=${st.arrived} expected=${expected}`);
    }
    await sleep(20);
  }
}

describe("sec9 two-process shared quota", { concurrency: false }, () => {
  let service: Awaited<ReturnType<typeof startSec9SharedQuotaService>>;
  let workers: WorkerInfo[] = [];

  before(async () => {
    mkdirSync(OUT_DIR, { recursive: true });
    process.env.E2E_ISOLATION = "1";
    service = await startSec9SharedQuotaService(0);
    trackedPorts.add(service.port);

    const health = await fetchJson<{ ok: boolean; isolationId: string }>(
      `${service.baseUrl}/health`,
    );
    assert.equal(health.ok, true);
    assert.equal(health.isolationId, "sec9-shared-quota-v1");

    for (const id of ["A", "B"]) {
      const proc = spawn(
        process.execPath,
        [TSX, WORKER],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            SEC9_WORKER_ID: id,
            SEC9_SHARED_QUOTA_URL: service.baseUrl,
            E2E_ISOLATION: "1",
            FREE_DAILY_MESSAGES: "2",
            APP_SECRET: "sec9-two-process-quota-test-secret-not-prod-32b",
            DOTENV_CONFIG_PATH: "nul",
            DOTENV_CONFIG_QUIET: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      if (!proc.pid) throw new Error(`failed to spawn worker ${id}`);
      trackedPids.add(proc.pid);
      const ready = await waitJsonReady(proc, 60_000);
      trackedPids.add(ready.pid);
      trackedPorts.add(ready.controlPort);
      const ping = await fetchJson<{ ok: boolean; pid: number }>(`${ready.controlUrl}/ready`);
      assert.equal(ping.ok, true);
      assert.equal(ping.pid, ready.pid);
      workers.push({
        id,
        proc,
        pid: ready.pid,
        controlUrl: ready.controlUrl,
        port: ready.controlPort,
      });
    }
    assert.notEqual(workers[0]!.pid, workers[1]!.pid, "必須兩個不同 PID");
  });

  after(async () => {
    for (const w of workers) {
      try {
        w.proc.kill();
      } catch {
        /* */
      }
      killPid(w.pid);
    }
    for (const pid of [...trackedPids]) killPid(pid);
    try {
      await service?.close();
    } catch {
      /* */
    }
    await sleep(400);
    const residualPids = [...trackedPids].filter((p) => pidAlive(p));
    const residualPorts: number[] = [];
    for (const p of trackedPorts) {
      if (await portListening(p)) residualPorts.push(p);
    }
    writeFileSync(
      join(OUT_DIR, "cleanup.json"),
      JSON.stringify({ residualPids, residualPorts, caseLog }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(ROOT, "opt_reports", "sec9_two_process_quota_raw.json"),
      JSON.stringify({ residualPids, residualPorts, caseLog, workerPids: workers.map((w) => w.pid) }, null, 2),
      "utf8",
    );
    assert.deepEqual(residualPids, [], `residual PIDs ${JSON.stringify(residualPids)}`);
    assert.deepEqual(residualPorts, [], `residual ports ${JSON.stringify(residualPorts)}`);
    console.log("\n[sec9_two_process_quota] case log");
    for (const row of caseLog) console.log(JSON.stringify(row));
  });

  async function resetAll() {
    await fetchJson(`${service.baseUrl}/admin/reset`, { method: "POST", body: "{}" });
    for (const w of workers) {
      await fetchJson(`${w.controlUrl}/admin/reset-ledger`, { method: "POST", body: "{}" });
    }
  }

  async function setNowAll(nowMs: number) {
    for (const w of workers) {
      await fetchJson(`${w.controlUrl}/admin/set-now`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nowMs }),
      });
    }
  }

  async function parallelExec(opts: {
    caseId: string;
    guestId: string;
    sourceId: string;
    counts: [number, number];
    nowMs: number;
    windowMs: number;
    useBarrier: boolean;
  }): Promise<{ a: WorkerExecResult; b: WorkerExecResult }> {
    await fetchJson(`${service.baseUrl}/barrier/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expected: 2 }),
    });

    const barrierIds = [`${opts.caseId}-A`, `${opts.caseId}-B`] as const;
    const bodies = [
      {
        action: "exec" as const,
        caseId: opts.caseId,
        guestId: opts.guestId,
        sourceId: opts.sourceId,
        requestCount: opts.counts[0],
        nowMs: opts.nowMs,
        windowMs: opts.windowMs,
        barrierId: barrierIds[0],
        useBarrier: opts.useBarrier,
        contentPrefix: `${opts.caseId}_A`,
      },
      {
        action: "exec" as const,
        caseId: opts.caseId,
        guestId: opts.guestId,
        sourceId: opts.sourceId,
        requestCount: opts.counts[1],
        nowMs: opts.nowMs,
        windowMs: opts.windowMs,
        barrierId: barrierIds[1],
        useBarrier: opts.useBarrier,
        contentPrefix: `${opts.caseId}_B`,
      },
    ];

    const pending = [
      fetchJson<WorkerExecResult>(`${workers[0]!.controlUrl}/exec`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bodies[0]),
      }, 120_000),
      fetchJson<WorkerExecResult>(`${workers[1]!.controlUrl}/exec`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bodies[1]),
      }, 120_000),
    ];

    if (opts.useBarrier) {
      await waitBarrierReady(service.baseUrl, 2, 30_000);
      await fetchJson(`${service.baseUrl}/barrier/release`, { method: "POST", body: "{}" });
    }

    const [a, b] = await Promise.all(pending);
    return { a, b };
  }

  it(
    "fixed cases: parallel5, identity isolation, window restore, fault fail-closed",
    { timeout: 180_000 },
    async () => {
      assert.equal(workers.length, 2);
      const pidA = workers[0]!.pid;
      const pidB = workers[1]!.pid;
      assert.notEqual(pidA, pidB);

      // --- 1 同身分額度2；兩程序合計並行5；成功2拒絕3；拒方上游0 ---
      {
        await resetAll();
        const nowMs = 1_700_000_100_000;
        const windowMs = 60_000;
        await setNowAll(nowMs);
        const { a, b } = await parallelExec({
          caseId: "1_parallel5_same_identity",
          guestId: "guest_sec9_same",
          sourceId: "sec9-same",
          counts: [3, 2],
          nowMs,
          windowMs,
          useBarrier: true,
        });
        const admit = a.admit + b.admit;
        const reject = a.reject + b.reject;
        const upstream = a.upstream + b.upstream;
        const outbound = a.outboundNonLoopback + b.outboundNonLoopback;
        const statuses = [...a.statuses, ...b.statuses];
        const codes = [...a.codes, ...b.codes];
        assert.equal(admit, 2);
        assert.equal(reject, 3);
        assert.equal(upstream, 2, "拒方不得呼叫上游");
        assert.equal(outbound, 0);
        for (let i = 0; i < statuses.length; i++) {
          if (statuses[i] !== 200) {
            assert.equal(statuses[i], 402);
            assert.equal(codes[i], "FREE_QUOTA_EXHAUSTED");
          }
        }
        caseLog.push({
          id: "1_parallel5_same_identity",
          pids: [a.pid, b.pid],
          identity: "guest_sec9_same/source:trusted:sec9-same",
          windowMs,
          admit,
          reject,
          statuses,
          codes,
          upstream,
          outboundNonLoopback: outbound,
          expected: { admit: 2, reject: 3, upstream: 2, code: "FREE_QUOTA_EXHAUSTED" },
          actual: { admit, reject, upstream, codes },
        });
        assert.notEqual(a.pid, b.pid);
      }

      // --- 2 另一身分獨立額度成功 ---
      {
        await resetAll();
        const nowMs = 1_700_000_200_000;
        const windowMs = 60_000;
        await setNowAll(nowMs);
        const { a, b } = await parallelExec({
          caseId: "2_other_identity_ok",
          guestId: "guest_sec9_other",
          sourceId: "sec9-other",
          counts: [1, 1],
          nowMs,
          windowMs,
          useBarrier: true,
        });
        const admit = a.admit + b.admit;
        const reject = a.reject + b.reject;
        const upstream = a.upstream + b.upstream;
        const outbound = a.outboundNonLoopback + b.outboundNonLoopback;
        assert.equal(admit, 2);
        assert.equal(reject, 0);
        assert.equal(upstream, 2);
        assert.equal(outbound, 0);
        caseLog.push({
          id: "2_other_identity_ok",
          pids: [a.pid, b.pid],
          identity: "guest_sec9_other/source:trusted:sec9-other",
          windowMs,
          admit,
          reject,
          statuses: [...a.statuses, ...b.statuses],
          codes: [...a.codes, ...b.codes],
          upstream,
          outboundNonLoopback: outbound,
          expected: { admit: 2, reject: 0, upstream: 2 },
          actual: { admit, reject, upstream },
        });
      }

      // --- 3 視窗邊界後原身分恢復 ---
      {
        await resetAll();
        const windowMs = 1_000;
        let nowMs = 1_700_000_300_000;
        await setNowAll(nowMs);
        // 先填滿額度 2
        const fill = await parallelExec({
          caseId: "3_fill_window",
          guestId: "guest_sec9_window",
          sourceId: "sec9-window",
          counts: [1, 1],
          nowMs,
          windowMs,
          useBarrier: true,
        });
        assert.equal(fill.a.admit + fill.b.admit, 2);
        // 超額拒絕
        const blocked = await parallelExec({
          caseId: "3_blocked",
          guestId: "guest_sec9_window",
          sourceId: "sec9-window",
          counts: [1, 0],
          nowMs,
          windowMs,
          useBarrier: false,
        });
        assert.equal(blocked.a.admit, 0);
        assert.equal(blocked.a.reject, 1);
        assert.equal(blocked.a.statuses[0], 402);
        assert.equal(blocked.a.codes[0], "FREE_QUOTA_EXHAUSTED");
        assert.equal(blocked.a.upstream, 0);

        // 帳本日切＋時鐘逾窗
        for (const w of workers) {
          await fetchJson(`${w.controlUrl}/admin/reset-ledger`, { method: "POST", body: "{}" });
        }
        nowMs += windowMs + 1;
        await setNowAll(nowMs);
        const restored = await parallelExec({
          caseId: "3_restored",
          guestId: "guest_sec9_window",
          sourceId: "sec9-window",
          counts: [1, 0],
          nowMs,
          windowMs,
          useBarrier: false,
        });
        assert.equal(restored.a.statuses[0], 200);
        assert.equal(restored.a.admit, 1);
        assert.equal(restored.a.upstream, 1);
        assert.equal(restored.a.outboundNonLoopback, 0);
        caseLog.push({
          id: "3_window_expire_restore",
          pids: [pidA, pidB],
          identity: "guest_sec9_window/source:trusted:sec9-window",
          windowMs,
          admit: 2 + 0 + 1,
          reject: 1,
          statuses: [200, 200, 402, 200],
          codes: ["OK", "OK", "FREE_QUOTA_EXHAUSTED", "OK"],
          upstream: 2 + 0 + 1,
          outboundNonLoopback: 0,
          expected: { fill: 2, blocked: 402, restored: 200, upstreamTotal: 3 },
          actual: {
            fillAdmit: fill.a.admit + fill.b.admit,
            blocked: blocked.a.codes[0],
            restored: restored.a.statuses[0],
            upstream: 2 + blocked.a.upstream + restored.a.upstream,
          },
        });
      }

      // --- 4 共享服務故障 → 兩程序 fail-closed；上游 0；不回退本地額度 ---
      {
        await resetAll();
        const nowMs = 1_700_000_400_000;
        const windowMs = 60_000;
        await setNowAll(nowMs);
        await fetchJson(`${service.baseUrl}/admin/fault`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ unavailable: true }),
        });
        const { a, b } = await parallelExec({
          caseId: "4_fault_fail_closed",
          guestId: "guest_sec9_fault",
          sourceId: "sec9-fault",
          counts: [1, 1],
          nowMs,
          windowMs,
          useBarrier: true,
        });
        assert.equal(a.admit + b.admit, 0);
        assert.equal(a.reject + b.reject, 2);
        assert.equal(a.upstream + b.upstream, 0);
        assert.equal(a.outboundNonLoopback + b.outboundNonLoopback, 0);
        for (const r of [a, b]) {
          assert.equal(r.statuses[0], 503);
          assert.equal(r.codes[0], "SHARED_RATE_LIMIT_UNAVAILABLE");
        }
        caseLog.push({
          id: "4_fault_fail_closed",
          pids: [a.pid, b.pid],
          identity: "guest_sec9_fault/source:trusted:sec9-fault",
          windowMs,
          admit: 0,
          reject: 2,
          statuses: [...a.statuses, ...b.statuses],
          codes: [...a.codes, ...b.codes],
          upstream: 0,
          outboundNonLoopback: 0,
          expected: { status: 503, code: "SHARED_RATE_LIMIT_UNAVAILABLE", upstream: 0 },
          actual: { statuses: [...a.statuses, ...b.statuses], codes: [...a.codes, ...b.codes] },
        });
        await fetchJson(`${service.baseUrl}/admin/fault`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ unavailable: false }),
        });
      }
    },
  );
});
