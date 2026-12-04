/**
 * GPT7｜僅 GPT 使用的安全來源圖卡契約。
 * 資料僅來自結構化搜尋／grounding 結果，不從回答 Markdown 補造。
 */

export const GPT_SOURCE_CARDS_MAX = 8;

/** 測試可覆寫；未設定時預設開（仍僅 GPT 呈現分支使用） */
let sourceCardsTestOverride: boolean | null = null;

export function setGptSourceCardsEnabledForTests(enabled: boolean | null): void {
  sourceCardsTestOverride = enabled;
}

/**
 * NEXT_PUBLIC_GPT_SOURCE_CARDS=0 → 關閉。
 * 未設定 → true。Client 需重建才吃到 NEXT_PUBLIC_*。
 * 不影響 GPT3 depth／GPT4 context／GPT5 artifacts。
 */
export function isGptSourceCardsEnabled(): boolean {
  if (sourceCardsTestOverride !== null) return sourceCardsTestOverride;
  if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_GPT_SOURCE_CARDS === "0") {
    return false;
  }
  return true;
}

export type GptSourceCardRaw = {
  sourceId?: string;
  title: string;
  pageUrl: string;
  imageUrl?: string;
  imageAlt?: string;
};

export type GptSourceImageStatus =
  | "none"
  | "invalid"
  | "available"
  | "load_failed";

export type GptSourceCard = {
  key: string;
  title: string;
  domain: string;
  pageUrl: string;
  /** 僅當 pageUrl 通過 HTTPS 安全檢查 */
  pageHref: string | null;
  imageUrl: string | null;
  imageAlt: string;
  imageStatus: GptSourceImageStatus;
  imageFallbackReason: string | null;
};

export type GptSourceCardsBuildResult = {
  cards: GptSourceCard[];
  omitted: number;
  /** 是否顯示「尚有 N 筆未列出」 */
  omitHint: string | null;
};

function isIpv4Literal(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h === "0.0.0.0") return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  if (h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) {
    return true;
  }
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  return false;
}

/**
 * 僅接受無帳密的絕對 HTTPS URL。
 * 拒絕 javascript／data／file、協定相對、localhost、私有／loopback／link-local IP 字面值。
 * 非 DNS rebinding 防護（不做解析）。
 */
export function validatePublicHttpsUrl(
  raw: string | null | undefined,
): { ok: true; href: string; host: string } | { ok: false; code: string; message: string } {
  const t = (raw ?? "").trim();
  if (!t) return { ok: false, code: "EMPTY", message: "URL 為空" };
  if (t.startsWith("//")) {
    return { ok: false, code: "PROTOCOL_RELATIVE", message: "拒絕協定相對 URL" };
  }
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return { ok: false, code: "PARSE_FAIL", message: "無法解析 URL" };
  }
  if (u.protocol !== "https:") {
    return { ok: false, code: "NOT_HTTPS", message: `僅接受 https（收到 ${u.protocol}）` };
  }
  if (u.username || u.password) {
    return { ok: false, code: "HAS_CREDENTIALS", message: "拒絕含帳密的 URL" };
  }
  const host = u.hostname;
  if (!host) return { ok: false, code: "NO_HOST", message: "缺少 host" };
  if (isPrivateOrLocalHost(host)) {
    return { ok: false, code: "PRIVATE_OR_LOCAL", message: "拒絕 localhost／私有或 link-local 位址" };
  }
  // 明確拒絕常見危險 scheme 誤解析殘留
  if (/^(javascript|data|file):/i.test(t)) {
    return { ok: false, code: "DANGEROUS_SCHEME", message: "拒絕危險協定" };
  }
  return { ok: true, href: u.href, host };
}

export function domainOfHttpsUrl(href: string): string {
  try {
    return new URL(href).hostname || "來源";
  } catch {
    return "來源";
  }
}

/** 標題／說明一律當純文字；剔除控制字元 */
export function sanitizeSourceText(raw: string | null | undefined, fallback = ""): string {
  const t = (raw ?? "").replace(/[\u0000-\u001F\u007F]/g, "").trim();
  return t || fallback;
}

/**
 * 從結構化 grounding／Research 來源轉成圖卡輸入。
 * 不讀 Markdown、不猜測路徑。
 */
