import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildStableJsonSystemPrefix,
  formatDispatchPhaseMs,
  formatDispatchTimeline,
  hostTurnDurationsAllNonNegative,
  sha256Hex,
  stablePrefixViolations,
  type HostTurnDurations,
} from "./strategy-speed-telemetry";
import { getStrategyTemplate } from "./strategy-templates";
import { formatStrategyRoomMemory } from "./strategy-room-memory";
import {
  formatDossierForInject,
  ledgerPackageIdsForDossier,
  readDossier,
  selectStrategyHistory,
  strategyHistoryCharBudget,
} from "./strategy-loop";
import { readLedger } from "./strategy-ledger";
import {
  REPORT_SUMMARY_BUDGET,
  summarizeReportForInject,
} from "./strategy-report-summary";

const FX = join(process.cwd(), "scripts", "fixtures", "c8_speed_s1_s3.json");
const C2 = join(process.cwd(), "scripts", "fixtures", "c2_memory_dossier.json");

function loadC8() {
  return JSON.parse(readFileSync(FX, "utf8")) as {
    sessionId: string;
    dispatchMissing: {
      durations: { queueMs: number | null; startupMs: number | null; runMs: number | null };
    };
    dispatchFull: {
      durations: { queueMs: number; startupMs: number; runMs: number };
    };
    hostDurations: HostTurnDurations;
  };
}

describe("C8 S1–S3 speed／prefix", () => {
  it("(a) 時間欄缺值顯示「—」", () => {
    const fx = loadC8();
    const t = formatDispatchTimeline(fx.dispatchMissing.durations);
    assert.equal(formatDispatchPhaseMs(null), "—");
    assert.equal(formatDispatchPhaseMs(undefined), "—");
    assert.equal(t.queue, "—");
    assert.equal(t.startup, "—");
    assert.equal(t.run, "—");
    assert.match(t.label, /排隊 — · 啟動 — · 執行 —/);
  });

  it("(b) 時間欄有值時正確格式化", () => {
    const fx = loadC8();
    const t = formatDispatchTimeline(fx.dispatchFull.durations);
    assert.equal(t.queue, "300ms");
    assert.equal(t.startup, "500ms");
    assert.equal(t.run, "3200ms");
    assert.equal(t.label, "排隊 300ms · 啟動 500ms · 執行 3200ms");
  });

  it("(c) 4 段 durations 皆為 ≥0 的數字", () => {
    const fx = loadC8();
    assert.equal(hostTurnDurationsAllNonNegative(fx.hostDurations), true);
    assert.equal(
      hostTurnDurationsAllNonNegative({
        assemblePromptMs: -1,
        modelCallMs: 0,
        parseJsonMs: 0,
        writeLedgerMs: 0,
      }),
      false,
    );
  });

  it("(d) 同一房連續 2 回合的 system 前綴字串 hash 相同", () => {
    const tpl = getStrategyTemplate("general_product");
    const a = buildStableJsonSystemPrefix(tpl, "Cursor");
    const b = buildStableJsonSystemPrefix(tpl, "Cursor");
    assert.equal(sha256Hex(a), sha256Hex(b));
    assert.ok(a.length > 100);
  });

  it("(e) 前綴內不含 session id 與時間戳", () => {
    const fx = loadC8();
    const tpl = getStrategyTemplate("general_product");
    const prefix = buildStableJsonSystemPrefix(tpl, "Cursor");
    assert.deepEqual(stablePrefixViolations(prefix, fx.sessionId), []);
  });

  it("(f) C1–C3 注入內容不變（記憶／dossier／歷史／報告摘要可重現）", () => {
    const c2 = JSON.parse(readFileSync(C2, "utf8")) as {
      sessionId: string;
      meta: Record<string, unknown>;
    };
    const mem1 = formatStrategyRoomMemory(c2.meta, c2.sessionId);
    const mem2 = formatStrategyRoomMemory(c2.meta, c2.sessionId);
    assert.equal(mem1, mem2);
    const dossier = readDossier(c2.meta);
    const d1 = formatDossierForInject(dossier, ledgerPackageIdsForDossier(readLedger(c2.meta)));
    const d2 = formatDossierForInject(dossier, ledgerPackageIdsForDossier(readLedger(c2.meta)));
    assert.equal(d1, d2);

    const msgs = Array.from({ length: 12 }, (_, i) => ({
      id: `m${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `row-${i}-${"y".repeat(40)}`,
      structured: null as Record<string, unknown> | null,
    }));
    const budget = strategyHistoryCharBudget({ hasLedgerItems: true, hasRoomMemorySummary: true });
    const h1 = selectStrategyHistory(msgs, {
      maxChars: budget,
      hasLedgerItems: true,
      hasRoomMemorySummary: true,
    });
    const h2 = selectStrategyHistory(msgs, {
      maxChars: budget,
      hasLedgerItems: true,
      hasRoomMemorySummary: true,
    });
    assert.deepEqual(
      h1.map((m) => m.content),
      h2.map((m) => m.content),
    );

    const body = `${"摘要段落。\n".repeat(20)}${"x".repeat(REPORT_SUMMARY_BUDGET + 50)}`;
    assert.equal(summarizeReportForInject("srep_c8", body), summarizeReportForInject("srep_c8", body));
  });
});
