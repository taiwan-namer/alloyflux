import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  asksFromSummary,
  extractDecisionAsksFromReply,
  normalizeSuggestedAsks,
  resolveSuggestedAsks,
} from "./strategy-suggested-asks";

const SUMMARY =
  "帳本22/23限定範圍完成。E-DATA-REPAIR-02接受離線入口及安全交付：9測與CLI退出0。真實行情仍22根預期／0命中，A點blocked、收益null。E-DATA-E2E-03開始隔離合成輸入的重播測試；不代表現行掛接完成。";

describe("摘要問句", () => {
  it("從摘要點名目前項目與缺口，不用泛用盤點句", () => {
    const asks = asksFromSummary(SUMMARY);
    assert.ok(asks.length >= 2);
    assert.ok(asks.some((s) => s.includes("E-DATA-E2E-03")));
    assert.ok(asks.some((s) => s.includes("E-DATA-REPAIR-02")));
    assert.equal(asks.some((s) => s.includes("請盤點目前")), false);
  });

  it("空摘要沒有問句", () => {
    assert.deepEqual(asksFromSummary("  "), []);
  });

  it("只留下可點的短句", () => {
    const out = normalizeSuggestedAsks(["太短", "請核對 E-DATA-E2E-03 還沒完成的重播", "請核對 E-DATA-E2E-03 還沒完成的重播", "x".repeat(90)]);
    assert.deepEqual(out, ["請核對 E-DATA-E2E-03 還沒完成的重播"]);
  });
});

describe("決策選項後援", () => {
  it("從判定正文抽出 SEC15 A／B／C", () => {
    const reply = `### 判定
SEC11 合成還原演練通過：正常還原 COUNT／SHA／約束差異 0。
帳本推進至 20/21 完成；僅 SEC15 暫掛。
SEC15 請選：**A** 提供去敏部署設定與版本證據，僅離線核對；**B** 指定測試部署及授權範圍，先規劃 testnet 驗證；**C** 保留暫掛。正式上線驗收仍未成立。`;
    const asks = extractDecisionAsksFromReply(reply);
    assert.equal(asks.length, 3);
    assert.match(asks[0]!, /^選A：/);
    assert.match(asks[1]!, /^選B：/);
    assert.match(asks[2]!, /^選擇?C：/);
    assert.ok(asks[0]!.includes("離線核對"));
    assert.ok(asks[1]!.includes("testnet"));
    assert.ok(asks[2]!.includes("暫掛"));
  });

  it("JSON 有值時不覆寫；JSON 空才用正文", () => {
    const reply = "請選：A 只做離線核對；B 先規劃 testnet；C 保留暫掛。";
    assert.deepEqual(resolveSuggestedAsks(["選A：沿用既有授權施工"], reply), ["選A：沿用既有授權施工"]);
    const fromReply = resolveSuggestedAsks([], reply);
    assert.equal(fromReply.length, 3);
    assert.match(fromReply[0]!, /^選A：/);
  });
});
