import {
  fetchLiveResearchSearchHit,
  fetchPagesWithResolutions,
  type ResearchBundle,
} from "../web-research";
import { collectEventsFromHit } from "./collector";
import { attachDebugIfEnabled, isResearchDebugEnabled } from "./debug";
import { gateEvidence } from "./gate";
import { planResearch } from "./planner";
import { fingerprintQuery } from "./sanitize";
import type {
  RawSearchHit,
  ResearchDebugSnapshot,
  ResearchPlan,
  ResearchSupplyPath,
  ResearchVerdict,
} from "./types";

export type ChatTurn = { role: "user" | "assistant"; content: string };

/** 聯網查證模式：auto（預設：快篩＋灰色地帶交 Flash 判定）、force（強制聯網）、off（關閉聯網） */
export type WebSearchMode = "auto" | "force" | "off";

export type PipelineOptions = {
  messages: ChatTurn[];
  now?: Date;
  timeZone?: string;
  prefer?: { sourceId: string; creds: import("../oauth").OAuthCredentials };
  signal?: AbortSignal;
  supplyPath?: ResearchSupplyPath;
  requestId?: string;
  /** 聯網查證模式（預設 auto） */
  webSearchMode?: WebSearchMode;
  /** 測試用：完全不連網 */
  mockHit?: RawSearchHit | null;
  /** 測試用：強制搜尋錯誤 */
  mockError?: string;
};

export function isResearchPipelineV2Enabled(): boolean {
  const v = process.env.RESEARCH_PIPELINE?.trim().toLowerCase();
  if (v === "v1" || v === "legacy" || v === "0" || v === "off") return false;
  // 預設啟用 V2；設 RESEARCH_PIPELINE=v1 可回退
  return true;
}

const FOLLOWUP_SEARCH_NUDGE_RE =
  /上網查|幫我查|去查|查一下|查詢|查询|查查看|叫你查|沒查|沒有查|無法查|不能查|查不到|沒辦法查|能否查|能不能查|最新狀況|最新進度|最新結果|重查|再查|搜尋一下|搜一下|有了啦|你查|查了/;

const PURE_NUDGE_RE =
  /^(?:[?？!！.。…\s]+|(?:有了啦|對啊|那現在|目前呢|結果呢|你上網查啊|上網查啊?|你都沒查(?:最新狀況)?|幫我查(?:一下)?|去查(?:一下)?|查一下|再查一次)[?？!！.。…\s]*)$/;

function stripAttachmentBodies(text: string): string {
  return text
    .replace(/\n*--- \[附件檔案[:：][^\]]+\] ---[\s\S]*?(?:--- \[附件結束\] ---|$)/g, "")
    .trim();
}

/**
 * 解析要送進 Research Planner 的使用者查詢：
 * 若本輪為簡短追問／催促上網查（如「有了啦 你上網查啊」「…都已經叫你查了2026-11/28ㄟ」「你都沒查最新狀況」），
 * 自動補上前一則有實質主題的使用者提問，避免搜尋引擎只搜「上網查」而抓回無關新聞。
 */
export function resolveResearchUserText(messages: ChatTurn[]): string {
  const userMsgs = messages
    .filter((m) => m.role === "user")
    .map((m) => m.content?.trim() ?? "")
    .filter(Boolean);
  if (!userMsgs.length) return "";
  const last = userMsgs[userMsgs.length - 1]!;
  const isShortNudge =
    last.length <= 48 &&
    (FOLLOWUP_SEARCH_NUDGE_RE.test(last) || PURE_NUDGE_RE.test(last));
  if (!isShortNudge || userMsgs.length < 2) return last;

  for (let i = userMsgs.length - 2; i >= 0; i--) {
    const prev = stripAttachmentBodies(userMsgs[i]!);
    if (prev.length < 6) continue;
    if (PURE_NUDGE_RE.test(prev)) continue;
    if (prev.length <= 24 && FOLLOWUP_SEARCH_NUDGE_RE.test(prev)) continue;
    const clippedPrev = prev.length > 220 ? `${prev.slice(0, 220)}…` : prev;
    return `${clippedPrev}\n（使用者追問：${last}）`;
  }
  return last;
}

