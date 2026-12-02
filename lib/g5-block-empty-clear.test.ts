import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyLedgerTurn,
  emptyLedger,
  stripClearOpsWhenLedgerEmpty,
  type StrategyLedger,
} from "./strategy-ledger";

const NOW = 1_800_100_000_000;

function nonEmptyLedger(): StrategyLedger {
  return {
    brief: null,
    items: [
      { id: "P1", title: "第一項", status: "todo", updatedAt: NOW },
      { id: "P2", title: "第二項", status: "todo", updatedAt: NOW },
    ],
    currentItemId: "P1",
    currentPackage: null,
    lastHostTurn: null,
    log: [],
  };
}

describe("g5 block empty clear", () => {
  it("空帳本收到 clear 被抑制且路線圖不變", () => {
    const before = emptyLedger();
    const r = applyLedgerTurn(
      before,
      { ledgerOps: [{ op: "clear", reason: "清空右側全部路線圖" }], instructions: [], reportRequests: [] },
      NOW,
    );
    assert.deepEqual(r.ledger.items, []);
    assert.equal(r.ledger.currentItemId, null);
    assert.equal(r.ledger.currentPackage, null);
    assert.ok(r.events.includes("clear_on_empty_suppressed"));
    assert.equal(
      r.events.some((e) => e.includes("清空全部路線圖")),
      false,
    );
    const gate = stripClearOpsWhenLedgerEmpty(0, [{ op: "clear" }]);
    assert.equal(gate.suppressed, true);
    assert.deepEqual(gate.ops, []);
  });

  it("非空帳本 clear 仍清空", () => {
    const r = applyLedgerTurn(
      nonEmptyLedger(),
      { ledgerOps: [{ op: "clear", reason: "重排" }], instructions: [], reportRequests: [] },
      NOW,
    );
    assert.deepEqual(r.ledger.items, []);
    assert.equal(r.ledger.currentItemId, null);
    assert.equal(r.events.includes("clear_on_empty_suppressed"), false);
    assert.ok(r.events.some((e) => e.includes("清空全部路線圖項目（共 2 項）")));
  });

  it("同批含 clear 與 add 時，空帳本只抑制 clear、add 仍套用", () => {
    const r = applyLedgerTurn(
      emptyLedger(),
      {
        ledgerOps: [
          { op: "clear", reason: "先清" },
          { op: "add", id: "N1", title: "新項" },
        ],
        instructions: [],
        reportRequests: [],
      },
      NOW,
    );
    assert.ok(r.events.includes("clear_on_empty_suppressed"));
    assert.equal(
      r.events.some((e) => e.includes("清空全部路線圖")),
      false,
    );
    assert.equal(r.ledger.items.length, 1);
    assert.equal(r.ledger.items[0]?.id, "N1");
    assert.equal(r.ledger.items[0]?.title, "新項");
  });
});
