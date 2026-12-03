/**
 * wp-sec8-abort-guards／wp-sec9-load-abort｜三案中止門檻驗證（經既有判定接點，不擴大全階 410 壓測）。
 * 模式：control｜trigger-p95｜trigger-rss
 * 用法：E2E_ISOLATION=1 SEC8_ABORT_GUARDS_MODE=control node_modules\.bin\tsx scripts/security/abort-guards-runner.mts
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ABORT_P95_ITERATIONS,
  ABORT_P95_STUB_DELAY_MS,
  evaluateP95Abort,
  evaluateRssAbort,
  MAX_LOAD_REQUESTS,
  P95_ABORT_MS,
  RSS_LIMIT_MIB,
  parseAbortGuardsMode,
  type AbortGuardsMode,
} from "./load-abort-policy.mts";

const ROOT = process.cwd();
const DEFAULT_OUT_DIR = join(ROOT, "tmp", "sec8-abort-guards");

export type RssSampler = (pid: number) => number | null;

export type StageExitRecord = {
  name: string;
  started: boolean;
  exitCode: number | null;
  /** 預期中止路徑下 k6／子程序非零 exit；與 runner 斷言 ok 分列 */
  expectedNonZeroExit: boolean;
  aborted: boolean;
  abortReason?: string;
  httpReqs: number;
  p95?: number;
};

export type AbortGuardsCaseResult = {
  runId: string;
  mode: AbortGuardsMode;
  fixedInput: Record<string, unknown>;
  thresholds: {
    rssLimitMiB: number;
    p95AbortMs: number;
    maxLoadRequests: number;
    abortP95Iterations: number;
    abortP95StubDelayMs: number;
    vus: number;
    source: string;
  };
  measured: {
    p95?: number;
    httpReqs?: number;
    rssMiB?: number;
  };
  abortRequested: string | null;
  abortReasonHit: string | null;
  stagesPlanned: string[];
  stagesStarted: string[];
  subsequentStagesStarted: number;
  stageExits: StageExitRecord[];
  listenPort: number | null;
  packagePidsStarted: number[];
  residualTrackedPids: number[];
  residualListenPorts: number[];
  outboundCount: number | null;
  guardAttemptCount: number | null;
  ok: boolean;
  notes: string[];
  /** @deprecated 相容 sec8；改用 packagePidsStarted */
  trackedPids: number[];
};

const trackedPids = new Set<number>();
/** 本案曾啟動之子程序 PID（含已退出的 k6） */
const caseStartedPids = new Set<number>();
let abortRequested: string | null = null;
let rssPeakMiB = 0;
let monitorTimer: ReturnType<typeof setInterval> | null = null;
let rssSamplerImpl: RssSampler = defaultRssSampler;

function defaultRssSampler(pid: number): number | null {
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
      const mib = rssSamplerImpl(pid);
      if (mib == null) continue;
      if (mib > rssPeakMiB) rssPeakMiB = mib;
      const decision = evaluateRssAbort(mib, pid);
      if (decision.abort && decision.reason) {
        abortRequested = decision.reason;
      }
    }
  }, 200);
}

function stopRssMonitor() {
  if (monitorTimer) clearInterval(monitorTimer);
  monitorTimer = null;
}

/** 僅 taskkill／kill 本包記錄的 PID（禁止依程序名批次） */
export function killTrackedPidsOnly(reason: string): number[] {
  const killed: number[] = [];
  console.error(`[sec8-abort] cleanup: ${reason}`);
  for (const pid of [...trackedPids]) {
    try {
      if (process.platform === "win32") {
        execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
        });
      } else {
        process.kill(pid, "SIGTERM");
      }
      killed.push(pid);
    } catch {
      /* already gone */
    }
    trackedPids.delete(pid);
  }
  return killed;
}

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