function composeLiveQuery(plan: ResearchPlan): string {
  const primary = plan.queries[0] || plan.rawUserQuery;
  const subQueries = plan.queries.slice(1);
  const subHint =
    subQueries.length > 0
      ? `\n【建議同步交叉檢索（含英文精準詞）】${subQueries.join(" ｜ ")}`
      : "";
  const cover =
    plan.coverageHints.length > 0
      ? `\n【盡量涵蓋不同主題，勿只報單一熱點】${plan.coverageHints.join("；")}`
      : "";
  const window = plan.timeWindow
    ? `\n【時間窗】${plan.timeWindow.fromIso}～${plan.timeWindow.toIso}，優先近 ${plan.timeWindow.preferRecentHours} 小時內重要事件`
    : "";
  if (plan.intent === "factcheck") {
    return `${primary}${subHint}${window}${cover}\n【深度查證要求】請拆解多組中英文精準關鍵字交叉核對官方原文、最新進度（含 2025–2026 最新法院卷宗 Dkt.／文件改版）、精確法條／API 參數名稱、費率門檻與角色分工；若點名的文章本身僅為短訊或未出現提問中的預設分類詞，請寫明其真實篇幅並對照原始官方出處補齊正確用語。`;
  }
  return `${primary}${subHint}${window}${cover}\n【多事件並列】若同窗內有多起重大新聞請條列，保留「尚未確認」等限定條件。`;
}

async function liveFetchHit(
  plan: ResearchPlan,
  opts: PipelineOptions,
  extra?: { forceSearch?: boolean; allowNoSearch?: boolean },
): Promise<{ hit: RawSearchHit | null; modelCallCount: number; error?: string; declinedByModel?: boolean }> {
  let modelCallCount = 0;
  try {
    const q = extra?.allowNoSearch ? plan.rawUserQuery : composeLiveQuery(plan);
    modelCallCount += 1; // Flash / search（層 1，未經 V1 700 字／3 頁截斷）
    const searchHit = await fetchLiveResearchSearchHit(q, {
      prefer: opts.prefer,
      signal: opts.signal,
      forceSearch: extra?.forceSearch,
      allowNoSearch: extra?.allowNoSearch,
    });
    if (!searchHit) {
      if (extra?.allowNoSearch) {
        return { hit: null, modelCallCount, declinedByModel: true };
      }
      return { hit: null, modelCallCount, error: "live_search_hit_null" };
    }

    // 層 2：由 V2 plan.limits.maxPages 控制（預設 4），傳入原始問題供官網優先排序，並回填轉址後的真實 URL
    const { pages, resolvedByOriginalUri } = await fetchPagesWithResolutions(
      searchHit.sources,
      opts.signal,
      plan.limits.maxPages,
      plan.rawUserQuery,
    );

    const hit: RawSearchHit = {
      brief: searchHit.brief, // Flash 原文；Collector 不以 brief 當 article_body
      sources: searchHit.sources.map((s) => ({
        title: s.title,
        uri: s.uri,
        originalUrl: s.uri,
        resolvedUrl: resolvedByOriginalUri.get(s.uri),
      })),
      queries: searchHit.queries.length ? searchHit.queries : plan.queries,
      pages: pages.map((p) => ({
        title: p.title,
        uri: p.uri,
        excerpt: p.excerpt,
        publishedAt: p.publishedAt,
        originalUrl: p.originalUrl || p.uri,
        resolvedUrl: p.resolvedUrl || p.uri,
        fetchStatus: p.fetchStatus ?? "ok",
        htmlPath: p.htmlPath,
        htmlSha256: p.htmlSha256,
      })),
      provider: searchHit.provider,
      rawGroundingSupports: searchHit.rawGroundingSupports ?? [],
      limitations: [
        "grounding_partial_serp",
        "published_at_often_missing_from_grounding",
        "brief_is_flash_summary_not_full_serp",
        "flash_brief_is_search_snippet_not_article_body",
        "raw_grounding_supports_logged_synthesis_deferred",
      ],
    };
    return { hit, modelCallCount };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (opts.signal?.aborted) throw e;
    return { hit: null, modelCallCount, error: msg.slice(0, 200) };
  }
}

