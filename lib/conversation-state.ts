/**
 * 本串對話狀態筆記 + 歷史摘要塊。
 * - 筆記：每輪注入；條目含 provenance／status；決策可 supersede
 * - 摘要：視窗外內容整則批次（≈3500 tok）吸收後落庫；注入時只帶最近相關塊
 */
import { UPSTREAM_MAX_TURNS } from "./context-window";
import { db, newId } from "./db";
import { sameTopicLoose } from "./memory-topic";
import { isSessionStyleConstraintText } from "./persona-style";
import { estimateTokensApprox } from "./research-v2/token-budget";
import type { StoredMessage } from "./store";

export const MAX_STATE_NOTE_CHARS = 2400;
export const MAX_HISTORY_SUMMARY_INJECT_CHARS = 1800;
export const STATE_ABSORB_TOKEN_TARGET = 3500;
export const STATE_ABSORB_TOKEN_HARD_CAP = 5000;
export const STATE_ABSORB_FULL_RATIO = 0.8;
const LIST_CAP = 12;
const LINE_MAX = 160;

export type MemoryProvenance = "user" | "assistant_inferred" | "system";
export type MemoryStatus = "confirmed" | "pending" | "superseded";

export type StateEntry = {
  id: string;
  text: string;
  provenance: MemoryProvenance;
  status: MemoryStatus;
  sourceMessageId?: string;
  createdAt: number;
  supersededBy?: string;
};

export type ConversationStateNote = {
  conversationId: string;
  goal: string;
  hardConstraints: StateEntry[];
  decisions: StateEntry[];
  progress: StateEntry[];
  openQuestions: StateEntry[];
  sourceMessageIds: string[];
  coveredThroughCreatedAt: number;
  revision: number;
  updatedAt: number;
};

export type HistorySummaryBlock = {
  id: string;
  conversationId: string;
  fromCreatedAt: number;
  toCreatedAt: number;
  fromMessageId: string | null;
  toMessageId: string | null;
  summaryText: string;
  tokenEst: number;
  sourceMessageIds: string[];
  createdAt: number;
};

export type StateAbsorbBatchDecision = {
  take: { id: string; role: string; content: string; createdAt: number }[];
  defer: { id: string; role: string; content: string; createdAt: number }[];
  takeTokens: number;
};

function entryId(): string {
  return newId();
}

function normalizeText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, LINE_MAX);
}

function parseEntries(raw: string | null | undefined): StateEntry[] {
  if (!raw?.trim()) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    const out: StateEntry[] = [];
    for (const item of v) {
      if (typeof item === "string") {
        const text = normalizeText(item);
        if (text.length < 4) continue;
        out.push({
          id: entryId(),
          text,
          provenance: "user",
          status: "confirmed",
          createdAt: Date.now(),
        });
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const o = item as Partial<StateEntry>;
      const text = normalizeText(String(o.text ?? ""));
      if (text.length < 4) continue;
      const provenance: MemoryProvenance =
        o.provenance === "assistant_inferred" || o.provenance === "system" || o.provenance === "user"
          ? o.provenance
          : "user";
      const status: MemoryStatus =
        o.status === "pending" || o.status === "superseded" || o.status === "confirmed"
          ? o.status
          : "confirmed";
      out.push({
        id: String(o.id || entryId()),
        text,
        provenance,
        status,
        sourceMessageId: o.sourceMessageId ? String(o.sourceMessageId) : undefined,
        createdAt: Number(o.createdAt) || Date.now(),
        supersededBy: o.supersededBy ? String(o.supersededBy) : undefined,
      });
    }
    return out;
  } catch {
    return raw
      .split(/\n/)
      .map((s) => normalizeText(s.replace(/^[-*•]\s*/, "")))
      .filter((t) => t.length >= 4)
      .map((text) => ({
        id: entryId(),
        text,
        provenance: "user" as const,
        status: "confirmed" as const,
        createdAt: Date.now(),
      }));
  }
}

function parseIdList(raw: string | null | undefined): string[] {
  if (!raw?.trim()) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    return v.map((x) => String(x)).filter(Boolean);
  } catch {
    return [];
  }
}

function activeEntries(list: StateEntry[]): StateEntry[] {
  return list.filter((e) => e.status !== "superseded");
}

function sameTopic(a: string, b: string): boolean {
  return sameTopicLoose(a, b);
}

/**
 * 合併條目：去重；新決策可 supersede 同主題舊決策。
 * 硬約束：assistant_inferred 不得覆蓋 user confirmed；user 新約束可取代同主題舊約束。
 */