export function groundingToSourceCardInputs(
  sources: ReadonlyArray<{
    title?: string;
    uri?: string;
    pageUrl?: string;
    sourceId?: string;
    imageUrl?: string;
    imageAlt?: string;
  }>,
): GptSourceCardRaw[] {
  const out: GptSourceCardRaw[] = [];
  for (const s of sources) {
    const pageUrl = (s.pageUrl ?? s.uri ?? "").trim();
    if (!pageUrl) continue;
    out.push({
      sourceId: s.sourceId,
      title: sanitizeSourceText(s.title, pageUrl),
      pageUrl,
      imageUrl: s.imageUrl?.trim() || undefined,
      imageAlt: s.imageAlt?.trim() || undefined,
    });
  }
  return out;
}

/**
 * 建立來源卡：依 pageUrl 去重（保留首次）、最多 8 張。
 * 圖片欄：無圖→none；非法圖→invalid（頁面連結仍可保留）；合法圖→available（UI 須經同意才設 src）。
 */
export function buildGptSourceCards(
  rawSources: GptSourceCardRaw[],
  opts?: { max?: number },
): GptSourceCardsBuildResult {
  const max = opts?.max ?? GPT_SOURCE_CARDS_MAX;
  const seen = new Set<string>();
  const cards: GptSourceCard[] = [];
  let skippedDup = 0;
  let considered = 0;

  for (const raw of rawSources) {
    considered += 1;
    const page = validatePublicHttpsUrl(raw.pageUrl);
    const pageKey = page.ok ? page.href : `invalid:${raw.pageUrl}`;
    if (seen.has(pageKey)) {
      skippedDup += 1;
      continue;
    }
    seen.add(pageKey);

    if (cards.length >= max) {
      continue;
    }

    const title = sanitizeSourceText(raw.title, page.ok ? page.host : "來源");
    let imageUrl: string | null = null;
    let imageStatus: GptSourceImageStatus = "none";
    let imageFallbackReason: string | null = null;

    if (raw.imageUrl) {
      const img = validatePublicHttpsUrl(raw.imageUrl);
      if (img.ok) {
        imageUrl = img.href;
        imageStatus = "available";
      } else {
        imageStatus = "invalid";
        imageFallbackReason = `圖片 URL 不可用：${img.message}`;
      }
    } else {
      imageFallbackReason = "搜尋結果未提供圖片";
    }

    cards.push({
      key: raw.sourceId?.trim() || pageKey,
      title,
      domain: page.ok ? page.host : sanitizeSourceText(raw.pageUrl, "來源"),
      pageUrl: raw.pageUrl,
      pageHref: page.ok ? page.href : null,
      imageUrl,
      imageAlt: sanitizeSourceText(raw.imageAlt, title),
      imageStatus,
      imageFallbackReason,
    });
  }

  const uniqueEligible = seen.size;
  const omitted = Math.max(0, uniqueEligible - cards.length);
  const omitHint =
    omitted > 0 ? `尚有 ${omitted} 筆來源未列出（每則最多 ${max} 張來源卡）` : null;

  return { cards, omitted, omitHint };
}

/**
 * 禁止從模型文字中的圖片網址偽造工具來源。
 * 僅接受已結構化的 raw 列表；空列表 → 無卡。
 */
export function buildCardsFromToolSourcesOnly(
  toolSources: GptSourceCardRaw[] | null | undefined,
): GptSourceCardsBuildResult {
  if (!toolSources || toolSources.length === 0) {
    return { cards: [], omitted: 0, omitHint: null };
  }
  return buildGptSourceCards(toolSources);
}

/**
 * UI／測試共用：啟用遠端圖片 src（僅在使用者明確操作後呼叫）。
 * 無既有圖片允許清單政策 → 預設不自動設遠端 src。
 */
export function enableSourceCardImageSrc(card: GptSourceCard): {
  src: string | null;
  reason: string | null;
} {
  if (card.imageStatus !== "available" || !card.imageUrl) {
    return {
      src: null,
      reason: card.imageFallbackReason ?? "無合法圖片可載入",
    };
  }
  const again = validatePublicHttpsUrl(card.imageUrl);
  if (!again.ok) {
    return { src: null, reason: again.message };
  }
  return { src: again.href, reason: null };
}

export function markSourceCardImageFailed(card: GptSourceCard): GptSourceCard {
  return {
    ...card,
    imageStatus: "load_failed",
    imageFallbackReason: "來源圖片載入失敗",
  };
}
