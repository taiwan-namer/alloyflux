/** C9／U1–U4：會議室 UX 純函式（可單測；不改注入／持久化格式）。 */

export const REPORT_FOCUS_MAX = 3;

export type ReportFocusToggleOk = { ok: true; next: string[]; action: "add" | "remove" };
export type ReportFocusToggleReject = {
  ok: false;
  reason: "at_limit";
  next: string[];
  action: "reject";
};
export type ReportFocusToggleResult = ReportFocusToggleOk | ReportFocusToggleReject;

/** 正規化 reportFocus id：僅 srep_ 開頭、去重、上限 max。 */
export function normalizeReportFocusIds(raw: unknown, max = REPORT_FOCUS_MAX): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of raw) {
    if (typeof x !== "string") continue;
    const id = x.trim();
    if (!id.startsWith("srep_") || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * U1：帶入／取消 reportFocus。已滿 max 時第 N+1 份採「拒絕」（不替換）。
 */
export function toggleReportFocus(
  current: string[],
  id: string,
  max = REPORT_FOCUS_MAX,
): ReportFocusToggleResult {
  const cur = normalizeReportFocusIds(current, max) ?? [];
  const rid = typeof id === "string" ? id.trim() : "";
  if (!rid.startsWith("srep_")) {
    return { ok: true, next: cur, action: "remove" };
  }
  if (cur.includes(rid)) {
    return { ok: true, next: cur.filter((x) => x !== rid), action: "remove" };
  }
  if (cur.length >= max) {
    return { ok: false, reason: "at_limit", next: cur, action: "reject" };
  }
  return { ok: true, next: [...cur, rid], action: "add" };
}

/** U2：輸入框是否應 disabled（關閉或生成中）。 */
export function isComposerDisabled(opts: { closed: boolean; generating: boolean }): boolean {
  return Boolean(opts.closed || opts.generating);
}

/** U2：模擬回答失敗並清除 generating 後，輸入框應解鎖。 */
export function composerUnlockedAfterFailure(generating: boolean): boolean {
  return !generating;
}

export type RoadmapProgress = {
  done: number;
  total: number;
  currentId: string | null;
  currentTitle: string | null;
};

/** U3：路線圖進度（完成數／總數／目前項目）— 與 RoadmapMiniBar 同源算法。 */
export function roadmapProgress(ledger: {
  items: { id: string; title: string; status: string }[];
  currentItemId?: string | null;
}): RoadmapProgress {
  const items = Array.isArray(ledger.items) ? ledger.items : [];
  const done = items.filter((i) => i.status === "done").length;
  const current =
    items.find((i) => i.id === ledger.currentItemId) ??
    items.find((i) => i.status === "in_progress") ??
    null;
  return {
    done,
    total: items.length,
    currentId: current?.id ?? null,
    currentTitle: current?.title ?? null,
  };
}

/**
 * U4：依捲動幾何更新 stickToBottom。
 * 內容未溢出仍算貼底；距底 < threshold 才跟隨；往上捲則暫停。
 */
export function updateStickToBottom(opts: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
  threshold?: number;
}): boolean {
  const threshold = opts.threshold ?? 80;
  const dist = opts.scrollHeight - opts.scrollTop - opts.clientHeight;
  const overflows = opts.scrollHeight > opts.clientHeight + 8;
  return !overflows || dist < threshold;
}

/** U4：僅在 stickToBottom 時自動捲到底。 */
export function shouldAutoScroll(stickToBottom: boolean): boolean {
  return Boolean(stickToBottom);
}
