import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyLedgerTurn, emptyLedger, flagClaimWithoutEffect } from "./strategy-ledger";

describe("g6 claim audit", () => {
  it("宣稱清空但無 clear → mismatch", () => {
    const reply = "已送出清空右側全部路線圖。";
    const audit = flagClaimWithoutEffect(reply, {
      ledgerOps: [],
      instructions: [],
    });
    assert.equal(audit.mismatch, true);
    assert.ok(audit.reasons.includes("claimed_clear_without_clear_op"));
    // 不產生假 ledgerEvents／不改帳本
    const turned = applyLedgerTurn(
      emptyLedger(),
      { ledgerOps: [], instructions: [], reportRequests: [] },
      1_800_200_000_000,
    );
    assert.equal(turned.events.some((e) => /清空全部路線圖/.test(e)), false);
    assert.deepEqual(turned.ledger.items, []);
  });

  it("宣稱派工但 instructions 空 → mismatch", () => {
    const audit = flagClaimWithoutEffect("判定：已派工給 Cursor 執行修正。", {
      ledgerOps: [{ op: "setCurrent", id: "P1" }],
      instructions: [],
    });
    assert.equal(audit.mismatch, true);
    assert.ok(audit.reasons.includes("claimed_dispatch_without_instructions"));
    assert.equal(audit.reasons.includes("claimed_clear_without_clear_op"), false);
  });

  it("宣稱與動作一致時不標", () => {
    const clearOk = flagClaimWithoutEffect("已清空右側全部路線圖。", {
      ledgerOps: [{ op: "clear", reason: "重排" }],
      instructions: [],
    });
    assert.equal(clearOk.mismatch, false);
    assert.deepEqual(clearOk.reasons, []);

    const dispatchOk = flagClaimWithoutEffect("已派工；交付命令如下。", {
      ledgerOps: [],
      instructions: ["修改 lib/foo.ts 並跑測試"],
    });
    assert.equal(dispatchOk.mismatch, false);
    assert.deepEqual(dispatchOk.reasons, []);

    const bothOk = flagClaimWithoutEffect("已送出清空並已派工下一包。", {
      ledgerOps: [{ op: "clear" }],
      instructions: ["重建路線圖第一項"],
    });
    assert.equal(bothOk.mismatch, false);
  });
});
