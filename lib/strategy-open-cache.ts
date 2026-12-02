import type { StrategySessionDetail, StrategySessionMessage } from "@/components/strategy-types";

const COMPLETION_RANK: Record<string, number> = {
  failed: 0,
  aborted: 1,
  partial: 2,
  degraded: 3,
  ok: 4,
};

/** `createdAt:id` 游標比較；較新為正 */
export function compareStrategyMessageCursor(a: string, b: string): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const [atA, idA = ""] = a.split(":");
  const [atB, idB = ""] = b.split(":");
  const nA = Number(atA) || 0;
  const nB = Number(atB) || 0;
  if (nA !== nB) return nA - nB;
  return String(idA).localeCompare(String(idB));
}

export function strategyMessageCursor(m: Pick<StrategySessionMessage, "id" | "createdAt">): string {
  return `${m.createdAt || 0}:${m.id}`;
}

export function newestStrategyMessageCursor(messages: StrategySessionMessage[] | undefined): string {
  let newest = "";
  for (const m of messages ?? []) {
    const c = strategyMessageCursor(m);
    if (!newest || compareStrategyMessageCursor(c, newest) > 0) newest = c;
  }
  return newest;
}

function completionRank(status: StrategySessionMessage["completionStatus"]): number {
  if (!status) return 3; // 無狀態視為接近完成（舊資料）
  return COMPLETION_RANK[status] ?? 2;
}

/** 同 id：保留較完整／較長的那一則，避免 partial 蓋掉 ok */
export function preferStrategyMessage(
  a: StrategySessionMessage,
  b: StrategySessionMessage,
): StrategySessionMessage {
  const ra = completionRank(a.completionStatus);
  const rb = completionRank(b.completionStatus);
  if (ra !== rb) return ra >= rb ? a : b;
  const la = (a.content || "").length;
  const lb = (b.content || "").length;
  if (la !== lb) return la >= lb ? a : b;
  return a;
}

export function mergeStrategyMessages(
  previous: StrategySessionMessage[],
  incoming: StrategySessionMessage[],
): StrategySessionMessage[] {
  const byId = new Map<string, StrategySessionMessage>();
  for (const m of previous) byId.set(m.id, m);
  for (const m of incoming) {
    const prev = byId.get(m.id);
    byId.set(m.id, prev ? preferStrategyMessage(m, prev) : m);
  }
  return [...byId.values()].sort((a, b) => {
    const dt = (a.createdAt || 0) - (b.createdAt || 0);
    return dt !== 0 ? dt : String(a.id).localeCompare(String(b.id));
  });
}

export type StrategySnapshotFreshness = {
  newestCursor: string;
  messageTotal: number;
  updatedAt: number;
  contentChars: number;
};

export function strategySnapshotFreshness(detail: StrategySessionDetail): StrategySnapshotFreshness {
  const messages = detail.messages ?? [];
  return {
    newestCursor: newestStrategyMessageCursor(messages),
    messageTotal:
      typeof detail.messageTotal === "number" && Number.isFinite(detail.messageTotal)
        ? detail.messageTotal
        : messages.length,
    updatedAt: detail.session?.updatedAt ?? 0,
    contentChars: messages.reduce((n, m) => n + (m.content?.length ?? 0), 0),
  };
}

/**
 * incoming 是否至少與 existing 一樣新（可寫入快取）。
 * 拒絕「較舊 snapshot 覆寫較新快取」——手機重開常見根因。
 */
export function isStrategySnapshotAtLeastAsFresh(
  incoming: StrategySessionDetail,
  existing: StrategySessionDetail,
): boolean {
  const a = strategySnapshotFreshness(incoming);
  const b = strategySnapshotFreshness(existing);
  const cmp = compareStrategyMessageCursor(a.newestCursor, b.newestCursor);
  if (cmp !== 0) return cmp > 0;
  if (a.messageTotal !== b.messageTotal) return a.messageTotal >= b.messageTotal;
  if (a.contentChars !== b.contentChars) return a.contentChars >= b.contentChars;
  return a.updatedAt >= b.updatedAt;
}

