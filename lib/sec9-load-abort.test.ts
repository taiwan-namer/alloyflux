/**
 * wp-sec9-load-abort｜三組獨立中止案例（沿用 abort-guards-runner＋load-abort-policy）。
 * - control：有界正常基線（不提高 ≤410 上限；本案 20 req）
 * - trigger-p95：慢 stub → evaluateP95Abort
 * - trigger-rss：注入 RSS 讀值 → evaluateRssAbort（不耗盡真實記憶體）
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import {
  ABORT_P95_ITERATIONS,
  ABORT_P95_STUB_DELAY_MS,
  MAX_LOAD_REQUESTS,
  P95_ABORT_MS,
  RSS_LIMIT_MIB,
} from "../scripts/security/load-abort-policy.mts";

const ROOT = process.cwd();
const OUT_DIR = join(ROOT, "tmp", "sec9-load-abort");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");

describe("sec9 load-abort", { concurrency: false }, () => {
  let runAbortGuardsCase: typeof import("../scripts/security/abort-guards-runner.mts").runAbortGuardsCase;
  let isLoopbackPortListening: typeof import("../scripts/security/abort-guards-runner.mts").isLoopbackPortListening;

  before(async () => {
    process.env.E2E_ISOLATION = "1";
    mkdirSync(OUT_DIR, { recursive: true });
    ({ runAbortGuardsCase, isLoopbackPortListening } = await import(
      "../scripts/security/abort-guards-runner.mts"
    ));
  });

  it("policy thresholds unchanged (approved caps)", () => {
    assert.equal(RSS_LIMIT_MIB, 512);
    assert.equal(P95_ABORT_MS, 2000);
    assert.equal(MAX_LOAD_REQUESTS, 410);
    assert.equal(ABORT_P95_ITERATIONS, 10);
    assert.equal(ABORT_P95_STUB_DELAY_MS, 2100);
    assert.ok(ABORT_P95_ITERATIONS * 1 <= MAX_LOAD_REQUESTS);
  });

  it(
    "three independent runIds: control / p95 / rss",
    { timeout: 420_000 },
    async () => {
      const results: unknown[] = [];

      const control = await runAbortGuardsCase({
        mode: "control",
        runId: `sec9-control-${stamp}`,
        outDir: OUT_DIR,
      });
      results.push(control);
      assert.equal(control.ok, true, JSON.stringify(control, null, 2));
      assert.equal(control.abortRequested, null);
      assert.ok(control.subsequentStagesStarted >= 1);
      assert.equal(control.outboundCount, 0);
      assert.deepEqual(control.residualTrackedPids, []);
      assert.deepEqual(control.residualListenPorts, []);
      if (control.listenPort != null) {
        assert.equal(await isLoopbackPortListening(control.listenPort), false);
      }
      assert.ok((control.measured.httpReqs ?? 0) <= MAX_LOAD_REQUESTS);
      assert.ok((control.measured.httpReqs ?? 0) === 20);

      const p95 = await runAbortGuardsCase({
        mode: "trigger-p95",
        runId: `sec9-p95-${stamp}`,
        outDir: OUT_DIR,
      });
      results.push(p95);
      assert.equal(p95.ok, true, JSON.stringify(p95, null, 2));
      assert.ok(p95.abortReasonHit && /p95/i.test(p95.abortReasonHit), p95.abortReasonHit || "");
      assert.equal(p95.subsequentStagesStarted, 0);
      assert.ok((p95.measured.p95 ?? 0) > P95_ABORT_MS);
      assert.ok((p95.measured.httpReqs ?? 0) >= 10);
      assert.equal(p95.outboundCount, 0);
      assert.deepEqual(p95.residualTrackedPids, []);
      assert.deepEqual(p95.residualListenPorts, []);
      const p95ChildExits = p95.stageExits.filter((s) => s.started && s.exitCode != null && s.exitCode !== 0);
      for (const s of p95ChildExits) {
        assert.equal(s.expectedNonZeroExit, true, `unexpected fail exit on ${s.name}`);
      }
      if (p95.listenPort != null) {
        assert.equal(await isLoopbackPortListening(p95.listenPort), false);
      }

      const rss = await runAbortGuardsCase({
        mode: "trigger-rss",
        runId: `sec9-rss-${stamp}`,
        outDir: OUT_DIR,
        mockRssMiB: 600,
      });
      results.push(rss);
      assert.equal(rss.ok, true, JSON.stringify(rss, null, 2));
      assert.ok(rss.abortReasonHit && /RSS/i.test(rss.abortReasonHit), rss.abortReasonHit || "");
      assert.equal(rss.subsequentStagesStarted, 0);
      assert.equal(rss.stagesStarted.length, 0);
      assert.equal(rss.measured.rssMiB, 600);
      assert.equal(rss.outboundCount, 0);
      assert.deepEqual(rss.residualTrackedPids, []);
      assert.deepEqual(rss.residualListenPorts, []);
      if (rss.listenPort != null) {
        assert.equal(await isLoopbackPortListening(rss.listenPort), false);
      }

      const summary = {
        workPackageId: "wp-sec9-load-abort",
        stamp,
        thresholds: {
          rssLimitMiB: RSS_LIMIT_MIB,
          p95AbortMs: P95_ABORT_MS,
          maxLoadRequests: MAX_LOAD_REQUESTS,
          source: "load-abort-policy.mts / sec8_abort_guards.md / security_sec4_load_validation.md",
        },
        cases: results,
      };
      writeFileSync(join(OUT_DIR, "all-cases.json"), JSON.stringify(summary, null, 2), "utf8");
      writeFileSync(
        join(ROOT, "opt_reports", "sec9_load_abort_raw.json"),
        JSON.stringify(summary, null, 2),
        "utf8",
      );
    },
  );
});
