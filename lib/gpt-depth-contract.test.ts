import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  GPT_DEPTH_DEFAULT,
  GPT_DEPTH_UNSUPPORTED_CODE,
  GPT_SUPPORTED_DEPTHS,
  NON_GPT_DEPTH_FIXED_CASES,
  applyGptDepthToCodexRequest,
  buildGptCodexReasoning,
  confirmGptDepthFromUpstream,
  formatGptDepthLabel,
  gptDepthContractApplies,
  gptDepthMenuValues,
  parseGptDepthFromModelId,
  resolveGptCatalogModelId,
  resolveGptDepth,
  runGptDepthContractPipeline,
  serializeGptDepth,
  snapshotNonGptDepthCase,
} from "./gpt-depth-contract";
import { MODELS } from "./models";
import { normalizeEffort, reasoningEffortFor } from "./providers";

const FIXED_MSG = "GPT3_DEPTH_CONTRACT_FIXED_SYNTHETIC_MESSAGE";

describe("GPT3 depth contract｜低／中／高集中契約", () => {
  it("選單僅暴露契約支援檔位 ∩ 家族檔位", () => {
    assert.deepEqual(gptDepthMenuValues(["low", "medium", "high", "xhigh"]), [
      "low",
      "medium",
      "high",
    ]);
    assert.deepEqual(gptDepthMenuValues(["low", "medium"]), ["low", "medium"]);
  });

  for (const depth of GPT_SUPPORTED_DEPTHS) {
    it(`固定合成訊息｜${depth}：選單＝序列化＝adapter＝標籤檔位一致`, () => {
      const mock = { calls: 0, lastBody: null as Record<string, unknown> | null };
      const result = runGptDepthContractPipeline({
        menuDepth: depth,
        upstreamReportedEffort: depth,
        mockPost: mock,
        syntheticMessage: FIXED_MSG,
      });
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.syntheticMessage, FIXED_MSG);
      assert.equal(result.menu, depth);
      assert.equal(result.serialized.effort, depth);
      assert.equal(result.adapter, depth);
      assert.equal(
        (mock.lastBody?.reasoning as { effort?: string } | undefined)?.effort,
        depth,
      );
      assert.equal(result.confirmation, "confirmed");
      assert.equal(result.showsConfirmedEffective, true);
      assert.match(result.label, new RegExp(depth === "low" ? "低檔" : depth === "medium" ? "中檔" : "高檔"));
      assert.equal(result.mockCalls, 1);
    });
  }

  it("不支援值 xhigh：具名拒絕且 mock 上游呼叫為 0", () => {
    const mock = { calls: 0, lastBody: null as Record<string, unknown> | null };
    const result = runGptDepthContractPipeline({
      menuDepth: "xhigh",
      mockPost: mock,
      syntheticMessage: FIXED_MSG,
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, GPT_DEPTH_UNSUPPORTED_CODE);
    assert.match(result.message, /不受支援/);
    assert.equal(result.mockCalls, 0);
    assert.equal(mock.calls, 0);
    assert.equal(mock.lastBody, null);
  });

  it("不支援值 illegal：具名拒絕且 mock 呼叫為 0", () => {
    const mock = { calls: 0, lastBody: null as Record<string, unknown> | null };
    const applied = applyGptDepthToCodexRequest("ultra", mock, { input: FIXED_MSG });
    assert.equal(applied.ok, false);
    if (applied.ok) return;
    assert.equal(applied.error.code, GPT_DEPTH_UNSUPPORTED_CODE);
    assert.equal(applied.mockCalls, 0);
    assert.equal(mock.calls, 0);
  });

  it("缺省檔位：明確預設 low（舊請求相容）", () => {
    const r = resolveGptDepth({});
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.depth, GPT_DEPTH_DEFAULT);
    assert.equal(r.source, "default");
    assert.equal(GPT_DEPTH_DEFAULT, "low");
  });

  it("非法檔位：resolve 具名錯誤", () => {
    const r = resolveGptDepth({ effort: "nope" });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.code, GPT_DEPTH_UNSUPPORTED_CODE);
  });

  it("無上游確認：不得顯示已確認生效", () => {
    const mock = { calls: 0, lastBody: null as Record<string, unknown> | null };
    const result = runGptDepthContractPipeline({
      menuDepth: "high",
      upstreamReportedEffort: undefined,
      mockPost: mock,
      syntheticMessage: FIXED_MSG,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.confirmation, "unconfirmed");
    assert.equal(result.showsConfirmedEffective, false);
    assert.doesNotMatch(result.label, /已確認生效/);
    assert.equal(confirmGptDepthFromUpstream("medium", null), "unconfirmed");
    assert.equal(confirmGptDepthFromUpstream("medium", "high"), "unconfirmed");
    const label = formatGptDepthLabel({ depth: "medium", confirmation: "unconfirmed" });
    assert.equal(label.showsConfirmedEffective, false);
  });

  it("舊 deepThink=true 且無 effort → medium", () => {
    const r = resolveGptDepth({ deepThink: true });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.depth, "medium");
    assert.equal(r.source, "deepThink");
  });

  it("序列化 deepThink 旗標與檔位一致", () => {
    assert.deepEqual(serializeGptDepth("low"), { effort: "low", deepThink: false });
    assert.deepEqual(serializeGptDepth("medium"), { effort: "medium", deepThink: true });
    assert.deepEqual(serializeGptDepth("high"), { effort: "high", deepThink: true });
  });

  it("adapter reasoning 與選單同值", () => {
    assert.deepEqual(buildGptCodexReasoning("high"), { effort: "high", summary: "auto" });
  });

  it("目錄 model id 解析：astra low／medium／high", () => {
    const ids = MODELS.filter((m) => m.category === "chatgpt").map((m) => m.id);
    assert.equal(resolveGptCatalogModelId("gpt-6-astra", "low", ids), "gpt-6-astra");
    assert.equal(resolveGptCatalogModelId("gpt-6-astra", "medium", ids), "gpt-6-astra-medium");
    assert.equal(resolveGptCatalogModelId("gpt-6-astra", "high", ids), "gpt-6-astra-high");
    assert.equal(parseGptDepthFromModelId("gpt-6-astra-high"), "high");
  });

  it("不得憑 openrouterId 別名擴張支援檔位（契約仍僅 low／medium／high）", () => {
    const astra = MODELS.find((m) => m.id === "gpt-6-astra");
    assert.ok(astra?.openrouterId);
    // 別名存在≠契約新增檔位
    assert.deepEqual([...GPT_SUPPORTED_DEPTHS], ["low", "medium", "high"]);
    const bad = resolveGptDepth({ effort: astra!.openrouterId });
    assert.equal(bad.ok, false);
  });
});

