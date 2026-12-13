/**
 * 路線圖 ledgerOps 整批驗證：超過上限或任一 op 不合法 → 整批拒絕，不截斷、不部分套用。
 * 純函式，不碰 DB。
 */

import type { StrategyLedger } from "./strategy-ledger";

/** 與 LEDGER_LIMITS.opsPerTurnMax 同步；此檔不 import 值以避免與 strategy-ledger 循環依賴 */
const OPS_PER_TURN_MAX = 120;

export type LedgerBatchError = {
  index: number;
  op: string;
  code: string;
};

export type LedgerBatchResult = {
  ok: boolean;
  errors: LedgerBatchError[];
  normalizedOps: unknown[];
};

type OpRec = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
}

function opKind(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  return str((raw as OpRec).op);
}

function opId(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  return str((raw as OpRec).id);
}

function opTitle(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  return str((raw as OpRec).title);
}

function opParentId(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  return str((raw as OpRec).parentId);
}

const TARGET_OPS = new Set(["update", "complete", "setCurrent", "park", "resume"]);

/** 將「稍後才 add」的項目提前，使 setCurrent／parent 參照在套用時已存在；其餘相對順序不變。 */
function orderOpsForApply(ops: unknown[]): unknown[] {
  const addById = new Map<string, unknown>();
  for (const raw of ops) {
    if (opKind(raw) === "add") {
      const id = opId(raw);
      if (id && !addById.has(id)) addById.set(id, raw);
    }
  }
  const emitted = new Set<string>();
  const out: unknown[] = [];

  const emitAdd = (id: string) => {
    if (!id || emitted.has(id)) return;
    const addOp = addById.get(id);
    if (!addOp) return;
    // 若 add 本身有 parent 也是本批 add，先發出 parent
    const parent = opParentId(addOp);
    if (parent && addById.has(parent)) emitAdd(parent);
    emitted.add(id);
    out.push(addOp);
  };

  for (const raw of ops) {
    const kind = opKind(raw);
    if (kind === "add") {
      emitAdd(opId(raw));
      continue;
    }
    const needed: string[] = [];
    const id = opId(raw);
    if (id && addById.has(id)) needed.push(id);
    const parent = opParentId(raw);
    if (parent && addById.has(parent)) needed.push(parent);
    if (kind === "reorder" && raw && typeof raw === "object" && Array.isArray((raw as OpRec).ids)) {
      for (const rid of (raw as OpRec).ids as unknown[]) {
        const s = str(rid);
        if (s && addById.has(s)) needed.push(s);
      }
    }
    for (const nid of needed) emitAdd(nid);
    out.push(raw);
  }
  for (const id of addById.keys()) emitAdd(id);
  return out;
}

/**
 * 驗證一整批 ledgerOps。
 * - >20 → 整批失敗 `batch_over_limit`（不截斷）
 * - 同批重複 add → `duplicate_add`
 * - 既有同 id 不同 title → `id_conflict`；同 title → no-op（自 normalizedOps 移除）
 * - parent／目標不存在（含同批稍後 add 可視為存在）→ `parent_missing`／`target_missing`
 * - 有 add、無 setCurrent、且帳本無 in_progress → 自動補 setCurrent 到第一個新 todo
 */
export function validateLedgerBatch(ledger: StrategyLedger, opsRaw: unknown): LedgerBatchResult {
  const ops = Array.isArray(opsRaw) ? opsRaw : [];
  if (ops.length > OPS_PER_TURN_MAX) {
    const excess = ops[OPS_PER_TURN_MAX];
    return {
      ok: false,
      errors: [
        {
          index: OPS_PER_TURN_MAX,
          op: opKind(excess) || "unknown",
          code: "batch_over_limit",
        },
      ],
      normalizedOps: [],
    };
  }

  const existingById = new Map(ledger.items.map((i) => [i.id, i]));
  let clearedInBatch = false;
  /** 本批所有 add 的 id → title（含稍後才出現的），供前瞻參照 */
  const batchAddTitles = new Map<string, string>();
  for (const raw of ops) {
    if (opKind(raw) !== "add") continue;
    const id = opId(raw);
    if (!id || batchAddTitles.has(id)) continue;
    batchAddTitles.set(id, opTitle(raw));
  }

  const idExists = (id: string, priorBatchAdds: Set<string>): boolean => {
    if (!id) return false;
    if (!clearedInBatch && existingById.has(id)) return true;
    if (priorBatchAdds.has(id)) return true;
    // 同批稍後 add：視為可參照（setCurrent／parent）
    if (batchAddTitles.has(id)) return true;
    return false;
  };

  const errors: LedgerBatchError[] = [];
  const kept: unknown[] = [];
  const priorBatchAdds = new Set<string>();
  const batchAddSeen = new Set<string>();
  let firstNewTodoId: string | null = null;
  let hasSetCurrent = false;

  ops.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") {
      kept.push(raw);
      return;
    }
    const kind = opKind(raw);
    const id = opId(raw);

    if (kind === "clear" || kind === "clearItems") {
      clearedInBatch = true;
      kept.push(raw);
      return;
    }

    if (kind === "setCurrent") hasSetCurrent = true;

    if (kind === "add") {
      if (!id) {
        kept.push(raw);
        return;
      }
      if (batchAddSeen.has(id)) {
        errors.push({ index, op: kind, code: "duplicate_add" });
        return;
      }
      batchAddSeen.add(id);

      const existing = clearedInBatch ? undefined : existingById.get(id);
      if (existing) {
        const title = opTitle(raw);
        if (title && title === existing.title) {
          // no-op：同 id 同 title，不進 normalizedOps
          return;
        }
        errors.push({ index, op: kind, code: "id_conflict" });
        return;
      }

      const parent = opParentId(raw);
      if (parent && !idExists(parent, priorBatchAdds)) {
        errors.push({ index, op: kind, code: "parent_missing" });
        return;
      }

      priorBatchAdds.add(id);
      const status = str((raw as OpRec).status) || "todo";
      if (!firstNewTodoId && status === "todo") firstNewTodoId = id;
      kept.push(raw);
      return;
    }

    const parent = opParentId(raw);
    if (parent && !idExists(parent, priorBatchAdds)) {
      errors.push({ index, op: kind || "unknown", code: "parent_missing" });
      return;
    }

    if (TARGET_OPS.has(kind)) {
      if (!id || !idExists(id, priorBatchAdds)) {
        errors.push({ index, op: kind, code: "target_missing" });
        return;
      }
    }

    kept.push(raw);
  });

  if (errors.length) {
    return { ok: false, errors, normalizedOps: [] };
  }

  let normalizedOps = orderOpsForApply(kept);

  const hasInProgress = ledger.items.some((i) => i.status === "in_progress");
  const hasAdd = kept.some((raw) => opKind(raw) === "add");
  if (hasAdd && !hasSetCurrent && !hasInProgress && firstNewTodoId) {
    normalizedOps = [...normalizedOps, { op: "setCurrent", id: firstNewTodoId }];
  }

  return { ok: true, errors: [], normalizedOps };
}