export function mergeEntries(
  base: StateEntry[],
  incoming: StateEntry[],
  opts: { kind: "hardConstraints" | "decisions" | "progress" | "openQuestions" },
): StateEntry[] {
  let out = [...base];
  for (const item of incoming) {
    const text = normalizeText(item.text);
    if (text.length < 4) continue;
    const next: StateEntry = { ...item, text, id: item.id || entryId() };

    const dup = out.find(
      (e) => e.status !== "superseded" && e.text.toLowerCase() === text.toLowerCase(),
    );
    if (dup) continue;

    if (opts.kind === "decisions" || opts.kind === "hardConstraints") {
      for (const e of out) {
        if (e.status === "superseded") continue;
        if (!sameTopic(e.text, text)) continue;
        // 硬約束：推測不可取代使用者確認
        if (
          opts.kind === "hardConstraints" &&
          e.provenance === "user" &&
          e.status === "confirmed" &&
          next.provenance === "assistant_inferred"
        ) {
          continue;
        }
        e.status = "superseded";
        e.supersededBy = next.id;
      }
    }

    if (opts.kind === "openQuestions") {
      // 新決策若覆蓋待確認同主題 → 关掉待確認
      // （在 decisions merge 時處理較清楚；此處僅追加）
    }

    out.push(next);
  }

  // 硬約束優先保留 confirmed user
  if (opts.kind === "hardConstraints") {
    const active = activeEntries(out);
    const preferred = [
      ...active.filter((e) => e.provenance === "user" && e.status === "confirmed"),
      ...active.filter((e) => !(e.provenance === "user" && e.status === "confirmed")),
    ];
    const superseded = out.filter((e) => e.status === "superseded");
    out = [...preferred.slice(-LIST_CAP), ...superseded.slice(-LIST_CAP)];
  } else {
    const active = activeEntries(out).slice(-LIST_CAP);
    const superseded = out.filter((e) => e.status === "superseded").slice(-LIST_CAP);
    out = [...active, ...superseded];
  }
  return out;
}

function emptyNote(conversationId: string): ConversationStateNote {
  return {
    conversationId,
    goal: "",
    hardConstraints: [],
    decisions: [],
    progress: [],
    openQuestions: [],
    sourceMessageIds: [],
    coveredThroughCreatedAt: 0,
    revision: 0,
    updatedAt: 0,
  };
}

export async function getConversationState(
  conversationId: string,
): Promise<ConversationStateNote | null> {
  try {
    const row = (await db()
      .prepare(
        `SELECT conversation_id AS "conversationId",
                goal,
                hard_constraints AS "hardConstraints",
                decisions,
                progress,
                open_questions AS "openQuestions",
                source_message_ids AS "sourceMessageIds",
                covered_through_created_at AS "coveredThroughCreatedAt",
                revision,
                updated_at AS "updatedAt"
         FROM conversation_states WHERE conversation_id = ?`,
      )
      .get(conversationId)) as
      | {
          conversationId: string;
          goal: string;
          hardConstraints: string;
          decisions: string;
          progress: string;
          openQuestions: string;
          sourceMessageIds: string;
          coveredThroughCreatedAt: number;
          revision: number;
          updatedAt: number;
        }
      | undefined;
    if (!row) return null;
    return {
      conversationId: row.conversationId,
      goal: row.goal || "",
      hardConstraints: parseEntries(row.hardConstraints),
      decisions: parseEntries(row.decisions),
      progress: parseEntries(row.progress),
      openQuestions: parseEntries(row.openQuestions),
      sourceMessageIds: parseIdList(row.sourceMessageIds),
      coveredThroughCreatedAt: Number(row.coveredThroughCreatedAt) || 0,
      revision: Number(row.revision) || 0,
      updatedAt: Number(row.updatedAt) || 0,
    };
  } catch {
    return null;
  }
}

export async function upsertConversationState(note: ConversationStateNote): Promise<void> {
  const now = Date.now();
  const revision = Math.max(1, note.revision || 1);
  try {
    await db()
      .prepare(
        `INSERT INTO conversation_states (
           conversation_id, goal, hard_constraints, decisions, progress, open_questions,
           source_message_ids, covered_through_created_at, revision, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (conversation_id) DO UPDATE SET
           goal = EXCLUDED.goal,
           hard_constraints = EXCLUDED.hard_constraints,
           decisions = EXCLUDED.decisions,
           progress = EXCLUDED.progress,
           open_questions = EXCLUDED.open_questions,
           source_message_ids = EXCLUDED.source_message_ids,
           covered_through_created_at = EXCLUDED.covered_through_created_at,
           revision = EXCLUDED.revision,
           updated_at = EXCLUDED.updated_at`,
      )
      .run(
        note.conversationId,
        note.goal.slice(0, 400),
        JSON.stringify(note.hardConstraints),
        JSON.stringify(note.decisions),
        JSON.stringify(note.progress),
        JSON.stringify(note.openQuestions),
        JSON.stringify(note.sourceMessageIds.slice(-24)),
        note.coveredThroughCreatedAt,
        revision,
        now,
      );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/conversation_states|does not exist|relation/i.test(msg)) {
      console.warn("[conversation-state] table missing; skip upsert");
      return;
    }
    throw e;
  }
}

function formatEntryLine(e: StateEntry): string {
  const tag =
    e.status === "pending"
      ? "待確認"
      : e.provenance === "assistant_inferred"
        ? "推測"
        : e.provenance === "user"
          ? "使用者"
          : "系統";
  return `- （${tag}）${e.text}`;
}

