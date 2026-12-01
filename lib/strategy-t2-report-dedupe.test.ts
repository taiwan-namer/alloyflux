import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildReportInjection,
  dedupeMessageAgainstInjectedReports,
  selectStrategyHistory,
  type InjectedReportRef,
  type InjectableReport,
} from "./strategy-loop";

type Msg = {
  id?: string;
  role: string;
  content: string;
  structured?: Record<string, unknown> | null;
};

const FIXTURE = join(process.cwd(), "scripts", "fixtures", "c6_t2_report_dedupe.json");

function loadFx() {
  return JSON.parse(readFileSync(FIXTURE, "utf8")) as {
    report: { id: string; title: string; content: string };
    cursorReportWithDup: string;
    cursorReportNoMatch: string;
  };
}

function asInjected(report: { id: string; title: string; content: string }, focus = false): InjectedReportRef[] {
  const row: InjectableReport = {
    id: report.id,
    requestId: "",
    title: report.title,
    content: report.content,
    chars: report.content.length,
    createdAt: 1000,
  };
  const out = buildReportInjection([row], {
    lastHostTurnAt: 0,
    focusIds: focus ? [report.id] : [],
    packageSince: 0,
  });
  return out.injectedReports;
}

describe("T2 report×reply dedupe", () => {
  it("(a) 有重複時被替換為〔見報告 X〕", () => {
    const fx = loadFx();
    const injected = asInjected(fx.report);
    const out = dedupeMessageAgainstInjectedReports(fx.cursorReportWithDup, injected);
    assert.match(out, /〔見報告 srep_2fa11d0f1e274cbe810f〕/);
    assert.doesNotMatch(out, /重複內容區塊甲/);
    assert.doesNotMatch(out, /重複內容區塊乙/);
    assert.ok(out.length < fx.cursorReportWithDup.length);
  });

  it("(b) 無對應報告時不動", () => {
    const fx = loadFx();
    const injected = asInjected(fx.report);
    const out = dedupeMessageAgainstInjectedReports(fx.cursorReportNoMatch, injected);
    assert.equal(out, fx.cursorReportNoMatch);
  });

  it("(c) 驗收數字列與自查清單保留", () => {
    const fx = loadFx();
    const injected = asInjected(fx.report);
    const out = dedupeMessageAgainstInjectedReports(fx.cursorReportWithDup, injected);
    assert.match(out, /exit=0/);
    assert.match(out, /字數 9000/);
    assert.match(out, /驗收自查清單/);
    assert.match(out, /錨點2處附檔:行號 ✅/);
    assert.match(out, /T2≥5\/5/);
    assert.match(out, /duplicateCharsTotal/);
    assert.match(out, /N＝0/);
  });

  it("(d) reportFocus 全文注入時也去重", () => {
    const fx = loadFx();
    const injected = asInjected(fx.report, true);
    assert.ok(injected[0]!.injectedText.includes("重複內容區塊甲"));
    const out = dedupeMessageAgainstInjectedReports(fx.cursorReportWithDup, injected);
    assert.match(out, /〔見報告 srep_2fa11d0f1e274cbe810f〕/);
    assert.doesNotMatch(out, /重複內容區塊甲/);
  });

  it("(e) 去重後近期對話仍排除本回合訊息（C1 回歸）", () => {
    const fx = loadFx();
    const injected = asInjected(fx.report);
    const current: Msg = {
      id: "turn_now",
      role: "user",
      content: "本回合使用者提問，不應出現在歷史",
      structured: { source: "web" },
    };
    const msgs: Msg[] = [
      {
        id: "rep1",
        role: "user",
        content: fx.cursorReportWithDup,
        structured: { source: "cursor", turnType: "report" },
      },
      { id: "a1", role: "assistant", content: "主持人短判定", structured: null },
      current,
    ];
    const out = selectStrategyHistory(msgs, {
      excludeMessageId: current.id,
      injectedReports: injected,
      maxChars: 1_000_000,
    });
    assert.equal(out.some((m) => m.id === current.id), false);
    assert.equal(out.some((m) => m.content === current.content), false);
    const rep = out.find((m) => m.id === "rep1");
    assert.ok(rep);
    assert.match(rep!.content, /〔見報告 srep_2fa11d0f1e274cbe810f〕/);
  });
});