function buildDebugSnapshot(input: {
  requestId: string;
  supplyPath: ResearchSupplyPath;
  plan: ResearchPlan;
  verdict: ResearchVerdict;
  durationMs: number;
  modelCallCount: number;
}): ResearchDebugSnapshot {
  const { plan, verdict } = input;
  const corpus = verdict.corpus;
  return {
    requestId: input.requestId,
    supplyPath: input.supplyPath,
    plan: {
      intent: plan.intent,
      requireLive: plan.requireLive,
      timeWindow: plan.timeWindow,
      queryCount: plan.queries.length,
      coverageHints: plan.coverageHints,
      queryFingerprint: fingerprintQuery(plan.queries.join("|") || plan.rawUserQuery),
    },
    searchProvider: corpus?.searchProvider,
    rawSourceCount: corpus?.stats.rawSourceCount ?? 0,
    pagesFetched: corpus?.pagesFetched ?? 0,
    eventCount: corpus?.events.length ?? 0,
    claimCount: corpus?.events.reduce((n, e) => n + e.claims.length, 0) ?? 0,
    dedupedSources: corpus?.stats.dedupedSourceCount ?? 0,
    truncatedEvents: corpus?.stats.truncatedEvents ?? 0,
    injectedEventIds: corpus?.events.map((e) => e.eventId) ?? [],
    injectedSourceIds: corpus?.sources.slice(0, 12).map((s) => s.sourceId) ?? [],
    excludedEvents: (corpus?.stats.excluded ?? []).map((e) => ({
      eventId: e.eventId,
      reason: e.reason,
    })),
    gateStatus: verdict.status,
    warnings: verdict.warnings.slice(0, 12),
    limitations: corpus?.limitations.slice(0, 8) ?? [],
    durationMs: input.durationMs,
    modelCallCount: input.modelCallCount,
    flashCalls: input.modelCallCount,
  };
}

/** Mock／Debug：可追溯事件流失統計（不含秘密與使用者原文） */
export function buildResearchFlowTrace(verdict: ResearchVerdict): {
  rawSourceCount: number;
  pagesFetched: number;
  eventCount: number;
  dedupedEventCount: number;
  excludedEvents: { eventId: string; reason: string }[];
  injectedEventIds: string[];
  injectedSourceIds: string[];
  gateStatus: string;
  warnings: string[];
  showVerifiedBadge: boolean;
} {
  const c = verdict.corpus;
  return {
    rawSourceCount: c?.stats.rawSourceCount ?? 0,
    pagesFetched: c?.pagesFetched ?? 0,
    eventCount: c?.events.length ?? 0,
    dedupedEventCount: c?.stats.dedupedEventCount ?? 0,
    excludedEvents: c?.stats.excluded.map((e) => ({ eventId: e.eventId, reason: e.reason })) ?? [],
    injectedEventIds: c?.events.map((e) => e.eventId) ?? [],
    injectedSourceIds: c?.sources.slice(0, 12).map((s) => s.sourceId) ?? [],
    gateStatus: verdict.status,
    warnings: verdict.warnings,
    showVerifiedBadge: verdict.showVerifiedBadge,
  };
}

/**
 * Research Pipeline V2 主入口（規則 Planner → Collector → Gate）
 */
