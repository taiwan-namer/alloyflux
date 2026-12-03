/**
 * wp-sec8-abort-guards｜中止門檻三案＋PID 哨兵（離線隔離）。
 * - 經 abort-guards-runner → evaluateP95Abort／evaluateRssAbort（與 load-runner 同源）
 * - 不重跑全階 410；不依程序名批次殺程
 */
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const ROOT = process.cwd();
const OUT_DIR = join(ROOT, "tmp", "sec8-abort-guards");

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

function startSentinel(): { proc: ChildProcess; pid: number } {
  const proc = spawn(
    process.execPath,
    ["-e", "setInterval(()=>{}, 60000); process.stdout.write('sentinel-ready\\n');"],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  );
  if (!proc.pid) throw new Error("sentinel failed to start");
  return { proc, pid: proc.pid };
}

function stopSentinelByPid(pid: number, proc: ChildProcess): void {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore" });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    /* */
  }
  try {
    proc.kill();
  } catch {
    /* */
  }
}

describe("sec8 abort-guards", { concurrency: false }, () => {
  let runAbortGuardsCase: typeof import("../scripts/security/abort-guards-runner.mts").runAbortGuardsCase;
  let evaluateP95Abort: typeof import("../scripts/security/load-abort-policy.mts").evaluateP95Abort;
  let evaluateRssAbort: typeof import("../scripts/security/load-abort-policy.mts").evaluateRssAbort;
  let P95_ABORT_MS: number;
  let RSS_LIMIT_MIB: number;

  before(async () => {
    process.env.E2E_ISOLATION = "1";
    mkdirSync(OUT_DIR, { recursive: true });
    ({ runAbortGuardsCase } = await import("../scripts/security/abort-guards-runner.mts"));
    ({ evaluateP95Abort, evaluateRssAbort, P95_ABORT_MS, RSS_LIMIT_MIB } = await import(
      "../scripts/security/load-abort-policy.mts"
    ));
  });

  after(() => {
    /* 環境由各案自行清理 PID */
  });

  it("policy unit: same thresholds as load-runner (no alternate logic)", () => {
    assert.equal(P95_ABORT_MS, 2000);
    assert.equal(RSS_LIMIT_MIB, 512);
    assert.equal(evaluateP95Abort({ p95: 1999, httpReqs: 10 }).abort, false);
    assert.equal(evaluateP95Abort({ p95: 2001, httpReqs: 9 }).abort, false);
    const p = evaluateP95Abort({ p95: 2100, httpReqs: 10 });
    assert.equal(p.abort, true);
    assert.match(p.reason || "", /p95/i);
    const r = evaluateRssAbort(600, 12345);
    assert.equal(r.abort, true);
    assert.match(r.reason || "", /RSS/i);
    assert.equal(evaluateRssAbort(512, 1).abort, false);
  });

  it(
    "three cases + sentinel not killed by package cleaner",
    { timeout: 300_000 },
    async () => {
      const sentinel = startSentinel();
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(pidAlive(sentinel.pid), true, "sentinel must be alive before cases");

      const results: unknown[] = [];

      // 1 control
      const control = await runAbortGuardsCase({ mode: "control" });
      results.push(control);
      writeFileSync(join(OUT_DIR, "control-result.json"), JSON.stringify(control, null, 2));
      assert.equal(control.abortRequested, null, "control must not false-abort");
      assert.ok(control.subsequentStagesStarted >= 1, "control follow-up must start");
      assert.deepEqual(control.residualTrackedPids, []);
      assert.equal(pidAlive(sentinel.pid), true, "sentinel alive after control cleanup");

      // 2 p95
      const p95 = await runAbortGuardsCase({ mode: "trigger-p95" });
      results.push(p95);
      writeFileSync(join(OUT_DIR, "trigger-p95-result.json"), JSON.stringify(p95, null, 2));
      assert.ok(p95.abortReasonHit && /p95/i.test(p95.abortReasonHit), `p95 reason: ${p95.abortReasonHit}`);
      assert.equal(p95.subsequentStagesStarted, 0);
      assert.ok((p95.measured.p95 ?? 0) > P95_ABORT_MS);
      assert.ok((p95.measured.httpReqs ?? 0) >= 10);
      assert.deepEqual(p95.residualTrackedPids, []);
      assert.equal(pidAlive(sentinel.pid), true, "sentinel alive after p95 cleanup");

      // 3 RSS
      const rss = await runAbortGuardsCase({ mode: "trigger-rss", mockRssMiB: 600 });
      results.push(rss);
      writeFileSync(join(OUT_DIR, "trigger-rss-result.json"), JSON.stringify(rss, null, 2));
      assert.ok(rss.abortReasonHit && /RSS/i.test(rss.abortReasonHit), `RSS reason: ${rss.abortReasonHit}`);
      assert.equal(rss.subsequentStagesStarted, 0);
      assert.equal(rss.stagesStarted.length, 0);
      assert.deepEqual(rss.residualTrackedPids, []);
      assert.equal(pidAlive(sentinel.pid), true, "sentinel must NOT be killed by cleaner");

      writeFileSync(join(OUT_DIR, "all-cases.json"), JSON.stringify(results, null, 2));

      // 測試自行回收哨兵（依 PID，非程序名）
      stopSentinelByPid(sentinel.pid, sentinel.proc);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(pidAlive(sentinel.pid), false, "sentinel recycled by test");
    },
  );
});
