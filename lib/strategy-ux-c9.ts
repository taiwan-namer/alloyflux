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

/**
 * UX5：會議室串流／離散事件貼底接點（StrategyRoomView.publishDrip／scrollIfSticky）。
 * stick=false 時不改 scrollTop（上捲閱讀）；stick=true 時捲到可達底部（scrollHeight-clientHeight）。
 */
export function applyStickyScroll(
  el: { scrollTop: number; scrollHeight: number; clientHeight: number } | null | undefined,
  stickToBottom: boolean,
): { applied: boolean; scrollTop: number; callCount: number } {
  if (!el || !stickToBottom) {
    return { applied: false, scrollTop: el?.scrollTop ?? 0, callCount: 0 };
  }
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  el.scrollTop = maxTop;
  return { applied: true, scrollTop: el.scrollTop, callCount: 1 };
}

/* ── UX8：上捲新內容提示／串流生命週期提示（無未讀數、無 online 宣稱）── */

/** 上捲閱讀中內容增長 → 顯示「有新內容／回到底部」（不計未讀數） */
export function noteContentArrivedWhileReading(
  stickToBottom: boolean,
  _hintWasVisible = false,
): boolean {
  if (stickToBottom) return false;
  return true;
}

/** 貼底幾何變化：回到底部則清提示 */
export function reconcileNewContentHintWithStick(
  stickToBottom: boolean,
  hintWasVisible: boolean,
): boolean {
  if (stickToBottom) return false;
  return hintWasVisible;
}

/**
 * 點提示回底：強制 stick、清提示、呼叫既有 applyStickyScroll。
 * 回傳 jumpCount（實際拉底次數，預期 1）。
 */
export function jumpToBottomFromNewContentHint(
  el: { scrollTop: number; scrollHeight: number; clientHeight: number } | null | undefined,
): {
  hintVisible: false;
  stickToBottom: true;
  jumpCount: number;
  scrollTop: number;
} {
  const r = applyStickyScroll(el, true);
  return {
    hintVisible: false,
    stickToBottom: true,
    jumpCount: r.callCount,
    scrollTop: r.scrollTop,
  };
}

/** 串流提示相位：只反映可觀測處理中／正常結束／失敗；正常結束≠斷線 */
export type StreamHintPhase = "idle" | "live" | "ended_ok" | "ended_fail";

export function reduceStreamHintPhase(
  phase: StreamHintPhase,
  event: { type: "start" } | { type: "end_ok" } | { type: "end_fail" } | { type: "reset" | "switch" },
): StreamHintPhase {
  switch (event.type) {
    case "start":
      return "live";
    case "end_ok":
      return "ended_ok";
    case "end_fail":
      return "ended_fail";
    case "reset":
    case "switch":
      return "idle";
    default:
      return phase;
  }
}

/** 失敗／斷線類提示：僅 ended_fail；ended_ok 必須 false */
export function streamFailureHintVisible(phase: StreamHintPhase): boolean {
  return phase === "ended_fail";
}

export function streamDisconnectHintVisible(phase: StreamHintPhase): boolean {
  return phase === "ended_fail";
}

/** 成功同步時間標籤；尚無紀錄 →「尚未同步」（不顯示假 online） */
export function formatLastSuccessLabel(lastSuccessAt: number | null | undefined): string {
  if (lastSuccessAt == null || !Number.isFinite(lastSuccessAt) || lastSuccessAt <= 0) {
    return "尚未同步";
  }
  try {
    return `上次同步 ${new Intl.DateTimeFormat("zh-TW", {
      timeZone: "Asia/Taipei",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(lastSuccessAt))}`;
  } catch {
    return `上次同步 ${lastSuccessAt}`;
  }
}
