import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildReportInjection, type InjectableReport } from "./strategy-loop";
import {
  REPORT_SUMMARY_BUDGET,
  summarizeReportForInject,
  truncateAtLineBoundary,
} from "./strategy-report-summary";

const FIXTURE = join(process.cwd(), "scripts", "fixtures", "c3_reports.json");

function loadReports(): InjectableReport[] {
  const fx = JSON.parse(readFileSync(FIXTURE, "utf8")) as {
    reports: InjectableReport[];
  };
  return fx.reports.map((r) => ({
    ...r,
    requestId: "",
  }));
}

function byId(reports: InjectableReport[], id: string): InjectableReport {
  const r = reports.find((x) => x.id === id);
  assert.ok(r, id);
  return r!;
}

describe("C3 T5 report summary-first", () => {
  it("(a) R1 ≤3000：注入內容與原文完全相等", () => {
    const r1 = byId(loadReports(), "srep_r1");
    assert.equal(r1.content.length, 2500);
    assert.equal(summarizeReportForInject(r1.id, r1.content), r1.content);
  });

  it("(b) R2：≤3000＋大綱＋尾註，含 ## 結論 段首，尾註含 id", () => {
    const r2 = byId(loadReports(), "srep_r2");
    const out = summarizeReportForInject(r2.id, r2.content);
    assert.ok(out.startsWith("## 結論"), out.slice(0, 40));
    assert.match(out, new RegExp(`\\[摘要｜全文 ${r2.content.length} 字｜需全文請填 reportFocus: ${r2.id}\\]`));
    assert.match(out, /^## 細節一$/m);
    const withoutFooter = out.replace(/\n\n\[摘要｜.+$/s, "");
    const excerptPart = withoutFooter.split("\n\n")[0] ?? "";
    assert.ok(excerptPart.length <= REPORT_SUMMARY_BUDGET, `excerpt=${excerptPart.length}`);
    assert.ok(out.length <= REPORT_SUMMARY_BUDGET + 2000);
  });

  it("(c) R3：以原文開頭起始，截斷在換行，含大綱行", () => {
    const r3 = byId(loadReports(), "srep_r3");
    const out = summarizeReportForInject(r3.id, r3.content);
    assert.ok(out.startsWith("開頭第一行內容。"));
    const excerpt = out.split("\n\n")[0] ?? "";
    assert.equal(excerpt, truncateAtLineBoundary(r3.content, REPORT_SUMMARY_BUDGET));
    assert.ok(excerpt.length <= REPORT_SUMMARY_BUDGET);
    assert.ok(r3.content.startsWith(excerpt));
    assert.equal(r3.content[excerpt.length], "\n");
    assert.match(out, /^## 章節甲$/m);
    assert.match(out, /^## 章節乙$/m);
  });

  it("(d) R2 列入 reportFocus 時注入與全文相等（系列上限內）", () => {
    const reports = loadReports();
    const r2 = byId(reports, "srep_r2");
    const { bodies } = buildReportInjection([r2], {
      lastHostTurnAt: 0,
      focusIds: [r2.id],
    });
    assert.ok(bodies.includes(r2.content));
    assert.doesNotMatch(bodies, /\[摘要｜全文/);
  });

  it("(e) R4 合併後只產生 1 份摘要，尾註字數 12000", () => {
    const reports = loadReports().filter((r) => r.id.startsWith("srep_r4"));
    assert.equal(reports.length, 2);
    const mergedLen = reports.map((r) => r.content).join("\n").length;
    assert.equal(mergedLen, 12000);
    const { bodies, injectedIds } = buildReportInjection(reports, {
      lastHostTurnAt: 0,
      focusIds: [],
    });
    assert.equal(injectedIds.length, 2);
    const summaryMarks = bodies.match(/\[摘要｜全文 /g) ?? [];
    assert.equal(summaryMarks.length, 1);
    assert.match(bodies, /\[摘要｜全文 12000 字｜需全文請填 reportFocus: srep_r4_p2\]/);
  });

  it("(f) 四份合計注入 ≤24000", () => {
    const reports = loadReports();
    // R1+R2+R3+R4 series as new reports
    const { bodies } = buildReportInjection(reports, {
      lastHostTurnAt: 0,
      focusIds: [],
    });
    assert.ok(bodies.length <= 24000, `bodies=${bodies.length}`);
  });

  it("(g) 摘要前後持久化報告物件 deepEqual 相同", () => {
    const reports = loadReports();
    const before = structuredClone(reports);
    for (const r of reports) {
      summarizeReportForInject(r.id, r.content);
    }
    buildReportInjection(reports, { lastHostTurnAt: 0, focusIds: [] });
    assert.deepEqual(reports, before);
  });
});