/** 只注入現行（非 superseded）條目 */
export function formatConversationStateForInject(note: ConversationStateNote): string {
  const lines: string[] = [
    "【本串對話狀態筆記｜須遵守；與近期聊天衝突時以較新「已確認決策」為準；推測不可覆蓋使用者硬約束】",
  ];
  if (note.goal.trim()) lines.push(`目標：${note.goal.trim()}`);
  // 語氣約束改由 styleOverride 通道注入，避免掉進「非當前指令」
  const hc = activeEntries(note.hardConstraints).filter((c) => !isSessionStyleConstraintText(c.text));
  if (hc.length) {
    lines.push("硬性約束：");
    for (const c of hc) lines.push(formatEntryLine(c));
  }
  const dec = activeEntries(note.decisions);
  if (dec.length) {
    lines.push("已確認決策：");
    for (const d of dec) lines.push(formatEntryLine(d));
  }
  const prog = activeEntries(note.progress);
  if (prog.length) {
    lines.push("進度：");
    for (const p of prog) lines.push(formatEntryLine(p));
  }
  const open = activeEntries(note.openQuestions);
  if (open.length) {
    lines.push("待確認：");
    for (const q of open) lines.push(formatEntryLine(q));
  }
  if (note.sourceMessageIds.length) {
    lines.push(`來源訊息：${note.sourceMessageIds.slice(-8).join(", ")}`);
  }
  if (lines.length <= 1) return "";
  let text = lines.join("\n").trim();
  if (text.length > MAX_STATE_NOTE_CHARS) {
    text = `${text.slice(0, MAX_STATE_NOTE_CHARS - 1).trimEnd()}…`;
  }
  return text;
}

export async function listRecentHistorySummaries(
  conversationId: string,
  limit = 2,
): Promise<HistorySummaryBlock[]> {
  try {
    const rows = (await db()
      .prepare(
        `SELECT id,
                conversation_id AS "conversationId",
                from_created_at AS "fromCreatedAt",
                to_created_at AS "toCreatedAt",
                from_message_id AS "fromMessageId",
                to_message_id AS "toMessageId",
                summary_text AS "summaryText",
                token_est AS "tokenEst",
                source_message_ids AS "sourceMessageIds",
                created_at AS "createdAt"
         FROM conversation_history_summaries
         WHERE conversation_id = ?
         ORDER BY to_created_at DESC
         LIMIT ?`,
      )
      .all(conversationId, limit)) as {
      id: string;
      conversationId: string;
      fromCreatedAt: number;
      toCreatedAt: number;
      fromMessageId: string | null;
      toMessageId: string | null;
      summaryText: string;
      tokenEst: number;
      sourceMessageIds: string;
      createdAt: number;
    }[];
    return rows.map((r) => ({
      ...r,
      sourceMessageIds: parseIdList(r.sourceMessageIds),
    }));
  } catch {
    return [];
  }
}

export function formatHistorySummariesForInject(blocks: HistorySummaryBlock[]): string {
  if (!blocks.length) return "";
  const ordered = [...blocks].sort((a, b) => a.toCreatedAt - b.toCreatedAt);
  const lines = ["【較早對話摘要｜細節以原文為準；需精確內容時應回查來源】"];
  for (const b of ordered) {
    lines.push(`--- 摘要 ${b.id.slice(0, 8)}（訊息 ${b.sourceMessageIds.length} 則）---`);
    lines.push(b.summaryText.trim());
  }
  let text = lines.join("\n").trim();
  if (text.length > MAX_HISTORY_SUMMARY_INJECT_CHARS) {
    text = `${text.slice(0, MAX_HISTORY_SUMMARY_INJECT_CHARS - 1).trimEnd()}…`;
  }
  return text;
}

export async function buildConversationStateContext(conversationId: string): Promise<string> {
  const [note, summaries] = await Promise.all([
    getConversationState(conversationId),
    listRecentHistorySummaries(conversationId, 2),
  ]);
  const parts = [
    note ? formatConversationStateForInject(note) : "",
    formatHistorySummariesForInject(summaries),
  ].filter((s) => s.trim());
  return parts.join("\n\n");
}

export function planStateAbsorbBatch(
  pending: { id: string; role: string; content: string; createdAt: number }[],
  targetTokens = STATE_ABSORB_TOKEN_TARGET,
): StateAbsorbBatchDecision {
  const take: StateAbsorbBatchDecision["take"] = [];
  const defer: StateAbsorbBatchDecision["defer"] = [];
  let tokens = 0;

  for (let i = 0; i < pending.length; i++) {
    const msg = pending[i];
    const n = Math.max(1, estimateTokensApprox(msg.content || ""));
    if (tokens === 0) {
      take.push(msg);
      tokens += n;
      if (tokens >= targetTokens) {
        defer.push(...pending.slice(i + 1));
        break;
      }
      continue;
    }
    if (tokens + n <= targetTokens) {
      take.push(msg);
      tokens += n;
      continue;
    }
    if (tokens >= targetTokens * STATE_ABSORB_FULL_RATIO) {
      defer.push(...pending.slice(i));
      break;
    }
    if (tokens + n <= STATE_ABSORB_TOKEN_HARD_CAP) {
      take.push(msg);
      tokens += n;
      defer.push(...pending.slice(i + 1));
      break;
    }
    defer.push(...pending.slice(i));
    break;
  }

  return { take, defer, takeTokens: tokens };
}

const GOAL_RE =
  /(?:^|\n)\s*(?:目標|目前目標|本次任務|我們要)\s*[：:]\s*([^\n。！？]{4,120})/i;
