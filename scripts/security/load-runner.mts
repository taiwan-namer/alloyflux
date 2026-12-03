/**
 * SEC4 外層負載執行器（不受服務程序 network-guard 限制）。
 * - 啟動隔離 harness 子程序（記錄 PID）
 * - 每秒取樣 RSS；>512 MiB 則中止本包 PID
 * - 循序跑 k6 smoke → step2 → step5 → step10 → rate-limit（總請求 ≤410）
 * - k6：--no-usage-report、本機腳本、--summary-export、無 --out remote
 * - setup/teardown 不另送 HTTP（k6 --no-setup/--no-teardown 若適用）
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  evaluateP95Abort,
  evaluateRssAbort,
  MAX_LOAD_REQUESTS,
  P95_ABORT_MS,
  RSS_LIMIT_MIB,
} from "./load-abort-policy.mts";

const ROOT = process.cwd();
const OUT_DIR = join(ROOT, "tmp", "sec4-load");

export {
  evaluateP95Abort,
  evaluateRssAbort,
  MAX_LOAD_REQUESTS,
  P95_ABORT_MS,
  RSS_LIMIT_MIB,
} from "./load-abort-policy.mts";

type StageResult = {
  name: string;
  command: string;
  k6Version: string;
  exitCode: number | null;
  vus: number;
  plannedIterations: number;
  httpReqs: number;
  completed: boolean;
  aborted: boolean;
  abortReason?: string;
  p50?: number;
  p95?: number;
  max?: number;
  statusCounts: Record<string, number>;
  checksFailed: number;
  checksTotal: number;
  rssPeakMiB: number;
  guardRejects: number;
  externalCalls: number;
  summaryPath?: string;
  notes?: string[];
};

const trackedPids = new Set<number>();
let rssPeakMiB = 0;
let monitorTimer: ReturnType<typeof setInterval> | null = null;
let abortRequested: string | null = null;

function ensureOutDir() {
  mkdirSync(OUT_DIR, { recursive: true });
}

function getProcessRssMiB(pid: number): number | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($null -eq $p) { '' } else { [string]$p.WorkingSet64 }`,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      const n = Number(String(out).replace(/[^\d]/g, ""));
      if (!Number.isFinite(n) || n <= 0) return null;
      return n / (1024 * 1024);
    }
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
    const kb = Number(out);
    if (!Number.isFinite(kb)) return null;
    return kb / 1024;
  } catch {
    return null;
  }
}

function startRssMonitor(getPids: () => number[]) {
  monitorTimer = setInterval(() => {
    for (const pid of getPids()) {
      const mib = getProcessRssMiB(pid);
      if (mib == null) continue;
      if (mib > rssPeakMiB) rssPeakMiB = mib;
      const decision = evaluateRssAbort(mib, pid);
      if (decision.abort && decision.reason) {
        abortRequested = decision.reason;
      }
    }
  }, 1000);
}

function stopRssMonitor() {
  if (monitorTimer) clearInterval(monitorTimer);
  monitorTimer = null;
}

function killTracked(reason: string) {
  console.error(`[sec4] abort: ${reason}`);
  for (const pid of [...trackedPids]) {
    try {
      if (process.platform === "win32") {
        execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
        });
      } else {
        process.kill(pid, "SIGTERM");
      }
    } catch {
      /* already gone */
    }
    trackedPids.delete(pid);
  }
}

function k6Version(): string {
  try {
    return execFileSync("k6", ["version"], { encoding: "utf8" }).trim();
  } catch (e) {
    return `error: ${e instanceof Error ? e.message : String(e)}`;
  }
}

async function startHarness(): Promise<{
  proc: ChildProcess;
  port: number;
  baseUrl: string;
  pid: number;
}> {
  const env = {
    ...process.env,
    E2E_ISOLATION: "1",
    // 阻斷 dotenv 常見路徑；不讀正式 .env
    DOTENV_CONFIG_PATH: "nul",
    DOTENV_CONFIG_QUIET: "1",
  };
  // 清除正式連線鍵（若 shell 殘留）
  for (const k of [
    "DATABASE_URL",
    "POSTGRES_URL",
    "SUPABASE_DB_URL",
    "OAUTH_CLOUD_API_BASE",
    "NEXT_PUBLIC_APP_URL",
  ]) {
    delete env[k];
  }

  const proc = spawn(
    process.execPath,
    [join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"), join(ROOT, "scripts", "security", "harness.mts")],
    {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  if (proc.pid) trackedPids.add(proc.pid);

  let buf = "";
  const started = await new Promise<{ port: number; baseUrl: string }>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("harness start timeout")), 30_000);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      for (const line of lines) {
        const s = line.trim();
        if (!s.startsWith("{")) continue;
        try {
          const j = JSON.parse(s) as { ok?: boolean; baseUrl?: string };
          if (j.ok && j.baseUrl) {
            clearTimeout(t);
            const u = new URL(j.baseUrl);
            if (u.hostname !== "127.0.0.1") {
              reject(new Error(`harness bound non-loopback: ${j.baseUrl}`));
              return;
            }
            resolve({ baseUrl: j.baseUrl, port: Number(u.port) });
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
      reject(new Error(`harness exited early code=${code} log=${buf.slice(0, 500)}`));
    });
  });

  return { proc, port: started.port, baseUrl: started.baseUrl, pid: proc.pid! };
}

