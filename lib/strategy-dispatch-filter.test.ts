import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractReportFocusIdsFromText,
  isNoOpDispatchInstruction,
  isPlatformSelfReadInstruction,
  mergeReportFocusIds,
} from "./strategy-dispatch-filter";

describe("isPlatformSelfReadInstruction / isNoOpDispatchInstruction", () => {
  it("擋下卡住現場那類「平台調閱＋不新增 Cursor」長指令", () => {
    const text = `本回合由平台調閱 \`srep_8b3d582779cf420fa565\` 正文；不新增 Cursor 本機工作。

【驗收自查清單｜回報時逐條標 ✅／❌＋證據】
1. 兩個缺口均列入口、handler、認證與所有權接點
2. 固定未登入、本人與跨帳案例列預期狀態
3. message正常回合列最小mock接點`;
    assert.equal(isPlatformSelfReadInstruction(text), true);
    assert.equal(isNoOpDispatchInstruction(text), true);
    assert.deepEqual(extractReportFocusIdsFromText(text), ["srep_8b3d582779cf420fa565"]);
  });

  it("物件型 instructions 同樣擋下", () => {
    const item = {
      text: "平台直接調閱 srep_abc123 正文，不派 Cursor",
      itemId: "SEC8",
    };
    assert.equal(isNoOpDispatchInstruction(item), true);
    assert.deepEqual(extractReportFocusIdsFromText(item.text), ["srep_abc123"]);
  });

  it("真 Cursor 施工指令不擋", () => {
    const text =
      "Cursor：在 C:\\\\x 執行 wp-sec8-f9-local。先跑 git status --short，再實作並更新 opt_reports/sec8_f9_local.md。";
    assert.equal(isPlatformSelfReadInstruction(text), false);
    assert.equal(isNoOpDispatchInstruction(text), false);
  });

  it("短句「無需派工」仍擋", () => {
    assert.equal(isNoOpDispatchInstruction("無需派工"), true);
    assert.equal(isNoOpDispatchInstruction("僅向發起人彙總，不再自動派工"), true);
  });
});

describe("mergeReportFocusIds", () => {
  it("去重並上限 3", () => {
    assert.deepEqual(
      mergeReportFocusIds(
        ["srep_a", "srep_b"],
        ["srep_a", "srep_c", "srep_d"],
      ),
      ["srep_a", "srep_b", "srep_c"],
    );
  });
});
