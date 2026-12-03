import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findModel } from "./models";
import {
  gptHostStyleBlock,
  isEvidenceOnlyWorkPackage,
  isGptStyleHostModel,
} from "./strategy-gpt-host";

describe("strategy-gpt-host", () => {
  it("辨識 OpenAI／Astra 為 GPT 風格主持", () => {
    assert.equal(isGptStyleHostModel(findModel("gpt-5.6-sol")), true);
    assert.equal(isGptStyleHostModel(findModel("gpt-6-astra")), true);
    assert.equal(isGptStyleHostModel(findModel("claude-opus-5-5-high")), false);
    assert.equal(isGptStyleHostModel(findModel("gemini-4-neon-high")), false);
    assert.equal(isGptStyleHostModel(null), false);
  });

  it("辨識唯讀／核對包", () => {
    assert.equal(
      isEvidenceOnlyWorkPackage({
        id: "wp-recon-1",
        goal: "靜態斷言 reconcile：補摘錄與口徑核對",
        scope: ["唯讀盤點"],
        acceptance: ["不改碼，僅用訊息回覆"],
      }),
      true,
    );
    assert.equal(
      isEvidenceOnlyWorkPackage({
        id: "wp-fix-1",
        goal: "修好秒停",
        scope: ["components/StrategyRoomView.tsx"],
        acceptance: ["按停止 1 秒內停止吐字"],
      }),
      false,
    );
  });

  it("風格塊含 residual／施工包約束", () => {
    const block = gptHostStyleBlock("Cursor");
    assert.match(block, /GPT 主持風格/);
    assert.match(block, /residual/);
    assert.match(block, /施工/);
    assert.match(block, /A／B／C/);
  });
});
