/**
 * UX6 closeout 冪等：穩定交付鍵 + 可持久化狀態機（processing／success／failed_retryable）。
 * processing 具有界租約＋claimGeneration fencing；部分副作用寫入同一鍵，重試不重複驗收／派送／總結。
 * 持久化預設寫入 session.meta.closeoutDeliveries（既有 meta_json，無新 schema）。
 */

import { applyLedgerTurn, readLedger, type StrategyLedger } from "@/lib/strategy-ledger";
import {
  dispatchMayAffectCurrentPackage,
  evaluateRunnerMessageGate,
  readPathBinding,
} from "@/lib/runner-path-binding.mjs";

/** processing 租約時長（ms）；測試以可控 now 推進，禁止真實 sleep */
export const CLOSEOUT_PROCESSING_LEASE_MS = 60_000;

export type CloseoutDeliveryStatus = "processing" | "success" | "failed_retryable";

export type CloseoutDeliveryRecord = {
  key: string;
  sessionId: string;
  dispatchId: string;
  workPackageId: string;
  status: CloseoutDeliveryStatus;
  reportId?: string | null;
  at: number;
  /** fencing：每次 claim／reclaim 遞增；舊持有者不得覆寫 */
  claimGeneration: number;
  /** processing 租約到期時刻；僅 status=processing 有意義 */
  leaseExpiresAt: number;
  acceptApplied?: number;
  summaryDelivered?: number;
  dispatchCount?: number;
  modelCalls?: number;
  lastError?: string | null;
  /** 恢復用：已套用帳本後快取，避免重試重打模型／重驗收 */
  isLastItem?: boolean;
  conclusionText?: string;
  pendingReply?: string | null;
};

export type CloseoutStore = {
  /** 共享臨界區：claim／complete／fail 必須同鎖，防並發雙寫 */
  withLock: <T>(fn: () => Promise<T> | T) => Promise<T>;
  get: (key: string) => Promise<CloseoutDeliveryRecord | null> | CloseoutDeliveryRecord | null;
  set: (rec: CloseoutDeliveryRecord) => Promise<void> | void;
};

export function buildCloseoutDeliveryKey(opts: {
  sessionId: string;
  dispatchId: string;
  workPackageId: string;
}): string {
  const s = String(opts.sessionId || "").trim();
  const d = String(opts.dispatchId || "").trim();
  const w = String(opts.workPackageId || "").trim();
  return `ux6:${s}|${d}|${w}`;
}

export function resolveCloseoutWorkPackageId(opts: {
  pathBindingWorkPackageId?: string | null;
  ledger?: StrategyLedger | null;
}): string {
  const fromBind =
    typeof opts.pathBindingWorkPackageId === "string" ? opts.pathBindingWorkPackageId.trim() : "";
  if (fromBind) return fromBind;
  const fromLedger = opts.ledger?.currentPackage?.id;
  return typeof fromLedger === "string" && fromLedger.trim() ? fromLedger.trim() : "wp_unbound";
}

/** 總結交付＝最後項＋conclusion 寫入＋主持回覆已持久化（非僅「全部完成」事件） */
export function tallyCloseoutEffects(opts: {
  acceptApplied: boolean;
  conclusionText: string;
  isLastItem: boolean;
  nextDispatchCount: number;
  hostReplyPersisted: boolean;
}): { accept: number; summary: number; dispatch: number } {
  const conclusionOk = Boolean(String(opts.conclusionText || "").trim());
  return {
    accept: opts.acceptApplied ? 1 : 0,
    summary:
      opts.isLastItem && conclusionOk && opts.hostReplyPersisted ? 1 : 0,
    dispatch: Math.max(0, Math.floor(Number(opts.nextDispatchCount) || 0)),
  };
}

export function isCloseoutLeaseExpired(
  rec: Pick<CloseoutDeliveryRecord, "status" | "leaseExpiresAt"> | null | undefined,
  now: number,
): boolean {
  if (!rec || rec.status !== "processing") return false;
  return now >= (Number(rec.leaseExpiresAt) || 0);
}

function readGen(r: Partial<CloseoutDeliveryRecord> | null | undefined): number {
  const g = Number(r?.claimGeneration);
  return Number.isFinite(g) && g > 0 ? Math.floor(g) : 0;
}

