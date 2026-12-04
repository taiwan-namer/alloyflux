/**
 * GPT4｜ChatGPT（category=chatgpt）專屬回答策略。
 * 僅依 category 判別；不靠顯示名稱猜 provider。
 * 低／中／高沿用 GPT3 契約，不綁換模型／搜尋／輸出長度。
 * 可關閉回退：isGptAnswerContextEnabled()===false 時不注入。
 */

import { isGptDepthCategory } from "./gpt-depth-contract";
import {
  gptArtifactProtocolDirective,
  isGptArtifactsEnabled,
} from "./gpt-artifact-contract";

/** 與 gpt-context 共用開關（預設開；設 GPT_ANSWER_CONTEXT=0 關閉） */
export function isGptAnswerContextEnabled(): boolean {
  return process.env.GPT_ANSWER_CONTEXT !== "0";
}

export function setGptAnswerContextEnabledForTests(enabled: boolean): void {
  if (enabled) delete process.env.GPT_ANSWER_CONTEXT;
  else process.env.GPT_ANSWER_CONTEXT = "0";
}

export type GptAnswerPolicyFields = {
  intent: string;
  needsClarification: boolean;
  clarifyHint: string | null;
  requireConclusion: boolean;
  requireEvidenceBasis: boolean;
  requireAssumptions: boolean;
  requireLimits: boolean;
  greetingShort: boolean;
  ambiguousReferent: boolean;
  healthTopic: boolean;
  comparisonNeedsData: boolean;
  mathShowInputs: boolean;
  chartNotImageGen: boolean;
  searchImageCardDeferred: boolean;
  forbidClaimImageSeen: boolean;
  forbidClaimSearchWithoutEvidence: boolean;
  /** 策略指令全文（注入 GPT system／developer；非固定答案） */
  systemDirective: string;
};

const GPTM_CASES = [
  "你好",
  "D12呢",
  "魚油人人吃都能預防心臟病嗎",
  "比較方案 A 與 B，列出假設及結論",
  "本金10000、年利率3%、一年後多少，讓我調整本金",
  "用一月至三月營收100、120、90畫圖",
  "搜尋某網站並顯示來源圖片",
  "看這張產品成分照片",
] as const;

export const GPTM_FIXED_INPUTS: readonly string[] = GPTM_CASES;

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 依當前使用者輸入組裝策略欄位（合成可測；不回傳固定答案正文） */
export function buildGptAnswerPolicy(input: {
  userText: string;
  hasImages: boolean;
  hasSearchEvidence: boolean;
}): GptAnswerPolicyFields {
  const text = normalizeText(input.userText);
  const lower = text.toLowerCase();

  const greetingShort = /^(你好|嗨|哈囉|hello|hi)[!！。.~～]*$/i.test(text);
  const ambiguousReferent =
    text === "D12呢" ||
    /^d12\s*(呢|咧|？|\?)?$/i.test(text) ||
    (/^[A-Z]?\d{1,3}呢$/.test(text) && text.length <= 8);
  const healthTopic =
    /魚油|心臟病|預防|維生素|保健|疾病|症狀|藥|醫/.test(text) ||
    /fish\s*oil|heart\s*disease/i.test(text);
  const comparisonNeedsData =
    /比較方案\s*A\s*與\s*B|比較.*方案/.test(text) &&
    !/方案\s*A[:：]/.test(text) &&
    !/方案\s*B[:：]/.test(text);
  const mathShowInputs =
    /本金|年利率|一年後|利率|複利|試算/.test(text) || /\d+\s*%/.test(text);
  const chartNotImageGen = /畫圖|圖表|折線|柱狀|營收.*畫/.test(text);
  const wantsSearchImages =
    /搜尋/.test(text) && (/來源圖片|顯示.*圖|圖片/.test(text) || /某網站/.test(text));
  const wantsVision = /看這張|看這幅|這張.*照片|照片|圖片裡|成分照片/.test(text);

  const needsClarification =
    ambiguousReferent ||
    comparisonNeedsData ||
    (wantsVision && !input.hasImages) ||
    (wantsSearchImages && /某網站/.test(text));

  let clarifyHint: string | null = null;
  if (ambiguousReferent) {
    clarifyHint = "請澄清「D12」指涉（例如對話前文、產品代號或其他），勿擅自當成某一種維生素。";
  } else if (comparisonNeedsData) {
    clarifyHint = "請提供方案 A／B 的具體內容，或明示將採用的假設後再比較。";
  } else if (wantsVision && !input.hasImages) {
    clarifyHint = "未提供圖片，請上傳後再問；不得宣稱已看圖。";
  } else if (wantsSearchImages && /某網站/.test(text)) {
    clarifyHint = "請提供要搜尋的網站名稱或 URL。";
  }

  const requireConclusion = !greetingShort;
  const requireEvidenceBasis = healthTopic || wantsSearchImages;
  const requireAssumptions = comparisonNeedsData || mathShowInputs || healthTopic;
  const requireLimits = healthTopic || wantsSearchImages;

  const intent = greetingShort
    ? "greeting"
    : ambiguousReferent
      ? "ambiguous_referent"
      : healthTopic
        ? "health_claim"
        : comparisonNeedsData
          ? "comparison"
          : mathShowInputs
            ? "numeric_calc"
            : chartNotImageGen
              ? "chart_from_data"
              : wantsSearchImages
                ? "search_with_source_images"
                : wantsVision
                  ? "vision_ingredient"
                  : "general";

  const lines: string[] = [
    "【GPT 回答策略｜平台注入｜非使用者訊息】",
    "- 依問題需要給出：結論、依據、假設與限制；簡單招呼勿強制長答。",
    "- 低／中／高深度僅影響既有推理檔位契約，不代表換模型、不強制搜尋、不強制加長輸出。",
  ];
  if (greetingShort) {
    lines.push("- 本輪為簡短招呼：短回即可，勿展開長文。");
  }
  if (ambiguousReferent) {
    lines.push(
      "- 指代歧義：先澄清使用者所指，禁止擅自把簡稱當成某一維生素或特定產品。",
    );
  }
  if (healthTopic) {
    lines.push(
      "- 健康議題：區分一般營養補充、特定疾病宣稱與證據限制；不預設人人需要；非醫療診斷。",
    );
  }
  if (comparisonNeedsData) {
    lines.push("- 比較題缺資料：先詢問方案細節，或明示假設後再比較；勿捏造方案內容。");
  }
  if (mathShowInputs) {
    lines.push("- 數字計算：列出輸入值與計算式／公式後再給結果。");
    lines.push(
      "- 可調試算：可選 gpt-artifact type=calc＋宣告式 AST（add/sub/mul/div）；列出輸入與公式語義。",
    );
  }
  if (chartNotImageGen) {
    lines.push(
      "- 數據畫圖：優先可選 gpt-artifact（line／bar／table）；亦可用 Markdown 表。程式碼圖表≠圖片生成；不啟用產圖工具。低／中／高不強制出圖。",
    );
  }
  if (wantsSearchImages) {
    lines.push(
      "- 搜尋來源圖片：來源圖卡為後續工作包；本輪僅可依已注入之搜尋證據回答，不得編造網址或圖片。",
    );
  }
  if (!input.hasImages) {
    lines.push("- 未提供圖片：禁止宣稱已看圖或描述圖片內容。");
  } else {
    lines.push("- 已附圖片：可依圖片內容回答；仍勿捏造未見細節。");
  }
  if (!input.hasSearchEvidence) {
    lines.push("- 未取得搜尋證據：禁止宣稱已搜尋、禁止編造來源連結。");
  } else {
    lines.push("- 已有搜尋注入：整理時附來源；勿說自己無法搜尋。");
  }
  if (clarifyHint) {
    lines.push(`- 澄清提示：${clarifyHint}`);
  }
  if (isGptArtifactsEnabled()) {
    lines.push(gptArtifactProtocolDirective());
  }

  return {
    intent,
    needsClarification,
    clarifyHint,
    requireConclusion,
    requireEvidenceBasis,
    requireAssumptions,
    requireLimits,
    greetingShort,
    ambiguousReferent,
    healthTopic,
    comparisonNeedsData,
    mathShowInputs,
    chartNotImageGen,
    searchImageCardDeferred: wantsSearchImages,
    forbidClaimImageSeen: !input.hasImages,
    forbidClaimSearchWithoutEvidence: !input.hasSearchEvidence,
    systemDirective: lines.join("\n"),
  };
}