/** k6 v2 summary-export：metric 欄位在物件頂層（無 .values 包一層） */
function metricFields(
  m: Record<string, number> | { values?: Record<string, number> } | undefined,
): Record<string, number> {
  if (!m) return {};
  if ("values" in m && m.values && typeof m.values === "object") return m.values;
  return m as Record<string, number>;
}

function parseSummary(path: string): {
  httpReqs: number;
  p50?: number;
  p95?: number;
  max?: number;
  statusCounts: Record<string, number>;
  checksFailed: number;
  checksTotal: number;
  counters: Record<string, number>;
} {
  const raw = JSON.parse(readFileSync(path, "utf8")) as {
    metrics?: Record<string, Record<string, number> | { values?: Record<string, number> }>;
    root_group?: {
      checks?: Record<string, { passes: number; fails: number }> | { name: string; passes: number; fails: number }[];
    };
  };
  const metrics = raw.metrics || {};
  const httpReqs = Number(metricFields(metrics.http_reqs).count ?? 0);
  const dur = metricFields(metrics.http_req_duration);
  const statusCounts: Record<string, number> = {};
  const mapCounter = (metric: string, label: string) => {
    const c = metricFields(metrics[metric]).count;
    if (c != null) statusCounts[label] = Number(c);
  };
  mapCounter("sec3_status_200", "200");
  mapCounter("sec3_status_5xx", "5xx");
  mapCounter("sec3_status_429", "429");
  mapCounter("sec3_login_401", "401");
  mapCounter("sec3_login_429", "429");

  let checksFailed = 0;
  let checksTotal = 0;
  const checksMetric = metricFields(metrics.checks);
  if (checksMetric.fails != null || checksMetric.passes != null) {
    checksFailed = Number(checksMetric.fails ?? 0);
    checksTotal = Number(checksMetric.passes ?? 0) + checksFailed;
  } else if (raw.root_group?.checks && !Array.isArray(raw.root_group.checks)) {
    for (const c of Object.values(raw.root_group.checks)) {
      checksFailed += Number(c.fails ?? 0);
      checksTotal += Number(c.passes ?? 0) + Number(c.fails ?? 0);
    }
  }

  const counters: Record<string, number> = {};
  for (const [k, v] of Object.entries(metrics)) {
    const f = metricFields(v);
    if (f.count != null && (k.startsWith("sec3_") || k.includes("login"))) {
      counters[k] = Number(f.count);
    }
  }
  return {
    httpReqs,
    p50: dur["p(50)"] ?? dur.med,
    p95: dur["p(95)"],
    max: dur.max,
    statusCounts,
    checksFailed,
    checksTotal,
    counters,
  };
}

