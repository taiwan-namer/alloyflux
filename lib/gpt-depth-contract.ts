/**
 * GPT3｜ChatGPT（category=chatgpt）低／中／高集中深度契約。
 *
 * 支援依據（程式既有，非產品別名）：
 * - `reasoningEffortFor`／Codex body `reasoning.effort` 型別為 low｜medium｜high
 * - 目錄 chatgpt 變體註解：Low／Medium／High 對應 reasoning.effort
 *
 * 不支援：xhigh／其他字串／物件等 → 具名拒絕，呼叫端不得打上游。
 * 缺省（舊請求未帶 effort）：明確預設 low。
 * 確認：僅當上游回報 effort 且與送出值一致時才標 confirmed；否則不得顯示「已確認生效」。
 */

export const GPT_DEPTH_CATEGORY = "chatgpt" as const;

/** Codex／既有 adapter 已接线的檔位（不得憑 openrouterId 等別名擴張） */
export const GPT_SUPPORTED_DEPTHS = ["low", "medium", "high"] as const;
export type GptDepth = (typeof GPT_SUPPORTED_DEPTHS)[number];

/** 舊 GPT 請求未提供檔位時的明確預設 */
export const GPT_DEPTH_DEFAULT: GptDepth = "low";

export const GPT_DEPTH_UNSUPPORTED_CODE = "GPT_DEPTH_UNSUPPORTED" as const;

export type GptDepthConfirmation = "unconfirmed" | "confirmed";

export type GptDepthResolveOk = {
  ok: true;
  depth: GptDepth;
  source: "explicit" | "deepThink" | "model" | "default";
};

export type GptDepthResolveErr = {
  ok: false;
  code: typeof GPT_DEPTH_UNSUPPORTED_CODE;
  message: string;
  requested: string;
};

export type GptDepthResolveResult = GptDepthResolveOk | GptDepthResolveErr;

export function isGptDepthCategory(category: string | null | undefined): boolean {
  return category === GPT_DEPTH_CATEGORY;
}

export function isGptSupportedDepth(value: unknown): value is GptDepth {
  return value === "low" || value === "medium" || value === "high";
}

