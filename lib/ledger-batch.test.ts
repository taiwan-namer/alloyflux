import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateLedgerBatch } from "./ledger-batch";
import {
  applyLedgerTurn,
  emptyLedger,
  validateLedgerInput,
  type StrategyLedger,
} from "./strategy-ledger";

const NOW = 1_795_700_000_000;

function roadmapSnap(l: StrategyLedger) {
  return {
    brief: l.brief,
    items: l.items.map((i) => ({ ...i })),
    currentItemId: l.currentItemId,
    currentPackage: l.currentPackage ? { ...l.currentPackage } : null,
  };
}

function seededEmpty(): StrategyLedger {
  return emptyLedger();
}

function seededWithItems(): StrategyLedger {
  const r = validateLedgerInput(
    {
      currentItemId: "4B",
      items: [
        { id: "4A", title: "地基", status: "done" },
        { id: "4B", title: "品牌", status: "in_progress" },
        { id: "4C", title: "模型", status: "todo" },
      ],
    },
    NOW,
  );
  assert.ok(r.ok);
  return r.ledger;
}

describe("ledger-batch atomic roadmap write", () => {
  it("1. setBrief＋6 add＋setCurrent 全部套用，帳本 6 項且 current 為指定 id", () => {
    const ops = [
      {
        op: "setBrief",
        topic: "B4 路線圖",
        problems: ["部分套用"],
        requirements: ["整批原子"],
        constraints: [],
      },
      { op: "add", id: "P1", title: "指紋" },
      { op: "add", id: "P2", title: "合併" },
      { op: "add", id: "P3", title: "清單" },
      { op: "add", id: "P4", title: "批次驗證" },
      { op: "add", id: "P5", title: "自動 setCurrent" },
      { op: "add", id: "P6", title: "報告" },
      { op: "setCurrent", id: "P4" },
    ];
    const r = applyLedgerTurn(
      seededEmpty(),
      { ledgerOps: ops, instructions: [], reportRequests: [] },
      NOW,
    );
    assert.equal(r.batchErrors.length, 0);
    assert.equal(r.ledger.items.length, 6);
    assert.equal(r.ledger.currentItemId, "P4");
    assert.equal(r.ledger.brief?.topic, "B4 路線圖");
    assert.equal(r.ledger.items.find((i) => i.id === "P4")?.status, "in_progress");
  });

  it("2. 121 個 ops → batch_over_limit，帳本路線圖狀態深比較不變", () => {
    const before = seededWithItems();
    const snap = roadmapSnap(before);
    const ops = Array.from({ length: 121 }, (_, i) => ({
      op: "add",
      id: `X${i}`,
      title: `項 ${i}`,
    }));
    const batch = validateLedgerBatch(before, ops);
    assert.equal(batch.ok, false);
    assert.ok(batch.errors.some((e) => e.code === "batch_over_limit"));

    const r = applyLedgerTurn(
      before,
      { ledgerOps: ops, instructions: [], reportRequests: [] },
      NOW,
    );
    assert.equal(r.batchErrors.some((e) => e.code === "batch_over_limit"), true);
    assert.deepEqual(roadmapSnap(r.ledger), snap);
    assert.ok(r.events.some((e) => e.startsWith("batch_rejected:")));
  });

  it("3. 第 4 個 op parentId 不存在 → 整批不套用，errors.index 為 3", () => {
    const before = seededEmpty();
    const snap = roadmapSnap(before);
    const ops = [
      { op: "add", id: "A1", title: "一" },
      { op: "add", id: "A2", title: "二" },
      { op: "add", id: "A3", title: "三" },
      { op: "add", id: "A4", title: "四", parentId: "NO_SUCH_PARENT" },
    ];
    const batch = validateLedgerBatch(before, ops);
    assert.equal(batch.ok, false);
    assert.equal(batch.errors[0]?.code, "parent_missing");
    assert.equal(batch.errors[0]?.index, 3);

    const r = applyLedgerTurn(
      before,
      { ledgerOps: ops, instructions: [], reportRequests: [] },
      NOW,
    );
    assert.deepEqual(roadmapSnap(r.ledger), snap);
    assert.equal(r.batchErrors[0]?.index, 3);
  });

  it("4. setCurrent 指向同批稍後才 add 的 id，視為合法", () => {
    const ops = [
      { op: "setCurrent", id: "N1" },
      { op: "add", id: "N1", title: "稍後新增" },
      { op: "add", id: "N2", title: "第二項" },
    ];
    const batch = validateLedgerBatch(seededEmpty(), ops);
    assert.equal(batch.ok, true);

    const r = applyLedgerTurn(
      seededEmpty(),
      { ledgerOps: ops, instructions: [], reportRequests: [] },
      NOW,
    );
    assert.equal(r.batchErrors.length, 0);
    assert.equal(r.ledger.items.length, 2);
    assert.equal(r.ledger.currentItemId, "N1");
  });

  it("5. 同批重複 add 同一 id → duplicate_add", () => {
    const ops = [
      { op: "add", id: "D1", title: "一次" },
      { op: "add", id: "D1", title: "又一次" },
    ];
    const batch = validateLedgerBatch(seededEmpty(), ops);
    assert.equal(batch.ok, false);
    assert.ok(batch.errors.some((e) => e.code === "duplicate_add"));
  });

  it("6. add 帳本已存在且 title 相同 → no-op，項目數不變", () => {
    const before = seededWithItems();
    const n = before.items.length;
    const r = applyLedgerTurn(
      before,
      {
        ledgerOps: [{ op: "add", id: "4C", title: "模型" }],
        instructions: [],
        reportRequests: [],
      },
      NOW,
    );
    assert.equal(r.batchErrors.length, 0);
    assert.equal(r.ledger.items.length, n);
    assert.equal(r.ledger.items.filter((i) => i.id === "4C").length, 1);
  });

  it("7. add 帳本已存在但 title 不同 → id_conflict", () => {
    const batch = validateLedgerBatch(seededWithItems(), [
      { op: "add", id: "4C", title: "完全不同的標題" },
    ]);
    assert.equal(batch.ok, false);
    assert.ok(batch.errors.some((e) => e.code === "id_conflict"));

    const before = seededWithItems();
    const snap = roadmapSnap(before);
    const r = applyLedgerTurn(
      before,
      {
        ledgerOps: [{ op: "add", id: "4C", title: "完全不同的標題" }],
        instructions: [],
        reportRequests: [],
      },
      NOW,
    );
    assert.deepEqual(roadmapSnap(r.ledger), snap);
  });

  it("8. 無 setCurrent 且無 in_progress 時自動補；已有 in_progress 則不補", () => {
    const empty = seededEmpty();
    assert.equal(empty.items.some((i) => i.status === "in_progress"), false);
    const auto = applyLedgerTurn(
      empty,
      {
        ledgerOps: [
          { op: "add", id: "Z1", title: "首項" },
          { op: "add", id: "Z2", title: "次項" },
        ],
        instructions: [],
        reportRequests: [],
      },
      NOW,
    );
    assert.equal(auto.batchErrors.length, 0);
    assert.equal(auto.ledger.currentItemId, "Z1");
    assert.equal(auto.ledger.items.find((i) => i.id === "Z1")?.status, "in_progress");

    const busy = seededWithItems();
    assert.ok(busy.items.some((i) => i.status === "in_progress"));
    const noAuto = applyLedgerTurn(
      busy,
      {
        ledgerOps: [{ op: "add", id: "Z9", title: "附加項" }],
        instructions: [],
        reportRequests: [],
      },
      NOW,
    );
    assert.equal(noAuto.batchErrors.length, 0);
    assert.equal(noAuto.ledger.currentItemId, "4B");
    assert.equal(noAuto.ledger.items.find((i) => i.id === "Z9")?.status, "todo");
  });
});
