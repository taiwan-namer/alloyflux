export type {
  CompletionStatus,
  EvidenceGrade,
  EvidenceLevel,
  EvidenceProvenance,
  FetchStatus,
  RawSearchHit,
  ResearchClaim,
  ResearchClaimType,
  ResearchCorpus,
  ResearchCost,
  ResearchDebugSnapshot,
  ResearchEvent,
  ResearchGateStatus,
  ResearchIntent,
  ResearchPlan,
  ResearchResult,
  ResearchSource,
  ResearchSupplyPath,
  ResearchVerdict,
} from "./types";

export { PHASE4_PRODUCT_MODELS } from "./types";
export {
  planResearch,
  formatDateInTimeZone,
  plannerQueryFingerprint,
  detectIntent,
  extractUserInstructionText,
  hasExplicitLiveDemand,
  isSummarizeOrTranslateOnly,
} from "./planner";
export {
  collectEventsFromHit,
  rankEventsWithDiversity,
  stripSearchSynthesisFromCorpus,
} from "./collector";
export {
  isSearchSynthesisEnabled,
  isSearchSynthesisExplicitlyOff,
  shouldEnableSearchSynthesis,
} from "./synthesis-flag";
export { gateEvidence } from "./gate";
export { formatVerdictInjection, shouldShowVerifiedBadge, measureInjectionBudget } from "./inject";
export {
  estimateTokensApprox,
  injectionMaxTokens,
  charsBudgetForTokens,
  DEFAULT_INJECTION_MAX_TOKENS,
} from "./token-budget";
export { sanitizeEvidenceText, wrapAsUntrustedEvidence, fingerprintQuery } from "./sanitize";
export {
  runResearchPipelineV2,
  isResearchPipelineV2Enabled,
  verdictToLegacyBundle,
  buildResearchFlowTrace,
  resolveResearchUserText,
  type PipelineOptions,
  type ChatTurn,
  type WebSearchMode,
} from "./pipeline";
export {
  getPreparedVerdict,
  isPlatformResearchDone,
  getResearchContext,
  runWithResearchContext,
  runWithResearchContextAsync,
} from "./context";
export { isResearchDebugEnabled, logResearchDebug } from "./debug";
export {
  attachResearchToDone,
  modelNeedsPlatformResearch,
  mockGatewayWithResearch,
} from "./gateway-contract";
export {
  verdictToResearchResult,
  geminiGroundingToResearchResult,
  completionFromGate,
} from "./contract";
export {
  createLiveBudget,
  checkLiveBudget,
  recordLiveUsage,
  combinedAnswerCap,
  isLiveE2EEnabled,
  DEFAULT_LIVE_BUDGET,
  type LiveTestMode,
  type LiveBudgetCounters,
} from "./live-budget";
export {
  validatePublicHttpsUrl,
  isBlockedIp,
  safeFetchText,
  safeFetchOnce,
  createDefaultPinnedConnect,
} from "./ssrf";
export type { SsrfDeps, SsrfPinnedConnect, SsrfPinnedConnectArgs } from "./ssrf";

import { needsWebResearch, shouldSkipLiveResearch } from "../web-research";
import {
  getPreparedVerdict,
  isPlatformResearchDone,
  runWithResearchContextAsync,
} from "./context";
import {
  extractUserInstructionText,
  hasExplicitLiveDemand,
} from "./instruction-text";
import {
  isResearchPipelineV2Enabled,
  resolveResearchUserText,
  runResearchPipelineV2,
  type ChatTurn,
  type WebSearchMode,
} from "./pipeline";
import { planResearch } from "./planner";
import type { ResearchSupplyPath, ResearchVerdict } from "./types";

/** 平台側只跑一次；供 Gateway 在 Node／local 前呼叫 */
export async function preparePlatformResearch(input: {
  messages: ChatTurn[];
  supplyPath: ResearchSupplyPath;
  signal?: AbortSignal;
  now?: Date;
  timeZone?: string;
  webSearchMode?: WebSearchMode;
}): Promise<ResearchVerdict | null> {
  if (!isResearchPipelineV2Enabled()) return null;
  const mode: WebSearchMode = input.webSearchMode ?? "auto";
  if (mode === "off") return null;

  const resolved = resolveResearchUserText(input.messages);
  if (!resolved.trim()) return null;

  if (mode !== "force") {
    // 與 Planner 同一剝離規則；確定不需查證（skip）直接跳過（0ms、省 Flash）。
    // 灰色地帶（general）則放行給 pipeline，由 Flash 自行判定搜尋或回 NO_SEARCH。
    const early = planResearch({ text: resolved, now: input.now, timeZone: input.timeZone });
    if (early.intent === "skip") return null;
    const instruction = extractUserInstructionText(resolved);
    if (
      early.intent !== "news" &&
      early.intent !== "factcheck" &&
      instruction &&
      !hasExplicitLiveDemand(instruction) &&
      shouldSkipLiveResearch(instruction) &&
      !needsWebResearch(instruction)
    ) {
      return null;
    }
  }

  return runResearchPipelineV2({
    messages: input.messages,
    supplyPath: input.supplyPath,
    signal: input.signal,
    now: input.now,
    timeZone: input.timeZone,
    webSearchMode: mode,
  });
}

/**
 * 將 AsyncGenerator 的每次 next 綁定到 Research Context，
 * 避免 Node→local failover 時 provider 重複搜尋。
 */
export async function* withPlatformResearchScope<T>(
  verdict: ResearchVerdict | null,
  supplyPath: ResearchSupplyPath,
  gen: AsyncGenerator<T>,
): AsyncGenerator<T> {
  if (!verdict) {
    yield* gen;
    return;
  }
  const ctx = {
    verdict,
    supplyPath,
    platformResearchDone: true,
  };
  const it = gen[Symbol.asyncIterator]();
  try {
    for (;;) {
      const step = await runWithResearchContextAsync(ctx, () => it.next());
      if (step.done) return;
      yield step.value;
    }
  } finally {
    // 外層 for-await 提早 break（例如會議室 JSON 閉合早停）時必須關閉內層 generator，
    // 否則 routeLocalCandidates 的 finally { releaseSourceLock(...) } 永遠不會執行，鎖會卡死 5 分鐘
    await runWithResearchContextAsync(ctx, () => it.return?.(undefined)).catch(() => {});
  }
}

/** provider 內：已有平台結果則重用 */
export function reusePreparedResearch(): ResearchVerdict | null {
  if (!isPlatformResearchDone()) return null;
  return getPreparedVerdict() ?? null;
}
