/**
 * GPT7｜來源圖卡呈現決策（與 UI／測試共用）。
 * 僅結構化 grounding／Research 來源；不從 Markdown 補造。
 */

import { isGptDepthCategory } from "./gpt-depth-contract";
import {
  buildCardsFromToolSourcesOnly,
  enableSourceCardImageSrc,
  groundingToSourceCardInputs,
  isGptSourceCardsEnabled,
  type GptSourceCard,
  type GptSourceCardsBuildResult,
} from "./gpt-source-card-contract";

export type GptSourceCardPresentMode = "gpt-cards" | "legacy-chips" | "none";

export type GptSourceCardPresentResult = {
  mode: GptSourceCardPresentMode;
  messageId: string;
  cards: GptSourceCard[];
  omitHint: string | null;
  omitted: number;
  /** 供 legacy／summary 顯示的來源筆數（未建卡前的原始結構化筆數） */
  rawCount: number;
};

export type SourceLike = {
  title?: string;
  uri?: string;
  pageUrl?: string;
  sourceId?: string;
  imageUrl?: string;
  imageAlt?: string;
};

/**
 * 依訊息識別與 category 決定是否呈現 GPT 來源圖卡。
 * 開關關或非 chatgpt → legacy-chips（沿用既有 SourceChip）；無來源 → none。
 */
export function presentGptSourceCardsForMessage(opts: {
  messageId: string;
  category?: string | null;
  groundingSources?: ReadonlyArray<SourceLike> | null;
  /** 未傳則讀 isGptSourceCardsEnabled() */
  enableGptSourceCards?: boolean;
}): GptSourceCardPresentResult {
  const messageId = String(opts.messageId || "");
  const raw = opts.groundingSources ?? [];
  const rawCount = raw.length;
  if (rawCount === 0) {
    return {
      mode: "none",
      messageId,
      cards: [],
      omitHint: null,
      omitted: 0,
      rawCount: 0,
    };
  }

  const enabled =
    opts.enableGptSourceCards !== undefined
      ? opts.enableGptSourceCards
      : isGptSourceCardsEnabled();
  const gptBranch = enabled && isGptDepthCategory(opts.category);

  if (!gptBranch) {
    return {
      mode: "legacy-chips",
      messageId,
      cards: [],
      omitHint: null,
      omitted: 0,
      rawCount,
    };
  }

  const built = buildCardsFromToolSourcesOnly(groundingToSourceCardInputs(raw));
  return {
    mode: "gpt-cards",
    messageId,
    cards: built.cards,
    omitHint: built.omitHint,
    omitted: built.omitted,
    rawCount,
  };
}

/** 禁止從模型回答文字／Markdown 圖片語法偽造工具來源 */
export function presentFromModelTextOnly(_assistantMarkdown: string): GptSourceCardsBuildResult {
  return { cards: [], omitted: 0, omitHint: null };
}

/**
 * 兩則訊息來源隔離快照：A 的卡不得出現在 B。
 */
export function snapshotMessageSourceIsolation(
  messages: ReadonlyArray<{
    id: string;
    category?: string | null;
    groundingSources?: ReadonlyArray<SourceLike> | null;
  }>,
  enableGptSourceCards = true,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const m of messages) {
    const p = presentGptSourceCardsForMessage({
      messageId: m.id,
      category: m.category,
      groundingSources: m.groundingSources,
      enableGptSourceCards,
    });
    out[m.id] = p.cards.map((c) => c.pageHref ?? c.pageUrl);
  }
  return out;
}

/** 測試／UI 共用：圖片 slot 狀態機（預設不設遠端 src） */
export type SourceCardImageUiPhase = "idle" | "enabled" | "failed";

export type SourceCardImageUiState = {
  phase: SourceCardImageUiPhase;
  src: string | null;
  reason: string | null;
};

export function initialSourceCardImageUi(): SourceCardImageUiState {
  return { phase: "idle", src: null, reason: null };
}

export function applyEnableSourceCardImage(
  card: GptSourceCard,
  _prev: SourceCardImageUiState = initialSourceCardImageUi(),
): SourceCardImageUiState {
  const e = enableSourceCardImageSrc(card);
  if (!e.src) {
    return { phase: "failed", src: null, reason: e.reason };
  }
  return { phase: "enabled", src: e.src, reason: null };
}

export function applySourceCardImageError(
  card: GptSourceCard,
  _prev: SourceCardImageUiState,
): SourceCardImageUiState {
  return {
    phase: "failed",
    src: null,
    reason: card.imageFallbackReason ?? "來源圖片載入失敗",
  };
}