function normalizeRecord(raw: Record<string, unknown>, fallbackKey: string): CloseoutDeliveryRecord | null {
  const status = raw.status;
  if (status !== "processing" && status !== "success" && status !== "failed_retryable") return null;
  const at = Number(raw.at) || 0;
  const gen = readGen(raw as CloseoutDeliveryRecord) || 1;
  const leaseRaw = Number(raw.leaseExpiresAt);
  const leaseExpiresAt =
    Number.isFinite(leaseRaw) && leaseRaw > 0
      ? leaseRaw
      : status === "processing"
        ? at + CLOSEOUT_PROCESSING_LEASE_MS
        : 0;
  return {
    key: String(raw.key || fallbackKey),
    sessionId: String(raw.sessionId || ""),
    dispatchId: String(raw.dispatchId || ""),
    workPackageId: String(raw.workPackageId || ""),
    status,
    reportId: (raw.reportId as string | null | undefined) ?? null,
    at,
    claimGeneration: gen,
    leaseExpiresAt,
    acceptApplied: Number(raw.acceptApplied) || 0,
    summaryDelivered: Number(raw.summaryDelivered) || 0,
    dispatchCount: Number(raw.dispatchCount) || 0,
    modelCalls: Number(raw.modelCalls) || 0,
    lastError: (raw.lastError as string | null | undefined) ?? null,
    isLastItem: typeof raw.isLastItem === "boolean" ? raw.isLastItem : undefined,
    conclusionText: typeof raw.conclusionText === "string" ? raw.conclusionText : undefined,
    pendingReply:
      typeof raw.pendingReply === "string" || raw.pendingReply === null
        ? (raw.pendingReply as string | null)
        : undefined,
  };
}

export function readCloseoutDeliveriesFromMeta(
  meta: Record<string, unknown> | null | undefined,
): Record<string, CloseoutDeliveryRecord> {
  const raw = meta?.closeoutDeliveries;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, CloseoutDeliveryRecord> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const rec = normalizeRecord(v as Record<string, unknown>, k);
    if (rec) out[k] = rec;
  }
  return out;
}

export function writeCloseoutDeliveriesToMeta(
  meta: Record<string, unknown>,
  map: Record<string, CloseoutDeliveryRecord>,
): Record<string, unknown> {
  // 保留最近 40 筆，避免 meta 無限膨脹
  const entries = Object.entries(map).sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
  const trimmed = Object.fromEntries(entries.slice(0, 40));
  return { ...meta, closeoutDeliveries: trimmed };
}