/** 硬約束關鍵詞；匹配本體不含句末標點（完整句由後文邊界判定） */
const CONSTRAINT_RE =
  /(?:不可|禁止|不要|不得|必須|一定要|硬性|約束|預算|上限|不能改|尚未獲准|不准部署|不部署)[^\n。！？*]{0,100}/gi;
const DECISION_RE =
  /(?:決定|採用|選定|確認|就用|改成|定案)\s*[：:]?\s*([^\n。！？]{4,120})/gi;
const OPEN_RE =
  /(?:待確認|尚未決定|還在評估|待釐清|不確定)\s*[：:]?\s*([^\n。！？]{0,120})/gi;

/** 單次／本回合限定用語 → 禁止進硬約束 */
const EPHEMERAL_CONSTRAINT_RE =
  /不要一次|本次只|本包只|本回合|這一[次回合包]|這次就|單次|只跑\s*\d+\s*次|跑\s*\d+\s*次/;

const HARD_CONSTRAINT_MIN_CODE_POINTS = 16;

function codePointLen(text: string): number {
  return [...text].length;
}

/** 未配對 *／**／反引號 → Markdown 殘片 */
export function hasUnbalancedMarkdownMarkers(text: string): boolean {
  const bold = text.match(/\*\*/g)?.length ?? 0;
  if (bold % 2 !== 0) return true;
  const withoutBold = text.replace(/\*\*/g, "");
  const ital = withoutBold.match(/\*/g)?.length ?? 0;
  if (ital % 2 !== 0) return true;
  const ticks = text.match(/`/g)?.length ?? 0;
  return ticks % 2 !== 0;
}

/** Cursor 回報／非 web 派工來源 → 不吸收硬約束／待確認 */
export function isExcludedMemoryConstraintSource(m: {
  role?: string;
  content?: string;
  source?: string | null;
  turnType?: string | null;
  kind?: string | null;
  executor?: string | null;
}): boolean {
  const c = m.content ?? "";
  if (/本機自動執行回報|已自動上傳報告|詳見報告\s+srep_/i.test(c)) return true;
  if (m.turnType === "report" || m.kind === "report") return true;
  if (typeof m.executor === "string" && m.executor.trim()) return true;
  if (m.source != null && String(m.source).trim() && String(m.source).trim() !== "web") return true;
  if (/^Cursor\s*[：:]/i.test(c.trim()) || /^【\s*Cursor/i.test(c.trim())) return true;
  return false;
}

/** 「不要一次跑 282 次」等回合限定 → 不進硬約束 */
export function isEphemeralTurnConstraint(text: string): boolean {
  return EPHEMERAL_CONSTRAINT_RE.test(text);
}

/** 網頁使用者本輪意圖（高置信關鍵詞；供方案 C 擋 clear 替代撤銷派送） */
export type UserIntentKind = "clear_ledger" | "revoke_dispatch" | "other";

/** 刪除／撤銷派送指令（非清路線圖） */
const REVOKE_DISPATCH_INTENT_RE =
  /刪除派送|撤銷派送|取消派送|刪掉派送|刪除.{0,16}(?:派送)?(?:給\s*)?(?:cursor|Cursor)?.{0,8}指令|撤銷.{0,16}指令/;

/** 明確要求清空路線圖／帳本 */
const CLEAR_LEDGER_INTENT_RE =
  /清空(?:右側|全部)*(?:的)?(?:路線圖|帳本|項目)|清除路線圖|刪除全部(?:路線圖|項目)/;

/**
 * 辨識使用者意圖。revoke_dispatch 優先於 clear_ledger（「刪除…指令」≠清帳本）。
 */
export function detectUserIntentKind(text: string): UserIntentKind {
  const t = (text ?? "").trim();
  if (!t) return "other";
  if (REVOKE_DISPATCH_INTENT_RE.test(t)) return "revoke_dispatch";
  if (CLEAR_LEDGER_INTENT_RE.test(t)) return "clear_ledger";
  return "other";
}

/** 硬約束完整句：句末邊界；不得截進未完成 Markdown */
export function isCompleteHardConstraintClause(match: string, fullText: string): boolean {
  const cleaned = match.trim();
  if (!cleaned) return false;
  if (hasUnbalancedMarkdownMarkers(cleaned)) return false;
  const idx = fullText.indexOf(match);
  const after = idx >= 0 ? fullText.slice(idx + match.length).replace(/^\s+/, "") : "";
  // 半句被截進 *／` 等標記
  if (/^[*`]/.test(after)) return false;
  if (/^[。！？.!?；;\n]/.test(after) || after === "") return true;
  // 無句末：需夠長且後續不是殘片延續
  if (codePointLen(cleaned) < HARD_CONSTRAINT_MIN_CODE_POINTS) return false;
  return !hasUnbalancedMarkdownMarkers(`${cleaned}${after.slice(0, 8)}`);
}

function cleanStateFragment(raw: string): string | null {
  let text = normalizeText(raw)
    .replace(/^[，,、；;：:|｜\-*•\s]+/, "")
    .replace(/[，,、；;：:|｜\s]+$/, "")
    .trim();
  if (text.length < 6) return null;
  // 排除 Markdown 表格碎片、殘缺括號結尾、純標點或過短半句
  if (text.includes("|")) return null;
  if (hasUnbalancedMarkdownMarkers(text)) return null;
  if (/^[）)】」』\]\)]/.test(text) || /^的[^\s]{1,8}$/.test(text)) return null;
  // 行尾半句：以 ** 或未完成連接收尾
  if (/\*\*\s*$/.test(text) || /[，,、]\s*$/.test(text)) return null;
  const openParens = (text.match(/[（(「『【\[]/g) || []).length;
  const closeParens = (text.match(/[）)」』】\]]/g) || []).length;
  if (openParens !== closeParens && text.length < 18) return null;
  return text;
}

function makeEntry(
  text: string,
  provenance: MemoryProvenance,
  status: MemoryStatus,
  sourceMessageId?: string,
): StateEntry | null {
  const cleaned = cleanStateFragment(text);
  if (!cleaned) return null;
  return {
    id: entryId(),
    text: cleaned,
    provenance,
    status,
    sourceMessageId,
    createdAt: Date.now(),
  };
}

export type StatePatchMessage = {
  id: string;
  role: string;
  content: string;
  createdAt?: number;
  source?: string | null;
  turnType?: string | null;
  kind?: string | null;
  executor?: string | null;
};

export function extractStatePatchesFromMessages(
  messages: StatePatchMessage[],
): Partial<
  Pick<
    ConversationStateNote,
    "goal" | "hardConstraints" | "decisions" | "progress" | "openQuestions" | "sourceMessageIds"
  >
> {
  const hardConstraints: StateEntry[] = [];
  const decisions: StateEntry[] = [];
  const progress: StateEntry[] = [];
  const openQuestions: StateEntry[] = [];
  const sourceMessageIds: string[] = [];
  let goal = "";

  for (const m of messages) {
    // 剝離附件正文，避免把貼上的長檔表格切進狀態筆記
    const text = (m.content ?? "")
      .replace(/\n*--- \[附件檔案[:：][^\]]+\] ---[\s\S]*?(?:--- \[附件結束\] ---|$)/g, "")
      .trim();
    if (!text) continue;
    sourceMessageIds.push(m.id);
    const provenance: MemoryProvenance = m.role === "user" ? "user" : "assistant_inferred";
    const status: MemoryStatus = m.role === "user" ? "confirmed" : "pending";
    const excludeConstraintSource = isExcludedMemoryConstraintSource(m);

    const g = text.match(GOAL_RE);
    if (g?.[1] && m.role === "user" && !excludeConstraintSource) {
      const cg = cleanStateFragment(g[1]);
      if (cg) goal = cg.slice(0, LINE_MAX);
    }

    if (!excludeConstraintSource) {
      CONSTRAINT_RE.lastIndex = 0;
      const constraints = text.match(CONSTRAINT_RE) || [];
      for (const c of constraints) {
        if (!isCompleteHardConstraintClause(c, text)) continue;
        if (isEphemeralTurnConstraint(c)) continue;
        const entry = makeEntry(c, provenance, status === "confirmed" ? "confirmed" : "pending", m.id);
        if (entry) hardConstraints.push(entry);
      }
    }

    DECISION_RE.lastIndex = 0;
    for (const d of text.matchAll(DECISION_RE)) {
      const line = (d[1] || d[0] || "").trim();
      const entry = makeEntry(line, provenance, m.role === "user" ? "confirmed" : "pending", m.id);
      if (entry) decisions.push(entry);
    }

    if (!excludeConstraintSource) {
      OPEN_RE.lastIndex = 0;
      for (const q of text.matchAll(OPEN_RE)) {
        const line = (q[1] || q[0] || "").trim();
        const entry = makeEntry(line, provenance, "pending", m.id);
        if (entry) openQuestions.push(entry);
      }
    }

    if (m.role === "user" && text.length >= 24 && !excludeConstraintSource) {
      const first = text.split(/[。！？\n]/)[0]?.trim() ?? "";
      const entry = makeEntry(first, "user", "confirmed", m.id);
      if (entry && entry.text.length >= 8 && entry.text.length <= LINE_MAX) {
        progress.push(entry);
      }
    }
  }

  return {
    goal: goal || undefined,
    hardConstraints,
    decisions,
    progress,
    openQuestions,
    sourceMessageIds,
  };
}

export function mergeStateNote(
  base: ConversationStateNote,
  patch: Partial<ConversationStateNote>,
): ConversationStateNote {
  let decisions = mergeEntries(base.decisions, patch.decisions ?? [], { kind: "decisions" });
  // 新 confirmed 決策關掉同主題 openQuestions
  const activeDec = activeEntries(decisions);
  const openQuestions = mergeEntries(base.openQuestions, patch.openQuestions ?? [], {
    kind: "openQuestions",
  }).map((q) => {
    if (q.status === "superseded") return q;
    if (activeDec.some((d) => d.status === "confirmed" && sameTopic(d.text, q.text))) {
      return { ...q, status: "superseded" as const, supersededBy: activeDec[0]?.id };
    }
    return q;
  });

  return {
    ...base,
    goal: (patch.goal?.trim() || base.goal).slice(0, 400),
    hardConstraints: mergeEntries(base.hardConstraints, patch.hardConstraints ?? [], {
      kind: "hardConstraints",
    }),
    decisions,
    progress: mergeEntries(base.progress, patch.progress ?? [], { kind: "progress" }),
    openQuestions,
    sourceMessageIds: (() => {
      const out = [...base.sourceMessageIds];
      const seen = new Set(out);
      for (const id of patch.sourceMessageIds ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(id);
      }
      return out.slice(-24);
    })(),
    coveredThroughCreatedAt:
      patch.coveredThroughCreatedAt != null
        ? Math.max(base.coveredThroughCreatedAt, patch.coveredThroughCreatedAt)
        : base.coveredThroughCreatedAt,
    revision: (base.revision || 0) + 1,
    updatedAt: Date.now(),
  };
}

/** 零成本：把一批舊訊壓成結構化摘要文字（非 LLM） */
export function buildHistorySummaryText(
  messages: { id: string; role: string; content: string }[],
): string {
  const patch = extractStatePatchesFromMessages(messages);
  const lines: string[] = [];
  if (patch.goal) lines.push(`目標線索：${patch.goal}`);
  for (const c of patch.hardConstraints ?? []) lines.push(`約束：${c.text}`);
  for (const d of patch.decisions ?? []) lines.push(`決策：${d.text}`);
  for (const q of patch.openQuestions ?? []) lines.push(`待確認：${q.text}`);
  // 每則首句線索（上限）
  let n = 0;
  for (const m of messages) {
    if (n >= 6) break;
    const first = (m.content || "").split(/[。！？\n]/)[0]?.trim() ?? "";
    if (first.length < 8) continue;
    lines.push(`${m.role === "user" ? "User" : "AI"}：${first.slice(0, 100)}`);
    n += 1;
  }
  if (!lines.length) {
    lines.push(`（${messages.length} 則較早訊息，未抽到結構化欄位）`);
  }
  return lines.join("\n").slice(0, 2000);
}

export async function insertHistorySummary(block: Omit<HistorySummaryBlock, "id" | "createdAt"> & {
  id?: string;
  createdAt?: number;
}): Promise<void> {
  const id = block.id || newId();
  const createdAt = block.createdAt || Date.now();
  try {
    await db()
      .prepare(
        `INSERT INTO conversation_history_summaries (
           id, conversation_id, from_created_at, to_created_at,
           from_message_id, to_message_id, summary_text, token_est,
           source_message_ids, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        block.conversationId,
        block.fromCreatedAt,
        block.toCreatedAt,
        block.fromMessageId,
        block.toMessageId,
        block.summaryText,
        block.tokenEst,
        JSON.stringify(block.sourceMessageIds),
        createdAt,
      );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/conversation_history_summaries|does not exist|relation/i.test(msg)) {
      console.warn("[conversation-state] history summary table missing; skip insert");
      return;
    }
    throw e;
  }
}

export async function updateConversationStateAfterTurn(input: {
  conversationId: string;
  messages: StoredMessage[];
}): Promise<ConversationStateNote | null> {
  const { conversationId, messages } = input;
  if (!conversationId || !messages.length) return null;

  let note = (await getConversationState(conversationId)) ?? emptyNote(conversationId);
  note.conversationId = conversationId;

  const sorted = [...messages].sort((a, b) => a.createdAt - b.createdAt);
  const windowMsgs = Math.max(2, UPSTREAM_MAX_TURNS * 2);
  const inWindow = sorted.slice(-windowMsgs);
  const windowStartAt = inWindow[0]?.createdAt ?? Number.MAX_SAFE_INTEGER;

  const latestUser = [...inWindow].reverse().find((m) => m.role === "user");
  if (latestUser) {
    note = mergeStateNote(note, extractStatePatchesFromMessages([latestUser]));
  }
  // 若尚無明確目標，以本串第一則實質提問作為原初目標錨點，避免長對話失焦
  if (!note.goal.trim()) {
    const openingUser = sorted.find((m) => m.role === "user" && m.content.trim().length >= 10);
    if (openingUser) {
      const stripped = openingUser.content
        .replace(/\n*--- \[附件檔案[:：][^\]]+\] ---[\s\S]*?(?:--- \[附件結束\] ---|$)/g, "")
        .trim();
      const firstLine = cleanStateFragment(stripped.split(/[。！？\n]/)[0] ?? "");
      if (firstLine) {
        note = mergeStateNote(note, { goal: firstLine.slice(0, 140), sourceMessageIds: [openingUser.id] });
      }
    }
  }

  const pending = sorted.filter(
    (m) => m.createdAt < windowStartAt && m.createdAt > note.coveredThroughCreatedAt,
  );
  if (pending.length) {
    const batch = planStateAbsorbBatch(
      pending.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
      })),
    );
    if (batch.take.length) {
      const patch = extractStatePatchesFromMessages(batch.take);
      const maxCreated = Math.max(...batch.take.map((m) => m.createdAt));
      const minCreated = Math.min(...batch.take.map((m) => m.createdAt));
      note = mergeStateNote(note, {
        ...patch,
        coveredThroughCreatedAt: maxCreated,
      });

      // 達門檻或本批夠滿 → 落一筆歷史摘要塊
      if (
        batch.takeTokens >= STATE_ABSORB_TOKEN_TARGET * STATE_ABSORB_FULL_RATIO ||
        batch.take.length >= 8
      ) {
        const summaryText = buildHistorySummaryText(batch.take);
        await insertHistorySummary({
          conversationId,
          fromCreatedAt: minCreated,
          toCreatedAt: maxCreated,
          fromMessageId: batch.take[0]?.id ?? null,
          toMessageId: batch.take[batch.take.length - 1]?.id ?? null,
          summaryText,
          tokenEst: batch.takeTokens,
          sourceMessageIds: batch.take.map((m) => m.id),
        });
      }
    }
  }

  if (!note.coveredThroughCreatedAt && sorted.length > windowMsgs) {
    const older = sorted.slice(0, -windowMsgs);
    const lastOld = older[older.length - 1];
    if (lastOld) {
      note = mergeStateNote(note, { coveredThroughCreatedAt: lastOld.createdAt });
    }
  }

  const hasContent =
    note.goal ||
    activeEntries(note.hardConstraints).length ||
    activeEntries(note.decisions).length ||
    activeEntries(note.progress).length ||
    activeEntries(note.openQuestions).length ||
    note.coveredThroughCreatedAt;

  if (!hasContent) return note;

  await upsertConversationState(note);
  return note;
}

