import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveResearchUserText, runResearchPipelineV2 } from "./pipeline";
import { planResearch } from "./planner";

describe("resolveResearchUserText 追問上網查保留前文主題", () => {
  it("「有了啦 你上網查啊」補回前一則民眾黨開票主題", () => {
    const resolved = resolveResearchUserText([
      {
        role: "user",
        content: "目前已開票差不多幫我對比這次民眾黨成長幾席以及分析有達到民眾黨目標嗎",
      },
      { role: "assistant", content: "你指的是哪一場選舉？" },
      { role: "user", content: "有了啦 你上網查啊" },
    ]);
    assert.match(resolved, /民眾黨/);
    assert.match(resolved, /上網查/);
    const plan = planResearch({ text: resolved });
    assert.equal(plan.requireLive, true);
  });

  it("連兩輪催促「…都已經叫你查了2026-11/28ㄟ」略過純催促句並補回主體與日期", () => {
    const resolved = resolveResearchUserText([
      {
        role: "user",
        content: "目前已開票差不多幫我對比這次民眾黨成長幾席以及分析有達到民眾黨目標嗎",
      },
      { role: "assistant", content: "你指的是哪一場選舉？" },
      { role: "user", content: "有了啦 你上網查啊" },
      { role: "assistant", content: "檢索資料全是無關新聞" },
      { role: "user", content: "…都已經叫你查了2026-11/28ㄟ" },
    ]);
    assert.match(resolved, /民眾黨/);
    assert.match(resolved, /2026-11\/28/);
    const plan = planResearch({ text: resolved });
    assert.equal(plan.requireLive, true);
  });

  it("「你都沒查最新狀況」略過「?」並補回黃仁勳回歸主題", () => {
    const resolved = resolveResearchUserText([
      { role: "user", content: "你怎麼看黃仁勳回歸" },
      { role: "user", content: "?" },
      { role: "assistant", content: "我先更正..." },
      { role: "user", content: "你都沒查最新狀況" },
    ]);
    assert.match(resolved, /黃仁勳回歸/);
    assert.match(resolved, /最新狀況/);
    const plan = planResearch({ text: resolved });
    assert.equal(plan.requireLive, true);
  });

  it("選舉席次短問「這次民眾黨幾席」「2026九合一民眾黨幾席」直接觸發聯網查證", () => {
    assert.equal(planResearch({ text: "這次民眾黨幾席" }).requireLive, true);
    assert.equal(planResearch({ text: "2026民眾黨幾席" }).requireLive, true);
    assert.equal(planResearch({ text: "2026九合一民眾黨幾席" }).requireLive, true);
  });

  it("正常完整提問不額外拼接前文", () => {
    const resolved = resolveResearchUserText([
      { role: "user", content: "幫我分析台積電最新財報" },
      { role: "assistant", content: "以下是分析..." },
      { role: "user", content: "幫我計算一下台北到苗栗要多久，剛好是新竹下班時間，新竹會塞多久" },
    ]);
    assert.equal(resolved, "幫我計算一下台北到苗栗要多久，剛好是新竹下班時間，新竹會塞多久");
  });

  it("webSearchMode=off 一律跳過查證；force 即使一般短問也強制執行", async () => {
    const offVerdict = await runResearchPipelineV2({
      messages: [{ role: "user", content: "今天台積電最新新聞" }],
      webSearchMode: "off",
    });
    assert.equal(offVerdict.status, "skipped");
    assert.equal(offVerdict.plan.skipReason, "user_web_search_off");

    const forceVerdict = await runResearchPipelineV2({
      messages: [{ role: "user", content: "大巨蛋這週末誰開唱" }],
      webSearchMode: "force",
      mockHit: {
        brief: "大巨蛋本週末舉辦演唱會。",
        sources: [{ title: "中央社", uri: "https://www.cna.com.tw/news/amov/202611290001.aspx" }],
        queries: ["大巨蛋 這週末 演唱會"],
        pages: [
          {
            title: "中央社",
            uri: "https://www.cna.com.tw/news/amov/202611290001.aspx",
            excerpt: "台北大巨蛋本週末舉辦大型演唱會，官方已公告入場時間與交通資訊。",
            publishedAt: "2026-11-29",
            fetchStatus: "ok",
          },
        ],
        provider: "mock",
      },
    });
    assert.equal(forceVerdict.plan.requireLive, true);
    assert.notEqual(forceVerdict.status, "skipped");
  });
});