function requestedToString(value: unknown): string {
  if (value === undefined) return "(undefined)";
  if (value === null) return "(null)";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 具名拒絕：不支援檔位（含 xhigh） */
export function rejectGptDepth(requested: unknown): GptDepthResolveErr {
  const requestedText = requestedToString(requested);
  return {
    ok: false,
    code: GPT_DEPTH_UNSUPPORTED_CODE,
    message: `GPT 深度檔位不受支援：${requestedText}（僅支援 low／medium／high）`,
    requested: requestedText,
  };
}

/**
 * 解析 GPT 深度請求。
 * - explicit `effort` 優先；不支援則拒絕（不靜默降級）
 * - 無 effort 且 deepThink=true → medium（舊 deepThink 相容）
 * - 否則用 modelEffort；仍無則 default low
 */
export function resolveGptDepth(input: {
  effort?: unknown;
  deepThink?: boolean;
  modelEffort?: unknown;
}): GptDepthResolveResult {
  if (input.effort !== undefined && input.effort !== null && input.effort !== "") {
    if (isGptSupportedDepth(input.effort)) {
      return { ok: true, depth: input.effort, source: "explicit" };
    }
    return rejectGptDepth(input.effort);
  }
  if (input.deepThink === true) {
    return { ok: true, depth: "medium", source: "deepThink" };
  }
  if (input.modelEffort !== undefined && input.modelEffort !== null && input.modelEffort !== "") {
    if (isGptSupportedDepth(input.modelEffort)) {
      return { ok: true, depth: input.modelEffort, source: "model" };
    }
    return rejectGptDepth(input.modelEffort);
  }
  return { ok: true, depth: GPT_DEPTH_DEFAULT, source: "default" };
}

/** 選單：家族可用檔位 ∩ 契約支援檔位 */
export function gptDepthMenuValues(familyEfforts: readonly string[]): GptDepth[] {
  const set = new Set(familyEfforts);
  return GPT_SUPPORTED_DEPTHS.filter((d) => set.has(d));
}

export function gptDepthMenuLabel(depth: GptDepth): string {
  if (depth === "medium") return "中檔";
  if (depth === "high") return "高檔";
  return "低檔";
}

/** 客戶端／API 序列化欄位（選單值＝序列化值） */
export function serializeGptDepth(depth: GptDepth): {
  effort: GptDepth;
  deepThink: boolean;
} {
  return {
    effort: depth,
    deepThink: depth === "medium" || depth === "high",
  };
}

/** 解析模型 id 尾綴中的深度（僅 low｜medium｜high） */
export function parseGptDepthFromModelId(modelId: string): GptDepth | null {
  const m = modelId.match(/-(low|medium|high)$/i);
  if (!m) return null;
  const v = m[1].toLowerCase();
  return isGptSupportedDepth(v) ? v : null;
}

/**
 * 由家族 + 深度組出目錄 model id。
 * 目錄慣例：low 常為無尾綴 id（如 gpt-6-astra）；medium／high 為 -medium／-high。
 */
export function resolveGptCatalogModelId(
  familyId: string,
  depth: GptDepth,
  catalogIds: readonly string[],
): string {
  const candidates =
    depth === "low"
      ? [familyId, `${familyId}-low`]
      : [`${familyId}-${depth}`, familyId];
  for (const id of candidates) {
    if (catalogIds.includes(id)) return id;
  }
  return candidates[0]!;
}

/** Adapter：寫入 Codex `reasoning.effort`（與選單／序列化同值） */
export function gptAdapterReasoningEffort(depth: GptDepth): GptDepth {
  return depth;
}

export function buildGptCodexReasoning(depth: GptDepth): {
  effort: GptDepth;
  summary: "auto";
} {
  return { effort: gptAdapterReasoningEffort(depth), summary: "auto" };
}

/**
 * 組裝 Codex body 的 reasoning 欄；不支援則拒絕且不呼叫 mockPost。
 * 測試用：mock 上游呼叫次數須為 0。
 */
export function applyGptDepthToCodexRequest(
  depthInput: unknown,
  mockPost: { calls: number; lastBody: Record<string, unknown> | null },
  baseBody: Record<string, unknown> = {},
):
  | { ok: true; depth: GptDepth; body: Record<string, unknown> }
  | { ok: false; error: GptDepthResolveErr; mockCalls: number } {
  if (!isGptSupportedDepth(depthInput)) {
    return { ok: false, error: rejectGptDepth(depthInput), mockCalls: mockPost.calls };
  }
  const body = {
    ...baseBody,
    reasoning: buildGptCodexReasoning(depthInput),
  };
  mockPost.calls += 1;
  mockPost.lastBody = body;
  return { ok: true, depth: depthInput, body };
}

/** 上游確認：必須回報 effort 且與送出值一致 */
export function confirmGptDepthFromUpstream(
  sent: GptDepth,
  upstreamReported: unknown,
): GptDepthConfirmation {
  if (upstreamReported === sent) return "confirmed";
  return "unconfirmed";
}

/**
 * 回覆標籤。未確認時不得出現「已確認生效」。
 * confirmed → 可標已確認；否則僅標已選／已送出。
 */
export function formatGptDepthLabel(input: {
  depth: GptDepth;
  confirmation: GptDepthConfirmation;
}): { text: string; confirmation: GptDepthConfirmation; showsConfirmedEffective: boolean } {
  const tier = gptDepthMenuLabel(input.depth);
  if (input.confirmation === "confirmed") {
    return {
      text: `${tier} · 已確認生效`,
      confirmation: "confirmed",
      showsConfirmedEffective: true,
    };
  }
  return {
    text: `${tier} · 已送出（未確認）`,
    confirmation: "unconfirmed",
    showsConfirmedEffective: false,
  };
}

export type GptDepthPipelineResult =
  | {
      ok: true;
      menu: GptDepth;
      serialized: { effort: GptDepth; deepThink: boolean };
      adapter: GptDepth;
      label: string;
      confirmation: GptDepthConfirmation;
      showsConfirmedEffective: boolean;
      mockCalls: number;
    }
  | {
      ok: false;
      code: typeof GPT_DEPTH_UNSUPPORTED_CODE;
      message: string;
      mockCalls: number;
    };

const SYNTHETIC_MESSAGE = "GPT3_DEPTH_CONTRACT_FIXED_SYNTHETIC_MESSAGE";

/** 固定合成訊息管線：選單→序列化→adapter→標籤／確認 */
export function runGptDepthContractPipeline(input: {
  menuDepth: unknown;
  upstreamReportedEffort?: unknown;
  mockPost?: { calls: number; lastBody: Record<string, unknown> | null };
  syntheticMessage?: string;
}): GptDepthPipelineResult & { syntheticMessage: string } {
  const syntheticMessage = input.syntheticMessage ?? SYNTHETIC_MESSAGE;
  const mock = input.mockPost ?? { calls: 0, lastBody: null };
  const resolved = resolveGptDepth({ effort: input.menuDepth });
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code,
      message: resolved.message,
      mockCalls: mock.calls,
      syntheticMessage,
    };
  }
  const serialized = serializeGptDepth(resolved.depth);
  const applied = applyGptDepthToCodexRequest(serialized.effort, mock, {
    model: "gpt-6-astra",
    input: syntheticMessage,
  });
  if (!applied.ok) {
    return {
      ok: false,
      code: applied.error.code,
      message: applied.error.message,
      mockCalls: applied.mockCalls,
      syntheticMessage,
    };
  }
  const confirmation = confirmGptDepthFromUpstream(
    applied.depth,
    input.upstreamReportedEffort,
  );
  const label = formatGptDepthLabel({ depth: applied.depth, confirmation });
  return {
    ok: true,
    menu: resolved.depth,
    serialized,
    adapter: applied.depth,
    label: label.text,
    confirmation: label.confirmation,
    showsConfirmedEffective: label.showsConfirmedEffective,
    mockCalls: mock.calls,
    syntheticMessage,
  };
}