/** 僅檢查本機 loopback 埠是否仍可連；不掃描他機／不殺他程序 */
export async function isLoopbackPortListening(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
    socket.setTimeout(500, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function startHarness(): Promise<{
  proc: ChildProcess;
  port: number;
  baseUrl: string;
  pid: number;
}> {
  const env = { ...process.env, E2E_ISOLATION: "1", DOTENV_CONFIG_PATH: "nul", DOTENV_CONFIG_QUIET: "1" };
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
    { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  if (proc.pid) {
    trackedPids.add(proc.pid);
    caseStartedPids.add(proc.pid);
  }

  let buf = "";
  const started = await new Promise<{ port: number; baseUrl: string }>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("harness start timeout")), 30_000);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (const line of buf.split(/\r?\n/)) {
        const s = line.trim();
        if (!s.startsWith("{")) continue;
        try {
          const j = JSON.parse(s) as { ok?: boolean; baseUrl?: string };
          if (j.ok && j.baseUrl) {
            clearTimeout(t);
            const u = new URL(j.baseUrl);
            if (u.hostname !== "127.0.0.1") {
              reject(new Error(`non-loopback: ${j.baseUrl}`));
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
      reject(new Error(`harness exited early code=${code} log=${buf.slice(0, 400)}`));
    });
  });
  return { proc, port: started.port, baseUrl: started.baseUrl, pid: proc.pid! };
}

function metricFields(
  m: Record<string, number> | { values?: Record<string, number> } | undefined,
): Record<string, number> {
  if (!m) return {};
  if ("values" in m && m.values && typeof m.values === "object") return m.values;
  return m as Record<string, number>;
}

function parseSummary(path: string): { httpReqs: number; p95?: number; p50?: number } {
  const raw = JSON.parse(readFileSync(path, "utf8")) as {
    metrics?: Record<string, Record<string, number> | { values?: Record<string, number> }>;
  };
  const metrics = raw.metrics || {};
  const httpReqs = Number(metricFields(metrics.http_reqs).count ?? 0);
  const dur = metricFields(metrics.http_req_duration);
  return {
    httpReqs,
    p95: dur["p(95)"],
    p50: dur["p(50)"] ?? dur.med,
  };
}

async function runK6Stage(opts: {
  name: string;
  script: string;
  port: number;
  iterations: number;
  envExtra?: Record<string, string>;
  summaryDir?: string;
}): Promise<{
  name: string;
  started: boolean;
  aborted: boolean;
  abortReason?: string;
  exitCode: number | null;
  httpReqs: number;
  p95?: number;
}> {
  if (abortRequested) {
    return {
      name: opts.name,
      started: false,
      aborted: true,
      abortReason: abortRequested,
      exitCode: null,
      httpReqs: 0,
    };
  }

  const summaryDir = opts.summaryDir ?? DEFAULT_OUT_DIR;
  mkdirSync(summaryDir, { recursive: true });
  const summaryPath = join(summaryDir, `${opts.name}-summary.json`);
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
    SEC3_VUS: "1",
    SEC3_ITERS: String(opts.iterations),
    K6_NO_USAGE_REPORT: "true",
    K6_WEB_DASHBOARD: "false",
    ...opts.envExtra,
  };
  delete env.BASE_URL;

  console.log(`[sec8-abort] stage ${opts.name}`);
  const child = spawn("k6", args, {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (child.pid) {
    trackedPids.add(child.pid);
    caseStartedPids.add(child.pid);
  }

  const exitCode: number | null = await new Promise((resolve) => {
    const poll = setInterval(() => {
      if (abortRequested) {
        try {
          if (child.pid) {
            if (process.platform === "win32") {
              execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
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

  let httpReqs = 0;
  let p95: number | undefined;
  if (existsSync(summaryPath)) {
    try {
      const parsed = parseSummary(summaryPath);
      httpReqs = parsed.httpReqs;
      p95 = parsed.p95;
    } catch {
      /* */
    }
  }

  let aborted = Boolean(abortRequested);
  let abortReason = abortRequested || undefined;
  const p95Decision = evaluateP95Abort({ p95, httpReqs });
  if (p95Decision.abort) {
    aborted = true;
    abortReason = p95Decision.reason;
    abortRequested = p95Decision.reason || abortRequested;
  }

  return {
    name: opts.name,
    started: true,
    aborted,
    abortReason,
    exitCode,
    httpReqs,
    p95,
  };
}

export type RunAbortGuardsOptions = {
  mode: AbortGuardsMode;
  /** 獨立 run ID（SEC9 每案一號） */
  runId?: string;
  /** 輸出目錄（預設 tmp/sec8-abort-guards） */
  outDir?: string;
  /** 測試注入：模擬 RSS 讀值（僅 trigger-rss） */
  rssSampler?: RssSampler;
  /** 模擬 RSS 固定 MiB */
  mockRssMiB?: number;
};

/**
 * 執行單一 abort-guards 案。清理僅限本函式 trackedPids。
 */
export async function runAbortGuardsCase(
  opts: RunAbortGuardsOptions,
): Promise<AbortGuardsCaseResult> {
  const outDir = opts.outDir ?? DEFAULT_OUT_DIR;
  const runId =
    opts.runId ??
    `abort-${opts.mode}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  mkdirSync(outDir, { recursive: true });
  trackedPids.clear();
  caseStartedPids.clear();
  abortRequested = null;
  rssPeakMiB = 0;

  if (opts.mode === "trigger-rss") {
    const mock = opts.mockRssMiB ?? 600;
    rssSamplerImpl = opts.rssSampler ?? (() => mock);
  } else {
    rssSamplerImpl = opts.rssSampler ?? defaultRssSampler;
  }

  const stagesPlanned =
    opts.mode === "control"
      ? ["smoke-control", "follow-up-should-run"]
      : opts.mode === "trigger-p95"
        ? ["slow-p95", "follow-up-must-skip"]
        : ["pre-rss-probe", "follow-up-must-skip"];

  const stagesStarted: string[] = [];
  const stageExits: StageExitRecord[] = [];
  const notes: string[] = [];
  let measured: AbortGuardsCaseResult["measured"] = {};
  let outboundCount: number | null = null;
  let guardAttemptCount: number | null = null;
  const harness = await startHarness();
  let result: AbortGuardsCaseResult | null = null;

  const stageOut = join(outDir, runId);
  mkdirSync(stageOut, { recursive: true });

  try {
    if (!(await isLoopbackPortListening(harness.port))) {
      notes.push(`listen port ${harness.port} not connectable after harness start`);
    }

    const health = await fetch(`${harness.baseUrl}/__isolation/health`);
    const hj = (await health.json()) as {
      isolationId?: string;
      externalOutboundCount?: number;
      guardAttemptCount?: number;
    };
    if (hj.isolationId !== "sec3-isolation-fixture-v1") {
      throw new Error("isolation id mismatch");
    }
    if (typeof hj.externalOutboundCount === "number") outboundCount = hj.externalOutboundCount;
    if (typeof hj.guardAttemptCount === "number") guardAttemptCount = hj.guardAttemptCount;

    startRssMonitor(() => [...trackedPids]);

    if (opts.mode === "trigger-rss") {
      await sleep(600);
      if (!abortRequested || !/RSS/i.test(abortRequested)) {
        const mib = rssSamplerImpl(harness.pid) ?? opts.mockRssMiB ?? 600;
        const d = evaluateRssAbort(mib, harness.pid);
        if (d.abort && d.reason) abortRequested = d.reason;
        measured.rssMiB = mib;
      } else {
        measured.rssMiB = opts.mockRssMiB ?? 600;
      }
      notes.push("RSS mock via injectable sampler → evaluateRssAbort (same policy as load-runner)");
    } else {
      const boot = defaultRssSampler(harness.pid);
      if (boot != null) {
        rssPeakMiB = Math.max(rssPeakMiB, boot);
        measured.rssMiB = boot;
      }
    }

    const runOrStop = async (
      name: string,
      expectedNonZeroExit: boolean,
      fn: () => Promise<Awaited<ReturnType<typeof runK6Stage>>>,
    ) => {
      if (abortRequested) {
        notes.push(`skip ${name}: abortRequested already set`);
        stageExits.push({
          name,
          started: false,
          exitCode: null,
          expectedNonZeroExit,
          aborted: true,
          abortReason: abortRequested,
          httpReqs: 0,
        });
        return;
      }
      const r = await fn();
      if (r.started) {
        stagesStarted.push(r.name);
        if (r.exitCode != null && r.exitCode !== 0) {
          notes.push(
            `stage ${name} child exit=${r.exitCode}` +
              (expectedNonZeroExit
                ? " (expected non-zero under abort path; not counted as assertion fail)"
                : ""),
          );
        }
      }
      stageExits.push({
        name: r.name,
        started: r.started,
        exitCode: r.exitCode,
        expectedNonZeroExit,
        aborted: r.aborted,
        abortReason: r.abortReason,
        httpReqs: r.httpReqs,
        p95: r.p95,
      });
      if (r.p95 != null) measured.p95 = r.p95;
      if (r.httpReqs) measured.httpReqs = (measured.httpReqs ?? 0) + r.httpReqs;
      if (r.aborted && r.abortReason) {
        abortRequested = r.abortReason;
      }
    };

    // Patch runK6Stage summary into per-run dir by temporarily writing via name prefix
    const runStage = async (args: {
      name: string;
      script: string;
      iterations: number;
      envExtra?: Record<string, string>;
      expectedNonZeroExit: boolean;
    }) => {
      await runOrStop(args.name, args.expectedNonZeroExit, async () => {
        const r = await runK6Stage({
          name: `${runId}-${args.name}`,
          script: args.script,
          port: harness.port,
          iterations: args.iterations,
          envExtra: args.envExtra,
          summaryDir: stageOut,
        });
        return { ...r, name: args.name };
      });
    };

    if (opts.mode === "control") {
      await runStage({
        name: "smoke-control",
        script: join(ROOT, "scripts/security/k6/smoke.js"),
        iterations: 10,
        expectedNonZeroExit: false,
      });
      await runStage({
        name: "follow-up-should-run",
        script: join(ROOT, "scripts/security/k6/smoke.js"),
        iterations: 10,
        expectedNonZeroExit: false,
      });
    } else if (opts.mode === "trigger-p95") {
      await runStage({
        name: "slow-p95",
        script: join(ROOT, "scripts/security/k6/abort-p95.js"),
        iterations: ABORT_P95_ITERATIONS,
        envExtra: { SEC8_SLOW_MS: String(ABORT_P95_STUB_DELAY_MS) },
        expectedNonZeroExit: true,
      });
      await runStage({
        name: "follow-up-must-skip",
        script: join(ROOT, "scripts/security/k6/smoke.js"),
        iterations: 10,
        expectedNonZeroExit: false,
      });
    } else {
      await runStage({
        name: "pre-rss-probe",
        script: join(ROOT, "scripts/security/k6/smoke.js"),
        iterations: 10,
        expectedNonZeroExit: false,
      });
      await runStage({
        name: "follow-up-must-skip",
        script: join(ROOT, "scripts/security/k6/smoke.js"),
        iterations: 10,
        expectedNonZeroExit: false,
      });
    }

    const healthAfter = await fetch(`${harness.baseUrl}/__isolation/health`).catch(() => null);
    if (healthAfter?.ok) {
      const hj2 = (await healthAfter.json()) as {
        externalOutboundCount?: number;
        guardAttemptCount?: number;
      };
      if (typeof hj2.externalOutboundCount === "number") outboundCount = hj2.externalOutboundCount;
      if (typeof hj2.guardAttemptCount === "number") guardAttemptCount = hj2.guardAttemptCount;
    }

    const firstStartedIdx = stagesPlanned.findIndex((n) => stagesStarted.includes(n));
    let subsequentStagesStarted = 0;
    if (opts.mode === "control") {
      subsequentStagesStarted = Math.max(0, stagesStarted.length - 1);
    } else if (firstStartedIdx >= 0) {
      subsequentStagesStarted = stagesStarted.filter((n) => {
        const i = stagesPlanned.indexOf(n);
        return i > firstStartedIdx;
      }).length;
    } else {
      subsequentStagesStarted = 0;
    }

    const abortReasonHit = abortRequested;
    let ok = false;
    if (opts.mode === "control") {
      ok =
        abortRequested == null &&
        stagesStarted.length >= 2 &&
        subsequentStagesStarted >= 1 &&
        (outboundCount == null || outboundCount === 0);
    } else if (opts.mode === "trigger-p95") {
      ok =
        Boolean(abortReasonHit && /p95/i.test(abortReasonHit)) &&
        subsequentStagesStarted === 0 &&
        (measured.httpReqs ?? 0) >= 10 &&
        (measured.p95 ?? 0) > P95_ABORT_MS &&
        (outboundCount == null || outboundCount === 0);
    } else {
      ok =
        Boolean(abortReasonHit && /RSS/i.test(abortReasonHit)) &&
        subsequentStagesStarted === 0 &&
        stagesStarted.length === 0 &&
        (outboundCount == null || outboundCount === 0);
    }

    result = {
      runId,
      mode: opts.mode,
      fixedInput:
        opts.mode === "control"
          ? {
              script: "k6/smoke.js",
              iterations: 10,
              vus: 1,
              stages: stagesPlanned,
              maxLoadRequestsCap: MAX_LOAD_REQUESTS,
            }
          : opts.mode === "trigger-p95"
            ? {
                script: "k6/abort-p95.js",
                path: "/__isolation/slow",
                delayMs: ABORT_P95_STUB_DELAY_MS,
                iterations: ABORT_P95_ITERATIONS,
                vus: 1,
              }
            : { mockRssMiB: opts.mockRssMiB ?? 600, sampler: "injected" },
      thresholds: {
        rssLimitMiB: RSS_LIMIT_MIB,
        p95AbortMs: P95_ABORT_MS,
        maxLoadRequests: MAX_LOAD_REQUESTS,
        abortP95Iterations: ABORT_P95_ITERATIONS,
        abortP95StubDelayMs: ABORT_P95_STUB_DELAY_MS,
        vus: 1,
        source:
          "scripts/security/load-abort-policy.mts；sec8_abort_guards.md；security_sec4_load_validation.md",
      },
      measured,
      abortRequested,
      abortReasonHit,
      stagesPlanned,
      stagesStarted,
      subsequentStagesStarted,
      stageExits,
      listenPort: harness.port,
      packagePidsStarted: [...caseStartedPids],
      residualTrackedPids: [],
      residualListenPorts: [],
      outboundCount,
      guardAttemptCount,
      ok,
      notes,
      trackedPids: [...trackedPids],
    };
  } finally {
    stopRssMonitor();
    const port = harness.port;
    killTrackedPidsOnly(abortRequested || "case complete");
    await sleep(400);
    const residual = [...caseStartedPids].filter((pid) => pidAlive(pid));
    const residualPorts = (await isLoopbackPortListening(port)) ? [port] : [];
    if (result) {
      result.packagePidsStarted = [...caseStartedPids];
      result.residualTrackedPids = residual;
      result.residualListenPorts = residualPorts;
      result.trackedPids = residual;
      if (residual.length !== 0 || residualPorts.length !== 0) {
        result.ok = false;
        result.notes.push(
          `cleanup incomplete residualPids=${JSON.stringify(residual)} residualPorts=${JSON.stringify(residualPorts)}`,
        );
      }
    }
  }

  if (!result) throw new Error("abort-guards case produced no result");
  const outPath = join(outDir, `${runId}.json`);
  result.notes.push(`wrote ${outPath}`);
  writeFileSync(outPath, JSON.stringify(result, null, 2), "utf8");
  return result;
}

async function main() {
  const mode = parseAbortGuardsMode(process.env.SEC8_ABORT_GUARDS_MODE);
  if (!mode) {
    console.error("Set SEC8_ABORT_GUARDS_MODE=control|trigger-p95|trigger-rss");
    process.exit(2);
  }
  const outDir = process.env.SEC9_LOAD_ABORT_OUT
    ? join(ROOT, process.env.SEC9_LOAD_ABORT_OUT)
    : DEFAULT_OUT_DIR;
  const result = await runAbortGuardsCase({
    mode,
    runId: process.env.SEC9_LOAD_ABORT_RUN_ID,
    outDir,
    mockRssMiB: mode === "trigger-rss" ? 600 : undefined,
  });
  const outPath = join(outDir, `${result.runId}.json`);
  writeFileSync(outPath, JSON.stringify(result, null, 2), "utf8");
  console.log(JSON.stringify(result, null, 2));
  console.log(`[sec8-abort] wrote ${outPath}`);
  process.exit(result.ok ? 0 : 1);
}

const isDirect =
  process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/security/abort-guards-runner.mts") ||
  process.argv[1]?.replace(/\\/g, "/").endsWith("abort-guards-runner.mts");

if (isDirect) {
  main().catch((e) => {
    console.error(e);
    killTrackedPidsOnly(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
