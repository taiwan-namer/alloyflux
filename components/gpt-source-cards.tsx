"use client";

import { useState, type ReactNode } from "react";
import {
  type GptSourceCard,
  type GptSourceImageStatus,
} from "@/lib/gpt-source-card-contract";
import {
  applyEnableSourceCardImage,
  applySourceCardImageError,
  initialSourceCardImageUi,
  type SourceCardImageUiState,
} from "@/lib/gpt-source-card-present";

function imageFallbackLabel(card: GptSourceCard, ui: SourceCardImageUiState): string {
  if (ui.phase === "failed") {
    return ui.reason || "來源圖片載入失敗";
  }
  if (card.imageStatus === "none") return card.imageFallbackReason || "搜尋結果未提供圖片";
  if (card.imageStatus === "invalid") return card.imageFallbackReason || "圖片 URL 不可用";
  if (card.imageStatus === "load_failed") return "來源圖片載入失敗";
  return "尚無來源圖片";
}

function SourcePageLink({ card }: { card: GptSourceCard }): ReactNode {
  if (card.pageHref) {
    return (
      <a
        className="gpt-source-card-link"
        href={card.pageHref}
        target="_blank"
        rel="noopener noreferrer"
        title={card.pageHref}
      >
        開啟來源
      </a>
    );
  }
  return (
    <span className="gpt-source-card-link gpt-source-card-link-dead" title="來源連結不可用">
      來源連結不可用
    </span>
  );
}

function SourceCardImageArea({ card }: { card: GptSourceCard }): ReactNode {
  const [ui, setUi] = useState<SourceCardImageUiState>(() => initialSourceCardImageUi());
  const canOfferLoad = card.imageStatus === "available" && Boolean(card.imageUrl);
  const showRemote = canOfferLoad && ui.phase === "enabled" && ui.src;
  const showTextFallback =
    !canOfferLoad || ui.phase === "failed" || card.imageStatus === "load_failed";

  if (showRemote && ui.src) {
    return (
      <div className="gpt-source-card-media">
        {/* 僅在使用者明確啟用後才設遠端 src；不經 next/image 代理 */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          className="gpt-source-card-img"
          src={ui.src}
          alt={card.imageAlt}
          referrerPolicy="no-referrer"
          onError={() => setUi((prev) => applySourceCardImageError(card, prev))}
        />
      </div>
    );
  }

  if (canOfferLoad && ui.phase === "idle") {
    return (
      <div className="gpt-source-card-media gpt-source-card-media-placeholder">
        <span className="gpt-source-card-placeholder-label">來源配圖（未載入）</span>
        <button
          type="button"
          className="gpt-source-card-load-btn"
          onClick={() => setUi((prev) => applyEnableSourceCardImage(card, prev))}
        >
          載入來源圖片
        </button>
      </div>
    );
  }

  if (showTextFallback) {
    return (
      <div className="gpt-source-card-media gpt-source-card-media-fallback">
        <span className="gpt-source-card-fallback-text">{imageFallbackLabel(card, ui)}</span>
      </div>
    );
  }

  return null;
}

export function GptSourceCardView({ card }: { card: GptSourceCard }): ReactNode {
  return (
    <article className="gpt-source-card" data-key={card.key} data-image-status={card.imageStatus}>
      <div className="gpt-source-card-body">
        <div className="gpt-source-card-title">{card.title}</div>
        <div className="gpt-source-card-domain">{card.domain}</div>
        <SourcePageLink card={card} />
      </div>
      <SourceCardImageArea card={card} />
    </article>
  );
}

export function GptSourceCardsPanel({
  messageId,
  cards,
  omitHint,
  completionStatus,
  webSearchQueries,
}: {
  messageId: string;
  cards: GptSourceCard[];
  omitHint?: string | null;
  completionStatus?: string | null;
  webSearchQueries?: string[] | null;
}): ReactNode {
  if (!cards.length) return null;
  return (
    <details className="grounding-box gpt-source-cards-panel" data-message-id={messageId}>
      <summary className="grounding-title">
        參考來源（{cards.length}）
        {completionStatus && completionStatus !== "complete" ? ` · ${completionStatus}` : ""}
      </summary>
      <div className="gpt-source-cards" role="list">
        {cards.map((c) => (
          <div key={`${messageId}:${c.key}`} role="listitem">
            <GptSourceCardView card={c} />
          </div>
        ))}
      </div>
      {omitHint ? (
        <div className="gpt-source-cards-omit muted" style={{ fontSize: 11, marginTop: 6 }}>
          {omitHint}
        </div>
      ) : null}
      {webSearchQueries && webSearchQueries.length > 0 ? (
        <div className="muted" style={{ fontSize: 11, marginTop: 6 }}>
          搜尋詞：{webSearchQueries.join(" · ")}
        </div>
      ) : null}
    </details>
  );
}

/** 測試用：靜態描述（不含互動 state） */
export function describeGptSourceCardsForTest(cards: GptSourceCard[]): {
  titles: string[];
  domains: string[];
  pageHrefs: (string | null)[];
  imageStatuses: GptSourceImageStatus[];
  imageUrls: (string | null)[];
  initialImageSrcs: (string | null)[];
} {
  return {
    titles: cards.map((c) => c.title),
    domains: cards.map((c) => c.domain),
    pageHrefs: cards.map((c) => c.pageHref),
    imageStatuses: cards.map((c) => c.imageStatus),
    imageUrls: cards.map((c) => c.imageUrl),
    /** 無既有允許政策：初始不得帶遠端 src */
    initialImageSrcs: cards.map(() => null),
  };
}