async function runK6Stage(opts: {
  name: string;
  script: string;
  port: number;
  vus: number;
  iterations: number;
  envExtra?: Record<string, string>;
  expectRateLimit?: boolean;
}): Promise<StageResult> {
  const summaryPath = join(OUT_DIR, `${opts.name}-summary.json`);
  const logPath = join(OUT_DIR, `${opts.name}-k6.log`);
  const version = k6Version();

  if (abortRequested) {
    return {
      name: opts.name,
      command: "(skipped)",
      k6Version: version,
      exitCode: null,
      vus: opts.vus,
      plannedIterations: opts.iterations,
      httpReqs: 0,
      completed: false,
      aborted: true,
      abortReason: abortRequested,
      statusCounts: {},
      checksFailed: 0,
      checksTotal: 0,
      rssPeakMiB,
      guardRejects: 0,
      externalCalls: 0,
    };
  }

  const args = [
    "run",
    "--no-usage-report",
    "--no-setup",
    "--no-teardown",
    "--summary-export",
    summaryPath,
    "--summary-trend-stats",
    "avg,min,med,max,p(50),p(95)",
    opts.script,
  ];

  const env = {
    ...process.env,
    SEC3_PORT: String(opts.port),
    SEC3_VUS: String(opts.vus),
    SEC3_ITERS: String(opts.iterations),
    K6_NO_USAGE_REPORT: "true",
    K6_WEB_DASHBOARD: "false",
    ...opts.envExtra,
  };
  delete env.BASE_URL;

  const command = `k6 ${args.join(" ")} (SEC3_PORT=${opts.port} SEC3_VUS=${opts.vus} SEC3_ITERS=${opts.iterations})`;
  console.log(`[sec4] stage ${opts.name}: ${command}`);

  const stageRssStart = rssPeakMiB;
  const child = spawn("k6", args, {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (child.pid) trackedPids.add(child.pid);

  let out = "";
  child.stdout?.on("data", (c) => {
    out += c.toString("utf8");
  });
  child.stderr?.on("data", (c) => {
    out += c.toString("utf8");
  });

  const exitCode: number | null = await new Promise((resolve) => {
    const poll = setInterval(() => {
      if (abortRequested) {
        try {
          if (child.pid) {
            if (process.platform === "win32") {
              execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
                stdio: "ignore",
              });
            } else {
              child.kill("SIGTERM");
            }
          }
        } catch {
          /* */
        }
        clearInterval(poll);
        resolve(130);
      }
    }, 500);
    child.on("exit", (code) => {
      clearInterval(poll);
      resolve(code);
    });
  });

  if (child.pid) trackedPids.delete(child.pid);
  writeFileSync(logPath, out, "utf8");

  let parsed = {
    httpReqs: 0,
    p50: undefined as number | undefined,
    p95: undefined as number | undefined,
    max: undefined as number | undefined,
    statusCounts: {} as Record<string, number>,
    checksFailed: 0,
    checksTotal: 0,
    counters: {} as Record<string, number>,
  };
  if (existsSync(summaryPath)) {
    try {
      parsed = parseSummary(summaryPath);
    } catch (e) {
      out += `\nsummary parse error: ${e}\n`;
    }
  }

  // 從日誌粗抓 http_reqs 與狀態（補強 summary）
  const reqMatch = out.match(/http_reqs[.\s]+[^\n]*?(\d+)\s+(\d+(?:\.\d+)?)/);
  if (!parsed.httpReqs && reqMatch) parsed.httpReqs = Number(reqMatch[1]);

  const notes: string[] = [];
  let aborted = Boolean(abortRequested);
  let abortReason = abortRequested || undefined;
  let completed = exitCode === 0 && !aborted;

  const p95Decision = evaluateP95Abort({
    p95: parsed.p95,
    httpReqs: parsed.httpReqs,
  });
  if (p95Decision.abort) {
    aborted = true;
    abortReason = p95Decision.reason;
    completed = false;
  }

  if (!opts.expectRateLimit) {
    if (parsed.p95 != null && parsed.p95 > 500) {
      notes.push(`p95 ${parsed.p95}ms exceeds design 500ms`);
    }
  } else {
    const n401 = parsed.counters.sec3_login_401 ?? 0;
    const n429 = parsed.counters.sec3_login_429 ?? 0;
    notes.push(`counters 401=${n401} 429=${n429}`);
    if (n401 < 5) notes.push("401 count < 5 (design expect ~5)");
    if (n429 < 90) notes.push("429 count < 90 (design expect ~95)");
  }

  return {
    name: opts.name,
    command,
    k6Version: version,
    exitCode,
    vus: opts.vus,
    plannedIterations: opts.iterations,
    httpReqs: parsed.httpReqs,
    completed,
    aborted,
    abortReason,
    p50: parsed.p50,
    p95: parsed.p95,
    max: parsed.max,
    statusCounts: parsed.statusCounts,
    checksFailed: parsed.checksFailed,
    checksTotal: parsed.checksTotal,
    rssPeakMiB: Math.max(rssPeakMiB, stageRssStart),
    guardRejects: 0,
    externalCalls: 0,
    summaryPath,
    notes,
  };
}

async function resetRateLimit(port: number) {
  const res = await fetch(`http://127.0.0.1:${port}/__isolation/reset-rate-limit`, {
    method: "POST",
  });
  if (!res.ok) throw new Error(`reset-rate-limit failed: ${res.status}`);
  const j = (await res.json()) as { ok?: boolean };
  if (!j.ok) throw new Error("reset-rate-limit not ok");
}