const RECALL_EN_STOP = new Set([
  "http",
  "https",
  "www",
  "com",
  "org",
  "net",
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "have",
  "will",
  "what",
  "when",
  "where",
  "how",
  "why",
  "not",
  "are",
  "was",
  "were",
  "can",
  "use",
  "get",
  "set",
]);

const RECALL_ZH_SPLIT_RE =
  /[，,。！？?？；;：:\s（）()「」『』【】\[\]\/\\|、]+|(?:幫我|請問|一下|這個|那個|目前|現在|之前|剛才|剛剛|可以|不要|沒有|什麼|怎麼|如何|為何|為什麼|哪裡|哪些|看看|一下|嗎|呢|吧|啊|的|了|和|與|跟|是|在|有|也|都|就|會|要|把|被|讓|給|你|我|他|她|它|我們)/g;

export type RecallKeyword = { term: string; weight: number };

/** 從本輪提問抽出同串回溯用的關鍵詞（英文／代號權重較高，中文過濾虛詞） */
export function extractRecallKeywords(query: string): RecallKeyword[] {
  const raw = (query ?? "")
    .replace(/\n*--- \[附件檔案[:：][^\]]+\] ---[\s\S]*?(?:--- \[附件結束\] ---|$)/g, "")
    .trim();
  if (!raw) return [];

  const seen = new Set<string>();
  const out: RecallKeyword[] = [];
  const push = (term: string, weight: number) => {
    const key = term.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ term, weight });
  };

  for (const m of raw.matchAll(/[A-Za-z0-9][A-Za-z0-9_.-]{1,31}/g)) {
    const tok = m[0].replace(/^[.-]+|[.-]+$/g, "");
    if (tok.length < 2) continue;
    if (/^\d+$/.test(tok) && tok.length < 3) continue;
    if (RECALL_EN_STOP.has(tok.toLowerCase())) continue;
    push(tok, 3);
  }

  for (const seg of raw.split(RECALL_ZH_SPLIT_RE)) {
    const s = seg.trim();
    if (!/^[\u4e00-\u9fff]{2,12}$/.test(s)) continue;
    if (s.length <= 4) {
      push(s, 1.5);
    } else {
      push(s.slice(0, 4), 1.5);
      push(s.slice(-4), 1.5);
    }
  }

  return out.slice(0, 14);
}

