import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractStatePatchesFromMessages } from "./conversation-state";

describe("d4b memory hardConstraints gate", () => {
  it("案1 Markdown 星號半句：hardConstraints 新增 0", () => {
    const patch = extractStatePatchesFromMessages([
      {
        id: "u_md",
        role: "user",
        source: "web",
        content: "硬性約束：連 Markdown 星號都被截進去**",
      },
    ]);
    assert.equal((patch.hardConstraints || []).length, 0);
  });

  it("案2 單次不要一次跑 282 次：hardConstraints 新增 0", () => {
    const patch = extractStatePatchesFromMessages([
      {
        id: "u_282",
        role: "user",
        source: "web",
        content: "不要一次跑 282 次測試，這次就驗證三案即可。",
      },
    ]);
    assert.equal((patch.hardConstraints || []).length, 0);
  });

  it("案3 Cursor 派工不得…：hardConstraints 新增 0", () => {
    const byCursorPrefix = extractStatePatchesFromMessages([
      {
        id: "u_dispatch",
        role: "user",
        source: "cursor",
        content: "Cursor：不得 commit、不得 push、不得部署。請只交報告。",
      },
    ]);
    assert.equal((byCursorPrefix.hardConstraints || []).length, 0);

    const byReport = extractStatePatchesFromMessages([
      {
        id: "u_report",
        role: "user",
        source: "cursor",
        turnType: "report",
        content:
          "【cursor 本機自動執行回報｜binance｜exit=0】\n不得改產品碼。驗收自查已列。",
      },
    ]);
    assert.equal((byReport.hardConstraints || []).length, 0);
  });

  it("使用者明確禁止／必須完整句：hardConstraints 收入 1 筆", () => {
    const patch = extractStatePatchesFromMessages([
      {
        id: "u_ok",
        role: "user",
        source: "web",
        content: "禁止在未經驗收前對正式環境做任何部署。",
      },
    ]);
    assert.equal((patch.hardConstraints || []).length, 1);
    assert.match(patch.hardConstraints![0]!.text, /禁止.*正式環境.*部署/);
    assert.equal(patch.hardConstraints![0]!.provenance, "user");
    assert.equal(patch.hardConstraints![0]!.status, "confirmed");
  });
});