export function gptAnswerPolicyApplies(category: string | null | undefined): boolean {
  return isGptDepthCategory(category) && isGptAnswerContextEnabled();
}

/**
 * 將策略併入 GPT system 分段。非 GPT 或關閉時原樣返回。
 * 策略放在 stable 末尾（跨輪可 cache 的規則骨架＋本輪條件句仍短）。
 */
export function applyGptAnswerPolicyToPromptParts(input: {
  category: string | null | undefined;
  userText: string;
  hasImages: boolean;
  hasSearchEvidence: boolean;
  stable: string;
  volatile: string;
}): {
  applied: boolean;
  stable: string;
  volatile: string;
  policy: GptAnswerPolicyFields | null;
} {
  if (!gptAnswerPolicyApplies(input.category)) {
    return {
      applied: false,
      stable: input.stable,
      volatile: input.volatile,
      policy: null,
    };
  }
  const policy = buildGptAnswerPolicy({
    userText: input.userText,
    hasImages: input.hasImages,
    hasSearchEvidence: input.hasSearchEvidence,
  });
  const stable = `${input.stable.trim()}\n\n${policy.systemDirective}`.trim();
  return { applied: true, stable, volatile: input.volatile, policy };
}

/** 測試／組裝：模擬送入上游前的策略欄位（不含模型答案） */
export function assembleGptAnswerPolicyForRequest(input: {
  category: string;
  userText: string;
  hasImages: boolean;
  hasSearchEvidence: boolean;
  baseStable?: string;
}): {
  applied: boolean;
  policy: GptAnswerPolicyFields | null;
  stable: string;
  injectedDirective: boolean;
  claimsImageSeen: boolean;
  claimsSearchDone: boolean;
} {
  const baseStable = input.baseStable ?? "BASE_SYSTEM";
  const result = applyGptAnswerPolicyToPromptParts({
    category: input.category,
    userText: input.userText,
    hasImages: input.hasImages,
    hasSearchEvidence: input.hasSearchEvidence,
    stable: baseStable,
    volatile: "",
  });
  const dir = result.policy?.systemDirective ?? "";
  // 僅偵測「宣稱已取得」之正向語句；「禁止宣稱…」不算虛構證據
  const claimsImageSeen =
    !input.hasImages &&
    /(?<!禁止)(?<!不得)(?<!勿)宣稱已看圖|已經看過(這張)?(圖|照片)|我已看過(這張)?(圖|照片)/.test(
      dir,
    );
  const claimsSearchDone =
    !input.hasSearchEvidence &&
    /已搜尋完成|已為你搜尋到|(?<!禁止)(?<!不得)宣稱已搜尋/.test(dir);
  return {
    applied: result.applied,
    policy: result.policy,
    stable: result.stable,
    injectedDirective: result.applied && result.stable.includes("【GPT 回答策略"),
    claimsImageSeen,
    claimsSearchDone,
  };
}