function excerptAroundHit(content: string, term: string, maxLen = 340): string {
  const clean = content
    .replace(/\n*--- \[附件檔案[:：][^\]]+\] ---[\s\S]*?(?:--- \[附件結束\] ---|$)/g, "[附件]")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxLen) return clean;
  const idx = clean.toLowerCase().indexOf(term.toLowerCase());
  if (idx < 0) return `${clean.slice(0, maxLen)}…`;
  const start = Math.max(0, idx - Math.floor(maxLen * 0.35));
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

/**
 * 同串遠期關鍵詞回溯（In-thread Recall）：
 * 只搜尋已滑出上游視窗的舊訊息，0 額外 DB 查詢、0 LLM 成本；
 * 命中至少 1 個專有代號（如 TTL30／A60／BCH）或 2 個中文關鍵詞才注入。
 */
export function buildInThreadRecallContext(input: {
  query: string;
  olderMessages: { id: string; role: string; content: string; createdAt?: number }[];
  maxChars?: number;
}): string {
  const { query, olderMessages, maxChars = 1200 } = input;
  if (!olderMessages.length) return "";
  const keywords = extractRecallKeywords(query);
  if (!keywords.length) return "";

  const scored: {
    msg: { id: string; role: string; content: string };
    score: number;
    bestTerm: string;
    idx: number;
  }[] = [];

  for (let i = 0; i < olderMessages.length; i++) {
    const msg = olderMessages[i]!;
    const body = msg.content?.trim() ?? "";
    if (body.length < 12) continue;
    const lower = body.toLowerCase();
    let score = 0;
    let bestTerm = "";
    let bestWeight = 0;
    for (const kw of keywords) {
      if (lower.includes(kw.term.toLowerCase())) {
        score += kw.weight;
        if (kw.weight > bestWeight) {
          bestWeight = kw.weight;
          bestTerm = kw.term;
        }
      }
    }
    if (score >= 3 && bestTerm) {
      scored.push({ msg, score, bestTerm, idx: i });
    }
  }

  if (!scored.length) return "";
  scored.sort((a, b) => b.score - a.score || b.idx - a.idx);
  const picked = scored.slice(0, 3).sort((a, b) => a.idx - b.idx);

  const lines = ["【本串較早原話回溯｜命中當前關鍵詞，細節以原文為準】"];
  for (const p of picked) {
    const who = p.msg.role === "user" ? "User" : "AI";
    lines.push(`- [${who} #${p.idx + 1}] ${excerptAroundHit(p.msg.content, p.bestTerm, 340)}`);
  }
  const text = lines.join("\n").trim();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text;
}