export async function runResearchPipelineV2(opts: PipelineOptions): Promise<ResearchVerdict> {
  const started = Date.now();
  const requestId = opts.requestId || crypto.randomUUID();
  const supplyPath = opts.supplyPath ?? "unknown";
  const mode: WebSearchMode = opts.webSearchMode ?? "auto";
  const text = resolveResearchUserText(opts.messages);
  let plan = planResearch({ text, now: opts.now, timeZone: opts.timeZone });

  if (mode === "off") {
    const skippedPlan: ResearchPlan = {
      ...plan,
      intent: "skip",
      requireLive: false,
      skipReason: "user_web_search_off",
    };
    const verdict = gateEvidence({ plan: skippedPlan, corpus: null });
    return attachDebugIfEnabled(
      verdict,
      buildDebugSnapshot({
        requestId,
        supplyPath,
        plan: skippedPlan,
        verdict,
        durationMs: Date.now() - started,
        modelCallCount: 0,
      }),
    );
  }

  const isForced = mode === "force" && Boolean(text.trim());
  const isGreyZoneAuto =
    mode === "auto" &&
    plan.intent === "general" &&
    !plan.requireLive &&
    opts.mockHit === undefined &&
    !opts.mockError &&
    Boolean(text.trim());

  if (isForced && (!plan.requireLive || plan.intent === "skip")) {
    plan = {
      ...plan,
      intent: "news",
      requireLive: true,
      skipReason: undefined,
      queries: plan.queries.length ? plan.queries : [text.trim()],
    };
  }

  if (!isGreyZoneAuto && (!plan.requireLive || plan.intent === "skip")) {
    const verdict = gateEvidence({ plan, corpus: null });
    const snap = buildDebugSnapshot({
      requestId,
      supplyPath,
      plan,
      verdict,
      durationMs: Date.now() - started,
      modelCallCount: 0,
    });
    return attachDebugIfEnabled(verdict, snap);
  }

  let hit: RawSearchHit | null = null;
  let modelCallCount = 0;
  let errorMessage: string | undefined;

  if (opts.mockError) {
    errorMessage = opts.mockError;
  } else if (opts.mockHit !== undefined) {
    hit = opts.mockHit;
  } else {
    const live = await liveFetchHit(plan, opts, {
      forceSearch: isForced,
      allowNoSearch: isGreyZoneAuto,
    });
    hit = live.hit;
    modelCallCount = live.modelCallCount;
    errorMessage = live.error;
    // 灰色地帶由 Flash 判定不需查證（NO_SEARCH）→ 乾淨 skip，不報查證失敗
    if (isGreyZoneAuto && live.declinedByModel) {
      const skippedPlan: ResearchPlan = {
        ...plan,
        intent: "general",
        requireLive: false,
        skipReason: "flash_no_search",
      };
      const verdict = gateEvidence({ plan: skippedPlan, corpus: null });
      return attachDebugIfEnabled(
        verdict,
        buildDebugSnapshot({
          requestId,
          supplyPath,
          plan: skippedPlan,
          verdict,
          durationMs: Date.now() - started,
          modelCallCount,
        }),
      );
    }
    if (isGreyZoneAuto && hit) {
      plan = {
        ...plan,
        intent: "general",
        requireLive: true,
        skipReason: undefined,
        queries: hit.queries.length ? hit.queries : [text.trim()],
      };
    }
  }

  const corpus = hit
    ? collectEventsFromHit(plan, hit, {
        now: opts.now,
        autoSynthesisFallback: true,
      })
    : null;
  const verdict = gateEvidence({ plan, corpus, errorMessage });
  const snap = buildDebugSnapshot({
    requestId,
    supplyPath,
    plan,
    verdict,
    durationMs: Date.now() - started,
    modelCallCount,
  });

  if (isResearchDebugEnabled() && !verdict.debug) {
    return attachDebugIfEnabled(verdict, snap);
  }
  return attachDebugIfEnabled(verdict, snap);
}

/** 轉成舊 ResearchBundle，供 groundingSources 合併；failed 不轉 */
export function verdictToLegacyBundle(verdict: ResearchVerdict): ResearchBundle | null {
  if (!verdict.corpus || (verdict.status !== "ok" && verdict.status !== "partial")) return null;
  const c = verdict.corpus;
  return {
    brief: c.events.map((e) => e.title).join("；").slice(0, 500) || "（結構化事件）",
    sources: c.sources.map((s) => ({ title: s.title, uri: s.uri })),
    queries: c.queriesUsed,
    pages: c.sources
      .filter((s) => s.excerpt)
      .slice(0, c.plan.limits.maxPages)
      .map((s) => ({ title: s.title, uri: s.uri, excerpt: s.excerpt! })),
  };
}
