import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ACCEPTANCE_CHECKLIST_TITLE,
  assembleDispatchItems,
  gapFingerprint,
  isSameGap,
  mergeInstructionsByItemId,
} from "./gap-fingerprint";
import {
  applyLedgerTurn,
  validateLedgerInput,
  type StrategyLedger,
} from "./strategy-ledger";

const NOW = 1_795_600_000_000;

function seeded(): StrategyLedger {
  const r = validateLedgerInput(
    {
      currentItemId: "4B",
      items: [
        { id: "4A", title: "地基與效能", status: "done" },
        { id: "4B", title: "品牌體感與失靈修復", status: "in_progress" },
        { id: "4C", title: "模型選擇器", status: "todo" },
      ],
    },
    NOW,
  );
  assert.ok(r.ok);
  return r.ledger;
}

const pkgInput = {
  id: "wp-b3-1",
  itemId: "4B",
  goal: "同缺口補證",
  scope: ["lib/gap-fingerprint.ts"],
  acceptance: ["指紋測試 pass", "合併測試 pass", "清單標題出現"],
  stopConditions: ["需改 DB 表"],
};

describe("gap fingerprint／merge／checklist", () => {
  it("1. 兩段只差空白、標點、數字的理由，指紋相同", () => {
    const a = "缺測試 輸出：案 3 未過！";
    const b = "缺測試輸出：案3未過";
    assert.equal(gapFingerprint(a), gapFingerprint(b));
    assert.equal(isSameGap(a, b), true);
  });

  it("2. 兩段缺口不同的理由，指紋不同", () => {
    const a = "缺單元測試覆蓋合併邏輯";
    const b = "部署腳本路徑寫錯導致 runner 找不到";
    assert.notEqual(gapFingerprint(a), gapFingerprint(b));
    assert.equal(isSameGap(a, b), false);
  });

  it("3. 同一工作包第 2 次同缺口 reject 時，回報需要升級，note 含 duplicate_gap:", () => {
    let l = applyLedgerTurn(seeded(), { workPackage: pkgInput, instructions: [], reportRequests: [] }, NOW).ledger;
    const reason1 = "還差：驗收清單未附在派送文字";
    l = applyLedgerTurn(
      l,
      { verdict: "reject", verdictReason: reason1, instructions: ["補清單"], reportRequests: [] },
      NOW + 1,
    ).ledger;
    assert.equal(l.currentPackage?.status, "executing");
    assert.equal(l.currentPackage?.rejectCount, 1);

    const reason2 = "還差：驗收清單未附在派送文字!!!";
    const second = applyLedgerTurn(
      l,
      { verdict: "reject", verdictReason: reason2, instructions: ["再補"], reportRequests: [] },
      NOW + 2,
    );
    assert.equal(second.escalated, true);
    assert.equal(second.ledger.currentPackage?.status, "escalated");
    assert.match(second.ledger.currentPackage?.note ?? "", /^duplicate_gap:/);
    assert.ok(second.events.some((e) => /duplicate_gap:/.test(e)));
  });

  it("4. 同一工作包第 1 次 reject 時不升級", () => {
    let l = applyLedgerTurn(seeded(), { workPackage: pkgInput, instructions: [], reportRequests: [] }, NOW).ledger;
    const first = applyLedgerTurn(
      l,
      {
        verdict: "reject",
        verdictReason: "還差證據欄位",
        instructions: ["補證據"],
        reportRequests: [],
      },
      NOW + 1,
    );
    assert.equal(first.escalated, false);
    assert.equal(first.ledger.currentPackage?.status, "executing");
    assert.equal(first.ledger.currentPackage?.rejectCount, 1);
    assert.equal(first.ledger.currentPackage?.note, undefined);
  });

  it("5. 2 條同 itemId 指令合併成 1 筆，且兩段原文都在", () => {
    const merged = mergeInstructionsByItemId([
      { itemId: "4B", text: "改 gap-fingerprint.ts" },
      { itemId: "4B", text: "補 gap-merge-checklist.test.ts" },
    ]);
    assert.equal(merged.length, 1);
    const text =
      typeof merged[0] === "string"
        ? merged[0]
        : String((merged[0] as { text: string }).text);
    assert.match(text, /【1】改 gap-fingerprint\.ts/);
    assert.match(text, /【2】補 gap-merge-checklist\.test\.ts/);
    assert.equal((merged[0] as { itemId: string }).itemId, "4B");
  });

  it("6. 2 條不同 itemId 指令維持 2 筆", () => {
    const merged = mergeInstructionsByItemId([
      { itemId: "4B", text: "修 B" },
      { itemId: "4C", text: "修 C" },
    ]);
    assert.equal(merged.length, 2);
    assert.equal((merged[0] as { itemId: string }).itemId, "4B");
    assert.equal((merged[1] as { itemId: string }).itemId, "4C");
    assert.equal((merged[0] as { text: string }).text, "修 B");
    assert.equal((merged[1] as { text: string }).text, "修 C");
  });

  it("7. 工作包有 3 條 acceptance 時含清單標題且編號 1–3；沒有工作包時文字不變", () => {
    const base = "執行工作包 wp-b3-1，完成本機測試後回報";
    const withList = assembleDispatchItems([base], {
      acceptance: ["指紋案 pass", "合併案 pass", "清單標題出現"],
    });
    assert.equal(withList.length, 1);
    const text = String(withList[0]);
    assert.ok(text.includes(ACCEPTANCE_CHECKLIST_TITLE));
    assert.match(text, /1\. 指紋案 pass/);
    assert.match(text, /2\. 合併案 pass/);
    assert.match(text, /3\. 清單標題出現/);
    assert.ok(text.startsWith(base));

    const noPkg = assembleDispatchItems([base], null);
    assert.deepEqual(noPkg, [base]);
    const emptyAcc = assembleDispatchItems([base], { acceptance: [] });
    assert.deepEqual(emptyAcc, [base]);
  });
});