/** 記憶體 mock 儲存（測試）；生產改用 session meta 適配器 */
export function createMemoryCloseoutStore(
  seed: Record<string, CloseoutDeliveryRecord> = {},
): CloseoutStore & { snapshot: () => Record<string, CloseoutDeliveryRecord> } {
  const map: Record<string, CloseoutDeliveryRecord> = { ...seed };
  let chain = Promise.resolve();
  const withLock = <T,>(fn: () => Promise<T> | T) => {
    const run = chain.then(() => fn());
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  return {
    withLock,
    get: (key) => map[key] ?? null,
    set: (rec) => {
      map[rec.key] = { ...rec };
    },
    snapshot: () => ({ ...map }),
  };
}

export type CloseoutClaimResult =
  | { action: "claimed"; key: string; record: CloseoutDeliveryRecord; reclaimed: boolean }
  | {
      action: "skip";
      key: string;
      reason: "success" | "processing" | "invalid_key";
      record: CloseoutDeliveryRecord | null;
    };

export async function claimCloseoutDelivery(
  store: CloseoutStore,
  opts: {
    sessionId: string;
    dispatchId: string;
    workPackageId: string;
    reportId?: string | null;
    now?: number;
    leaseMs?: number;
  },
): Promise<CloseoutClaimResult> {
  const key = buildCloseoutDeliveryKey(opts);
  if (!opts.sessionId.trim() || !opts.dispatchId.trim() || !opts.workPackageId.trim()) {
    return { action: "skip", key, reason: "invalid_key", record: null };
  }
  const now = opts.now ?? Date.now();
  const leaseMs = opts.leaseMs ?? CLOSEOUT_PROCESSING_LEASE_MS;
  return store.withLock(async () => {
    const prev = await store.get(key);
    if (prev?.status === "success") {
      return { action: "skip", key, reason: "success", record: prev };
    }
    if (prev?.status === "processing" && !isCloseoutLeaseExpired(prev, now)) {
      return { action: "skip", key, reason: "processing", record: prev };
    }

    const reclaimed =
      Boolean(prev) &&
      (prev!.status === "failed_retryable" ||
        (prev!.status === "processing" && isCloseoutLeaseExpired(prev, now)));
    const nextGen = (readGen(prev) || 0) + 1;
    const record: CloseoutDeliveryRecord = {
      key,
      sessionId: opts.sessionId,
      dispatchId: opts.dispatchId,
      workPackageId: opts.workPackageId,
      status: "processing",
      reportId: opts.reportId ?? prev?.reportId ?? null,
      at: now,
      claimGeneration: nextGen,
      leaseExpiresAt: now + leaseMs,
      // 保留已完成副作用計數（同一交付鍵）
      acceptApplied: Number(prev?.acceptApplied) || 0,
      summaryDelivered: Number(prev?.summaryDelivered) || 0,
      dispatchCount: Number(prev?.dispatchCount) || 0,
      modelCalls: Number(prev?.modelCalls) || 0,
      lastError: null,
      isLastItem: prev?.isLastItem,
      conclusionText: prev?.conclusionText,
      pendingReply: prev?.pendingReply ?? null,
    };
    await store.set(record);
    return { action: "claimed", key, record, reclaimed };
  });
}

export type CloseoutWriteResult =
  | { ok: true; record: CloseoutDeliveryRecord }
  | { ok: false; reason: "missing" | "stale_generation" | "already_success"; record: CloseoutDeliveryRecord | null };

/** 檢查點：在 complete 前寫入部分副作用（仍 processing），供 complete 失敗後恢復 */
export async function checkpointCloseoutProgress(
  store: CloseoutStore,
  key: string,
  patch: {
    expectedGeneration: number;
    acceptApplied?: number;
    summaryDelivered?: number;
    dispatchCount?: number;
    modelCalls?: number;
    reportId?: string | null;
    isLastItem?: boolean;
    conclusionText?: string;
    pendingReply?: string | null;
    now?: number;
  },
): Promise<CloseoutWriteResult> {
  return store.withLock(async () => {
    const prev = await store.get(key);
    if (!prev) return { ok: false, reason: "missing", record: null };
    if (prev.status === "success") return { ok: false, reason: "already_success", record: prev };
    if (readGen(prev) !== patch.expectedGeneration) {
      return { ok: false, reason: "stale_generation", record: prev };
    }
    const next: CloseoutDeliveryRecord = {
      ...prev,
      status: "processing",
      at: patch.now ?? prev.at,
      acceptApplied: Math.max(Number(prev.acceptApplied) || 0, Number(patch.acceptApplied) || 0),
      summaryDelivered: Math.max(
        Number(prev.summaryDelivered) || 0,
        Number(patch.summaryDelivered) || 0,
      ),
      dispatchCount: Math.max(Number(prev.dispatchCount) || 0, Number(patch.dispatchCount) || 0),
      modelCalls: Math.max(Number(prev.modelCalls) || 0, Number(patch.modelCalls) || 0),
      reportId: patch.reportId !== undefined ? patch.reportId : prev.reportId,
      isLastItem: patch.isLastItem !== undefined ? patch.isLastItem : prev.isLastItem,
      conclusionText:
        patch.conclusionText !== undefined ? patch.conclusionText : prev.conclusionText,
      pendingReply: patch.pendingReply !== undefined ? patch.pendingReply : prev.pendingReply,
      lastError: null,
    };
    await store.set(next);
    return { ok: true, record: next };
  });
}

export async function completeCloseoutDelivery(
  store: CloseoutStore,
  key: string,
  patch: {
    acceptApplied: number;
    summaryDelivered: number;
    dispatchCount: number;
    modelCalls: number;
    reportId?: string | null;
    now?: number;
    expectedGeneration?: number;
    isLastItem?: boolean;
    conclusionText?: string;
    pendingReply?: string | null;
  },
): Promise<CloseoutWriteResult> {
  return store.withLock(async () => {
    const prev = await store.get(key);
    if (!prev) return { ok: false, reason: "missing", record: null };
    if (prev.status === "success") return { ok: false, reason: "already_success", record: prev };
    if (
      typeof patch.expectedGeneration === "number" &&
      readGen(prev) !== patch.expectedGeneration
    ) {
      return { ok: false, reason: "stale_generation", record: prev };
    }
    const next: CloseoutDeliveryRecord = {
      ...prev,
      status: "success",
      at: patch.now ?? Date.now(),
      leaseExpiresAt: 0,
      acceptApplied: Math.max(Number(prev.acceptApplied) || 0, patch.acceptApplied),
      summaryDelivered: Math.max(Number(prev.summaryDelivered) || 0, patch.summaryDelivered),
      dispatchCount: Math.max(Number(prev.dispatchCount) || 0, patch.dispatchCount),
      modelCalls: Math.max(Number(prev.modelCalls) || 0, patch.modelCalls),
      reportId: patch.reportId !== undefined ? patch.reportId : prev.reportId,
      lastError: null,
      isLastItem: patch.isLastItem !== undefined ? patch.isLastItem : prev.isLastItem,
      conclusionText:
        patch.conclusionText !== undefined ? patch.conclusionText : prev.conclusionText,
      pendingReply: patch.pendingReply !== undefined ? patch.pendingReply : prev.pendingReply,
    };
    await store.set(next);
    return { ok: true, record: next };
  });
}

export async function failCloseoutDelivery(
  store: CloseoutStore,
  key: string,
  error: string,
  now?: number,
  opts?: {
    expectedGeneration?: number;
    /** 失敗時保留／合併已完成副作用（預設 true） */
    keepEffects?: boolean;
    acceptApplied?: number;
    summaryDelivered?: number;
    dispatchCount?: number;
    modelCalls?: number;
    isLastItem?: boolean;
    conclusionText?: string;
    pendingReply?: string | null;
  },
): Promise<CloseoutWriteResult> {
  return store.withLock(async () => {
    const prev = await store.get(key);
    if (!prev) return { ok: false, reason: "missing", record: null };
    if (prev.status === "success") return { ok: false, reason: "already_success", record: prev };
    if (
      typeof opts?.expectedGeneration === "number" &&
      readGen(prev) !== opts.expectedGeneration
    ) {
      return { ok: false, reason: "stale_generation", record: prev };
    }
    const keep = opts?.keepEffects !== false;
    const next: CloseoutDeliveryRecord = {
      ...prev,
      status: "failed_retryable",
      at: now ?? Date.now(),
      leaseExpiresAt: 0,
      lastError: String(error || "model_failed").slice(0, 300),
      acceptApplied: keep
        ? Math.max(Number(prev.acceptApplied) || 0, Number(opts?.acceptApplied) || 0)
        : 0,
      summaryDelivered: keep
        ? Math.max(Number(prev.summaryDelivered) || 0, Number(opts?.summaryDelivered) || 0)
        : 0,
      dispatchCount: keep
        ? Math.max(Number(prev.dispatchCount) || 0, Number(opts?.dispatchCount) || 0)
        : 0,
      modelCalls: keep
        ? Math.max(Number(prev.modelCalls) || 0, Number(opts?.modelCalls) || 0)
        : Number(prev.modelCalls) || 0,
      isLastItem: opts?.isLastItem !== undefined ? opts.isLastItem : prev.isLastItem,
      conclusionText:
        opts?.conclusionText !== undefined ? opts.conclusionText : prev.conclusionText,
      pendingReply: opts?.pendingReply !== undefined ? opts.pendingReply : prev.pendingReply,
    };
    await store.set(next);
    return { ok: true, record: next };
  });
}

export type CloseoutModelResult = {
  ok: boolean;
  error?: string;
  verdict?: "accept" | "reject" | "none";
  conclusion?: string;
  workPackage?: unknown;
  instructions?: unknown[];
  reply?: string;
};

export type CloseoutCoordinateResult = {
  skipped: boolean;
  skipReason?: string;
  stale: boolean;
  modelCalls: number;
  acceptApplied: number;
  summaryDelivered: number;
  dispatchCount: number;
  deliveryStatus: CloseoutDeliveryStatus | "skipped_stale" | "skipped_duplicate" | "invalid";
  ledgerBefore: StrategyLedger;
  ledgerAfter: StrategyLedger;
  record: CloseoutDeliveryRecord | null;
  claimGeneration: number;
  /** 本回合是否因世代 fencing 拒絕覆寫 */
  staleGenerationRejected: number;
};

/**
 * 產品協調接點：舊件閘門 → claim → 模型 → 帳本／總結／派送 → complete／fail。
 * message route 與離線測試共用此函式（注入 store／model／dispatch）。
 */
export async function coordinateCloseoutHostTurn(opts: {
  store: CloseoutStore;
  sessionId: string;
  dispatchId: string;
  workPackageId: string;
  reportId?: string | null;
  /** UX9：舊 dispatch 在模型前攔截 */
  staleGate: { gate: boolean; reason?: string };
  ledger: StrategyLedger;
  callModel: () => Promise<CloseoutModelResult>;
  /** 將模型結果套用帳本；回傳是否 accept、是否最後項、conclusion 文本 */
  applyModelToLedger: (
    ledger: StrategyLedger,
    model: CloseoutModelResult,
  ) => {
    ledger: StrategyLedger;
    acceptApplied: boolean;
    isLastItem: boolean;
    conclusionText: string;
  };
  /** 非最後項時派下一包；回傳派送筆數 */
  dispatchNext: (model: CloseoutModelResult, ledger: StrategyLedger) => number;
  /** 主持回覆是否已持久化（總結交付條件） */
  persistHostReply: (model: CloseoutModelResult) => boolean;
  now?: number;
  leaseMs?: number;
}): Promise<CloseoutCoordinateResult> {
  const ledgerBefore = opts.ledger;
  const now = opts.now ?? Date.now();
  const empty = (status: CloseoutCoordinateResult["deliveryStatus"], extra?: Partial<CloseoutCoordinateResult>): CloseoutCoordinateResult => ({
    skipped: true,
    stale: false,
    modelCalls: 0,
    acceptApplied: 0,
    summaryDelivered: 0,
    dispatchCount: 0,
    deliveryStatus: status,
    ledgerBefore,
    ledgerAfter: ledgerBefore,
    record: null,
    claimGeneration: 0,
    staleGenerationRejected: 0,
    ...extra,
  });

  if (opts.staleGate.gate) {
    return empty("skipped_stale", {
      skipReason: opts.staleGate.reason || "stale_dispatch",
      stale: true,
    });
  }

  const claim = await claimCloseoutDelivery(opts.store, {
    sessionId: opts.sessionId,
    dispatchId: opts.dispatchId,
    workPackageId: opts.workPackageId,
    reportId: opts.reportId,
    now,
    leaseMs: opts.leaseMs,
  });
  if (claim.action === "skip") {
    return empty(claim.reason === "invalid_key" ? "invalid" : "skipped_duplicate", {
      skipReason: claim.reason,
      record: claim.record,
      claimGeneration: readGen(claim.record),
    });
  }

  const gen = claim.record.claimGeneration;
  let cumAccept = Number(claim.record.acceptApplied) || 0;
  let cumSummary = Number(claim.record.summaryDelivered) || 0;
  let cumDispatch = Number(claim.record.dispatchCount) || 0;
  let cumModel = Number(claim.record.modelCalls) || 0;
  let isLastItem = Boolean(claim.record.isLastItem);
  let conclusionText = String(claim.record.conclusionText || "");
  let pendingReply = claim.record.pendingReply ?? null;
  let ledgerAfter = ledgerBefore;
  let deltaAccept = 0;
  let deltaSummary = 0;
  let deltaDispatch = 0;
  let deltaModel = 0;
  let staleGenerationRejected = 0;

  const fenceFail = async (error: string) => {
    const failed = await failCloseoutDelivery(opts.store, claim.key, error, now, {
      expectedGeneration: gen,
      keepEffects: true,
      acceptApplied: cumAccept,
      summaryDelivered: cumSummary,
      dispatchCount: cumDispatch,
      modelCalls: cumModel,
      isLastItem,
      conclusionText,
      pendingReply,
    });
    if (!failed.ok && failed.reason === "stale_generation") staleGenerationRejected += 1;
    return failed;
  };

  // 已有快取回覆且驗收已做 → 不重打模型
  let model: CloseoutModelResult;
  if (cumAccept >= 1 && pendingReply && String(pendingReply).trim()) {
    model = {
      ok: true,
      verdict: "accept",
      conclusion: conclusionText || undefined,
      reply: pendingReply,
      workPackage: null,
      instructions: [],
    };
  } else {
    try {
      model = await opts.callModel();
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      cumModel += 1;
      deltaModel = 1;
      const failed = await fenceFail(err);
      return {
        skipped: false,
        stale: false,
        modelCalls: deltaModel,
        acceptApplied: 0,
        summaryDelivered: 0,
        dispatchCount: 0,
        deliveryStatus: "failed_retryable",
        ledgerBefore,
        ledgerAfter: ledgerBefore,
        record: failed.ok ? failed.record : failed.record,
        claimGeneration: gen,
        staleGenerationRejected,
      };
    }
    cumModel += 1;
    deltaModel = 1;

    if (!model.ok) {
      const failed = await fenceFail(model.error || "model_failed");
      return {
        skipped: false,
        stale: false,
        modelCalls: deltaModel,
        acceptApplied: 0,
        summaryDelivered: 0,
        dispatchCount: 0,
        deliveryStatus: "failed_retryable",
        ledgerBefore,
        ledgerAfter: ledgerBefore,
        record: failed.ok ? failed.record : failed.record,
        claimGeneration: gen,
        staleGenerationRejected,
      };
    }
    pendingReply = String(model.reply || "") || pendingReply;
  }

  if (cumAccept < 1) {
    const applied = opts.applyModelToLedger(ledgerBefore, model);
    ledgerAfter = applied.ledger;
    isLastItem = applied.isLastItem;
    conclusionText = applied.conclusionText;
    if (applied.acceptApplied) {
      cumAccept = 1;
      deltaAccept = 1;
    }
  }

  // 非最後項下一派：僅在尚未派過時執行
  if (cumAccept >= 1 && !isLastItem && cumDispatch < 1) {
    const n = opts.dispatchNext(model, ledgerAfter);
    const d = Math.max(0, Math.floor(Number(n) || 0));
    if (d > 0) {
      cumDispatch = d;
      deltaDispatch = d;
    }
  }

  // 總結：僅最後項且尚未交付時嘗試持久化主持回覆
  // 即使 persist 失敗也快取 reply，供同鍵重試免重打模型
  if (model.reply != null && String(model.reply).trim()) {
    pendingReply = String(model.reply);
  }
  let hostOk = cumSummary >= 1;
  if (cumSummary < 1) {
    hostOk = opts.persistHostReply(model);
    const talliedSummary = tallyCloseoutEffects({
      acceptApplied: cumAccept >= 1,
      conclusionText,
      isLastItem,
      nextDispatchCount: 0,
      hostReplyPersisted: hostOk,
    }).summary;
    if (talliedSummary >= 1) {
      cumSummary = 1;
      deltaSummary = 1;
    }
  }

  // 最後項且主持回覆未持久化 → 不得標 success
  if (isLastItem && cumAccept >= 1 && cumSummary < 1) {
    const cp = await checkpointCloseoutProgress(opts.store, claim.key, {
      expectedGeneration: gen,
      acceptApplied: cumAccept,
      summaryDelivered: cumSummary,
      dispatchCount: cumDispatch,
      modelCalls: cumModel,
      reportId: opts.reportId,
      isLastItem,
      conclusionText,
      pendingReply,
      now,
    });
    if (!cp.ok && cp.reason === "stale_generation") staleGenerationRejected += 1;
    const failed = await fenceFail(hostOk ? "summary_incomplete" : "host_reply_persist_failed");
    return {
      skipped: false,
      stale: false,
      modelCalls: deltaModel,
      acceptApplied: deltaAccept,
      summaryDelivered: 0,
      dispatchCount: deltaDispatch,
      deliveryStatus: "failed_retryable",
      ledgerBefore,
      ledgerAfter,
      record: failed.ok ? failed.record : failed.record,
      claimGeneration: gen,
      staleGenerationRejected,
    };
  }

  // complete 前檢查點：即使 complete 拋錯，副作用計數已在同一鍵上
  const cp = await checkpointCloseoutProgress(opts.store, claim.key, {
    expectedGeneration: gen,
    acceptApplied: cumAccept,
    summaryDelivered: cumSummary,
    dispatchCount: cumDispatch,
    modelCalls: cumModel,
    reportId: opts.reportId,
    isLastItem,
    conclusionText,
    pendingReply,
    now,
  });
  if (!cp.ok && cp.reason === "stale_generation") {
    staleGenerationRejected += 1;
    return {
      skipped: false,
      stale: false,
      modelCalls: deltaModel,
      acceptApplied: deltaAccept,
      summaryDelivered: deltaSummary,
      dispatchCount: deltaDispatch,
      deliveryStatus: "failed_retryable",
      ledgerBefore,
      ledgerAfter,
      record: cp.record,
      claimGeneration: gen,
      staleGenerationRejected,
    };
  }

  try {
    const done = await completeCloseoutDelivery(opts.store, claim.key, {
      acceptApplied: cumAccept,
      summaryDelivered: cumSummary,
      dispatchCount: cumDispatch,
      modelCalls: cumModel,
      reportId: opts.reportId,
      now,
      expectedGeneration: gen,
      isLastItem,
      conclusionText,
      pendingReply,
    });
    if (!done.ok) {
      if (done.reason === "stale_generation") staleGenerationRejected += 1;
      const failed = await fenceFail(
        done.reason === "stale_generation" ? "stale_generation" : "complete_rejected",
      );
      return {
        skipped: false,
        stale: false,
        modelCalls: deltaModel,
        acceptApplied: deltaAccept,
        summaryDelivered: deltaSummary,
        dispatchCount: deltaDispatch,
        deliveryStatus: "failed_retryable",
        ledgerBefore,
        ledgerAfter,
        record: failed.ok ? failed.record : done.record,
        claimGeneration: gen,
        staleGenerationRejected,
      };
    }
    return {
      skipped: false,
      stale: false,
      modelCalls: deltaModel,
      acceptApplied: deltaAccept,
      summaryDelivered: deltaSummary,
      dispatchCount: deltaDispatch,
      deliveryStatus: "success",
      ledgerBefore,
      ledgerAfter,
      record: done.record,
      claimGeneration: gen,
      staleGenerationRejected,
    };
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    const failed = await fenceFail(err || "delivery_mark_failed");
    return {
      skipped: false,
      stale: false,
      modelCalls: deltaModel,
      acceptApplied: deltaAccept,
      summaryDelivered: deltaSummary,
      dispatchCount: deltaDispatch,
      deliveryStatus: "failed_retryable",
      ledgerBefore,
      ledgerAfter,
      record: failed.ok ? failed.record : failed.record,
      claimGeneration: gen,
      staleGenerationRejected,
    };
  }
}

/** 預設帳本套用：走產品 applyLedgerTurn */
export function defaultApplyModelToLedger(
  ledger: StrategyLedger,
  model: CloseoutModelResult,
  now = Date.now(),
): {
  ledger: StrategyLedger;
  acceptApplied: boolean;
  isLastItem: boolean;
  conclusionText: string;
} {
  const beforeItemsDone = ledger.items.filter((i) => i.status === "done").length;
  const r = applyLedgerTurn(
    ledger,
    {
      verdict: model.verdict || "none",
      conclusion: model.conclusion,
      workPackage: model.workPackage,
      instructions: model.instructions || [],
      reportRequests: [],
    },
    now,
  );
  const acceptApplied = model.verdict === "accept";
  const conclusionText = String(model.conclusion || "");
  const allDone = r.ledger.items.length > 0 && r.ledger.items.every((i) => i.status === "done");
  const isLastItem =
    acceptApplied &&
    (allDone ||
      (r.events.some((e) => /全部完成/.test(e)) && !r.ledger.currentItemId));
  void beforeItemsDone;
  return {
    ledger: r.ledger,
    acceptApplied,
    isLastItem: Boolean(isLastItem),
    conclusionText,
  };
}

/** 組裝 stale gate（產品 evaluateRunnerMessageGate／affinity） */
export function buildCloseoutStaleGate(opts: {
  fromWeb: boolean;
  dispatchId: string;
  instruction: unknown;
  currentPackage: { id?: string; itemId?: string } | null;
}): { gate: boolean; reason: string } {
  if (opts.fromWeb) return { gate: false, reason: "web_user" };
  const binding = readPathBinding(opts.instruction);
  // 先確認是否可能影響現行包；再走 message gate
  const affinity = dispatchMayAffectCurrentPackage({
    pathBinding: binding,
    currentPackage: opts.currentPackage,
  });
  if (!affinity.allow) {
    return { gate: true, reason: affinity.reason };
  }
  const gate = evaluateRunnerMessageGate({
    fromWeb: opts.fromWeb,
    dispatchId: opts.dispatchId,
    pathBinding: binding,
    currentPackage: opts.currentPackage,
  });
  return { gate: gate.gate, reason: gate.reason };
}

export { readLedger };
