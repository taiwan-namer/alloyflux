import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectUserIntentKind } from "./conversation-state";
import {
  applyLedgerTurn,
  emptyLedger,
  type StrategyLedger,
} from "./strategy-ledger";

const NOW = 1_800_300_000_000;

function nonEmptyLedger(): StrategyLedger {
  return {
    brief: null,
    items: [
      { id: "P1", title: "第一項", status: "in_progress", updatedAt: NOW },
      { id: "P2", title: "第二項", status: "todo", updatedAt: NOW },
    ],
    currentItemId: "P1",
    currentPackage: null,
    lastHostTurn: null,
    log: [],
  };
}

describe("g7 revoke dispatch guard", () => {
  it("revoke_dispatch 意圖下 clear 被擋", () => {
    assert.equal(detectUserIntentKind("刪除派送給cursor的指令"), "revoke_dispatch");
    const before = nonEmptyLedger();
    const r = applyLedgerTurn(
      before,
      {
        ledgerOps: [{ op: "clear", reason: "刪派送" }],
        instructions: ["請撤銷待派送指令，勿清路線圖"],
        reportRequests: [],
        suppressClearForRevokeDispatch: true,
      },
      NOW,
    );
    assert.equal(r.ledger.items.length, 2);
    assert.equal(r.ledger.currentItemId, "P1");
    assert.ok(r.events.includes("clear_on_revoke_dispatch_suppressed"));
    assert.equal(
      r.events.some((e) => e.includes("清空全部路線圖")),
      false,
    );
    assert.equal(r.events.includes("clear_on_empty_suppressed"), false);
  });

  it("revoke_dispatch 意圖下同批 add／setCurrent 照常套用", () => {
    const r = applyLedgerTurn(
      emptyLedger(),
      {
        ledgerOps: [
          { op: "clear" },
          { op: "add", id: "N1", title: "新項" },
          { op: "setCurrent", id: "N1" },
        ],
        instructions: [],
        reportRequests: [],
        suppressClearForRevokeDispatch: true,
      },
      NOW,
    );
    assert.ok(r.events.includes("clear_on_revoke_dispatch_suppressed"));
    assert.equal(r.events.includes("clear_on_empty_suppressed"), false);
    assert.equal(r.ledger.items.length, 1);
    assert.equal(r.ledger.items[0]?.id, "N1");
    assert.equal(r.ledger.currentItemId, "N1");
  });

  it("非該意圖的 clear 不受影響", () => {
    assert.equal(detectUserIntentKind("請清空右側全部路線圖"), "clear_ledger");
    assert.equal(detectUserIntentKind("下一步怎麼做"), "other");

    const cleared = applyLedgerTurn(
      nonEmptyLedger(),
      {
        ledgerOps: [{ op: "clear", reason: "重排" }],
        instructions: [],
        reportRequests: [],
        suppressClearForRevokeDispatch: false,
      },
      NOW,
    );
    assert.deepEqual(cleared.ledger.items, []);
    assert.ok(cleared.events.some((e) => e.includes("清空全部路線圖項目（共 2 項）")));
    assert.equal(cleared.events.includes("clear_on_revoke_dispatch_suppressed"), false);

    // G5：空清單抑制仍在
    const emptyClear = applyLedgerTurn(
      emptyLedger(),
      {
        ledgerOps: [{ op: "clear" }],
        instructions: [],
        reportRequests: [],
        suppressClearForRevokeDispatch: false,
      },
      NOW,
    );
    assert.ok(emptyClear.events.includes("clear_on_empty_suppressed"));
    assert.equal(emptyClear.events.includes("clear_on_revoke_dispatch_suppressed"), false);
  });
});