/**
 * 背景輕量 Flash 結構化狀態摘要：
 * 在回覆完成後的 after() 非同步執行（不阻塞對話），把雜亂正則碎片整理成精準目標／約束／決策／待確認。
 */
export async function refineConversationStateWithFlash(input: {
  conversationId: string;
  userId: string;
  messages: StoredMessage[];
}): Promise<boolean> {
  const { conversationId, userId, messages } = input;
  if (!conversationId || !userId || messages.length < 6) return false;
  const note = (await getConversationState(conversationId)) ?? emptyNote(conversationId);
  // 每 4 則訊息（2 輪）或尚無目標時才觸發一次，省額度
  if (note.goal.trim() && messages.length % 4 !== 0) return false;

  const { findModel } = await import("./models");
  const { routeChat } = await import("./gateway");
  const flashModel = findModel("gemini-3.5-flash-lite") || findModel("gemini-3.5-flash");
  if (!flashModel) return false;

  const sorted = [...messages].sort((a, b) => a.createdAt - b.createdAt);
  const recent = sorted.slice(-14);
  const transcript = recent
    .map((m) => {
      const clean = (m.content ?? "")
        .replace(/\n*--- \[附件檔案[:：][^\]]+\] ---[\s\S]*?(?:--- \[附件結束\] ---|$)/g, "[附件]")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 420);
      return `${m.role === "user" ? "User" : "AI"}: ${clean}`;
    })
    .join("\n");

  const existingSummary = formatConversationStateForInject(note);
  const prompt = [
    existingSummary ? `現有狀態筆記：\n${existingSummary}` : "",
    `近期對話：\n${transcript}`,
    `請輸出單一 JSON 物件（不要 markdown 圍欄、不要多餘說明），欄位：`,
    `{"goal":"一句話概括這串對話的核心目標（≤80字）","hardConstraints":["使用者明確要求不可違反的硬約束，最多5條"],"decisions":["已確定的重要決策／參數／結論，最多6條"],"progress":["已完成或目前進度，最多4條"],"openQuestions":["尚未釐清或待決定的問題，最多4條"]}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  let raw = "";
  try {
    for await (const ev of routeChat(
      flashModel,
      [{ role: "user", content: prompt }],
      userId,
      controller.signal,
      undefined,
      "你是對話狀態整理助理。只輸出合法 JSON，用繁體中文精簡歸納，保留精確數字／參數／代號，禁止輸出殘缺碎片或 markdown 表格符號。",
      undefined,
      { researchQuery: "" },
    )) {
      if (ev.type === "text") raw += ev.text;
    }
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }

  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return false;
  let parsed: {
    goal?: unknown;
    hardConstraints?: unknown;
    decisions?: unknown;
    progress?: unknown;
    openQuestions?: unknown;
  };
  try {
    parsed = JSON.parse(raw.slice(start, end + 1)) as typeof parsed;
  } catch {
    return false;
  }

  const toList = (arr: unknown, cap: number): StateEntry[] => {
    if (!Array.isArray(arr)) return [];
    const out: StateEntry[] = [];
    for (const item of arr) {
      if (typeof item !== "string") continue;
      const e = makeEntry(item, "system", "confirmed");
      if (e) out.push(e);
      if (out.length >= cap) break;
    }
    return out;
  };

  const latestNote = (await getConversationState(conversationId)) ?? note;
  // 保留使用者親口設定的語氣約束與使用者硬約束
  const userHard = latestNote.hardConstraints.filter(
    (c) => c.status !== "superseded" && (c.provenance === "user" || isSessionStyleConstraintText(c.text)),
  );
  const aiHard = toList(parsed.hardConstraints, 5);
  const aiDecisions = toList(parsed.decisions, 6);
  const aiProgress = toList(parsed.progress, 4);
  const aiOpen = toList(parsed.openQuestions, 4);
  const aiGoal = typeof parsed.goal === "string" ? cleanStateFragment(parsed.goal) : null;

  const refined: ConversationStateNote = {
    ...latestNote,
    conversationId,
    goal: (aiGoal || latestNote.goal).slice(0, 400),
    hardConstraints: mergeEntries(userHard, aiHard, { kind: "hardConstraints" }),
    decisions: aiDecisions.length ? aiDecisions : latestNote.decisions,
    progress: aiProgress.length ? aiProgress : latestNote.progress,
    openQuestions: aiOpen,
    revision: (latestNote.revision || 0) + 1,
    updatedAt: Date.now(),
  };

  await upsertConversationState(refined);
  return true;
}