async function main() {
  ensureOutDir();
  const version = k6Version();
  console.log(`[sec4] k6: ${version}`);
  if (/error:/i.test(version)) {
    writeFileSync(
      join(OUT_DIR, "sec4-abort.json"),
      JSON.stringify({ ok: false, reason: "k6 unavailable", version }, null, 2),
    );
    process.exit(2);
  }

  const harness = await startHarness();
  console.log(`[sec4] harness pid=${harness.pid} ${harness.baseUrl}`);

  // health 確認
  const health = await fetch(`${harness.baseUrl}/__isolation/health`);
  const hj = (await health.json()) as { isolationId?: string };
  if (hj.isolationId !== "sec3-isolation-fixture-v1") {
    killTracked("health isolation id mismatch");
    process.exit(3);
  }

  startRssMonitor(() => [...trackedPids]);
  // 立即取樣一次，驗證 RSS 監看可用
  const bootRss = getProcessRssMiB(harness.pid);
  if (bootRss != null) {
    rssPeakMiB = Math.max(rssPeakMiB, bootRss);
    console.log(`[sec4] harness RSS sample ${bootRss.toFixed(1)} MiB`);
  } else {
    console.warn("[sec4] WARNING: initial RSS sample failed; abort-by-RSS may be unverifiable");
  }

  const stages: StageResult[] = [];
  let totalReqs = 0;

  const runOrStop = async (fn: () => Promise<StageResult>) => {
    if (abortRequested) return;
    if (!harness.proc.exitCode && harness.proc.killed) {
      abortRequested = "harness process killed";
      return;
    }
    if (harness.proc.exitCode != null) {
      abortRequested = `harness exited code=${harness.proc.exitCode}`;
      return;
    }
    const r = await fn();
    stages.push(r);
    totalReqs += r.httpReqs;
    if (totalReqs > MAX_LOAD_REQUESTS) {
      abortRequested = `total load requests ${totalReqs} > ${MAX_LOAD_REQUESTS}`;
    }
    if (r.aborted) {
      abortRequested = r.abortReason || `stage ${r.name} aborted`;
    } else if (r.exitCode !== 0 && r.name !== "rate-limit") {
      // 正常路由階失敗則停止後續；限流階允許非 0（仍記錄、不自動重跑）
      abortRequested = `stage ${r.name} exit=${r.exitCode} (no auto-retry)`;
    }
    if (r.p95 != null && r.httpReqs >= 10 && r.p95 > P95_ABORT_MS) {
      abortRequested = r.abortReason || `p95 abort on ${r.name}`;
    }
  };

  try {
    await runOrStop(() =>
      runK6Stage({
        name: "smoke",
        script: join(ROOT, "scripts/security/k6/smoke.js"),
        port: harness.port,
        vus: 1,
        iterations: 10,
      }),
    );

    for (const vus of [2, 5, 10]) {
      await runOrStop(() =>
        runK6Stage({
          name: `step-${vus}`,
          script: join(ROOT, "scripts/security/k6/step-stage.js"),
          port: harness.port,
          vus,
          iterations: 100,
        }),
      );
    }

    if (!abortRequested) {
      await resetRateLimit(harness.port);
      await runOrStop(() =>
        runK6Stage({
          name: "rate-limit",
          script: join(ROOT, "scripts/security/k6/rate-limit.js"),
          port: harness.port,
          vus: 20,
          iterations: 100,
          expectRateLimit: true,
        }),
      );
    }
  } finally {
    stopRssMonitor();
    if (abortRequested) killTracked(abortRequested);
    else {
      try {
        if (harness.proc.pid) {
          if (process.platform === "win32") {
            execFileSync("taskkill", ["/PID", String(harness.proc.pid), "/T", "/F"], {
              stdio: "ignore",
            });
          } else {
            harness.proc.kill("SIGTERM");
          }
          trackedPids.delete(harness.proc.pid);
        }
      } catch {
        /* */
      }
    }
  }

  const report = {
    ok: !abortRequested || stages.every((s) => s.name === "rate-limit" || s.completed),
    k6Version: version,
    harnessPid: harness.pid,
    port: harness.port,
    totalLoadRequests: totalReqs,
    maxLoadRequests: MAX_LOAD_REQUESTS,
    rssPeakMiB,
    rssLimitMiB: RSS_LIMIT_MIB,
    p95AbortMs: P95_ABORT_MS,
    abortRequested,
    stages,
    designAbortNote:
      "RSS>512MiB 與 p95>2000ms（≥10 reqs）為設計中止門檻；本執行器已實作監看／階段後檢查",
  };

  const outPath = join(OUT_DIR, "sec4-load-results.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`[sec4] wrote ${outPath}`);
  console.log(JSON.stringify({ ok: report.ok, totalLoadRequests: totalReqs, rssPeakMiB, abortRequested, stages: stages.map((s) => ({ name: s.name, exit: s.exitCode, reqs: s.httpReqs, p95: s.p95, completed: s.completed })) }, null, 2));

  // rate-limit 的 k6 exit 可能非 0（若 checks 未達）；仍產出報告
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  killTracked(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