/** 非 GPT：契約不適用；深度相關欄位應走既有路徑、前後不變 */
export function gptDepthContractApplies(category: string | null | undefined): boolean {
  return isGptDepthCategory(category);
}

/**
 * 非 GPT 固定案例快照（deepThink 路徑；契約不得改寫）。
 * 用於驗收：前後 request／display 差異數＝0。
 */
export function snapshotNonGptDepthCase(input: {
  category: string;
  modelId: string;
  deepThink: boolean;
  baseEffort: "low" | "medium" | "high" | null;
}): {
  category: string;
  contractApplies: false;
  request: { model: string; deepThink: boolean; effort?: undefined };
  display: { effort: "low" | "medium" | "high" | null; deepThink: boolean; labelSuffix: string | null };
} {
  const effort: "low" | "medium" | "high" | null =
    input.deepThink && input.baseEffort !== "high" ? "medium" : input.baseEffort;
  const deepThink = Boolean(input.deepThink);
  return {
    category: input.category,
    contractApplies: false,
    request: {
      model: input.modelId,
      deepThink,
      effort: undefined,
    },
    display: {
      effort,
      deepThink,
      labelSuffix: deepThink || effort === "medium" || effort === "high" ? "· 深度思考" : null,
    },
  };
}

export const NON_GPT_DEPTH_FIXED_CASES = [
  {
    category: "gemini",
    modelId: "gemini-3.8-flash-low",
    deepThink: false,
    baseEffort: "low" as const,
  },
  {
    category: "antigravity-claude",
    modelId: "agy-claude-opus-5-5-low",
    deepThink: true,
    baseEffort: "low" as const,
  },
  {
    category: "antigravity-gpt",
    modelId: "agy-gpt-oss-120b-medium",
    deepThink: false,
    baseEffort: "medium" as const,
  },
  {
    category: "grok",
    modelId: "grok-4.7",
    deepThink: false,
    baseEffort: null,
  },
  {
    category: "claude-api",
    modelId: "claude-opus-5-5-low",
    deepThink: true,
    baseEffort: "low" as const,
  },
  {
    category: "node-agent",
    modelId: "node-mock",
    deepThink: false,
    baseEffort: null,
  },
] as const;