describe("GPT3 depth contract｜非 GPT provider 固定案例差異＝0", () => {
  const frozen = NON_GPT_DEPTH_FIXED_CASES.map((c) => snapshotNonGptDepthCase(c));

  for (const c of NON_GPT_DEPTH_FIXED_CASES) {
    it(`${c.category}：契約不適用且 request／display 與凍結快照差異為 0`, () => {
      assert.equal(gptDepthContractApplies(c.category), false);
      const now = snapshotNonGptDepthCase(c);
      const before = frozen.find((f) => f.category === c.category)!;
      assert.deepEqual(now.request, before.request);
      assert.deepEqual(now.display, before.display);
      let diffs = 0;
      if (JSON.stringify(now.request) !== JSON.stringify(before.request)) diffs += 1;
      if (JSON.stringify(now.display) !== JSON.stringify(before.display)) diffs += 1;
      assert.equal(diffs, 0);
    });
  }

  it("非 GPT 共用 normalizeEffort／reasoningEffortFor 行為未被本契約改寫", () => {
    // 既有靜默降級仍僅供非 GPT 路徑；契約模組不 export 改寫此二函式
    assert.equal(normalizeEffort(undefined), "low");
    assert.equal(normalizeEffort("xhigh"), "low");
    assert.equal(reasoningEffortFor("medium"), "medium");
    assert.equal(reasoningEffortFor("high"), "high");
  });
});