/** 服務端可比較 watermark：session.updatedAt（非客戶端到達時間） */
export function strategyDetailVersion(detail: StrategySessionDetail | null | undefined): number {
  const v = detail?.session?.updatedAt;
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** sync 回應 watermark：優先 top-level updatedAt（maxUpdatedAt） */
export function strategySyncPatchVersion(patch: {
  updatedAt?: number;
  session?: { updatedAt?: number };
}): number {
  const top = Number(patch.updatedAt);
  if (Number.isFinite(top) && top > 0) return top;
  const sess = Number(patch.session?.updatedAt);
  return Number.isFinite(sess) && sess > 0 ? sess : 0;
}

/** 帳本／工作包新鮮度：items／brief 的 max(updatedAt)；無則 0 */
export function strategyLedgerVersion(
  ledger: StrategySessionDetail["ledger"] | null | undefined,
): number {
  if (!ledger) return 0;
  let max = 0;
  const briefAt = Number(ledger.brief?.updatedAt);
  if (Number.isFinite(briefAt)) max = Math.max(max, briefAt);
  for (const it of ledger.items ?? []) {
    const at = Number(it.updatedAt);
    if (Number.isFinite(at)) max = Math.max(max, at);
  }
  return max;
}

export function strategyWorkPackageId(
  ledger: StrategySessionDetail["ledger"] | null | undefined,
): string | null {
  const id = ledger?.currentPackage?.id;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

/** 有項目 → 空項目：視為主動清空，不得被 ledgerVersion 單調規則擋成「舊空帳本」。 */
export function isLedgerClearTransition(
  prev: StrategySessionDetail["ledger"] | null | undefined,
  incoming: StrategySessionDetail["ledger"] | null | undefined,
): boolean {
  const prevN = prev?.items?.length ?? 0;
  const nextN = incoming?.items?.length ?? 0;
  return prevN > 0 && nextN === 0;
}

/**
 * 同房是否接受 incoming snapshot（回頁／poll／open）。
 * 以服務端 updatedAt 單調為準；相等時再比訊息 freshness。
 * activeSessionId 用於切房：非當前房一律拒絕。
 */
export function shouldApplyStrategySnapshot(
  prev: StrategySessionDetail | null | undefined,
  incoming: StrategySessionDetail,
  opts?: { activeSessionId?: string | null },
): boolean {
  const active = opts?.activeSessionId;
  if (active && incoming.session.id !== active) return false;
  if (!prev) return true;
  if (prev.session.id !== incoming.session.id) {
    // 切到別房：僅當 active 指向 incoming 時接受
    return !active || incoming.session.id === active;
  }
  const prevV = strategyDetailVersion(prev);
  const nextV = strategyDetailVersion(incoming);
  if (nextV < prevV) return false;
  if (nextV > prevV) return true;
  return isStrategySnapshotAtLeastAsFresh(incoming, prev);
}

function keepList<T>(
  incoming: T[] | undefined,
  previous: T[] | undefined,
  same: boolean,
): T[] {
  if (incoming && incoming.length) return incoming;
  if (same && previous) return previous;
  return incoming ?? [];
}

/**
 * 開房／回頁／晚到 fetch 的實際套用接點（對應 page.applyStrategyDetail）。
 * 舊版不得倒退訊息／帳本／工作包；切房後非 active 拒絕。
 */
export function applyStrategyDetailMonotonic(
  prev: StrategySessionDetail | null | undefined,
  incoming: StrategySessionDetail,
  opts: {
    keepOlder?: boolean;
    activeSessionId?: string | null;
    /** 切房首次套用：略過與空殼／他房殘留 updatedAt 的單調比較 */
    switching?: boolean;
  } = {},
): { next: StrategySessionDetail | null; applied: boolean; reason: string } {
  const active = opts.activeSessionId ?? incoming.session.id;
  if (incoming.session.id !== active) {
    return { next: prev ?? null, applied: false, reason: "session_mismatch" };
  }
  if (
    !opts.switching &&
    prev &&
    prev.session.id === incoming.session.id &&
    !shouldApplyStrategySnapshot(prev, incoming, { activeSessionId: active })
  ) {
    return { next: prev, applied: false, reason: "stale_version" };
  }

  const same = Boolean(prev && prev.session.id === incoming.session.id);
  let messages = incoming.messages ?? [];
  let hasMore = Boolean(incoming.hasMore);
  let nextCursor = incoming.nextCursor ?? null;
  if (opts.keepOlder && same && prev && prev.messages.length) {
    messages = mergeStrategyMessages(prev.messages, messages);
    const incomingOldest = incoming.messages[0];
    const mergedOldest = messages[0];
    if (
      incomingOldest &&
      mergedOldest &&
      (mergedOldest.createdAt < incomingOldest.createdAt ||
        (mergedOldest.createdAt === incomingOldest.createdAt &&
          String(mergedOldest.id) < String(incomingOldest.id)))
    ) {
      hasMore = Boolean(prev.hasMore);
      nextCursor = prev.nextCursor ?? null;
    }
  }

  const dossierEmpty =
    !incoming.dossier?.findings?.length &&
    !incoming.dossier?.decisions?.length &&
    !incoming.dossier?.fPlan &&
    !Object.keys(incoming.dossier?.strategies ?? {}).length;

  let ledger = incoming.ledger != null ? incoming.ledger : same ? prev?.ledger ?? null : null;
  let ledgerText =
    incoming.ledgerText !== undefined
      ? incoming.ledgerText
      : same
        ? prev?.ledgerText
        : "";
  // 同房：帳本／工作包不得被較舊 ledger 倒退（主動清空 items=[] 例外）
  if (same && prev?.ledger && ledger) {
    const clearing = isLedgerClearTransition(prev.ledger, ledger);
    const prevLv = strategyLedgerVersion(prev.ledger);
    const nextLv = strategyLedgerVersion(ledger);
    if (!clearing && nextLv < prevLv) {
      ledger = prev.ledger;
      ledgerText = prev.ledgerText ?? ledgerText;
    } else if (!clearing && nextLv === prevLv) {
      const prevWp = strategyWorkPackageId(prev.ledger);
      const nextWp = strategyWorkPackageId(ledger);
      // 同版但工作包被清空／換成舊包：保留較完整 prev
      if (prevWp && !nextWp) {
        ledger = prev.ledger;
        ledgerText = prev.ledgerText ?? ledgerText;
      }
    }
  } else if (same && prev?.ledger && ledger == null && strategyDetailVersion(incoming) < strategyDetailVersion(prev)) {
    ledger = prev.ledger;
    ledgerText = prev.ledgerText ?? "";
  }

  const next: StrategySessionDetail = {
    ...incoming,
    session: {
      ...incoming.session,
      updatedAt: Math.max(strategyDetailVersion(incoming), same ? strategyDetailVersion(prev) : 0),
    },
    messages,
    hasMore,
    nextCursor,
    dispatch: keepList(incoming.dispatch, prev?.dispatch, same),
    runs: keepList(incoming.runs, prev?.runs, same),
    reports: keepList(incoming.reports, prev?.reports, same),
    dossier: dossierEmpty && same && prev ? prev.dossier : incoming.dossier,
    ledger,
    ledgerText,
    messageTotal:
      typeof incoming.messageTotal === "number"
        ? Math.max(incoming.messageTotal, messages.length, same ? prev?.messageTotal ?? 0 : 0)
        : Math.max(messages.length, same ? prev?.messageTotal ?? 0 : 0),
  };
  return { next, applied: true, reason: "applied" };
}

type SyncPatchChanged = {
  changed: true;
  updatedAt: number;
  messageCount?: number;
  messageTotal?: number;
  hasMore?: boolean;
  nextCursor?: string | null;
  gap?: boolean;
  session: StrategySessionDetail["session"];
  dossier?: StrategySessionDetail["dossier"];
  ledger?: StrategySessionDetail["ledger"];
  ledgerText?: string;
  messages?: StrategySessionDetail["messages"];
  runs?: StrategySessionDetail["runs"];
  reports?: StrategySessionDetail["reports"];
  dispatch?: StrategySessionDetail["dispatch"];
};

/**
 * poll sync changed:true 套用接點（對應 page.handleSyncPatch）。
 * 以 sync.updatedAt 與 prev.session.updatedAt 比較；較舊不覆寫三欄。
 */
export function applySyncPatchMonotonic(
  prev: StrategySessionDetail | null | undefined,
  patch: SyncPatchChanged,
  opts?: { activeSessionId?: string | null },
): { next: StrategySessionDetail | null; applied: boolean; reason: string } {
  const active = opts?.activeSessionId ?? prev?.session.id ?? patch.session.id;
  if (patch.session.id !== active) {
    return { next: prev ?? null, applied: false, reason: "session_mismatch" };
  }
  const patchV = strategySyncPatchVersion(patch);
  if (!prev) {
    const messages = Array.isArray(patch.messages) ? patch.messages : [];
    const seeded: StrategySessionDetail = {
      session: {
        ...patch.session,
        updatedAt: Math.max(patchV, Number(patch.session.updatedAt) || 0),
      },
      dossier: patch.dossier ?? { strategies: {}, findings: [], decisions: [], fPlan: null },
      ledger: patch.ledger ?? null,
      ledgerText: patch.ledgerText ?? "",
      messages,
      runs: Array.isArray(patch.runs) ? patch.runs : [],
      reports: Array.isArray(patch.reports) ? patch.reports : [],
      dispatch: Array.isArray(patch.dispatch) ? patch.dispatch : [],
      hasMore: Boolean(patch.hasMore),
      nextCursor: patch.nextCursor ?? null,
      messageTotal: Math.max(
        typeof patch.messageTotal === "number"
          ? patch.messageTotal
          : typeof patch.messageCount === "number"
            ? patch.messageCount
            : 0,
        messages.length,
      ),
    };
    return { next: seeded, applied: true, reason: "seeded" };
  }
  if (prev.session.id !== active || prev.session.id !== patch.session.id) {
    return { next: prev, applied: false, reason: "session_mismatch" };
  }
  const prevV = strategyDetailVersion(prev);
  if (patchV < prevV) {
    return { next: prev, applied: false, reason: "stale_version" };
  }

  let nextMessages = prev.messages;
  let nextHasMore = typeof patch.hasMore === "boolean" ? patch.hasMore : prev.hasMore;
  let nextCursor = patch.nextCursor !== undefined ? patch.nextCursor : prev.nextCursor;
  if (Array.isArray(patch.messages)) {
    nextMessages = mergeStrategyMessages(prev.messages, patch.messages);
    const syncOldest = patch.messages[0];
    const mergedOldest = nextMessages[0];
    if (
      syncOldest &&
      mergedOldest &&
      (mergedOldest.createdAt < syncOldest.createdAt ||
        (mergedOldest.createdAt === syncOldest.createdAt &&
          String(mergedOldest.id) < String(syncOldest.id)))
    ) {
      nextHasMore = prev.hasMore;
      nextCursor = prev.nextCursor ?? null;
    }
  }

  let ledger = patch.ledger !== undefined ? patch.ledger : prev.ledger;
  let ledgerText = patch.ledgerText !== undefined ? patch.ledgerText : prev.ledgerText;
  if (patch.ledger !== undefined && patch.ledger && prev.ledger) {
    const clearing = isLedgerClearTransition(prev.ledger, patch.ledger);
    const prevLv = strategyLedgerVersion(prev.ledger);
    const nextLv = strategyLedgerVersion(patch.ledger);
    if (!clearing && nextLv < prevLv) {
      ledger = prev.ledger;
      ledgerText = prev.ledgerText;
    }
  }

  const next: StrategySessionDetail = {
    ...prev,
    session: {
      ...prev.session,
      ...patch.session,
      updatedAt: Math.max(prevV, patchV, Number(patch.session.updatedAt) || 0),
    },
    dossier: patch.dossier ?? prev.dossier,
    ledger,
    ledgerText,
    messages: nextMessages,
    runs: Array.isArray(patch.runs) ? patch.runs : prev.runs,
    reports: Array.isArray(patch.reports) ? patch.reports : prev.reports,
    dispatch: Array.isArray(patch.dispatch) ? patch.dispatch : prev.dispatch,
    hasMore: nextHasMore,
    nextCursor,
    messageTotal: Math.max(
      typeof patch.messageTotal === "number"
        ? patch.messageTotal
        : typeof patch.messageCount === "number"
          ? patch.messageCount
          : 0,
      nextMessages.length,
      prev.messageTotal ?? 0,
    ),
  };
  return { next, applied: true, reason: "applied" };
}

/**
 * ledger 另路刷新（對應 page.refreshStrategyLedger）。
 * 以 ledgerVersion 拒絕倒退；切房拒絕。
 */
export function applyLedgerMonotonic(
  prev: StrategySessionDetail | null | undefined,
  sessionId: string,
  data: { ledger?: StrategySessionDetail["ledger"]; ledgerText?: string },
  opts?: { activeSessionId?: string | null },
): { next: StrategySessionDetail | null; applied: boolean; reason: string } {
  const active = opts?.activeSessionId ?? sessionId;
  if (!prev || prev.session.id !== sessionId || sessionId !== active) {
    return { next: prev ?? null, applied: false, reason: "session_mismatch" };
  }
  const incomingLedger = data.ledger ?? null;
  if (prev.ledger && incomingLedger) {
    const clearing = isLedgerClearTransition(prev.ledger, incomingLedger);
    const prevLv = strategyLedgerVersion(prev.ledger);
    const nextLv = strategyLedgerVersion(incomingLedger);
    if (!clearing && nextLv < prevLv) {
      return { next: prev, applied: false, reason: "stale_ledger" };
    }
  }
  const next = {
    ...prev,
    ledger: incomingLedger,
    ledgerText: data.ledgerText ?? "",
  };
  return { next, applied: true, reason: "applied" };
}

/** RoomView pull／開房請求生命週期：結束同步中、不清空資料 */
export type ReturnSyncPhase = {
  syncing: boolean;
  detail: StrategySessionDetail | null;
  activeSessionId: string | null;
  lastError: string | null;
  /** UX8：房間隔離的最後成功同步時刻（客戶端 now）；切房清空 */
  lastSuccessAt: number | null;
  /** UX8：每次 request_start 遞增；過期同房回應不得更新成功時間 */
  syncGeneration: number;
};

export type ReturnSyncPhaseEvent =
  | { type: "switch"; sessionId: string }
  | { type: "request_start" }
  | {
      type: "changed_false";
      updatedAt?: number;
      /** 成功完成時刻（不可用 request_start 時間冒充） */
      now?: number;
      responseGeneration?: number;
    }
  | { type: "request_error"; error?: string; responseGeneration?: number }
  | {
      type: "open_detail";
      detail: StrategySessionDetail;
      keepOlder?: boolean;
      now?: number;
      responseGeneration?: number;
    }
  | {
      type: "sync_patch";
      patch: SyncPatchChanged;
      now?: number;
      responseGeneration?: number;
    };

function isStaleSyncResponse(
  state: ReturnSyncPhase,
  responseGeneration: number | undefined,
): boolean {
  if (responseGeneration == null) return false;
  return responseGeneration !== state.syncGeneration;
}

export function createReturnSyncPhase(
  detail: StrategySessionDetail | null = null,
): ReturnSyncPhase {
  return {
    syncing: false,
    detail,
    activeSessionId: detail?.session.id ?? null,
    lastError: null,
    lastSuccessAt: null,
    syncGeneration: 0,
  };
}

export function reduceReturnSyncPhase(
  state: ReturnSyncPhase,
  event: ReturnSyncPhaseEvent,
): ReturnSyncPhase {
  switch (event.type) {
    case "switch":
      return {
        syncing: false,
        detail: null,
        activeSessionId: event.sessionId,
        lastError: null,
        lastSuccessAt: null,
        syncGeneration: 0,
      };
    case "request_start":
      // 請求開始：進 syncing、世代＋1；不得寫 lastSuccessAt
      return {
        ...state,
        syncing: true,
        lastError: null,
        syncGeneration: state.syncGeneration + 1,
      };
    case "changed_false": {
      if (isStaleSyncResponse(state, event.responseGeneration)) return state;
      // 結束同步中；資料保留；可推進 watermark（寫回 session.updatedAt 單調）
      let detail = state.detail;
      if (detail && typeof event.updatedAt === "number" && event.updatedAt > strategyDetailVersion(detail)) {
        detail = {
          ...detail,
          session: { ...detail.session, updatedAt: event.updatedAt },
        };
      }
      return {
        ...state,
        syncing: false,
        detail,
        lastError: null,
        lastSuccessAt:
          typeof event.now === "number" && Number.isFinite(event.now)
            ? event.now
            : state.lastSuccessAt,
      };
    }
    case "request_error":
      if (isStaleSyncResponse(state, event.responseGeneration)) return state;
      return {
        ...state,
        syncing: false,
        lastError: event.error || "request_failed",
        // 失敗不得刷新 lastSuccessAt
      };
    case "open_detail": {
      if (isStaleSyncResponse(state, event.responseGeneration)) return state;
      const r = applyStrategyDetailMonotonic(state.detail, event.detail, {
        keepOlder: event.keepOlder,
        activeSessionId: state.activeSessionId,
      });
      return {
        ...state,
        syncing: false,
        detail: r.next,
        lastError: null,
        lastSuccessAt:
          r.applied && typeof event.now === "number" && Number.isFinite(event.now)
            ? event.now
            : state.lastSuccessAt,
      };
    }
    case "sync_patch": {
      if (isStaleSyncResponse(state, event.responseGeneration)) return state;
      const patchSessionId = event.patch.session?.id;
      // 他房晚到：不改 syncing／成功時間（由呼叫端在 switch 後丟棄；此處雙保險）
      if (
        patchSessionId &&
        state.activeSessionId &&
        patchSessionId !== state.activeSessionId
      ) {
        return state;
      }
      const r = applySyncPatchMonotonic(state.detail, event.patch, {
        activeSessionId: state.activeSessionId,
      });
      // 當前房成功往返才寫 lastSuccessAt（含 changed 套用或同版）
      const successNow =
        typeof event.now === "number" && Number.isFinite(event.now) ? event.now : null;
      return {
        ...state,
        syncing: false,
        detail: r.next,
        lastError: null,
        lastSuccessAt: successNow != null ? successNow : state.lastSuccessAt,
      };
    }
    default:
      return state;
  }
}
