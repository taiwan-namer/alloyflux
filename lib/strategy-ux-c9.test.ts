import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  REPORT_FOCUS_MAX,
  applyStickyScroll,
  composerUnlockedAfterFailure,
  isComposerDisabled,
  roadmapProgress,
  shouldAutoScroll,
  toggleReportFocus,
  updateStickToBottom,
} from "./strategy-ux-c9";

const FX = join(process.cwd(), "scripts", "fixtures", "c9_ux_u1_u4.json");

function loadFx() {
  return JSON.parse(readFileSync(FX, "utf8")) as {
    reportIds: string[];
    ledger: {
      currentItemId: string;
      items: { id: string; title: string; status: string }[];
    };
    scrollAtBottom: { scrollHeight: number; scrollTop: number; clientHeight: number };
    scrollScrolledUp: { scrollHeight: number; scrollTop: number; clientHeight: number };
  };
}

describe("C9 U1–U4 UX", () => {
  it("U1 按鈕帶入：空列表加入第一份 reportFocus", () => {
    const fx = loadFx();
    const r = toggleReportFocus([], fx.reportIds[0]!);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.action, "add");
    assert.deepEqual(r.next, [fx.reportIds[0]]);
  });

  it("U1 第 4 份被拒：已滿 3 份時拒絕且不替換", () => {
    const fx = loadFx();
    assert.equal(REPORT_FOCUS_MAX, 3);
    const full = fx.reportIds.slice(0, 3);
    const r = toggleReportFocus(full, fx.reportIds[3]!);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.reason, "at_limit");
    assert.equal(r.action, "reject");
    assert.deepEqual(r.next, full);
  });

  it("U2 失敗後解鎖：generating 清除後 composer disabled=false", () => {
    assert.equal(isComposerDisabled({ closed: false, generating: true }), true);
    assert.equal(composerUnlockedAfterFailure(false), true);
    assert.equal(isComposerDisabled({ closed: false, generating: false }), false);
  });

  it("U3 計數正確：done/total 與目前項目", () => {
    const fx = loadFx();
    const p = roadmapProgress(fx.ledger);
    assert.equal(p.done, 1);
    assert.equal(p.total, 4);
    assert.equal(p.currentId, "I2");
    assert.equal(p.currentTitle, "實作 U1");
  });

  it("U4 在底部時自動捲動", () => {
    const fx = loadFx();
    const stick = updateStickToBottom(fx.scrollAtBottom);
    assert.equal(stick, true);
    assert.equal(shouldAutoScroll(stick), true);
  });

  it("U4 向上捲動後不強制捲動", () => {
    const fx = loadFx();
    const stick = updateStickToBottom(fx.scrollScrolledUp);
    assert.equal(stick, false);
    assert.equal(shouldAutoScroll(stick), false);
  });

  it("UX5 applyStickyScroll：上捲 callCount=0；貼底跟到 maxTop", () => {
    const up = { scrollHeight: 2000, clientHeight: 500, scrollTop: 500 };
    assert.equal(applyStickyScroll(up, false).callCount, 0);
    assert.equal(up.scrollTop, 500);
    const bottom = { scrollHeight: 2200, clientHeight: 500, scrollTop: 1500 };
    const r = applyStickyScroll(bottom, true);
    assert.equal(r.callCount, 1);
    assert.equal(r.scrollTop, 1700);
  });
});
