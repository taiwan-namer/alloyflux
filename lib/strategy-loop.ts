import { randomUUID } from "node:crypto";
import { db } from "./db";
import { findModel } from "./models";
import {
  BUILTIN_STRATEGY_TEMPLATES,
  TEMPLATE_ID_RE,
  type RecommendedModelSlot,
  type StrategyTemplate,
} from "./strategy-templates";
import { normalizeSuggestedAsks } from "./strategy-suggested-asks";
import { summarizeReportForInject } from "./strategy-report-summary";
import {
  buildPathBinding,
  dispatchMayAffectCurrentPackage,
  embedPathBinding,
  evaluateClaimTarget,
  evaluateRunnerMessageGate,
  pollFieldsFromSnapshot,
  readPathBinding,
} from "@/lib/runner-path-binding.mjs";
import { readLedger } from "./strategy-ledger";

export { evaluateRunnerMessageGate, evaluateClaimTarget };

export type StrategyPlanStatus =
  | "pending_code"
  | "coding"
  | "needs_review"
  | "accepted"
  | "rejected"
  | "blocked";

export type StrategySessionStatus =
  | "discovery"
  | "designing"
  | "ready_to_run"
  | "running"
  | "collecting"
  | "reviewing"
  | "await_code"
  | "ready_next_run"
  | "closed";

export const STRATEGY_SESSION_STATUSES: StrategySessionStatus[] = [
  "discovery",
  "designing",
  "ready_to_run",
  "running",
  "collecting",
  "reviewing",
  "await_code",
  "ready_next_run",
  "closed",
];

export type PauseState = "none" | "pausing" | "paused";
export type PauseAction = "graceful_pause" | "force_pause" | "resume";

export const PAUSE_ACTIONS: PauseAction[] = ["graceful_pause", "force_pause", "resume"];

function normalizePauseState(raw: unknown): PauseState {
  const s = String(raw ?? "");
  if (s === "pausing" || s === "paused") return s;
  return "none";
}

/**
 * 會議室每回合送上游的字數預算。歷史會被 slideMessagesForUpstream 再裁（8 輪、舊 assistant ≤1800 字），
 * 所以長期記憶放 dossier，大數據由 Cursor 本機彙總成報告再上傳。
 * 4A：模型上下文改 bounded history（預設 12＋字元 budget）；API 歷史改分頁／游標，不再以 40 為永久完整歷史。
 */
export const STRATEGY_LIMITS = {
  messageMaxChars: 8000,
  reportMaxChars: 30000,
  dossierMaxChars: 12000,
  reportsInjectMaxChars: 24000,
  reportInjectEachMaxChars: 8000,
  runsInjectMaxChars: 6000,
  /** 送入模型的訊息則數上限（bounded；再受 historyCharBudget 裁切） */
  historyMessages: 12,
  /** 無精確 token 計算器時的保守字元預算（約略對應數 k tokens） */
  historyCharBudget: 24000,
  /** 為 bounded 裁切多撈一些再裁 */
  historyFetchLimit: 40,
  /** 單頁歷史預設／最大 */
  messagesPageSize: 100,
  messagesPageMax: 200,
  /** 單次開房／sync 合併硬頂（超過則 hasMore） */
  messagesHardCap: 2000,
  summaryMaxChars: 800,
  roomQueryMaxChars: 2000,
  roomQueriesPerTurn: 3,
  workspaceMemoryMaxChars: 4000,
  workspaceBriefMaxChars: 6000,
  /** 主持人歷史視窗：至少保留則數；起點對齊 historyWindowStep 的倍數（前綴穩定才吃得到 prompt cache） */
  historyMinMessages: 8,
  historyWindowStep: 4,
  /** 近期對話預設預算；有帳本＋記憶摘要時改走 strategyHistoryCharBudget() → 8000 */
  strategyHistoryCharBudget: 14000,
  /** 歷史中較舊主持人回覆的固定壓縮上限（與聊天的舊回覆相同；使用者原文不裁） */
  historyOlderAssistantMaxChars: 1800,
  /** 同一系列報告（_p1/_p2…）合併後的注入上限 */
  reportSeriesInjectMaxChars: 12000,
  reportsIndexMaxChars: 1500,
  reportFocusMax: 3,
  /** 未觸發回合的 Cursor 通知：注入則數／單則字數 */
  notesInjectMax: 6,
  noteInjectMaxChars: 600,
  /** 精簡會議室：像一般聊天只讀對話；回報可整份貼上 */
  leanMessageMaxChars: 30000,
  leanHistoryMinMessages: 10,
  leanHistoryCharBudget: 40000,
  leanOlderAssistantMaxChars: 1800,
  /** 使用者每提出一次需求後，Cursor 最多能觸發幾次主持人回合 */
  leanCursorTurnsPerTask: 4,
} as const;

export type StrategyRoomMode = "classic" | "lean";
export type LeanTurnType = "align" | "report";

export function readRoomMode(meta: Record<string, unknown> | null | undefined): StrategyRoomMode {
  return meta?.mode === "lean" ? "lean" : "classic";
}

export function parseLeanTurnType(raw: unknown): LeanTurnType | null {
  return raw === "align" || raw === "report" ? raw : null;
}

/** 從最後一則網頁訊息（使用者提出需求）之後，Cursor 已觸發幾次主持人回合 */
export function countCursorTurnsSinceWeb(
  messages: { role: string; structured?: Record<string, unknown> | null }[],
): number {
  let n = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user" || isHistoryExcluded(m.structured)) continue;
    if (m.structured?.source === "web") break;
    n += 1;
  }
  return n;
}

export type StrategyMessageCompletionStatus =
  | "ok"
  | "degraded"
  | "partial"
  | "aborted"
  | "failed";

export type StrategySessionMessageRow = {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  structured: Record<string, unknown>;
  createdAt: number;
  speakerModel: string | null;
  speakerRole: string | null;
  speakerLabel: string | null;
  turnId: string | null;
  completionStatus: StrategyMessageCompletionStatus | null;
};

/** 編碼／解碼歷史游標：`${createdAt}:${id}`（較舊方向） */
export function encodeMessageCursor(createdAt: number, id: string): string {
  return `${createdAt}:${id}`;
}

export function decodeMessageCursor(raw: string | null | undefined): { createdAt: number; id: string } | null {
  if (!raw || !raw.trim()) return null;
  const idx = raw.indexOf(":");
  if (idx <= 0) return null;
  const createdAt = Number(raw.slice(0, idx));
  const id = raw.slice(idx + 1).trim();
  if (!Number.isFinite(createdAt) || !id) return null;
  return { createdAt, id };
}

/** partial 是否應寫入 lead assistant 列（空字串禁止，避免前端空氣泡） */
export function shouldPersistPartialAssistant(visibleText: string): boolean {
  return Boolean(visibleText?.trim());
}

/** idempotent 命中時是否允許以較完整狀態覆寫（串流快照／done-after-abort／retry） */
export function shouldUpgradeTurnCompletion(
  prev: StrategyMessageCompletionStatus | null | undefined,
  next: StrategyMessageCompletionStatus | null | undefined,
): boolean {
  // 收尾（ok／degraded）永遠可寫入：分隔線曾標 ok 後，仍要補上 instructions
  if (next === "ok" || next === "degraded") return true;
  // 已收尾的不降回 partial／aborted／failed
  if (prev === "ok" || prev === "degraded") return false;
  // 使用者停止：允許把 partial 覆寫成 aborted（含清空正文）
  if (next === "aborted") return prev == null || prev === "partial" || prev === "aborted" || prev === "failed";
  // 未完成的快照可越寫越長，並可收成 failed；已中斷的不再退回 partial
  if (prev == null || prev === "partial") {
    return next === "partial" || next === "failed";
  }
  return false;
}

/**
 * 從較新往較舊裁切，保留最新輪次；優先維持 user/assistant 成對；受 maxMessages＋maxChars 雙閘。
 * 無精確 token 計算器 → 以字元數作保守 fallback。
 */
export function selectBoundedHistory<T extends { role: string; content: string }>(
  messages: T[],
  opts?: { maxMessages?: number; maxChars?: number },
): T[] {
  const maxMessages = Math.max(1, opts?.maxMessages ?? STRATEGY_LIMITS.historyMessages);
  const maxChars = Math.max(500, opts?.maxChars ?? STRATEGY_LIMITS.historyCharBudget);
  const usable = messages.filter((m) => m.role === "user" || m.role === "assistant");
  if (!usable.length) return [];

  let slice = usable.slice(-maxMessages);
  while (slice.length && slice[0]!.role !== "user") slice = slice.slice(1);

  const totalChars = () => slice.reduce((n, m) => n + (m.content?.length ?? 0), 0);
  while (slice.length > 2 && totalChars() > maxChars) {
    // 從最舊成對移除（user + 其後 assistant），否則只移一則
    if (slice[0]?.role === "user" && slice[1]?.role === "assistant") {
      slice = slice.slice(2);
    } else {
      slice = slice.slice(1);
    }
    while (slice.length && slice[0]!.role !== "user") slice = slice.slice(1);
  }
  if (totalChars() > maxChars && slice.length) {
    // 仍超標：裁最舊一則 content 尾端保留頭（極保守，通常不會走到）
    const first = slice[0]!;
    const budget = Math.max(200, maxChars - totalChars() + first.content.length);
    slice = [{ ...first, content: first.content.slice(0, budget) }, ...slice.slice(1)];
  }
  return slice;
}

function headTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.62);
  const tail = Math.max(0, max - head);
  return `${text.slice(0, head)}\n…[中略]…\n${text.slice(-tail)}`;
}

/** Cursor 通知（noReply）、顧問發言、紅隊／驗收審計不進主持人原始 assistant 歷史（由專用區塊注入） */
export function isHistoryExcluded(structured: Record<string, unknown> | null | undefined): boolean {
  const kind = structured?.kind;
  return (
    kind === "note" ||
    kind === "advisor" ||
    kind === "redteam_audit" ||
    kind === "verifier_audit"
  );
}

/**
 * 找出「主導尚未回覆處理」的最新一則獨立驗收官審查（verifier_audit），
 * 組成明確區塊注入主導下一輪上下文，避免主導看不到驗收退回理由。
 */
export function buildLatestVerifierFeedbackBlock(
  messages: ReadonlyArray<{
    role: string;
    content: string;
    createdAt?: number;
    structured?: Record<string, unknown> | null;
  }>,
  maxChars = 1200,
): string {
  // 由新往舊掃描：遇到主導自己的 assistant 回覆就停止（代表更早的驗收已被處理過）
  let latestVerifier: {
    content: string;
    structured?: Record<string, unknown> | null;
  } | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    const kind = m.structured?.kind;
    if (kind === "verifier_audit") {
      latestVerifier = m;
      break;
    }
    if (isHistoryExcluded(m.structured)) continue;
    // 遇到主導自己的回覆，代表前面沒有未處理的獨立驗收
    break;
  }
  if (!latestVerifier || !latestVerifier.content.trim()) return "";

  const audit =
    latestVerifier.structured &&
    typeof latestVerifier.structured.audit === "object" &&
    latestVerifier.structured.audit !== null
      ? (latestVerifier.structured.audit as Record<string, unknown>)
      : null;
  const verdict = typeof audit?.verdict === "string" ? audit.verdict.toLowerCase() : "";
  const fatalFlaw = typeof audit?.fatalFlaw === "string" ? audit.fatalFlaw.trim() : "";
  const recomputeAsk = typeof audit?.recomputeAsk === "string" ? audit.recomputeAsk.trim() : "";
  const body = headTail(latestVerifier.content.trim(), maxChars);
  const isReject =
    verdict === "reject" || (!verdict && /❌|獨立驗收退回/.test(body));

  if (isReject) {
    const lines = [
      "## 🛡️ 獨立驗收官最新退回（尚未處理｜請正面逐項修正或獨立重算，不可忽略）",
      "- 判決：❌ 退回（reject）",
      fatalFlaw ? `- 最致命漏洞：${fatalFlaw}` : "",
      recomputeAsk ? `- 獨立重算要求：${recomputeAsk}` : "",
      "- 完整評論原文：",
      body,
    ].filter(Boolean);
    return lines.join("\n");
  }

  return `## 🛡️ 獨立驗收官最新審查（已通過｜附註限制仍須留意）\n${body}`;
}

export type RedTeamTriggerReason = "periodic" | "verifier_deadlock" | null;

/**
 * 判斷本輪是否應喚醒紅隊總監：
 * 1. verifier_deadlock：自上一次紅隊介入或驗收通過後，已連續累積 >= 2 次獨立驗收退回（主導與驗收官陷入細節僵局）。
 * 2. periodic：固定每 intervalTurns 輪巡檢。
 */
export function shouldTriggerRedTeamAudit(opts: {
  autopilotStreak: number;
  intervalTurns?: number;
  deadlockRejects?: number;
  recentMessages?: ReadonlyArray<{
    role: string;
    content: string;
    structured?: Record<string, unknown> | null;
  }>;
}): { trigger: boolean; reason: RedTeamTriggerReason; consecutiveRejects: number } {
  const interval = opts.intervalTurns ?? 12;
  const deadlockThreshold = opts.deadlockRejects ?? 2;
  let consecutiveRejects = 0;

  if (Array.isArray(opts.recentMessages)) {
    for (let i = opts.recentMessages.length - 1; i >= 0; i--) {
      const m = opts.recentMessages[i]!;
      const kind = m.structured?.kind;
      if (kind === "redteam_audit") break;
      if (kind === "verifier_audit") {
        const audit =
          m.structured &&
          typeof m.structured.audit === "object" &&
          m.structured.audit !== null
            ? (m.structured.audit as Record<string, unknown>)
            : null;
        const verdict = typeof audit?.verdict === "string" ? audit.verdict.toLowerCase() : "";
        const isReject =
          verdict === "reject" || (!verdict && /❌|獨立驗收退回/.test(m.content || ""));
        if (isReject) {
          consecutiveRejects += 1;
        } else {
          break;
        }
      }
    }
  }

  if (consecutiveRejects >= deadlockThreshold) {
    return { trigger: true, reason: "verifier_deadlock", consecutiveRejects };
  }
  if (opts.autopilotStreak > 0 && interval > 0 && opts.autopilotStreak % interval === 0) {
    return { trigger: true, reason: "periodic", consecutiveRejects };
  }
  return { trigger: false, reason: null, consecutiveRejects };
}

/**
 * 近期對話字數預算（T4）：帳本有項目且會議室記憶摘要非空 → 8000；其餘維持 14000。
 */
export function strategyHistoryCharBudget(opts?: {
  hasLedgerItems?: boolean;
  hasRoomMemorySummary?: boolean;
}): number {
  if (opts?.hasLedgerItems && opts?.hasRoomMemorySummary) return 8000;
  return STRATEGY_LIMITS.strategyHistoryCharBudget;
}

/** T2：已注入（正文或摘要）的報告，供近期對話去重。 */
export type InjectedReportRef = {
  id: string;
  title?: string;
  /** 實際注入字串（全文或 T5 摘要） */
  injectedText: string;
  /** 可選：同份報告的本機路徑（opt_reports/*.md） */
  paths?: string[];
};

/** route／absorb 組裝 selectStrategyHistory 參數（可單測；不含 DB）。 */
export type StrategyHistorySelectInput = {
  offset?: number;
  lean?: boolean;
  excludeMessageId?: string;
  currentTurnContent?: string;
  hasLedgerItems?: boolean;
  hasRoomMemorySummary?: boolean;
  /** T2：本回合已注入的報告（有則對 Cursor 回報做去重） */
  injectedReports?: InjectedReportRef[];
};

export function strategyHistorySelectOpts(input: StrategyHistorySelectInput): {
  offset?: number;
  minKeep?: number;
  maxChars?: number;
  olderAssistantMaxChars?: number;
  excludeMessageId?: string;
  currentTurnContent?: string;
  hasLedgerItems?: boolean;
  hasRoomMemorySummary?: boolean;
  injectedReports?: InjectedReportRef[];
} {
  const turn = {
    excludeMessageId: input.excludeMessageId,
    currentTurnContent: input.currentTurnContent,
    hasLedgerItems: input.hasLedgerItems,
    hasRoomMemorySummary: input.hasRoomMemorySummary,
    injectedReports: input.injectedReports,
  };
  if (input.lean) {
    return {
      ...turn,
      offset: input.offset,
      minKeep: STRATEGY_LIMITS.leanHistoryMinMessages,
      maxChars: STRATEGY_LIMITS.leanHistoryCharBudget,
      olderAssistantMaxChars: STRATEGY_LIMITS.leanOlderAssistantMaxChars,
    };
  }
  return { ...turn, offset: input.offset };
}

/** T1：自歷史中排除本回合訊息；有 id 優先，否則只排除最新一則內容全等者。 */
export function excludeCurrentTurnFromHistory<
  T extends { id?: string; content: string },
>(
  messages: T[],
  opts?: { excludeMessageId?: string; currentTurnContent?: string },
): T[] {
  if (!messages.length) return messages;
  const id = opts?.excludeMessageId?.trim();
  if (id) return messages.filter((m) => m.id !== id);

  const content = opts?.currentTurnContent;
  if (typeof content === "string") {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.content === content) {
        return messages.slice(0, i).concat(messages.slice(i + 1));
      }
    }
  }
  return messages;
}

const SREP_ID_RE = /srep_[a-z0-9]+/gi;
const OPT_REPORT_PATH_RE = /opt_reports\/[\w.\-]+\.md/gi;

/** 自訊息抽出報告引用（srep id 或 opt_reports 路徑） */
export function extractReportRefsFromText(text: string): { ids: string[]; paths: string[] } {
  const ids = [...new Set([...(text.match(SREP_ID_RE) ?? [])].map((x) => x.toLowerCase()))];
  const paths = [...new Set([...(text.match(OPT_REPORT_PATH_RE) ?? [])])];
  return { ids, paths };
}

function isCursorReportMessage(m: {
  role: string;
  content: string;
  structured?: Record<string, unknown> | null;
}): boolean {
  if (m.role !== "user") return false;
  const st = m.structured;
  if (st?.turnType === "report" || st?.kind === "report") return true;
  const c = m.content ?? "";
  if (/本機自動執行回報|已自動上傳報告|詳見報告\s+srep_/i.test(c)) return true;
  if (SREP_ID_RE.test(c) && c.length > 400) {
    SREP_ID_RE.lastIndex = 0;
    return true;
  }
  SREP_ID_RE.lastIndex = 0;
  if (OPT_REPORT_PATH_RE.test(c) && c.length > 400) {
    OPT_REPORT_PATH_RE.lastIndex = 0;
    return true;
  }
  OPT_REPORT_PATH_RE.lastIndex = 0;
  return false;
}

/** 驗收數字／自查清單／指標列：去重時必須保留 */
export function isT2PreservedLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/〔見報告/.test(t)) return true;
  if (/exit\s*=/i.test(t)) return true;
  if (/字數/.test(t)) return true;
  if (/驗收|自查/.test(t)) return true;
  if (/[✅❌]/.test(t)) return true;
  if (/^【.*回報/.test(t)) return true;
  if (/已自動上傳報告/i.test(t)) return true;
  if (/^#{1,6}\s*(驗收|自查|Summary)/i.test(t)) return true;
  if (/N[_＝=]\s*\d+|≤\s*\d+|≥\s*\d+|\/\s*7\b/.test(t)) return true;
  if (/^(\(?[a-g]\)|\d+[\.\)、])\s*.{0,160}$/i.test(t) && /通過|失敗|驗收|✅|❌|基線|tsc|estTokens|duplicate/i.test(t)) {
    return true;
  }
  return false;
}

function paragraphDuplicatesInjected(para: string, injectedText: string): boolean {
  const p = para.trim();
  if (p.length < 40) return false;
  if (injectedText.includes(p)) return true;
  const needle = p.slice(0, Math.min(120, p.length));
  if (needle.length >= 40 && injectedText.includes(needle)) return true;
  const lines = p
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 20 && !isT2PreservedLine(l));
  if (lines.length >= 2) {
    const hit = lines.filter((l) => injectedText.includes(l)).length;
    if (hit / lines.length >= 0.5) return true;
  }
  return false;
}

function matchInjectedReports(
  content: string,
  injected: InjectedReportRef[],
): InjectedReportRef[] {
  const { ids, paths } = extractReportRefsFromText(content);
  const idSet = new Set(ids.map((x) => x.toLowerCase()));
  const pathSet = new Set(paths);
  const out: InjectedReportRef[] = [];
  const seen = new Set<string>();
  for (const r of injected) {
    const key = r.id.toLowerCase();
    const pathHit = (r.paths ?? []).some((p) => pathSet.has(p));
    if (!idSet.has(key) && !pathHit) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/**
 * T2：若 Cursor 回報引用的報告已注入正文／摘要，將重複段落換成〔見報告 X〕；
 * 保留驗收數字、自查清單、exit／字數等指標列。
 */
export function dedupeMessageAgainstInjectedReports(
  content: string,
  injected: InjectedReportRef[],
): string {
  if (!content || !injected.length) return content;
  const matched = matchInjectedReports(content, injected);
  if (!matched.length) return content;

  const combinedInjected = matched.map((r) => r.injectedText).join("\n");
  const label = matched.map((r) => r.id).join("、");
  const refLine = `〔見報告 ${label}〕`;

  const paras = content.split(/\n{2,}/);
  const out: string[] = [];
  let replaced = false;
  for (const para of paras) {
    const lines = para.split("\n");
    const keepLines = lines.filter((l) => isT2PreservedLine(l));
    const bodyLines = lines.filter((l) => !isT2PreservedLine(l));
    const bodyPara = bodyLines.join("\n").trim();
    if (bodyPara && paragraphDuplicatesInjected(bodyPara, combinedInjected)) {
      const next = [...keepLines];
      if (!replaced) {
        next.push(refLine);
        replaced = true;
      } else if (!next.some((l) => /〔見報告/.test(l))) {
        // 已換過則略過重複正文段，只留保留列
      }
      const joined = next.join("\n").trim();
      if (joined) out.push(joined);
      continue;
    }
    out.push(para);
  }

  if (!replaced) {
    // 整篇高度重疊但分段沒抓到：在文末附參照並裁掉與注入重疊的長段
    const flat = content.trim();
    if (paragraphDuplicatesInjected(flat, combinedInjected)) {
      const kept = content
        .split("\n")
        .filter((l) => isT2PreservedLine(l) || l.trim().length === 0)
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      return kept ? `${kept}\n${refLine}` : refLine;
    }
    return content;
  }

  return out.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function dedupeHistoryAgainstInjectedReports<
  T extends { role: string; content: string; structured?: Record<string, unknown> | null },
>(messages: T[], injected: InjectedReportRef[] | undefined): T[] {
  if (!injected?.length || !messages.length) return messages;
  return messages.map((m) => {
    if (!isCursorReportMessage(m)) return m;
    const next = dedupeMessageAgainstInjectedReports(m.content, injected);
    return next === m.content ? m : { ...m, content: next };
  });
}

/**
 * 主持人歷史：起點對齊格線（每 historyWindowStep 則才前移），超出字數也按格線前移；
 * 較舊訊息依自身內容固定壓縮。連續幾回合送出的開頭完全相同，才命中 prompt cache。
 * T1：可經 excludeMessageId／currentTurnContent 排除本回合訊息（不計入預算）。
 * T4：未顯式傳 maxChars 時，依帳本＋記憶摘要決定 8000／14000。
 * T2：可經 injectedReports 對 Cursor 回報與已注入報告去重（在預算計算前套用）。
 */
export function selectStrategyHistory<
  T extends { role: string; content: string; id?: string; structured?: Record<string, unknown> | null },
>(
  messages: T[],
  opts?: {
    minKeep?: number;
    step?: number;
    maxChars?: number;
    offset?: number;
    olderAssistantMaxChars?: number;
    /** 本回合訊息 id（優先） */
    excludeMessageId?: string;
    /** 無 id 時：只排除最新一則、內容與本回合全等者 */
    currentTurnContent?: string;
    hasLedgerItems?: boolean;
    hasRoomMemorySummary?: boolean;
    /** T2 */
    injectedReports?: InjectedReportRef[];
  },
): T[] {
  const afterT1 = excludeCurrentTurnFromHistory(messages, opts);
  // T2：先去重再算預算，避免重複報告正文佔滿近期對話額度
  const filtered = dedupeHistoryAgainstInjectedReports(afterT1, opts?.injectedReports);
  const minKeep = Math.max(2, opts?.minKeep ?? STRATEGY_LIMITS.historyMinMessages);
  const step = Math.max(1, opts?.step ?? STRATEGY_LIMITS.historyWindowStep);
  const maxChars = Math.max(
    500,
    opts?.maxChars ??
      strategyHistoryCharBudget({
        hasLedgerItems: opts?.hasLedgerItems,
        hasRoomMemorySummary: opts?.hasRoomMemorySummary,
      }),
  );
  // offset＝這批訊息之前還有幾則（DB 只撈最新 N 則時）；格線以整房的絕對序號計算
  const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
  if (!filtered.length) return [];

  const total = offset + filtered.length;
  let startAbs = total <= minKeep ? 0 : Math.floor((total - minKeep) / step) * step;
  if (startAbs < offset) startAbs = Math.ceil(offset / step) * step;
  const counted = (m: T) => (isHistoryExcluded(m.structured) ? 0 : m.content?.length ?? 0);
  const charsFrom = (abs: number) => filtered.slice(abs - offset).reduce((n, m) => n + counted(m), 0);
  while (startAbs + step < total && charsFrom(startAbs) > maxChars) startAbs += step;

  const localStart = Math.min(Math.max(0, startAbs - offset), Math.max(0, filtered.length - 2));
  let slice = filtered
    .slice(localStart)
    .filter((m) => (m.role === "user" || m.role === "assistant") && !isHistoryExcluded(m.structured));
  while (slice.length > 1 && slice[0]!.role !== "user") slice = slice.slice(1);
  if (!slice.length) return [];

  let lastAssistant = -1;
  for (let i = slice.length - 1; i >= 0; i--) {
    if (slice[i]!.role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  const lastIdx = slice.length - 1;
  return slice.map((m, i) => {
    if (i === lastIdx || i === lastAssistant) return m;
    // 使用者原文保留。只壓縮較舊的主持人回覆。
    if (m.role !== "assistant") return m;
    const max = opts?.olderAssistantMaxChars ?? STRATEGY_LIMITS.historyOlderAssistantMaxChars;
    const content = headTail(m.content ?? "", max);
    return content === m.content ? m : { ...m, content };
  });
}

export type InjectableReport = {
  id: string;
  requestId: string;
  title: string;
  content: string;
  chars: number;
  createdAt: number;
};

/** `xxx_p2`、`xxx-p3` 視為同一系列 */
export function reportSeriesKey(title: string): string {
  return title.trim().replace(/[_\-\s]+p\d+$/i, "").toLowerCase() || title.trim().toLowerCase();
}

function oneLine(content: string, max = 60): string {
  const line = content.replace(/\s+/g, " ").trim();
  if (!line) return "（空）";
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/**
 * 報告注入：放「上一回合之後新上傳」、目前工作包開始後上傳（驗收前）與主持人指名（reportFocus）的報告正文，
 * 同系列分段合併；其餘只進索引。T5：非 reportFocus 先合併再摘要；focus 仍全文（受系列上限）。
 */
export function buildReportInjection(
  reports: InjectableReport[],
  opts: { lastHostTurnAt: number; focusIds: string[]; packageSince?: number; directMode?: boolean },
): { bodies: string; index: string; injectedIds: string[]; injectedReports: InjectedReportRef[] } {
  const L = STRATEGY_LIMITS;
  const focus = new Set(opts.focusIds.slice(0, L.reportFocusMax));
  const since = opts.packageSince ?? 0;
  const picked = reports.filter(
    (r) => r.createdAt > opts.lastHostTurnAt || (since > 0 && r.createdAt >= since) || focus.has(r.id),
  );
  const pickedIds = new Set(picked.map((r) => r.id));

  const groups = new Map<string, InjectableReport[]>();
  for (const r of picked) {
    const key = reportSeriesKey(r.title);
    const arr = groups.get(key) ?? [];
    arr.push(r);
    groups.set(key, arr);
  }
  const ordered = [...groups.values()]
    .map((parts) => parts.sort((a, b) => a.createdAt - b.createdAt))
    .sort((a, b) => b[b.length - 1]!.createdAt - a[a.length - 1]!.createdAt);

  let bodies = "";
  const injectedIds: string[] = [];
  const injectedReports: InjectedReportRef[] = [];
  for (let gi = 0; gi < ordered.length; gi += 1) {
    const parts = ordered[gi]!;
    const head = parts
      .map((r) => `${r.id}${r.requestId ? ` [${r.requestId}]` : ""}`)
      .join("、");
    const merged = parts.map((r) => r.content).join("\n");
    const focused = parts.some((r) => focus.has(r.id));
    const isDirectLatest = Boolean(opts.directMode && gi === 0);
    const primaryId = parts[parts.length - 1]!.id;
    let body: string;
    if (isDirectLatest) {
      const cap = 20_000;
      body =
        merged.length > cap
          ? `${merged.slice(0, 12_000)}\n\n…[中間省略 ${merged.length - 19_500} 字]…\n\n${merged.slice(-7_500)}`
          : merged;
    } else if (focused) {
      body =
        merged.length > L.reportSeriesInjectMaxChars
          ? `${merged.slice(0, L.reportSeriesInjectMaxChars)}\n…[截斷]`
          : merged;
    } else {
      body = summarizeReportForInject(primaryId, merged);
    }
    const block = `\n### 報告 ${head}：${parts[0]!.title}${parts.length > 1 ? `（${parts.length} 段已合併）` : ""}\n${body}\n`;
    if (bodies.length + block.length > L.reportsInjectMaxChars) continue;
    bodies += block;
    injectedIds.push(...parts.map((r) => r.id));
    const pathRe = /opt_reports\/[\w.\-]+\.md/gi;
    const paths = [
      ...new Set(
        parts.flatMap((r) => {
          const fromTitle = [...(r.title.match(pathRe) ?? [])];
          pathRe.lastIndex = 0;
          const fromBody = [...(r.content.match(pathRe) ?? [])];
          pathRe.lastIndex = 0;
          return [...fromTitle, ...fromBody];
        }),
      ),
    ];
    for (const r of parts) {
      injectedReports.push({
        id: r.id,
        title: r.title,
        injectedText: body,
        paths: paths.length ? paths : undefined,
      });
    }
  }

  const injectedSet = new Set(injectedIds);
  let index = "";
  for (const r of reports) {
    if (injectedSet.has(r.id)) continue;
    const skipped = pickedIds.has(r.id) ? "（超出注入上限）" : "";
    const line = `- ${r.id}：${r.title}（${r.chars} 字）${skipped} ${oneLine(r.content)}\n`;
    if (index.length + line.length > L.reportsIndexMaxChars) {
      index += "- …（更早的報告略）\n";
      break;
    }
    index += line;
  }
  return { bodies, index: index.trimEnd(), injectedIds, injectedReports };
}

export type StrategyDossier = {
  strategies: Record<string, string>;
  findings: string[];
  decisions: string[];
  fPlan: Record<string, unknown> | null;
};

let tablesReady: Promise<void> | null = null;
/** 生產庫多半已建表；probe 成功即可服務側欄，DDL 背景補齊 */
let schemaMigrated = false;

function ensureTables(): Promise<void> {
  if (!tablesReady) {
    tablesReady = prepareTables().catch((e) => {
      tablesReady = null;
      throw e;
    });
  }
  return tablesReady;
}

/**
 * 熱路徑 schema probe：缺任一欄位就讓 prepareTables 走 createTables／ALTER。
 * 必須含 B2 派送遙測欄（started_at／executing_at／reported_at），否則 claim／done 會 500。
 */
export const STRATEGY_SCHEMA_PROBE_SQL = `SELECT
           (SELECT deleted_at FROM strategy_sessions LIMIT 1) AS _a,
           (SELECT turn_lock FROM strategy_sessions LIMIT 1) AS _b,
           (SELECT turn_lock_at FROM strategy_sessions LIMIT 1) AS _b2,
           (SELECT pause_state FROM strategy_sessions LIMIT 1) AS _b3,
           (SELECT models_json FROM strategy_sessions LIMIT 1) AS _b4,
           (SELECT template_id FROM strategy_sessions LIMIT 1) AS _b5,
           (SELECT workspace_id FROM strategy_sessions LIMIT 1) AS _b6,
           (SELECT turn_id FROM strategy_session_messages LIMIT 1) AS _c,
           (SELECT speaker_model FROM strategy_session_messages LIMIT 1) AS _c2,
           (SELECT completion_status FROM strategy_session_messages LIMIT 1) AS _c3,
           (SELECT id FROM strategy_templates LIMIT 1) AS _d,
           (SELECT id FROM strategy_dispatch_items LIMIT 1) AS _e,
           (SELECT started_at FROM strategy_dispatch_items LIMIT 1) AS _e_started,
           (SELECT executing_at FROM strategy_dispatch_items LIMIT 1) AS _e_executing,
           (SELECT reported_at FROM strategy_dispatch_items LIMIT 1) AS _e_reported,
           (SELECT id FROM strategy_workspaces LIMIT 1) AS _f,
           (SELECT session_id FROM strategy_loop_runs LIMIT 1) AS _g,
           (SELECT id FROM strategy_session_reports LIMIT 1) AS _h`;

async function prepareTables(): Promise<void> {
  // 熱路徑：單一唯讀 probe 確認所有必要表與最新欄位存在（0 個 ALTER TABLE / 0 個鎖表 / 不塞爆 max:1 連線）
  try {
    await db().prepare(STRATEGY_SCHEMA_PROBE_SQL).get();
    schemaMigrated = true;
    return;
  } catch {
    // 僅全新資料庫或缺欄時才同步執行完整建表與補欄
  }
  await createTables();
  await db().exec(`ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS turn_lock TEXT`);
  await db().exec(`ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS turn_lock_at BIGINT`);
  schemaMigrated = true;
}

async function execAll(stmts: string[]): Promise<void> {
  await Promise.all(stmts.map((sql) => db().exec(sql)));
}

async function createTables(): Promise<void> {
  // 分階段平行：先建表 → 再 ALTER／INDEX（IF NOT EXISTS，可重入）
  await execAll([
    `CREATE TABLE IF NOT EXISTS strategy_loop_runs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      profile_id TEXT NOT NULL DEFAULT '',
      strategy_version TEXT NOT NULL DEFAULT '',
      git_commit TEXT NOT NULL DEFAULT '',
      summary_json TEXT NOT NULL DEFAULT '{}',
      review_excerpt TEXT NOT NULL DEFAULT '',
      metrics_json TEXT NOT NULL DEFAULT '{}',
      session_id TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS strategy_loop_plans (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_code',
      hypotheses_json TEXT NOT NULL DEFAULT '[]',
      change_requests_json TEXT NOT NULL DEFAULT '[]',
      acceptance_json TEXT NOT NULL DEFAULT '[]',
      raw_analysis TEXT NOT NULL DEFAULT '',
      round_index INT NOT NULL DEFAULT 1,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS strategy_loop_code_results (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      files_changed_json TEXT NOT NULL DEFAULT '[]',
      checks_ok INT NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS strategy_loop_retros (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      window_hours INT NOT NULL DEFAULT 12,
      summary_json TEXT NOT NULL DEFAULT '{}',
      next_hypotheses_json TEXT NOT NULL DEFAULT '[]',
      created_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS strategy_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      profile_id TEXT NOT NULL DEFAULT '',
      strategy_version TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'collecting',
      model TEXT NOT NULL DEFAULT '',
      pending_instructions_json TEXT NOT NULL DEFAULT '[]',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS strategy_session_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      structured_json TEXT NOT NULL DEFAULT '{}',
      created_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS strategy_session_reports (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      request_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'analysis',
      title TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      chars INT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS strategy_workspaces (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      template_id TEXT NOT NULL DEFAULT 'automax',
      memory_json TEXT NOT NULL DEFAULT '{}',
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      deleted_at BIGINT
    )`,
    `CREATE TABLE IF NOT EXISTS strategy_dispatch_items (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      instruction_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      note TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL,
      dispatched_at BIGINT,
      done_at BIGINT,
      started_at BIGINT,
      executing_at BIGINT,
      reported_at BIGINT
    )`,
    `CREATE TABLE IF NOT EXISTS strategy_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      stages_json TEXT NOT NULL DEFAULT '[]',
      quick_prompts_json TEXT NOT NULL DEFAULT '[]',
      recommended_models_json TEXT NOT NULL DEFAULT '[]',
      system_prompt TEXT NOT NULL DEFAULT '',
      stream_lead_preface TEXT NOT NULL DEFAULT '',
      enabled INT NOT NULL DEFAULT 1,
      sort_order INT NOT NULL DEFAULT 100,
      is_builtin INT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    )`,
  ]);

  await execAll([
    `ALTER TABLE strategy_loop_runs ADD COLUMN IF NOT EXISTS session_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS workspace_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS topic TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS summary TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS summary_updated_at BIGINT NOT NULL DEFAULT 0`,
    `ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS auto_dispatch INT NOT NULL DEFAULT 1`,
    `ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS pause_state TEXT NOT NULL DEFAULT 'none'`,
    `ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS models_json TEXT`,
    `ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS template_id TEXT`,
    `ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS deleted_at BIGINT`,
    `ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS turn_lock TEXT`,
    `ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS turn_lock_at BIGINT`,
    `ALTER TABLE strategy_session_messages ADD COLUMN IF NOT EXISTS speaker_model TEXT`,
    `ALTER TABLE strategy_session_messages ADD COLUMN IF NOT EXISTS speaker_role TEXT`,
    `ALTER TABLE strategy_session_messages ADD COLUMN IF NOT EXISTS speaker_label TEXT`,
    `ALTER TABLE strategy_session_messages ADD COLUMN IF NOT EXISTS turn_id TEXT`,
    `ALTER TABLE strategy_session_messages ADD COLUMN IF NOT EXISTS completion_status TEXT`,
    `ALTER TABLE strategy_dispatch_items ADD COLUMN IF NOT EXISTS started_at BIGINT`,
    `ALTER TABLE strategy_dispatch_items ADD COLUMN IF NOT EXISTS executing_at BIGINT`,
    `ALTER TABLE strategy_dispatch_items ADD COLUMN IF NOT EXISTS reported_at BIGINT`,
  ]);

  await execAll([
    `CREATE INDEX IF NOT EXISTS idx_strategy_loop_runs_user
      ON strategy_loop_runs(user_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_loop_plans_user_status
      ON strategy_loop_plans(user_id, status, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_loop_code_results_plan
      ON strategy_loop_code_results(plan_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_loop_retros_user
      ON strategy_loop_retros(user_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_sessions_user
      ON strategy_sessions(user_id, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_session_messages_sess
      ON strategy_session_messages(session_id, created_at ASC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_session_reports_sess
      ON strategy_session_reports(session_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_loop_runs_session
      ON strategy_loop_runs(session_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_workspaces_user
      ON strategy_workspaces(user_id, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_session_messages_turn
      ON strategy_session_messages(session_id, turn_id)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_sessions_workspace
      ON strategy_sessions(workspace_id, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_sessions_user_active
      ON strategy_sessions(user_id, updated_at DESC)
      WHERE deleted_at IS NULL`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_dispatch_session
      ON strategy_dispatch_items(session_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_dispatch_user_status
      ON strategy_dispatch_items(user_id, status, created_at ASC)`,
    `CREATE INDEX IF NOT EXISTS idx_strategy_templates_enabled
      ON strategy_templates(enabled, sort_order ASC, id ASC)`,
  ]);

  await seedBuiltinStrategyTemplates();
}

async function seedBuiltinStrategyTemplates(): Promise<void> {
  // 多數實例已有內建範本：先探針，避免每次冷啟連插 N 筆
  try {
    const hit = await db()
      .prepare(`SELECT 1 AS ok FROM strategy_templates WHERE is_builtin = 1 LIMIT 1`)
      .get();
    if (hit) return;
  } catch {
    /* 表剛建好也可能尚無列 → 繼續 seed */
  }
  const ts = nowMs();
  await Promise.all(
    BUILTIN_STRATEGY_TEMPLATES.map((t) =>
      db()
        .prepare(
          `INSERT INTO strategy_templates (
            id, name, description, stages_json, quick_prompts_json, recommended_models_json,
            system_prompt, stream_lead_preface, enabled, sort_order, is_builtin, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
        )
        .run(
          t.id,
          t.name,
          t.description,
          JSON.stringify(t.stages),
          JSON.stringify(t.quickPrompts),
          JSON.stringify(t.recommendedModels),
          t.systemPrompt,
          t.streamLeadPreface,
          t.sortOrder ?? 100,
          ts,
          ts,
        ),
    ),
  );
}

function nowMs(): number {
  return Date.now();
}

/** 單調遞增 updated_at，避免同毫秒雙寫導致 /sync 漏訊。 */
export async function touchSessionUpdatedAt(userId: string, sessionId: string): Promise<void> {
  await ensureTables();
  const ts = nowMs();
  await db()
    .prepare(
      `UPDATE strategy_sessions
       SET updated_at = GREATEST(updated_at + 1, ?)
       WHERE id = ? AND user_id = ?`,
    )
    .run(ts, sessionId, userId);
}

export async function createStrategyRun(input: {
  userId: string;
  profileId?: string;
  strategyVersion?: string;
  gitCommit?: string;
  summary?: Record<string, unknown>;
  reviewExcerpt?: string;
  metrics?: Record<string, unknown>;
  sessionId?: string;
}): Promise<{ id: string; createdAt: number }> {
  await ensureTables();
  const id = `run_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const createdAt = nowMs();
  await db()
    .prepare(
      `INSERT INTO strategy_loop_runs
        (id, user_id, profile_id, strategy_version, git_commit, summary_json, review_excerpt, metrics_json, session_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.userId,
      input.profileId ?? "",
      input.strategyVersion ?? "",
      input.gitCommit ?? "",
      JSON.stringify(input.summary ?? {}),
      input.reviewExcerpt ?? "",
      JSON.stringify(input.metrics ?? {}),
      input.sessionId ?? "",
      createdAt,
    );
  return { id, createdAt };
}

export async function getStrategyRun(userId: string, runId: string) {
  await ensureTables();
  const row = (await db()
    .prepare(`SELECT * FROM strategy_loop_runs WHERE id = ? AND user_id = ?`)
    .get(runId, userId)) as Record<string, unknown> | undefined;
  return row ? mapRun(row) : null;
}

export async function listStrategyRuns(userId: string, limit = 20) {
  await ensureTables();
  const rows = (await db()
    .prepare(
      `SELECT * FROM strategy_loop_runs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    )
    .all(userId, Math.min(Math.max(limit, 1), 100))) as Record<string, unknown>[];
  return rows.map(mapRun);
}

function mapRun(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    profileId: String(row.profile_id ?? ""),
    strategyVersion: String(row.strategy_version ?? ""),
    gitCommit: String(row.git_commit ?? ""),
    summary: safeJson(row.summary_json, {}),
    reviewExcerpt: String(row.review_excerpt ?? ""),
    metrics: safeJson(row.metrics_json, {}),
    sessionId: String(row.session_id ?? ""),
    createdAt: Number(row.created_at),
  };
}

export async function createStrategyPlan(input: {
  userId: string;
  runId: string;
  hypotheses?: unknown[];
  changeRequests?: unknown[];
  acceptance?: unknown[];
  rawAnalysis?: string;
  roundIndex?: number;
  status?: StrategyPlanStatus;
}): Promise<{ id: string } | null> {
  await ensureTables();
  // F10：持久化前以 userId+runId 可信歸屬驗證（不得只信呼叫端傳入的 userId 字串）
  const ownedRun = await getStrategyRun(input.userId, input.runId);
  if (!ownedRun) return null;
  const id = `plan_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const ts = nowMs();
  await db()
    .prepare(
      `INSERT INTO strategy_loop_plans
        (id, user_id, run_id, status, hypotheses_json, change_requests_json, acceptance_json, raw_analysis, round_index, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.userId,
      input.runId,
      input.status ?? "pending_code",
      JSON.stringify(input.hypotheses ?? []),
      JSON.stringify(input.changeRequests ?? []),
      JSON.stringify(input.acceptance ?? []),
      input.rawAnalysis ?? "",
      input.roundIndex ?? 1,
      ts,
      ts,
    );
  return { id };
}

export async function listStrategyPlans(
  userId: string,
  opts?: { status?: StrategyPlanStatus; limit?: number },
) {
  await ensureTables();
  const limit = Math.min(Math.max(opts?.limit ?? 20, 1), 100);
  if (opts?.status) {
    const rows = (await db()
      .prepare(
        `SELECT * FROM strategy_loop_plans WHERE user_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(userId, opts.status, limit)) as Record<string, unknown>[];
    return rows.map(mapPlan);
  }
  const rows = (await db()
    .prepare(
      `SELECT * FROM strategy_loop_plans WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    )
    .all(userId, limit)) as Record<string, unknown>[];
  return rows.map(mapPlan);
}

export async function getStrategyPlan(userId: string, planId: string) {
  await ensureTables();
  const row = (await db()
    .prepare(`SELECT * FROM strategy_loop_plans WHERE id = ? AND user_id = ?`)
    .get(planId, userId)) as Record<string, unknown> | undefined;
  return row ? mapPlan(row) : null;
}

export async function updateStrategyPlanStatus(
  userId: string,
  planId: string,
  status: StrategyPlanStatus,
): Promise<boolean> {
  await ensureTables();
  const r = await db()
    .prepare(
      `UPDATE strategy_loop_plans SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
    )
    .run(status, nowMs(), planId, userId);
  return (r.changes ?? 0) > 0;
}

function mapPlan(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    runId: String(row.run_id),
    status: String(row.status) as StrategyPlanStatus,
    hypotheses: safeJson(row.hypotheses_json, [] as unknown[]),
    changeRequests: safeJson(row.change_requests_json, [] as unknown[]),
    acceptance: safeJson(row.acceptance_json, [] as unknown[]),
    rawAnalysis: String(row.raw_analysis ?? ""),
    roundIndex: Number(row.round_index ?? 1),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export async function createCodeResult(input: {
  userId: string;
  planId: string;
  summary?: string;
  filesChanged?: string[];
  checksOk?: boolean;
  notes?: string;
}): Promise<{ id: string }> {
  await ensureTables();
  const id = `code_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  await db()
    .prepare(
      `INSERT INTO strategy_loop_code_results
        (id, user_id, plan_id, summary, files_changed_json, checks_ok, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.userId,
      input.planId,
      input.summary ?? "",
      JSON.stringify(input.filesChanged ?? []),
      input.checksOk ? 1 : 0,
      input.notes ?? "",
      nowMs(),
    );
  await updateStrategyPlanStatus(input.userId, input.planId, "needs_review");
  return { id };
}

export async function createRetro(input: {
  userId: string;
  windowHours?: number;
  summary?: Record<string, unknown>;
  nextHypotheses?: unknown[];
}): Promise<{ id: string }> {
  await ensureTables();
  const id = `retro_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  await db()
    .prepare(
      `INSERT INTO strategy_loop_retros
        (id, user_id, window_hours, summary_json, next_hypotheses_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.userId,
      input.windowHours ?? 12,
      JSON.stringify(input.summary ?? {}),
      JSON.stringify(input.nextHypotheses ?? []),
      nowMs(),
    );
  return { id };
}

export async function listRetros(userId: string, limit = 10) {
  await ensureTables();
  const rows = (await db()
    .prepare(
      `SELECT * FROM strategy_loop_retros WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    )
    .all(userId, Math.min(Math.max(limit, 1), 50))) as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    userId: String(row.user_id),
    windowHours: Number(row.window_hours ?? 12),
    summary: safeJson(row.summary_json, {}),
    nextHypotheses: safeJson(row.next_hypotheses_json, [] as unknown[]),
    createdAt: Number(row.created_at),
  }));
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export type SessionMemberRole = "lead" | "critic" | "engineer" | "verifier" | "custom";

export type SessionMember = {
  modelId: string;
  role: SessionMemberRole;
  label: string;
};

const MEMBER_ROLES: SessionMemberRole[] = ["lead", "critic", "engineer", "verifier", "custom"];

export function parseSessionModels(raw: unknown): SessionMember[] | null {
  if (raw == null || raw === "") return null;
  const arr = typeof raw === "string" ? safeJson(raw, null as unknown) : raw;
  if (!Array.isArray(arr) || arr.length === 0) return null;
  return arr
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const o = item as Record<string, unknown>;
      const modelId = String(o.modelId ?? "").trim();
      const role = String(o.role ?? "custom") as SessionMemberRole;
      if (!modelId || !MEMBER_ROLES.includes(role)) return null;
      const label = clip(String(o.label ?? role).trim() || role, 80);
      return { modelId, role, label } satisfies SessionMember;
    })
    .filter((m): m is SessionMember => !!m);
}

/** 驗證 1–4 位成員、剛好 1 位 lead、modelId 存在於目錄 */
export function validateSessionModels(input: unknown): { ok: true; models: SessionMember[] } | { ok: false; error: string } {
  if (!Array.isArray(input)) return { ok: false, error: "models must be an array" };
  if (input.length < 1 || input.length > 4) return { ok: false, error: "models must have 1..4 members" };
  const models: SessionMember[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object") return { ok: false, error: "invalid member" };
    const o = item as Record<string, unknown>;
    const modelId = String(o.modelId ?? "").trim();
    const role = String(o.role ?? "") as SessionMemberRole;
    if (!MEMBER_ROLES.includes(role)) return { ok: false, error: `invalid role: ${role}` };
    const resolved = findModel(modelId);
    if (!resolved) return { ok: false, error: `unknown modelId: ${modelId}` };
    models.push({
      modelId: resolved.id,
      role,
      label: clip(String(o.label ?? role).trim() || role, 80),
    });
  }
  const leads = models.filter((m) => m.role === "lead");
  if (leads.length !== 1) return { ok: false, error: "models must contain exactly one lead" };
  return { ok: true, models };
}

/** 裸 family id（如 claude-opus-5-5）收斂成目錄正式 id（預設 Low 變體） */
export function canonicalizeSessionModelId(modelId: string): string {
  const raw = modelId.trim();
  if (!raw) return raw;
  return findModel(raw)?.id ?? raw;
}

export function resolveSessionMembers(session: {
  models: SessionMember[] | null;
  model: string;
}): SessionMember[] {
  if (session.models && session.models.length > 0) {
    return session.models.map((m) => ({
      ...m,
      modelId: canonicalizeSessionModelId(m.modelId),
    }));
  }
  const modelId = canonicalizeSessionModelId(session.model?.trim() || "gemini-4-neon-low");
  return [{ modelId, role: "lead", label: "主導" }];
}

export async function createStrategySession(input: {
  userId: string;
  name: string;
  profileId?: string;
  strategyVersion?: string;
  model?: string;
  meta?: Record<string, unknown>;
  status?: StrategySessionStatus;
  workspaceId?: string;
  topic?: string;
  autoDispatch?: boolean;
  templateId?: string;
  models?: SessionMember[];
}): Promise<{ id: string }> {
  await ensureTables();
  const id = `sess_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const ts = nowMs();
  const status =
    input.status && STRATEGY_SESSION_STATUSES.includes(input.status) ? input.status : "collecting";
  let workspaceId = input.workspaceId?.trim() || "";
  let wsTemplate = "automax";
  if (workspaceId) {
    const ws = await getStrategyWorkspace(input.userId, workspaceId);
    if (!ws) throw new Error("workspace not found");
    wsTemplate = ws.templateId || "automax";
  } else {
    const ws = await ensureDefaultWorkspace(input.userId);
    workspaceId = ws.id;
    wsTemplate = ws.templateId || "automax";
  }
  const templateId =
    input.templateId && (await templateIdExists(input.templateId)) ? input.templateId : wsTemplate;
  const modelsJson = input.models && input.models.length ? JSON.stringify(input.models) : null;
  await db()
    .prepare(
      `INSERT INTO strategy_sessions
        (id, user_id, name, profile_id, strategy_version, status, model, pending_instructions_json, meta_json,
         workspace_id, topic, auto_dispatch, template_id, models_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.userId,
      input.name.trim() || "strategy-session",
      input.profileId ?? "",
      input.strategyVersion ?? "",
      status,
      input.model ?? (input.models?.find((m) => m.role === "lead")?.modelId || ""),
      JSON.stringify(input.meta ?? {}),
      workspaceId,
      clip((input.topic ?? "").trim(), 500),
      input.autoDispatch === false ? 0 : 1,
      templateId,
      modelsJson,
      ts,
      ts,
    );
  await touchWorkspace(input.userId, workspaceId);
  return { id };
}

export function readDossier(meta: Record<string, unknown>): StrategyDossier {
  const raw = (meta?.dossier ?? {}) as Partial<StrategyDossier>;
  return {
    strategies:
      raw.strategies && typeof raw.strategies === "object" ? { ...raw.strategies } : {},
    findings: Array.isArray(raw.findings) ? raw.findings.map(String) : [],
    decisions: Array.isArray(raw.decisions) ? raw.decisions.map(String) : [],
    fPlan: raw.fPlan && typeof raw.fPlan === "object" ? (raw.fPlan as Record<string, unknown>) : null,
  };
}

function clip(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

/** T3：從帳本抽出目前／紀錄中的工作包 id（不查 DB） */
export function ledgerPackageIdsForDossier(ledger: {
  currentPackage?: { id?: string } | null;
  log?: string[];
}): { currentPackageId: string | null; knownPackageIds: string[] } {
  const known: string[] = [];
  const current = typeof ledger.currentPackage?.id === "string" ? ledger.currentPackage.id.trim() : "";
  if (current) known.push(current);
  for (const line of ledger.log ?? []) {
    const matches = String(line).match(/wp-[A-Za-z0-9][A-Za-z0-9_.\-/]*/g);
    if (!matches) continue;
    for (const id of matches) {
      if (!known.includes(id)) known.push(id);
    }
  }
  return { currentPackageId: current || null, knownPackageIds: known };
}

/**
 * T3：注入用 dossier 複本——fPlan 僅在 workPackageId 屬於目前／紀錄工作包時保留；
 * findings／decisions 各取最新 10 則。不改寫傳入的持久化物件。
 */
export function filterDossierForInject(
  dossier: StrategyDossier,
  opts?: { currentPackageId?: string | null; knownPackageIds?: Iterable<string> },
): StrategyDossier {
  const known = new Set(opts?.knownPackageIds ?? []);
  const cur = opts?.currentPackageId?.trim();
  if (cur) known.add(cur);
  const wpId =
    dossier.fPlan && typeof dossier.fPlan.workPackageId === "string"
      ? String(dossier.fPlan.workPackageId).trim()
      : "";
  const injectFPlan = wpId && known.has(wpId) ? dossier.fPlan : null;
  return {
    strategies: { ...dossier.strategies },
    findings: dossier.findings.slice(-10),
    decisions: dossier.decisions.slice(-10),
    fPlan: injectFPlan,
  };
}

/** T3：dossier 注入字串（route 用） */
export function formatDossierForInject(
  dossier: StrategyDossier,
  opts?: { currentPackageId?: string | null; knownPackageIds?: Iterable<string> },
): string {
  return JSON.stringify(filterDossierForInject(dossier, opts));
}

/** 合併模型回傳的 memoryUpdates；超過 dossierMaxChars 時先丟最舊的 findings／decisions。 */
export function mergeDossier(cur: StrategyDossier, updates: unknown): StrategyDossier {
  const next: StrategyDossier = {
    strategies: { ...cur.strategies },
    findings: [...cur.findings],
    decisions: [...cur.decisions],
    fPlan: cur.fPlan,
  };
  if (updates && typeof updates === "object") {
    const u = updates as Record<string, unknown>;
    if (u.strategies && typeof u.strategies === "object") {
      for (const [k, v] of Object.entries(u.strategies as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim()) next.strategies[k] = clip(v.trim(), 1200);
      }
    }
    for (const key of ["findings", "decisions"] as const) {
      const arr = u[key];
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        const s = clip(String(item ?? "").trim(), 400);
        if (s && !next[key].includes(s)) next[key].push(s);
      }
      next[key] = next[key].slice(-20);
    }
    if (u.fPlan && typeof u.fPlan === "object") {
      next.fPlan = u.fPlan as Record<string, unknown>;
    }
  }
  while (JSON.stringify(next).length > STRATEGY_LIMITS.dossierMaxChars) {
    if (next.findings.length > 3) next.findings.shift();
    else if (next.decisions.length > 3) next.decisions.shift();
    else break;
  }
  return next;
}

export async function addSessionReport(input: {
  sessionId: string;
  userId: string;
  title: string;
  content: string;
  kind?: string;
  requestId?: string;
}): Promise<{ id: string; chars: number }> {
  await ensureTables();
  const id = `srep_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const chars = input.content.length;
  await db()
    .prepare(
      `INSERT INTO strategy_session_reports
        (id, session_id, user_id, request_id, kind, title, content, chars, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.sessionId,
      input.userId,
      input.requestId ?? "",
      input.kind ?? "analysis",
      input.title.trim() || "report",
      input.content,
      chars,
      nowMs(),
    );
  await touchSessionUpdatedAt(input.userId, input.sessionId);
  return { id, chars };
}

export async function listSessionReports(
  userId: string,
  sessionId: string,
  limit = 30,
  opts?: { includeContent?: boolean },
) {
  await ensureTables();
  const includeContent = opts?.includeContent !== false;
  const cols = includeContent
    ? `id, request_id, kind, title, content, chars, created_at`
    : `id, request_id, kind, title, chars, created_at`;
  const rows = (await db()
    .prepare(
      `SELECT ${cols} FROM strategy_session_reports
       WHERE session_id = ? AND user_id = ?
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(sessionId, userId, Math.min(Math.max(limit, 1), 100))) as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    requestId: String(row.request_id ?? ""),
    kind: String(row.kind ?? ""),
    title: String(row.title ?? ""),
    content: includeContent ? String(row.content ?? "") : "",
    chars: Number(row.chars ?? 0),
    createdAt: Number(row.created_at),
  }));
}

export async function listStrategySessions(userId: string, limit = 20) {
  await ensureTables();
  const rows = (await db()
    .prepare(
      `SELECT * FROM strategy_sessions
       WHERE user_id = ? AND deleted_at IS NULL
       ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(userId, Math.min(Math.max(limit, 1), 50))) as Record<string, unknown>[];
  return rows.map(mapSession);
}

export async function getStrategySession(
  userId: string,
  sessionId: string,
  opts?: { omitMeta?: boolean },
) {
  await ensureTables();
  // 點開對話不讀 meta_json／待派送：那兩欄很大，會拖住訊息出現
  const sql = opts?.omitMeta
    ? `SELECT id, user_id, name, profile_id, strategy_version, status, model, models_json,
              template_id, workspace_id, topic, summary, summary_updated_at, auto_dispatch,
              pause_state, created_at, updated_at
       FROM strategy_sessions
       WHERE id = ? AND user_id = ? AND deleted_at IS NULL`
    : `SELECT * FROM strategy_sessions
       WHERE id = ? AND user_id = ? AND deleted_at IS NULL`;
  const row = (await db().prepare(sql).get(sessionId, userId)) as Record<string, unknown> | undefined;
  return row ? mapSession(row) : null;
}

/** 只取出 meta 裡的路線圖。跟訊息查詢分開，避免資訊讀取拖住對話更新 */
export async function readSessionLedgerRaw(
  userId: string,
  sessionId: string,
): Promise<{ found: boolean; ledger: unknown }> {
  await ensureTables();
  try {
    const row = (await db()
      .prepare(
        `SELECT (meta_json::jsonb -> 'ledger') AS ledger
         FROM strategy_sessions
         WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      )
      .get(sessionId, userId)) as { ledger?: unknown } | undefined;
    if (!row) return { found: false, ledger: null };
    let ledger: unknown = row.ledger ?? null;
    if (typeof ledger === "string") {
      try {
        ledger = JSON.parse(ledger) as unknown;
      } catch {
        ledger = null;
      }
    }
    return { found: true, ledger };
  } catch {
    return { found: false, ledger: null };
  }
}

/** Autopilot 單次連續自動推進安全上限（發起人在網頁發訊後歸零） */
export const AUTOPILOT_MAX_STREAK = 300;

/** 同步不讀整包 meta，只取摘要問句、Autopilot 與本機執行引擎設定 */
export async function readSessionSyncMetaExtras(
  userId: string,
  sessionId: string,
): Promise<{
  suggestedAsks: string[];
  autopilot: boolean;
  autopilotStreak: number;
  runnerExecutor: string;
  runnerTargetDir: string;
  runnerModel: string;
}> {
  await ensureTables();
  const empty = {
    suggestedAsks: [] as string[],
    autopilot: false,
    autopilotStreak: 0,
    runnerExecutor: "cursor",
    runnerTargetDir: "",
    runnerModel: "",
  };
  try {
    const row = (await db()
      .prepare(
        `SELECT
           (meta_json::jsonb -> 'suggestedAsks') AS asks,
           (meta_json::jsonb ->> 'autopilot') AS autopilot,
           (meta_json::jsonb ->> 'autopilotStreak') AS autopilot_streak,
           (meta_json::jsonb ->> 'runnerExecutor') AS runner_executor,
           (meta_json::jsonb ->> 'runnerTargetDir') AS runner_target_dir,
           (meta_json::jsonb ->> 'runnerModel') AS runner_model
         FROM strategy_sessions
         WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      )
      .get(sessionId, userId)) as
      | {
          asks?: unknown;
          autopilot?: string | null;
          autopilot_streak?: string | null;
          runner_executor?: string | null;
          runner_target_dir?: string | null;
          runner_model?: string | null;
        }
      | undefined;
    if (!row) return empty;
    let asks: unknown = row.asks ?? null;
    if (typeof asks === "string") {
      try {
        asks = JSON.parse(asks) as unknown;
      } catch {
        asks = null;
      }
    }
    const streakNum = Number(row.autopilot_streak ?? 0);
    const runnerExecutor = String(row.runner_executor ?? "").trim();
    return {
      suggestedAsks: normalizeSuggestedAsks(asks),
      autopilot: row.autopilot === "true",
      autopilotStreak: Number.isFinite(streakNum) && streakNum > 0 ? Math.floor(streakNum) : 0,
      runnerExecutor: runnerExecutor || "cursor",
      runnerTargetDir: String(row.runner_target_dir ?? "").trim(),
      runnerModel: String(row.runner_model ?? "").trim(),
    };
  } catch {
    return empty;
  }
}

/** 同步不讀整包 meta，只取主持人寫好的摘要問句 */
export async function readSessionSuggestedAsks(userId: string, sessionId: string): Promise<string[]> {
  const extras = await readSessionSyncMetaExtras(userId, sessionId);
  return extras.suggestedAsks;
}

/** 側欄刪除會議室（軟刪；列表不再顯示） */
export async function softDeleteStrategySession(userId: string, sessionId: string): Promise<boolean> {
  await ensureTables();
  const r = await db()
    .prepare(
      `UPDATE strategy_sessions
       SET deleted_at = ?, updated_at = GREATEST(updated_at + 1, ?)
       WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    )
    .run(nowMs(), nowMs(), sessionId, userId);
  return (r.changes ?? 0) > 0;
}

export async function updateStrategySession(
  userId: string,
  sessionId: string,
  patch: {
    status?: StrategySessionStatus;
    pendingInstructions?: unknown[];
    meta?: Record<string, unknown>;
    model?: string;
    name?: string;
    topic?: string;
    summary?: string;
    autoDispatch?: boolean;
    pauseState?: PauseState;
    models?: SessionMember[] | null;
    templateId?: string | null;
  },
): Promise<boolean> {
  await ensureTables();
  const cur = await getStrategySession(userId, sessionId);
  if (!cur) return false;
  const status = patch.status ?? cur.status;
  const pending = patch.pendingInstructions ?? cur.pendingInstructions;
  const meta = patch.meta ?? cur.meta;
  const models = patch.models !== undefined ? patch.models : cur.models;
  const leadModel = models?.find((m) => m.role === "lead")?.modelId;
  const model = patch.model ?? leadModel ?? cur.model;
  const name = patch.name?.trim() ? clip(patch.name.trim(), 120) : cur.name;
  const topic = patch.topic !== undefined ? clip(patch.topic.trim(), 500) : cur.topic;
  const summaryChanged = patch.summary !== undefined && patch.summary.trim() !== "";
  const summary = summaryChanged
    ? clip(patch.summary!.trim(), STRATEGY_LIMITS.summaryMaxChars)
    : cur.summary;
  const summaryAt = summaryChanged ? nowMs() : cur.summaryUpdatedAt;
  const autoDispatch = patch.autoDispatch ?? cur.autoDispatch;
  const pauseState = patch.pauseState !== undefined ? normalizePauseState(patch.pauseState) : cur.pauseState;
  let templateId = cur.templateId;
  if (patch.templateId !== undefined) {
    if (patch.templateId && (await templateIdExists(patch.templateId))) {
      templateId = patch.templateId;
    } else if (patch.templateId === "" || patch.templateId === null) {
      templateId = cur.templateId;
    }
  }
  const ts = nowMs();
  await db()
    .prepare(
      `UPDATE strategy_sessions
       SET status = ?, pending_instructions_json = ?, meta_json = ?, model = ?, name = ?, topic = ?,
           summary = ?, summary_updated_at = ?, auto_dispatch = ?, pause_state = ?,
           models_json = ?, template_id = ?,
           updated_at = GREATEST(updated_at + 1, ?)
       WHERE id = ? AND user_id = ?`,
    )
    .run(
      status,
      JSON.stringify(pending),
      JSON.stringify(meta),
      model,
      name,
      topic,
      summary,
      summaryAt,
      autoDispatch ? 1 : 0,
      pauseState,
      models && models.length ? JSON.stringify(models) : null,
      templateId,
      ts,
      sessionId,
      userId,
    );
  if (cur.workspaceId) await touchWorkspace(userId, cur.workspaceId);
  return true;
}

function mapSession(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name ?? ""),
    profileId: String(row.profile_id ?? ""),
    strategyVersion: String(row.strategy_version ?? ""),
    status: String(row.status) as StrategySessionStatus,
    model: String(row.model ?? ""),
    models: parseSessionModels(row.models_json),
    templateId: row.template_id == null || row.template_id === "" ? null : String(row.template_id),
    pendingInstructions: safeJson(row.pending_instructions_json, [] as unknown[]),
    meta: safeJson(row.meta_json, {} as Record<string, unknown>),
    workspaceId: String(row.workspace_id ?? ""),
    topic: String(row.topic ?? ""),
    summary: String(row.summary ?? ""),
    summaryUpdatedAt: Number(row.summary_updated_at ?? 0),
    autoDispatch: Number(row.auto_dispatch ?? 1) !== 0,
    pauseState: normalizePauseState(row.pause_state),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export type StrategySession = ReturnType<typeof mapSession>;

// ─── 主體（workspace）────────────────────────────────────────────

export type StrategyWorkspaceMemory = { notes: string };

function mapWorkspace(row: Record<string, unknown>) {
  const mem = safeJson(row.memory_json, {} as Record<string, unknown>);
  return {
    id: String(row.id),
    name: String(row.name ?? ""),
    templateId: String(row.template_id ?? "automax"),
    memory: { notes: typeof mem.notes === "string" ? mem.notes : "" } as StrategyWorkspaceMemory,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deletedAt: row.deleted_at == null ? null : Number(row.deleted_at),
  };
}

export type StrategyWorkspace = ReturnType<typeof mapWorkspace>;

export async function createStrategyWorkspace(input: {
  userId: string;
  name: string;
  templateId?: string;
}): Promise<{ id: string }> {
  await ensureTables();
  const id = `ws_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const ts = nowMs();
  await db()
    .prepare(
      `INSERT INTO strategy_workspaces (id, user_id, name, template_id, memory_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, '{}', ?, ?)`,
    )
    .run(id, input.userId, clip(input.name.trim() || "未命名主體", 120), input.templateId?.trim() || "automax", ts, ts);
  return { id };
}

export async function getStrategyWorkspace(userId: string, workspaceId: string, includeDeleted = false) {
  await ensureTables();
  const row = (await db()
    .prepare(`SELECT * FROM strategy_workspaces WHERE id = ? AND user_id = ?`)
    .get(workspaceId, userId)) as Record<string, unknown> | undefined;
  if (!row) return null;
  const ws = mapWorkspace(row);
  if (ws.deletedAt != null && !includeDeleted) return null;
  return ws;
}

/** 取得（或建立）使用者的預設主體，並把尚未歸屬的舊會議室掛進去。 */
export async function ensureDefaultWorkspace(userId: string): Promise<StrategyWorkspace> {
  await ensureTables();
  const existing = (await db()
    .prepare(
      `SELECT id, user_id, name, template_id, memory_json, created_at, updated_at, deleted_at
       FROM strategy_workspaces WHERE user_id = ? AND deleted_at IS NULL
       ORDER BY created_at ASC LIMIT 1`,
    )
    .get(userId)) as Record<string, unknown> | undefined;
  let ws: StrategyWorkspace;
  if (existing) {
    ws = mapWorkspace(existing);
  } else {
    const { id } = await createStrategyWorkspace({ userId, name: "automax 交易策略" });
    ws = (await getStrategyWorkspace(userId, id))!;
  }
  // 只在真有孤兒房時才 UPDATE，避免每次側欄列表掃全表
  const orphan = await db()
    .prepare(
      `SELECT 1 AS ok FROM strategy_sessions
       WHERE user_id = ? AND (workspace_id IS NULL OR workspace_id = '')
       LIMIT 1`,
    )
    .get(userId);
  if (orphan) {
    await db()
      .prepare(`UPDATE strategy_sessions SET workspace_id = ? WHERE user_id = ? AND (workspace_id IS NULL OR workspace_id = '')`)
      .run(ws.id, userId);
  }
  return ws;
}

export async function listStrategyWorkspaces(userId: string, opts: { trash?: boolean } = {}) {
  await ensureTables();
  if (!opts.trash) await ensureDefaultWorkspace(userId);
  const rows = (await db()
    .prepare(
      `SELECT * FROM strategy_workspaces WHERE user_id = ? AND deleted_at IS ${opts.trash ? "NOT NULL" : "NULL"}
       ORDER BY updated_at DESC LIMIT 50`,
    )
    .all(userId)) as Record<string, unknown>[];
  return rows.map(mapWorkspace);
}

async function fetchWorkspacesBrief(userId: string, trash: boolean) {
  const rows = (await db()
    .prepare(
      `SELECT id, name, template_id, memory_json, created_at, updated_at, deleted_at
       FROM strategy_workspaces
       WHERE user_id = ? AND deleted_at IS ${trash ? "NOT NULL" : "NULL"}
       ORDER BY updated_at DESC LIMIT 50`,
    )
    .all(userId)) as Record<string, unknown>[];
  return rows.map(mapWorkspace);
}

/** 側欄用：不撈完整 memory／summary 大欄；已有主體時不擋 ensureDefault */
export async function listStrategyWorkspacesBrief(userId: string, opts: { trash?: boolean } = {}) {
  await ensureTables();
  const trash = Boolean(opts.trash);
  let rows = await fetchWorkspacesBrief(userId, trash);
  if (!trash && rows.length === 0) {
    await ensureDefaultWorkspace(userId);
    rows = await fetchWorkspacesBrief(userId, trash);
  }
  return rows;
}

const SESSION_BRIEF_COLS = `id, user_id, name, profile_id, strategy_version, status, model, models_json, template_id,
              workspace_id, topic, auto_dispatch, pause_state, created_at, updated_at,
              '' AS summary, 0 AS summary_updated_at,
              '[]' AS pending_instructions_json, '{}' AS meta_json`;

/** 側欄房間清單：不含 summary／meta／pending 大欄 */
export async function listWorkspaceSessionsBrief(userId: string, workspaceId: string) {
  await ensureTables();
  const rows = (await db()
    .prepare(
      `SELECT ${SESSION_BRIEF_COLS}
       FROM strategy_sessions
       WHERE user_id = ? AND workspace_id = ? AND deleted_at IS NULL
       ORDER BY updated_at DESC LIMIT 50`,
    )
    .all(userId, workspaceId)) as Record<string, unknown>[];
  return rows.map(mapSession);
}

/** 側欄一次撈多主體房間，避免 1+N */
export async function listWorkspaceSessionsBriefMany(userId: string, workspaceIds: string[]) {
  await ensureTables();
  const ids = [...new Set(workspaceIds.map((id) => id.trim()).filter(Boolean))];
  const byWs = new Map<string, ReturnType<typeof mapSession>[]>();
  for (const id of ids) byWs.set(id, []);
  if (!ids.length) return byWs;
  const placeholders = ids.map(() => "?").join(", ");
  const rows = (await db()
    .prepare(
      `SELECT ${SESSION_BRIEF_COLS}
       FROM strategy_sessions
       WHERE user_id = ? AND workspace_id IN (${placeholders}) AND deleted_at IS NULL
       ORDER BY updated_at DESC`,
    )
    .all(userId, ...ids)) as Record<string, unknown>[];
  for (const row of rows) {
    const wsId = String(row.workspace_id ?? "");
    const list = byWs.get(wsId);
    if (!list || list.length >= 50) continue;
    list.push(mapSession(row));
  }
  return byWs;
}

export async function updateStrategyWorkspace(
  userId: string,
  workspaceId: string,
  patch: { name?: string; memoryNotes?: string; restore?: boolean },
): Promise<boolean> {
  await ensureTables();
  const cur = await getStrategyWorkspace(userId, workspaceId, true);
  if (!cur) return false;
  const name = patch.name?.trim() ? clip(patch.name.trim(), 120) : cur.name;
  const notes =
    patch.memoryNotes !== undefined
      ? clip(patch.memoryNotes, STRATEGY_LIMITS.workspaceMemoryMaxChars)
      : cur.memory.notes;
  const deletedAt = patch.restore ? null : cur.deletedAt;
  await db()
    .prepare(
      `UPDATE strategy_workspaces SET name = ?, memory_json = ?, deleted_at = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
    )
    .run(name, JSON.stringify({ notes }), deletedAt, nowMs(), workspaceId, userId);
  return true;
}

export async function softDeleteStrategyWorkspace(userId: string, workspaceId: string): Promise<boolean> {
  await ensureTables();
  const r = await db()
    .prepare(
      `UPDATE strategy_workspaces SET deleted_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    )
    .run(nowMs(), workspaceId, userId);
  return (r.changes ?? 0) > 0;
}

async function touchWorkspace(userId: string, workspaceId: string): Promise<void> {
  await db()
    .prepare(`UPDATE strategy_workspaces SET updated_at = ? WHERE id = ? AND user_id = ?`)
    .run(nowMs(), workspaceId, userId);
}

export async function listWorkspaceSessions(userId: string, workspaceId: string) {
  await ensureTables();
  const rows = (await db()
    .prepare(
      `SELECT * FROM strategy_sessions
       WHERE user_id = ? AND workspace_id = ? AND deleted_at IS NULL
       ORDER BY updated_at DESC LIMIT 50`,
    )
    .all(userId, workspaceId)) as Record<string, unknown>[];
  return rows.map(mapSession);
}

/**
 * 主體共用記憶＋各會議室摘要，供會議室與一般對話注入。
 * excludeSessionId：會議室自己的摘要不必重複注入。
 */
export async function buildWorkspaceBrief(
  userId: string,
  workspaceId: string,
  opts: { excludeSessionId?: string; maxChars?: number } = {},
): Promise<{ text: string; workspace: StrategyWorkspace | null }> {
  const ws = await getStrategyWorkspace(userId, workspaceId);
  if (!ws) return { text: "", workspace: null };
  const rooms = (await listWorkspaceSessions(userId, workspaceId)).filter(
    (s) => s.id !== opts.excludeSessionId,
  );
  const parts: string[] = [`# 主體「${ws.name}」（${ws.id}）`];
  if (ws.memory.notes.trim()) parts.push(`## 主體共用記憶\n${ws.memory.notes.trim()}`);
  const roomLines = rooms.map((s) => {
    const head = `### ${s.name}（${s.id}）｜${s.status}${s.topic ? `｜主題：${s.topic}` : ""}`;
    const body = s.summary.trim() ? clip(s.summary.trim(), STRATEGY_LIMITS.summaryMaxChars) : "（尚無摘要）";
    return `\n${head}\n${body}\n`;
  });
  if (roomLines.length) {
    parts.push(`## ${opts.excludeSessionId ? "其他" : "各"}會議室摘要${budgetJoin(roomLines, opts.maxChars ?? STRATEGY_LIMITS.workspaceBriefMaxChars)}`);
  }
  return { text: parts.join("\n\n"), workspace: ws };
}

function budgetJoin(parts: string[], max: number): string {
  let out = "";
  for (const p of parts) {
    if (out.length + p.length > max) break;
    out += p;
  }
  return out;
}

// ─── 跨會議室查詢 ────────────────────────────────────────────────

function queryTerms(question: string): string[] {
  const terms = new Set<string>();
  const lower = question.toLowerCase();
  for (const w of lower.match(/[a-z0-9_.%]{2,}/g) ?? []) terms.add(w);
  for (const run of lower.match(/[\u3400-\u9fff]+/g) ?? []) {
    if (run.length === 1) terms.add(run);
    for (let i = 0; i + 2 <= run.length; i++) terms.add(run.slice(i, i + 2));
  }
  return [...terms];
}

/** 依關鍵字重疊挑出最相關的段落，總長不超過 maxChars；保持原本順序。 */
export function pickRelevantSnippets(chunks: string[], question: string, maxChars: number): string {
  const terms = queryTerms(question);
  if (!terms.length) return "";
  const scored = chunks
    .map((text, idx) => {
      const lower = text.toLowerCase();
      let score = 0;
      for (const t of terms) if (lower.includes(t)) score += t.length >= 3 ? 2 : 1;
      return { text, idx, score };
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score || b.idx - a.idx);
  const picked: { text: string; idx: number }[] = [];
  let used = 0;
  for (const c of scored) {
    const piece = c.text.length > maxChars ? `${c.text.slice(0, maxChars - 1)}…` : c.text;
    if (used + piece.length + 2 > maxChars) continue;
    picked.push({ text: piece, idx: c.idx });
    used += piece.length + 2;
  }
  return picked
    .sort((a, b) => a.idx - b.idx)
    .map((p) => p.text)
    .join("\n…\n");
}

function splitChunks(text: string, size = 600): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n{2,}/)) {
    const p = para.trim();
    if (!p) continue;
    for (let i = 0; i < p.length; i += size) out.push(p.slice(i, i + size));
  }
  return out;
}

/** 在同主體的另一間會議室裡找與問題相關的片段（dossier、報告、對話）。 */
export async function queryRoomContent(
  userId: string,
  fromSession: { id: string; workspaceId: string },
  roomId: string,
  question: string,
): Promise<{ roomId: string; roomName: string; question: string; snippet: string } | null> {
  const room = await getStrategySession(userId, roomId);
  if (!room || room.id === fromSession.id || room.workspaceId !== fromSession.workspaceId) return null;
  const dossier = readDossier(room.meta);
  const chunks: string[] = [];
  if (room.summary) chunks.push(`[摘要] ${room.summary}`);
  for (const [k, v] of Object.entries(dossier.strategies)) chunks.push(`[策略 ${k}] ${v}`);
  for (const d of dossier.decisions) chunks.push(`[決策] ${d}`);
  for (const f of dossier.findings) chunks.push(`[發現] ${f}`);
  if (dossier.fPlan) chunks.push(`[定案方案] ${JSON.stringify(dossier.fPlan)}`);
  for (const r of await listSessionReports(userId, roomId, 20)) {
    for (const c of splitChunks(r.content)) chunks.push(`[報告 ${r.title}] ${c}`);
  }
  for (const m of await listSessionMessages(userId, roomId, 100)) {
    for (const c of splitChunks(m.content)) chunks.push(`[${m.role === "assistant" ? "主持人" : "發言"}] ${c}`);
  }
  const snippet = pickRelevantSnippets(chunks, question, STRATEGY_LIMITS.roomQueryMaxChars);
  return { roomId: room.id, roomName: room.name, question: clip(question, 300), snippet: snippet || "（查無相關內容）" };
}

// ─── 待派送清單 ──────────────────────────────────────────────────

export type DispatchStatus = "pending" | "dispatched" | "done" | "rejected";

/** queuedAt 語意對應 createdAt；缺任一端點則該段 ms 為 null */
export function computeDispatchDurations(input: {
  createdAt: number;
  startedAt: number | null;
  executingAt: number | null;
  reportedAt: number | null;
}): { queueMs: number | null; startupMs: number | null; runMs: number | null } {
  const { createdAt, startedAt, executingAt, reportedAt } = input;
  const queueMs =
    startedAt != null && Number.isFinite(startedAt) && Number.isFinite(createdAt)
      ? startedAt - createdAt
      : null;
  const startupMs =
    executingAt != null && startedAt != null && Number.isFinite(executingAt) && Number.isFinite(startedAt)
      ? executingAt - startedAt
      : null;
  const runMs =
    reportedAt != null && executingAt != null && Number.isFinite(reportedAt) && Number.isFinite(executingAt)
      ? reportedAt - executingAt
      : null;
  return { queueMs, startupMs, runMs };
}

/** 只在對應欄位仍為 null 時寫入；供 markDispatchStarted 與單元測試共用 */
export function nextDispatchPhaseTimestamps(
  current: { startedAt: number | null; executingAt: number | null },
  phase: "started" | "executing",
  now: number,
): { startedAt: number | null; executingAt: number | null; changed: boolean } {
  if (phase === "started") {
    if (current.startedAt != null) {
      return { startedAt: current.startedAt, executingAt: current.executingAt, changed: false };
    }
    return { startedAt: now, executingAt: current.executingAt, changed: true };
  }
  if (current.executingAt != null) {
    return { startedAt: current.startedAt, executingAt: current.executingAt, changed: false };
  }
  return { startedAt: current.startedAt, executingAt: now, changed: true };
}

export function mapDispatch(row: Record<string, unknown>) {
  const createdAt = Number(row.created_at);
  const startedAt = row.started_at == null ? null : Number(row.started_at);
  const executingAt = row.executing_at == null ? null : Number(row.executing_at);
  const reportedAt = row.reported_at == null ? null : Number(row.reported_at);
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    instruction: safeJson(row.instruction_json, {} as unknown),
    status: String(row.status) as DispatchStatus,
    note: String(row.note ?? ""),
    createdAt,
    /** queuedAt 別名：等同 createdAt */
    queuedAt: createdAt,
    dispatchedAt: row.dispatched_at == null ? null : Number(row.dispatched_at),
    doneAt: row.done_at == null ? null : Number(row.done_at),
    startedAt,
    executingAt,
    reportedAt,
    durations: computeDispatchDurations({ createdAt, startedAt, executingAt, reportedAt }),
  };
}

export type DispatchItem = ReturnType<typeof mapDispatch>;

/** 新派工到來時，舊的 dispatched 視為被取代，避免「執行中」數字一直累積 */
export async function closeSupersededDispatched(
  userId: string,
  sessionId: string,
  keepIds: string[] = [],
  note = "superseded by newer dispatch",
): Promise<number> {
  await ensureTables();
  const ts = nowMs();
  const tag = clip(note.trim() || "superseded by newer dispatch", 500);
  const keep = [...new Set(keepIds.filter((x) => typeof x === "string" && x.length > 0))];
  if (keep.length) {
    const placeholders = keep.map(() => "?").join(", ");
    const r = await db()
      .prepare(
        `UPDATE strategy_dispatch_items
         SET status = 'done',
             done_at = ?,
             note = CASE
               WHEN COALESCE(note, '') = '' THEN ?
               ELSE LEFT(note || ' | ' || ?, 2000)
             END
         WHERE user_id = ? AND session_id = ? AND status = 'dispatched'
           AND id NOT IN (${placeholders})`,
      )
      .run(ts, tag, tag, userId, sessionId, ...keep);
    return r.changes ?? 0;
  }
  return closeAllDispatched(userId, sessionId, tag);
}

/** 太久沒回報的 dispatched 自動收掉，避免橫幅永久顯示執行中 */
export const DISPATCH_STALE_MS = 6 * 60 * 60 * 1000;

export async function sweepStaleDispatched(
  userId: string,
  sessionId: string,
  olderThanMs = DISPATCH_STALE_MS,
): Promise<number> {
  await ensureTables();
  const cutoff = nowMs() - Math.max(60_000, olderThanMs);
  const ts = nowMs();
  const tag = "stale auto-close";
  const r = await db()
    .prepare(
      `UPDATE strategy_dispatch_items
       SET status = 'done',
           done_at = ?,
           note = CASE
             WHEN COALESCE(note, '') = '' THEN ?
             ELSE LEFT(note || ' | ' || ?, 2000)
           END
       WHERE user_id = ? AND session_id = ? AND status = 'dispatched'
         AND COALESCE(dispatched_at, created_at) < ?`,
    )
    .run(ts, tag, tag, userId, sessionId, cutoff);
  return r.changes ?? 0;
}

/**
 * 收掉「平台調閱／不新增 Cursor」這類不應存在的 dispatched，
 * 避免驗收鏈空等數小時才靠 stale auto-close。
 */
export async function closeNoOpDispatched(userId: string, sessionId: string): Promise<number> {
  await ensureTables();
  const { isNoOpDispatchInstruction } = await import("./strategy-dispatch-filter");
  const rows = (await db()
    .prepare(
      `SELECT id, instruction_json FROM strategy_dispatch_items
       WHERE user_id = ? AND session_id = ? AND status = 'dispatched'`,
    )
    .all(userId, sessionId)) as { id: string; instruction_json: string }[];
  const ids = rows
    .filter((row) => {
      try {
        return isNoOpDispatchInstruction(JSON.parse(row.instruction_json));
      } catch {
        return isNoOpDispatchInstruction(row.instruction_json);
      }
    })
    .map((row) => row.id);
  if (!ids.length) return 0;
  const ts = nowMs();
  const tag = "noop platform-read auto-close";
  const placeholders = ids.map(() => "?").join(", ");
  const r = await db()
    .prepare(
      `UPDATE strategy_dispatch_items
       SET status = 'done',
           done_at = ?,
           note = CASE
             WHEN COALESCE(note, '') = '' THEN ?
             ELSE LEFT(note || ' | ' || ?, 2000)
           END
       WHERE user_id = ? AND session_id = ? AND status = 'dispatched'
         AND id IN (${placeholders})`,
    )
    .run(ts, tag, tag, userId, sessionId, ...ids);
  return r.changes ?? 0;
}

/** pathBinding 用帳本：有 ledgerForBinding 時優先（避免 finalize 尚未寫回 DB 的錯一位）。 */
export function selectLedgerForDispatchBinding<T>(dbLedger: T, ledgerForBinding?: T | null): T {
  return ledgerForBinding != null ? ledgerForBinding : dbLedger;
}

export async function addDispatchItems(input: {
  userId: string;
  sessionId: string;
  items: unknown[];
  dispatched: boolean;
  /** 本回合 applyLedgerTurn 後的帳本；有則用來組 pathBinding */
  ledgerForBinding?: ReturnType<typeof readLedger> | null;
}): Promise<string[]> {
  await ensureTables();
  const ts = nowMs();
  const ids: string[] = [];
  const session = await getStrategySession(input.userId, input.sessionId);
  const meta = (session?.meta ?? {}) as Record<string, unknown>;
  const ledger = selectLedgerForDispatchBinding(readLedger(meta), input.ledgerForBinding);
  const verRaw = Number(meta.runnerSettingsVersion);
  const settingsVersion = Number.isFinite(verRaw) && verRaw > 0 ? Math.floor(verRaw) : 1;
  const bindingBase = buildPathBinding({
    runnerTargetDir: typeof meta.runnerTargetDir === "string" ? meta.runnerTargetDir : "",
    settingsVersion,
    workPackageId: ledger.currentPackage?.id ?? null,
    itemId: ledger.currentPackage?.itemId ?? ledger.currentItemId ?? null,
  });
  for (const item of input.items) {
    const id = `dsp_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const alreadyBound = readPathBinding(item);
    const stored = alreadyBound ? item : embedPathBinding(item, bindingBase);
    await db()
      .prepare(
        `INSERT INTO strategy_dispatch_items (id, session_id, user_id, instruction_json, status, created_at, dispatched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.userId,
        JSON.stringify(stored ?? null),
        input.dispatched ? "dispatched" : "pending",
        ts,
        input.dispatched ? ts : null,
      );
    ids.push(id);
  }
  if (input.dispatched && ids.length) {
    await closeSupersededDispatched(input.userId, input.sessionId, ids);
    const { wakeDispatchWaiters } = await import("./strategy-dispatch-wait");
    wakeDispatchWaiters(input.userId);
  }
  return ids;
}

export async function listSessionDispatch(userId: string, sessionId: string, limit = 50) {
  await ensureTables();
  await sweepStaleDispatched(userId, sessionId).catch(() => 0);
  await closeNoOpDispatched(userId, sessionId).catch(() => 0);
  const rows = (await db()
    .prepare(
      `SELECT * FROM strategy_dispatch_items WHERE user_id = ? AND session_id = ?
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(userId, sessionId, Math.min(Math.max(limit, 1), 200))) as Record<string, unknown>[];
  return rows.map(mapDispatch);
}

export async function listDispatchByStatus(
  userId: string,
  status: DispatchStatus,
  opts: { sessionId?: string; workspaceId?: string; limit?: number; since?: number; latest?: boolean } = {},
) {
  await ensureTables();
  if (status === "dispatched") {
    if (opts.sessionId) await closeNoOpDispatched(userId, opts.sessionId).catch(() => 0);
    else {
      const open = (await db()
        .prepare(
          `SELECT DISTINCT session_id FROM strategy_dispatch_items
           WHERE user_id = ? AND status = 'dispatched' LIMIT 50`,
        )
        .all(userId)) as { session_id: string }[];
      for (const row of open) {
        await closeNoOpDispatched(userId, row.session_id).catch(() => 0);
      }
    }
  }
  const where = ["d.user_id = ?", "d.status = ?"];
  const params: unknown[] = [userId, status];
  if (opts.sessionId) {
    where.push("d.session_id = ?");
    params.push(opts.sessionId);
  }
  if (opts.workspaceId) {
    where.push("s.workspace_id = ?");
    params.push(opts.workspaceId);
  }
  if (typeof opts.since === "number" && Number.isFinite(opts.since) && opts.since > 0) {
    where.push("COALESCE(d.dispatched_at, d.created_at) >= ?");
    params.push(Math.floor(opts.since));
  }
  const orderDir = opts.latest ? "DESC" : "ASC";
  params.push(Math.min(Math.max(opts.limit ?? 50, 1), 200));
  const rows = (await db()
    .prepare(
      `SELECT d.*, s.name AS session_name, s.workspace_id AS session_workspace_id,
              (COALESCE(NULLIF(s.meta_json, ''), '{}')::jsonb ->> 'runnerExecutor') AS meta_runner_executor,
              (COALESCE(NULLIF(s.meta_json, ''), '{}')::jsonb ->> 'runnerModel') AS meta_runner_model,
              (COALESCE(NULLIF(s.meta_json, ''), '{}')::jsonb ->> 'runnerSettingsVersion') AS meta_runner_settings_version
       FROM strategy_dispatch_items d JOIN strategy_sessions s ON s.id = d.session_id
       WHERE ${where.join(" AND ")}
       ORDER BY COALESCE(d.dispatched_at, d.created_at) ${orderDir} LIMIT ?`,
    )
    .all(...params)) as Record<string, unknown>[];
  const ordered = opts.latest ? [...rows].reverse() : rows;
  return ordered.map((row) => {
    const rawVer = row.meta_runner_settings_version;
    const parsedVer =
      rawVer != null && rawVer !== "" && Number.isFinite(Number(rawVer))
        ? Number(rawVer)
        : undefined;
    const mapped = mapDispatch(row);
    // UX9：路徑只用派工快照；poll 不得以現行 meta.runnerTargetDir 覆蓋
    const snap = pollFieldsFromSnapshot(mapped.instruction, {
      runnerExecutor: row.meta_runner_executor ?? undefined,
      runnerModel: row.meta_runner_model ?? undefined,
      runnerSettingsVersion: parsedVer,
    });
    return {
      ...mapped,
      sessionName: String(row.session_name ?? ""),
      workspaceId: String(row.session_workspace_id ?? ""),
      targetDir: snap.targetDir,
      targetMode: snap.targetMode,
      pathBinding: snap.pathBinding,
      settingsVersion: snap.settingsVersion,
      currentSettingsVersion: snap.currentSettingsVersion,
      legacyUnbound: snap.legacyUnbound,
      executor: snap.executor,
      model: snap.model,
    };
  });
}

/** 使用者在網頁勾選後派送或駁回；派送的指令同時併入會議室的 pendingInstructions。 */
export async function decideDispatchItems(
  userId: string,
  sessionId: string,
  ids: string[],
  action: "dispatch" | "reject",
  existingSession?: StrategySession | null,
): Promise<number> {
  await ensureTables();
  const uniqueIds = [...new Set(ids.filter((x) => typeof x === "string" && x.length > 0))];
  if (!uniqueIds.length) return 0;
  const ts = nowMs();
  const nextStatus = action === "dispatch" ? "dispatched" : "rejected";
  const nextDispatchedAt = action === "dispatch" ? ts : null;
  const placeholders = uniqueIds.map(() => "?").join(", ");
  // 單一批量 UPDATE RETURNING，避免 N 筆 pending 造成 N 次序列 DB round-trip
  const updated = (await db()
    .prepare(
      `UPDATE strategy_dispatch_items
       SET status = ?, dispatched_at = ?
       WHERE user_id = ? AND session_id = ? AND status = 'pending' AND id IN (${placeholders})
       RETURNING id, instruction_json`,
    )
    .all(nextStatus, nextDispatchedAt, userId, sessionId, ...uniqueIds)) as {
    id: string;
    instruction_json: string;
  }[];
  if (!updated.length) return 0;
  if (action === "dispatch") {
    await closeSupersededDispatched(
      userId,
      sessionId,
      updated.map((r) => r.id),
      "superseded by newer approved dispatch",
    );
    const instructions = updated.map((r) => {
      try {
        return JSON.parse(r.instruction_json) as unknown;
      } catch {
        return null;
      }
    });
    const sess = existingSession ?? (await getStrategySession(userId, sessionId));
    if (sess) {
      await updateStrategySession(userId, sessionId, {
        pendingInstructions: [...sess.pendingInstructions, ...instructions],
      });
    } else {
      await touchSessionUpdatedAt(userId, sessionId);
    }
    const { wakeDispatchWaiters } = await import("./strategy-dispatch-wait");
    wakeDispatchWaiters(userId);
  } else {
    await touchSessionUpdatedAt(userId, sessionId);
  }
  return updated.length;
}

export async function countDispatchedItems(userId: string, sessionId: string): Promise<number> {
  await ensureTables();
  const row = await db()
    .prepare(
      `SELECT COUNT(*)::int AS n FROM strategy_dispatch_items
       WHERE user_id = ? AND session_id = ? AND status = 'dispatched'`,
    )
    .get(userId, sessionId);
  return Number(row?.n ?? 0);
}

export async function closeAllDispatched(
  userId: string,
  sessionId: string,
  note = "forced pause close",
): Promise<number> {
  await ensureTables();
  const ts = nowMs();
  const tag = clip(note.trim() || "forced pause close", 500);
  const r = await db()
    .prepare(
      `UPDATE strategy_dispatch_items
       SET status = 'done',
           done_at = ?,
           note = CASE
             WHEN COALESCE(note, '') = '' THEN ?
             ELSE LEFT(note || ' | ' || ?, 2000)
           END
       WHERE user_id = ? AND session_id = ? AND status = 'dispatched'`,
    )
    .run(ts, tag, tag, userId, sessionId);
  return r.changes ?? 0;
}

export async function applySessionPauseAction(
  userId: string,
  sessionId: string,
  action: PauseAction,
): Promise<{
  session: StrategySession | null;
  closedCount: number;
  remainingDispatched: number;
} | null> {
  await ensureTables();
  const cur = await getStrategySession(userId, sessionId);
  if (!cur) return null;

  let closedCount = 0;
  let nextPause: PauseState = cur.pauseState;

  if (action === "graceful_pause") {
    const n = await countDispatchedItems(userId, sessionId);
    nextPause = n > 0 ? "pausing" : "paused";
    await updateStrategySession(userId, sessionId, { pauseState: nextPause });
  } else if (action === "force_pause") {
    closedCount = await closeAllDispatched(userId, sessionId, "forced pause close");
    nextPause = "paused";
    await updateStrategySession(userId, sessionId, {
      pauseState: "paused",
      pendingInstructions: [],
    });
  } else {
    nextPause = "none";
    await updateStrategySession(userId, sessionId, { pauseState: "none" });
  }

  const remainingDispatched = await countDispatchedItems(userId, sessionId);
  const session = await getStrategySession(userId, sessionId);
  return { session, closedCount, remainingDispatched };
}

/**
 * 原子 claim／啟動授權：與選夾版號共用交易臨界區（FOR UPDATE session+dispatch）。
 * 不得「先讀版號再獨立寫 started」；spawn 僅在本呼叫條件寫入 started_at 成功時為 true。
 * PATCH 先完成 → 版號不符 → 拒絕且不寫 started_at；
 * claim 先完成 → 已寫 started_at → 之後選夾變更仍沿用快照；重送 spawn=0。
 */
export async function claimDispatchExecution(
  userId: string,
  dispatchId: string,
): Promise<{
  ok: boolean;
  sessionId?: string;
  authorized: boolean;
  spawn: boolean;
  code: string;
  note: string;
  pathBinding: ReturnType<typeof readPathBinding>;
  serverStartedAt: number | null;
  currentSettingsVersion: number;
  changed?: boolean;
}> {
  await ensureTables();
  return db().transaction(async (tx) => {
    const existing = (await tx
      .prepare(
        `SELECT session_id, instruction_json, started_at, status, note FROM strategy_dispatch_items
         WHERE id = ? AND user_id = ? FOR UPDATE`,
      )
      .get(dispatchId, userId)) as Record<string, unknown> | undefined;
    if (!existing || String(existing.status) !== "dispatched") {
      return {
        ok: false,
        authorized: false,
        spawn: false,
        code: "NOT_FOUND",
        note: "Not found or not dispatched",
        pathBinding: null,
        serverStartedAt: null,
        currentSettingsVersion: 1,
      };
    }
    const sessionId = String(existing.session_id);
    const instruction = safeJson(existing.instruction_json, {} as unknown);
    const binding = readPathBinding(instruction);
    // 與 PATCH 共享鎖：鎖定 session 列後再讀版號，避免 TOCTOU
    const sessRow = (await tx
      .prepare(
        `SELECT meta_json FROM strategy_sessions
         WHERE id = ? AND user_id = ? FOR UPDATE`,
      )
      .get(sessionId, userId)) as Record<string, unknown> | undefined;
    const metaRaw = sessRow?.meta_json;
    const meta = (
      metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw)
        ? metaRaw
        : safeJson(metaRaw, {} as Record<string, unknown>)
    ) as Record<string, unknown>;
    const verRaw = Number(meta?.runnerSettingsVersion);
    const currentSettingsVersion = Number.isFinite(verRaw) && verRaw > 0 ? Math.floor(verRaw) : 1;
    const serverStartedAt =
      existing.started_at == null ? null : Number(existing.started_at);
    const claim = evaluateClaimTarget({
      pathBinding: binding,
      currentSettingsVersion,
      serverStartedAt,
    });
    if (!claim.ok || !claim.authorized) {
      return {
        ok: true,
        sessionId,
        authorized: false,
        spawn: false,
        code: String(claim.code || "TARGET_CHANGED"),
        note: String(claim.note || claim.code || "claim_rejected"),
        pathBinding: binding,
        serverStartedAt,
        currentSettingsVersion,
        changed: false,
      };
    }
    if (serverStartedAt) {
      // 殘留 started／重送：authorized 沿用快照，但不得再給 spawn
      return {
        ok: true,
        sessionId,
        authorized: true,
        spawn: false,
        code: "OK",
        note: "claim_already_authorized",
        pathBinding: binding,
        serverStartedAt,
        currentSettingsVersion,
        changed: false,
      };
    }
    const ts = nowMs();
    const r = await tx
      .prepare(
        `UPDATE strategy_dispatch_items SET started_at = ?
         WHERE id = ? AND user_id = ? AND status = 'dispatched' AND started_at IS NULL`,
      )
      .run(ts, dispatchId, userId);
    const changed = (r.changes ?? 0) > 0;
    const again = (await tx
      .prepare(`SELECT started_at FROM strategy_dispatch_items WHERE id = ? AND user_id = ?`)
      .get(dispatchId, userId)) as Record<string, unknown> | undefined;
    const startedAt = again?.started_at == null ? null : Number(again.started_at);
    if (!startedAt) {
      return {
        ok: true,
        sessionId,
        authorized: false,
        spawn: false,
        code: "CLAIM_RACE",
        note: "claim_race: started_at 未能寫入",
        pathBinding: binding,
        serverStartedAt: null,
        currentSettingsVersion,
        changed: false,
      };
    }
    if (!changed) {
      return {
        ok: true,
        sessionId,
        authorized: true,
        spawn: false,
        code: "OK",
        note: "claim_already_authorized",
        pathBinding: binding,
        serverStartedAt: startedAt,
        currentSettingsVersion,
        changed: false,
      };
    }
    await tx
      .prepare(
        `UPDATE strategy_sessions SET updated_at = GREATEST(updated_at + 1, ?)
         WHERE id = ? AND user_id = ?`,
      )
      .run(ts, sessionId, userId);
    return {
      ok: true,
      sessionId,
      authorized: true,
      spawn: true,
      code: "OK",
      note: "claim_authorized",
      pathBinding: binding,
      serverStartedAt: startedAt,
      currentSettingsVersion,
      changed: true,
    };
  });
}

/**
 * 選夾 PATCH 與 claim 共享 session FOR UPDATE 邊界：遞增 runnerSettingsVersion。
 * 與 claimDispatchExecution 同一把列鎖，避免「先讀版再獨立寫 started」競態。
 */
export async function patchRunnerTargetDirAtomic(
  userId: string,
  sessionId: string,
  nextDirRaw: string,
): Promise<{
  ok: boolean;
  meta?: Record<string, unknown>;
  bumped?: boolean;
  runnerSettingsVersion?: number;
}> {
  await ensureTables();
  return db().transaction(async (tx) => {
    const row = (await tx
      .prepare(
        `SELECT meta_json FROM strategy_sessions
         WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE`,
      )
      .get(sessionId, userId)) as Record<string, unknown> | undefined;
    if (!row) return { ok: false };
    const metaRaw = row.meta_json;
    const curMeta = (
      metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw)
        ? metaRaw
        : safeJson(metaRaw, {} as Record<string, unknown>)
    ) as Record<string, unknown>;
    const nextDir = String(nextDirRaw ?? "").trim().slice(0, 300);
    const prevDir =
      typeof curMeta.runnerTargetDir === "string" ? String(curMeta.runnerTargetDir).trim() : "";
    const nextMeta: Record<string, unknown> = { ...curMeta, runnerTargetDir: nextDir };
    let bumped = false;
    if (nextDir !== prevDir) {
      const prevVer = Number(curMeta.runnerSettingsVersion);
      nextMeta.runnerSettingsVersion =
        (Number.isFinite(prevVer) && prevVer > 0 ? Math.floor(prevVer) : 1) + 1;
      bumped = true;
    } else if (curMeta.runnerSettingsVersion == null) {
      nextMeta.runnerSettingsVersion = 1;
    }
    const ts = nowMs();
    await tx
      .prepare(
        `UPDATE strategy_sessions
         SET meta_json = ?, updated_at = GREATEST(updated_at + 1, ?)
         WHERE id = ? AND user_id = ?`,
      )
      .run(JSON.stringify(nextMeta), ts, sessionId, userId);
    const ver = Number(nextMeta.runnerSettingsVersion);
    return {
      ok: true,
      meta: nextMeta,
      bumped,
      runnerSettingsVersion: Number.isFinite(ver) && ver > 0 ? Math.floor(ver) : 1,
    };
  });
}

/** 代理回報開始／進入執行；phase=started 走原子 claim */
export async function markDispatchStarted(
  userId: string,
  dispatchId: string,
  phase: "started" | "executing",
): Promise<{
  ok: boolean;
  sessionId?: string;
  changed?: boolean;
  authorized?: boolean;
  spawn?: boolean;
  code?: string;
  note?: string;
  pathBinding?: ReturnType<typeof readPathBinding>;
  serverStartedAt?: number | null;
  currentSettingsVersion?: number;
}> {
  if (phase === "started") {
    const claim = await claimDispatchExecution(userId, dispatchId);
    if (!claim.ok && claim.code === "NOT_FOUND") return { ok: false };
    return {
      ok: true,
      sessionId: claim.sessionId,
      changed: claim.changed,
      authorized: claim.authorized,
      spawn: claim.spawn,
      code: claim.code,
      note: claim.note,
      pathBinding: claim.pathBinding,
      serverStartedAt: claim.serverStartedAt,
      currentSettingsVersion: claim.currentSettingsVersion,
    };
  }

  await ensureTables();
  const existing = (await db()
    .prepare(
      `SELECT session_id, started_at, executing_at FROM strategy_dispatch_items
       WHERE id = ? AND user_id = ? AND status = 'dispatched'`,
    )
    .get(dispatchId, userId)) as Record<string, unknown> | undefined;
  if (!existing) return { ok: false };

  const sessionId = String(existing.session_id);
  const current = {
    startedAt: existing.started_at == null ? null : Number(existing.started_at),
    executingAt: existing.executing_at == null ? null : Number(existing.executing_at),
  };
  const next = nextDispatchPhaseTimestamps(current, phase, nowMs());
  if (!next.changed) return { ok: true, sessionId, changed: false, authorized: true, spawn: true };

  await db()
    .prepare(
      `UPDATE strategy_dispatch_items SET executing_at = ?
       WHERE id = ? AND user_id = ? AND status = 'dispatched' AND executing_at IS NULL`,
    )
    .run(next.executingAt, dispatchId, userId);
  await touchSessionUpdatedAt(userId, sessionId);
  return { ok: true, sessionId, changed: true, authorized: true, spawn: true };
}

export async function markDispatchDone(
  userId: string,
  dispatchId: string,
  note: string,
): Promise<{
  ok: boolean;
  sessionId?: string;
  pauseState?: PauseState;
  affectsCurrentPackage?: boolean;
  triggers?: number;
  affinityReason?: string;
}> {
  await ensureTables();
  const existing = (await db()
    .prepare(
      `SELECT session_id, instruction_json, started_at FROM strategy_dispatch_items
       WHERE id = ? AND user_id = ? AND status = 'dispatched'`,
    )
    .get(dispatchId, userId)) as Record<string, unknown> | undefined;
  if (!existing) return { ok: false };

  const sessionId = String(existing.session_id);
  const instruction = safeJson(existing.instruction_json, {} as unknown);
  const binding = readPathBinding(instruction);
  const sess = await getStrategySession(userId, sessionId);
  const ledger = readLedger(sess?.meta ?? {});
  const affinity = dispatchMayAffectCurrentPackage({
    pathBinding: binding,
    currentPackage: ledger.currentPackage
      ? { id: ledger.currentPackage.id, itemId: ledger.currentPackage.itemId }
      : null,
  });

  const ts = nowMs();
  const noteOut = affinity.allow
    ? clip(note.trim(), 2000)
    : clip(
        `${note.trim() ? `${note.trim()} | ` : ""}stale_dispatch:${affinity.reason}; snapshot kept; no ledger/wp mutate`,
        2000,
      );
  const r = await db()
    .prepare(
      `UPDATE strategy_dispatch_items
       SET status = 'done', done_at = ?, reported_at = COALESCE(reported_at, ?), note = ?
       WHERE id = ? AND user_id = ? AND status = 'dispatched'`,
    )
    .run(ts, ts, noteOut, dispatchId, userId);
  if ((r.changes ?? 0) <= 0) return { ok: false };

  // 舊件／不相屬：可留存 done 診斷，但不改 pause／帳本／工作包
  if (affinity.allow) {
    const remaining = await countDispatchedItems(userId, sessionId);
    if (sess?.pauseState === "pausing" && remaining === 0) {
      await updateStrategySession(userId, sessionId, { pauseState: "paused" });
    } else {
      await touchSessionUpdatedAt(userId, sessionId);
    }
  } else {
    await touchSessionUpdatedAt(userId, sessionId);
  }
  const updated = await getStrategySession(userId, sessionId);
  return {
    ok: true,
    sessionId,
    pauseState: updated?.pauseState ?? "none",
    affectsCurrentPackage: affinity.allow,
    triggers: affinity.triggers,
    affinityReason: affinity.reason,
  };
}

/** 報告入口：依 requestId（dsp_）判斷是否可影響目前工作包 */
export async function assessReportDispatchAffinity(
  userId: string,
  sessionId: string,
  requestId: string | undefined,
): Promise<{ affectsCurrentPackage: boolean; triggers: number; reason: string }> {
  const rid = typeof requestId === "string" ? requestId.trim() : "";
  if (!rid.startsWith("dsp_")) {
    return { affectsCurrentPackage: false, triggers: 0, reason: "no_dispatch_request_id" };
  }
  const row = (await db()
    .prepare(
      `SELECT instruction_json FROM strategy_dispatch_items
       WHERE id = ? AND user_id = ? AND session_id = ?`,
    )
    .get(rid, userId, sessionId)) as Record<string, unknown> | undefined;
  if (!row) {
    return { affectsCurrentPackage: false, triggers: 0, reason: "dispatch_not_found" };
  }
  const sess = await getStrategySession(userId, sessionId);
  const ledger = readLedger(sess?.meta ?? {});
  const affinity = dispatchMayAffectCurrentPackage({
    pathBinding: readPathBinding(safeJson(row.instruction_json, {} as unknown)),
    currentPackage: ledger.currentPackage
      ? { id: ledger.currentPackage.id, itemId: ledger.currentPackage.itemId }
      : null,
  });
  return {
    affectsCurrentPackage: affinity.allow,
    triggers: affinity.triggers,
    reason: affinity.reason,
  };
}

/**
 * /message 生產入口用：依 dispatchId 隔離舊件（模型／帳本／WP 之前）。
 * 網頁使用者訊息永不 gate。
 */
export async function assessRunnerMessageDispatchGate(
  userId: string,
  sessionId: string,
  opts: { fromWeb: boolean; dispatchId?: string | null },
): Promise<{
  gate: boolean;
  reason: string;
  triggers: number;
  saveDiagnosticOnly: boolean;
  ledgerBefore?: ReturnType<typeof readLedger>;
}> {
  const sess = await getStrategySession(userId, sessionId);
  const ledgerBefore = readLedger(sess?.meta ?? {});
  const did = typeof opts.dispatchId === "string" ? opts.dispatchId.trim() : "";
  let binding = null as ReturnType<typeof readPathBinding>;
  if (did) {
    const row = (await db()
      .prepare(
        `SELECT instruction_json FROM strategy_dispatch_items
         WHERE id = ? AND user_id = ? AND session_id = ?`,
      )
      .get(did, userId, sessionId)) as Record<string, unknown> | undefined;
    if (row) binding = readPathBinding(safeJson(row.instruction_json, {} as unknown));
  }
  const gate = evaluateRunnerMessageGate({
    fromWeb: opts.fromWeb,
    dispatchId: did || null,
    pathBinding: binding,
    currentPackage: ledgerBefore.currentPackage
      ? { id: ledgerBefore.currentPackage.id, itemId: ledgerBefore.currentPackage.itemId }
      : null,
  });
  return { ...gate, ledgerBefore };
}

/**
 * UX6：以既有 meta_json.closeoutDeliveries 做交付鍵持久化（無新 schema）。
 * 記錄可含 claimGeneration／leaseExpiresAt／pendingReply 等恢復欄位（仍寫入 meta_json）。
 * FOR UPDATE session 列，與 claim／PATCH 同樣臨界區語意。
 */
export async function withSessionCloseoutStore<T>(
  userId: string,
  sessionId: string,
  fn: (api: {
    get: (key: string) => import("./ux6-closeout-idempotency").CloseoutDeliveryRecord | null;
    set: (rec: import("./ux6-closeout-idempotency").CloseoutDeliveryRecord) => void;
  }) => Promise<T> | T,
): Promise<T> {
  const {
    readCloseoutDeliveriesFromMeta,
    writeCloseoutDeliveriesToMeta,
  } = await import("./ux6-closeout-idempotency");
  await ensureTables();
  return db().transaction(async (tx) => {
    const row = (await tx
      .prepare(
        `SELECT meta_json FROM strategy_sessions
         WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE`,
      )
      .get(sessionId, userId)) as Record<string, unknown> | undefined;
    if (!row) throw new Error("session_not_found");
    const metaRaw = row.meta_json;
    const meta = (
      metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw)
        ? metaRaw
        : safeJson(metaRaw, {} as Record<string, unknown>)
    ) as Record<string, unknown>;
    const map = readCloseoutDeliveriesFromMeta(meta);
    let dirty = false;
    const api = {
      get: (key: string) => map[key] ?? null,
      set: (rec: import("./ux6-closeout-idempotency").CloseoutDeliveryRecord) => {
        // 完整寫回含租約／世代／副作用檢查點；舊持有者覆寫由 claimGeneration fencing 在 idempotency 層拒絕
        map[rec.key] = rec;
        dirty = true;
      },
    };
    const out = await fn(api);
    if (dirty) {
      const nextMeta = writeCloseoutDeliveriesToMeta(meta, map);
      const ts = nowMs();
      await tx
        .prepare(
          `UPDATE strategy_sessions
           SET meta_json = ?, updated_at = GREATEST(updated_at + 1, ?)
           WHERE id = ? AND user_id = ?`,
        )
        .run(JSON.stringify(nextMeta), ts, sessionId, userId);
    }
    return out;
  });
}

/** 讀取 dispatch 的 pathBinding.workPackageId（closeout 交付鍵） */
export async function readDispatchCloseoutWorkPackageId(
  userId: string,
  sessionId: string,
  dispatchId: string,
): Promise<string | null> {
  await ensureTables();
  const row = (await db()
    .prepare(
      `SELECT instruction_json FROM strategy_dispatch_items
       WHERE id = ? AND user_id = ? AND session_id = ?`,
    )
    .get(dispatchId, userId, sessionId)) as Record<string, unknown> | undefined;
  if (!row) return null;
  const binding = readPathBinding(safeJson(row.instruction_json, {} as unknown));
  const wp = binding?.workPackageId;
  return typeof wp === "string" && wp.trim() ? wp.trim() : null;
}

/** 主持人回合鎖閒置逾時：沒有心跳就失效。活著的回合會持續刷新，中斷的約一分鐘可再送 */
export const TURN_LOCK_TTL_MS = 70_000;

/** 整段主持串流的軟截止。沒有新事件時也要檢查，不能等下一個 token */
export const LEAD_STREAM_SOFT_DEADLINE_MS = 270_000;

/** 可見文字已經結束後，上游再沉默這麼久就收尾放鎖 */
export const LEAD_STREAM_STALL_AFTER_VISIBLE_MS = 12_000;

export type LeadStreamWatchdog = "continue" | "deadline" | "idle";

/** 串流停住時決定要不要自己收尾。可見文字已結束卻不再來事件，就不要繼續佔著回合鎖 */
export function leadStreamWatchdog(opts: {
  now: number;
  startedAt: number;
  lastEventAt: number;
  inputReleased: boolean;
  softDeadlineMs?: number;
  stallAfterVisibleMs?: number;
}): LeadStreamWatchdog {
  const soft = opts.softDeadlineMs ?? LEAD_STREAM_SOFT_DEADLINE_MS;
  const stall = opts.stallAfterVisibleMs ?? LEAD_STREAM_STALL_AFTER_VISIBLE_MS;
  if (opts.now - opts.startedAt > soft) return "deadline";
  if (opts.inputReleased && opts.now - opts.lastEventAt >= stall) return "idle";
  return "continue";
}

/**
 * 紅隊總監／獨立驗收官與主導同一套雙段輸出：可見正文 + 分隔線 + JSON。
 * JSON 一閉合（jsonReady）就停上游，不等尾巴；其餘為備援。
 */

/** 整段（正文＋JSON）字數硬上限；正文本身提示詞限 220 字 */
export const SHORT_AUDIT_MAX_CHARS = 900;

/** 已有可見文字後，上游沉默這麼久就收尾（短審計很短，不需要像主導等 12 秒） */
export const SHORT_AUDIT_STALL_MS = 4_000;

export type ShortAuditStop = "continue" | "json" | "cap" | "idle";

/** 回傳是否該停上游。JSON 已齊優先；沒有任何可見文字不算 idle */
export function shortAuditStop(opts: {
  /** 分隔線後的 JSON 已可被 extractJsonObject 解析 */
  jsonReady: boolean;
  /** 目前已累積的原始總字數 */
  totalChars: number;
  /** 目前已可見的正文 */
  visible: string;
  now: number;
  lastEventAt: number;
  maxChars?: number;
  stallMs?: number;
}): ShortAuditStop {
  if (opts.jsonReady) return "json";
  if (opts.totalChars > (opts.maxChars ?? SHORT_AUDIT_MAX_CHARS)) return "cap";
  if (opts.visible.trim() && opts.now - opts.lastEventAt >= (opts.stallMs ?? SHORT_AUDIT_STALL_MS)) return "idle";
  return "continue";
}

let turnLockColumnsReady: Promise<void> | null = null;

/** prepareTables 已確認 turn_lock 存在（若缺欄則於建表時同步補齊），免再搶 ALTER 鎖 */
function ensureTurnLockColumns(): Promise<void> {
  if (!turnLockColumnsReady) {
    turnLockColumnsReady = ensureTables().catch((e) => {
      turnLockColumnsReady = null;
      throw e;
    });
  }
  return turnLockColumnsReady;
}

/** 同一房間一次只跑一個主持人回合；拿到回傳 true */
export async function acquireTurnLock(
  userId: string,
  sessionId: string,
  token: string,
  now = nowMs(),
): Promise<boolean> {
  await ensureTurnLockColumns();
  const r = await db()
    .prepare(
      `UPDATE strategy_sessions SET turn_lock = ?, turn_lock_at = ?
       WHERE id = ? AND user_id = ? AND (turn_lock_at IS NULL OR turn_lock_at < ?)`,
    )
    .run(token, now, sessionId, userId, now - TURN_LOCK_TTL_MS);
  return (r.changes ?? 0) > 0;
}

/** 回合還在跑就刷新時間，避免長回覆被當成過期鎖 */
export async function refreshTurnLock(
  userId: string,
  sessionId: string,
  token: string,
  now = nowMs(),
): Promise<void> {
  await ensureTurnLockColumns();
  await db()
    .prepare(
      `UPDATE strategy_sessions SET turn_lock_at = ?
       WHERE id = ? AND user_id = ? AND turn_lock = ?`,
    )
    .run(now, sessionId, userId, token);
}

/** 只釋放自己拿的鎖；逾時後被別人接手的不動 */
export async function releaseTurnLock(userId: string, sessionId: string, token: string): Promise<void> {
  await ensureTurnLockColumns();
  await db()
    .prepare(
      `UPDATE strategy_sessions SET turn_lock = NULL, turn_lock_at = NULL
       WHERE id = ? AND user_id = ? AND turn_lock = ?`,
    )
    .run(sessionId, userId, token);
}

export async function countSessionMessages(userId: string, sessionId: string): Promise<number> {
  await ensureTables();
  const row = (await db()
    .prepare(
      `SELECT COUNT(*) AS c FROM strategy_session_messages
       WHERE session_id = ? AND user_id = ?`,
    )
    .get(sessionId, userId)) as { c?: number | string } | undefined;
  return Number(row?.c ?? 0);
}

export type LiveHostTail = {
  id: string;
  content: string;
  createdAt: number;
  speakerModel: string | null;
  speakerRole: string | null;
  speakerLabel: string | null;
  completionStatus: "ok" | "degraded" | "partial" | "aborted" | "failed" | null;
};

/** 只讀最新一則主持人回覆。給畫面跟上 Cursor 回合，不走整包同步。 */
export async function readLiveHostTail(userId: string, sessionId: string): Promise<LiveHostTail | null> {
  await ensureTables();
  const row = (await db()
    .prepare(
      `SELECT id, content, created_at, speaker_model, speaker_role, speaker_label, completion_status
       FROM strategy_session_messages
       WHERE session_id = ? AND user_id = ? AND role = 'assistant'
         AND (speaker_role IS NULL OR speaker_role <> 'advisor')
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
    )
    .get(sessionId, userId)) as Record<string, unknown> | undefined;
  if (!row) return null;
  const createdAt = Number(row.created_at);
  // Cursor 查資料常常超過五分鐘。這段時間內仍要把進行中的回覆顯示成「還在寫」，不要從畫面上消失。
  if (!Number.isFinite(createdAt) || Date.now() - createdAt > 15 * 60 * 1000) return null;
  const rawStatus = row.completion_status == null ? null : String(row.completion_status);
  const completionStatus =
    rawStatus === "ok" ||
    rawStatus === "degraded" ||
    rawStatus === "partial" ||
    rawStatus === "aborted" ||
    rawStatus === "failed"
      ? rawStatus
      : null;
  const freshDone =
    (completionStatus === "ok" || completionStatus === "degraded") && Date.now() - createdAt < 30_000;
  if (completionStatus !== "partial" && !freshDone) return null;
  return {
    id: String(row.id),
    content: String(row.content ?? ""),
    createdAt,
    speakerModel: row.speaker_model == null ? null : String(row.speaker_model),
    speakerRole: row.speaker_role == null ? null : String(row.speaker_role),
    speakerLabel: row.speaker_label == null ? null : String(row.speaker_label),
    completionStatus,
  };
}

export async function getSessionSyncMeta(
  userId: string,
  sessionId: string,
): Promise<{
  sessionUpdatedAt: number;
  workspaceId: string;
  workspaceUpdatedAt: number;
  workspaceMemoryNotes: string;
  maxUpdatedAt: number;
  messageCount: number;
} | null> {
  await ensureTables();
  const sess = await getStrategySession(userId, sessionId, { omitMeta: true });
  if (!sess) return null;

  let workspaceUpdatedAt = 0;
  let workspaceMemoryNotes = "";
  const workspaceId = sess.workspaceId || "";
  if (workspaceId) {
    const ws = await getStrategyWorkspace(userId, workspaceId);
    if (ws) {
      workspaceUpdatedAt = ws.updatedAt;
      workspaceMemoryNotes = ws.memory.notes;
    }
  }

  const sessionUpdatedAt = sess.updatedAt;
  const messageCount = await countSessionMessages(userId, sessionId);
  return {
    sessionUpdatedAt,
    workspaceId,
    workspaceUpdatedAt,
    workspaceMemoryNotes,
    maxUpdatedAt: Math.max(sessionUpdatedAt, workspaceUpdatedAt),
    messageCount,
  };
}

/** 畫面只需要 source／kind。整包 structured_json 含 dossier，讀回來再丟掉會拖住「載入更早」。 */
function sessionMessageSelect(display: boolean): string {
  if (!display) {
    return `id, session_id, user_id, role, content, structured_json, created_at,
            speaker_model, speaker_role, speaker_label, turn_id, completion_status`;
  }
  return `id, session_id, user_id, role, content,
          (structured_json::jsonb ->> 'source') AS msg_source,
          (structured_json::jsonb ->> 'kind') AS msg_kind,
          created_at, speaker_model, speaker_role, speaker_label, turn_id, completion_status`;
}

function structuredFromMessageRow(row: Record<string, unknown>): Record<string, unknown> {
  if (row.structured_json != null && row.structured_json !== "") {
    return safeJson(row.structured_json, {} as Record<string, unknown>);
  }
  const structured: Record<string, unknown> = {};
  if (typeof row.msg_source === "string" && row.msg_source) structured.source = row.msg_source;
  if (typeof row.msg_kind === "string" && row.msg_kind) structured.kind = row.msg_kind;
  return structured;
}

function mapSessionMessageRow(row: Record<string, unknown>): StrategySessionMessageRow {
  const rawStatus = row.completion_status == null ? null : String(row.completion_status);
  const completionStatus =
    rawStatus === "ok" ||
    rawStatus === "degraded" ||
    rawStatus === "partial" ||
    rawStatus === "aborted" ||
    rawStatus === "failed"
      ? rawStatus
      : null;
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    role: String(row.role) as "user" | "assistant" | "system",
    content: String(row.content ?? ""),
    structured: structuredFromMessageRow(row),
    createdAt: Number(row.created_at),
    speakerModel: row.speaker_model == null ? null : String(row.speaker_model),
    speakerRole: row.speaker_role == null ? null : String(row.speaker_role),
    speakerLabel: row.speaker_label == null ? null : String(row.speaker_label),
    turnId: row.turn_id == null || row.turn_id === "" ? null : String(row.turn_id),
    completionStatus,
  };
}

export async function findSessionMessageByTurn(
  userId: string,
  sessionId: string,
  turnId: string,
  role: "user" | "assistant" | "system",
  speakerRole?: string | null,
): Promise<StrategySessionMessageRow | null> {
  await ensureTables();
  const rows = (await db()
    .prepare(
      speakerRole
        ? `SELECT * FROM strategy_session_messages
           WHERE session_id = ? AND user_id = ? AND turn_id = ? AND role = ? AND speaker_role = ?
           ORDER BY created_at ASC, id ASC LIMIT 1`
        : `SELECT * FROM strategy_session_messages
           WHERE session_id = ? AND user_id = ? AND turn_id = ? AND role = ?
           ORDER BY created_at ASC, id ASC LIMIT 1`,
    )
    .all(
      ...(speakerRole
        ? [sessionId, userId, turnId, role, speakerRole]
        : [sessionId, userId, turnId, role]),
    )) as Record<string, unknown>[];
  return rows[0] ? mapSessionMessageRow(rows[0]) : null;
}

export async function addSessionMessage(input: {
  sessionId: string;
  userId: string;
  role: "user" | "assistant" | "system";
  content: string;
  structured?: Record<string, unknown>;
  createdAt?: number;
  speakerModel?: string | null;
  speakerRole?: string | null;
  speakerLabel?: string | null;
  turnId?: string | null;
  completionStatus?: StrategyMessageCompletionStatus | null;
  /** 同 turnId＋role（＋speakerRole）已存在則不重複寫入 */
  idempotent?: boolean;
}): Promise<{ id: string; deduped: boolean }> {
  await ensureTables();
  const turnId = input.turnId?.trim() || null;
  if (input.idempotent && turnId) {
    const existing = await findSessionMessageByTurn(
      input.userId,
      input.sessionId,
      turnId,
      input.role,
      input.role === "assistant" ? input.speakerRole ?? null : null,
    );
    if (existing) {
      const prev = existing.completionStatus;
      const next = input.completionStatus ?? null;
      const canUpgrade = shouldUpgradeTurnCompletion(prev, next);
      const nextStructured = input.structured ?? existing.structured;
      const structuredChanged =
        input.structured != null &&
        JSON.stringify(input.structured) !== JSON.stringify(existing.structured);
      if (
        canUpgrade &&
        (input.content !== existing.content || next !== prev || structuredChanged)
      ) {
        await db()
          .prepare(
            `UPDATE strategy_session_messages
             SET content = ?, structured_json = ?, completion_status = ?,
                 created_at = COALESCE(?, created_at),
                 speaker_model = COALESCE(?, speaker_model),
                 speaker_role = COALESCE(?, speaker_role),
                 speaker_label = COALESCE(?, speaker_label)
             WHERE id = ? AND session_id = ? AND user_id = ?`,
          )
          .run(
            input.content,
            JSON.stringify(nextStructured),
            next,
            input.createdAt ?? null,
            input.speakerModel ?? null,
            input.speakerRole ?? null,
            input.speakerLabel ?? null,
            existing.id,
            input.sessionId,
            input.userId,
          );
        await touchSessionUpdatedAt(input.userId, input.sessionId);
        return { id: existing.id, deduped: true };
      }
      return { id: existing.id, deduped: true };
    }
  }

  const id = `smsg_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  await db()
    .prepare(
      `INSERT INTO strategy_session_messages
        (id, session_id, user_id, role, content, structured_json, created_at,
         speaker_model, speaker_role, speaker_label, turn_id, completion_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.sessionId,
      input.userId,
      input.role,
      input.content,
      JSON.stringify(input.structured ?? {}),
      input.createdAt ?? nowMs(),
      input.speakerModel ?? null,
      input.speakerRole ?? null,
      input.speakerLabel ?? null,
      turnId,
      input.completionStatus ?? null,
    );
  await touchSessionUpdatedAt(input.userId, input.sessionId);
  return { id, deduped: false };
}

/** 相容舊呼叫：取最新 N 則（升序）；上限 messagesPageMax */
export async function listSessionMessages(
  userId: string,
  sessionId: string,
  limit: number = STRATEGY_LIMITS.messagesPageSize,
) {
  const page = await listSessionMessagesPage(userId, sessionId, { limit });
  return page.messages;
}

/** 比 afterCreatedAt 新、比 beforeCreatedAt 舊的訊息（升序）。用來吸收已滑出視窗的歷史。 */
export async function listSessionMessagesBetween(
  userId: string,
  sessionId: string,
  afterCreatedAt: number,
  beforeCreatedAt: number,
  limit = 40,
): Promise<StrategySessionMessageRow[]> {
  await ensureTables();
  if (!(beforeCreatedAt > afterCreatedAt)) return [];
  const cap = Math.min(Math.max(limit, 1), STRATEGY_LIMITS.messagesPageMax);
  const msgCols = `id, session_id, user_id, role, content, structured_json, created_at,
                   speaker_model, speaker_role, speaker_label, turn_id, completion_status`;
  const rows = (await db()
    .prepare(
      `SELECT ${msgCols} FROM strategy_session_messages
       WHERE session_id = ? AND user_id = ?
         AND created_at > ? AND created_at < ?
       ORDER BY created_at ASC, id ASC
       LIMIT ?`,
    )
    .all(sessionId, userId, afterCreatedAt, beforeCreatedAt, cap)) as Record<string, unknown>[];
  return rows.map(mapSessionMessageRow);
}

export async function listSessionMessagesPage(
  userId: string,
  sessionId: string,
  opts?: {
    limit?: number;
    /** 載入比此游標更舊的訊息（createdAt:id） */
    before?: string | null;
    /** 開房 lite：跳過 COUNT(*)，total 以本頁估算 */
    skipTotal?: boolean;
    /** 畫面用：只取 source／kind，不把整包 structured_json 拉回 Node */
    display?: boolean;
  },
): Promise<{
  messages: StrategySessionMessageRow[];
  hasMore: boolean;
  nextCursor: string | null;
  total: number;
}> {
  await ensureTables();
  const limit = Math.min(
    Math.max(opts?.limit ?? STRATEGY_LIMITS.messagesPageSize, 1),
    STRATEGY_LIMITS.messagesPageMax,
  );
  const before = decodeMessageCursor(opts?.before ?? null);

  // 先 DESC 取 limit+1，再翻成 ASC；多出的一則用來判斷 hasMore（更舊方向）
  const msgCols = sessionMessageSelect(Boolean(opts?.display));
  const rawDesc = (
    before
      ? ((await db()
          .prepare(
            `SELECT ${msgCols} FROM strategy_session_messages
             WHERE session_id = ? AND user_id = ?
               AND (created_at < ? OR (created_at = ? AND id < ?))
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(sessionId, userId, before.createdAt, before.createdAt, before.id, limit + 1)) as Record<
          string,
          unknown
        >[])
      : ((await db()
          .prepare(
            `SELECT ${msgCols} FROM strategy_session_messages
             WHERE session_id = ? AND user_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(sessionId, userId, limit + 1)) as Record<string, unknown>[])
  );

  const hasMore = rawDesc.length > limit;
  const pageDesc = hasMore ? rawDesc.slice(0, limit) : rawDesc;
  const messages = pageDesc
    .slice()
    .reverse()
    .map(mapSessionMessageRow);
  const oldest = messages[0];
  const nextCursor =
    hasMore && oldest ? encodeMessageCursor(oldest.createdAt, oldest.id) : null;
  const total = opts?.skipTotal
    ? messages.length + (hasMore ? 1 : 0)
    : await countSessionMessages(userId, sessionId);
  return { messages, hasMore, nextCursor, total };
}

/** sync：取游標（createdAt:id）之後的訊息，舊到新；truncated=true 表示超過 limit 還有更新的 */
export async function listSessionMessagesAfter(
  userId: string,
  sessionId: string,
  after: string,
  limit: number,
): Promise<{ messages: StrategySessionMessageRow[]; truncated: boolean }> {
  const cur = decodeMessageCursor(after);
  if (!cur) return { messages: [], truncated: false };
  await ensureTables();
  const cap = Math.min(Math.max(limit, 1), STRATEGY_LIMITS.messagesPageMax);
  const rows = (await db()
    .prepare(
      `SELECT id, session_id, user_id, role, content, structured_json, created_at,
              speaker_model, speaker_role, speaker_label, turn_id, completion_status
       FROM strategy_session_messages
       WHERE session_id = ? AND user_id = ?
         AND (created_at > ? OR (created_at = ? AND id > ?))
       ORDER BY created_at ASC, id ASC
       LIMIT ?`,
    )
    .all(sessionId, userId, cur.createdAt, cur.createdAt, cur.id, cap + 1)) as Record<string, unknown>[];
  const truncated = rows.length > cap;
  return { messages: (truncated ? rows.slice(0, cap) : rows).map(mapSessionMessageRow), truncated };
}

/** 開房／sync：自最新往舊合併直到 hardCap；超過則 hasMore=true（還有更舊） */
export async function collectSessionMessages(
  userId: string,
  sessionId: string,
  hardCap = STRATEGY_LIMITS.messagesHardCap,
): Promise<{
  messages: StrategySessionMessageRow[];
  hasMore: boolean;
  nextCursor: string | null;
  total: number;
}> {
  const total = await countSessionMessages(userId, sessionId);
  const cap = Math.min(Math.max(hardCap, 1), STRATEGY_LIMITS.messagesHardCap);
  const pageSize = STRATEGY_LIMITS.messagesPageMax;
  let before: string | null = null;
  const acc: StrategySessionMessageRow[] = [];
  let guard = 0;
  let lastHasMore = false;
  let lastCursor: string | null = null;

  while (acc.length < cap && guard < 60) {
    guard += 1;
    const need = Math.min(pageSize, cap - acc.length);
    const page = await listSessionMessagesPage(userId, sessionId, { limit: need, before });
    if (!page.messages.length) {
      lastHasMore = false;
      lastCursor = null;
      break;
    }
    if (!before) acc.push(...page.messages);
    else acc.unshift(...page.messages);
    lastHasMore = page.hasMore;
    lastCursor = page.nextCursor;
    if (!page.hasMore || !page.nextCursor) break;
    before = page.nextCursor;
  }

  if (acc.length > cap) {
    const sliced = acc.slice(acc.length - cap);
    return {
      messages: sliced,
      hasMore: true,
      nextCursor: encodeMessageCursor(sliced[0]!.createdAt, sliced[0]!.id),
      total,
    };
  }
  return {
    messages: acc,
    hasMore: lastHasMore,
    nextCursor: lastHasMore ? lastCursor : null,
    total,
  };
}

export async function listRunsForSession(userId: string, sessionId: string, limit = 10) {
  await ensureTables();
  const rows = (await db()
    .prepare(
      `SELECT * FROM strategy_loop_runs
       WHERE user_id = ? AND session_id = ?
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(userId, sessionId, Math.min(Math.max(limit, 1), 50))) as Record<string, unknown>[];
  return rows.map(mapRun);
}

/** 開房 UI 只需 id／profile／時間，不撈 summary／metrics 大 JSON */
export async function listRunsForSessionBrief(userId: string, sessionId: string, limit = 10) {
  await ensureTables();
  const rows = (await db()
    .prepare(
      `SELECT id, user_id, profile_id, strategy_version, git_commit, session_id, created_at,
              '{}' AS summary_json, '' AS review_excerpt, '{}' AS metrics_json
       FROM strategy_loop_runs
       WHERE user_id = ? AND session_id = ?
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(userId, sessionId, Math.min(Math.max(limit, 1), 50))) as Record<string, unknown>[];
  return rows.map(mapRun);
}

export async function attachRunToSession(userId: string, sessionId: string, runId: string): Promise<boolean> {
  await ensureTables();
  const sess = await getStrategySession(userId, sessionId);
  if (!sess) return false;
  const run = await getStrategyRun(userId, runId);
  if (!run) return false;
  const r = await db()
    .prepare(`UPDATE strategy_loop_runs SET session_id = ? WHERE id = ? AND user_id = ?`)
    .run(sessionId, runId, userId);
  await touchSessionUpdatedAt(userId, sessionId);
  return (r.changes ?? 0) > 0;
}

// ─── SOP 範本（strategy_templates）────────────────────────────────

function mapTemplateRow(row: Record<string, unknown>): StrategyTemplate {
  return {
    id: String(row.id),
    name: String(row.name ?? ""),
    description: String(row.description ?? ""),
    stages: safeJson(row.stages_json, [] as string[]),
    quickPrompts: safeJson(row.quick_prompts_json, [] as string[]),
    recommendedModels: safeJson(row.recommended_models_json, [] as RecommendedModelSlot[]),
    systemPrompt: String(row.system_prompt ?? ""),
    streamLeadPreface: String(row.stream_lead_preface ?? ""),
    enabled: Number(row.enabled ?? 1) !== 0,
    sortOrder: Number(row.sort_order ?? 100),
    isBuiltin: Number(row.is_builtin ?? 0) !== 0,
  };
}

export async function listStrategyTemplatesFromDb(opts: {
  includeDisabled?: boolean;
} = {}): Promise<StrategyTemplate[]> {
  await ensureTables();
  const rows = opts.includeDisabled
    ? ((await db()
        .prepare(`SELECT * FROM strategy_templates ORDER BY sort_order ASC, id ASC`)
        .all()) as Record<string, unknown>[])
    : ((await db()
        .prepare(
          `SELECT * FROM strategy_templates WHERE enabled = 1 ORDER BY sort_order ASC, id ASC`,
        )
        .all()) as Record<string, unknown>[]);
  if (rows.length) return rows.map(mapTemplateRow);
  return BUILTIN_STRATEGY_TEMPLATES.filter((t) => t.enabled !== false);
}

export async function getStrategyTemplateById(id: string | null | undefined): Promise<StrategyTemplate> {
  await ensureTables();
  const tid = (id || "").trim();
  if (tid) {
    const row = (await db()
      .prepare(`SELECT * FROM strategy_templates WHERE id = ?`)
      .get(tid)) as Record<string, unknown> | undefined;
    if (row) return mapTemplateRow(row);
    const builtin = BUILTIN_STRATEGY_TEMPLATES.find((t) => t.id === tid);
    if (builtin) return builtin;
  }
  return BUILTIN_STRATEGY_TEMPLATES[0]!;
}

export async function templateIdExists(id: string): Promise<boolean> {
  const tid = id.trim();
  if (!tid || !TEMPLATE_ID_RE.test(tid)) return false;
  await ensureTables();
  const row = (await db()
    .prepare(`SELECT id FROM strategy_templates WHERE id = ?`)
    .get(tid)) as { id: string } | undefined;
  if (row) return true;
  return BUILTIN_STRATEGY_TEMPLATES.some((t) => t.id === tid);
}

export async function createStrategyTemplate(input: {
  id: string;
  name: string;
  description?: string;
  stages?: string[];
  quickPrompts?: string[];
  recommendedModels?: RecommendedModelSlot[];
  systemPrompt?: string;
  streamLeadPreface?: string;
  enabled?: boolean;
  sortOrder?: number;
}): Promise<StrategyTemplate> {
  await ensureTables();
  const id = input.id.trim();
  if (!TEMPLATE_ID_RE.test(id)) {
    throw Object.assign(new Error("id 須符合 /^[a-z0-9_-]{2,48}$/"), { status: 400 });
  }
  const exists = await db().prepare(`SELECT id FROM strategy_templates WHERE id = ?`).get(id);
  if (exists) {
    throw Object.assign(new Error("template id 已存在"), { status: 409 });
  }
  const ts = nowMs();
  const name = clip(input.name.trim() || id, 120);
  const description = clip((input.description ?? "").trim(), 500);
  const stages = Array.isArray(input.stages) ? input.stages.map(String) : [];
  const quickPrompts = Array.isArray(input.quickPrompts) ? input.quickPrompts.map(String) : [];
  const recommendedModels = Array.isArray(input.recommendedModels) ? input.recommendedModels : [];
  const systemPrompt = String(input.systemPrompt ?? "");
  const streamLeadPreface = String(input.streamLeadPreface ?? "");
  const enabled = input.enabled === false ? 0 : 1;
  const sortOrder = Number.isFinite(input.sortOrder) ? Number(input.sortOrder) : 100;
  await db()
    .prepare(
      `INSERT INTO strategy_templates (
        id, name, description, stages_json, quick_prompts_json, recommended_models_json,
        system_prompt, stream_lead_preface, enabled, sort_order, is_builtin, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(
      id,
      name,
      description,
      JSON.stringify(stages),
      JSON.stringify(quickPrompts),
      JSON.stringify(recommendedModels),
      systemPrompt,
      streamLeadPreface,
      enabled,
      sortOrder,
      ts,
      ts,
    );
  return getStrategyTemplateById(id);
}

export async function updateStrategyTemplate(
  id: string,
  patch: {
    name?: string;
    description?: string;
    stages?: string[];
    quickPrompts?: string[];
    recommendedModels?: RecommendedModelSlot[];
    systemPrompt?: string;
    streamLeadPreface?: string;
    enabled?: boolean;
    sortOrder?: number;
  },
): Promise<StrategyTemplate | null> {
  await ensureTables();
  const cur = await getStrategyTemplateById(id);
  const row = (await db()
    .prepare(`SELECT id FROM strategy_templates WHERE id = ?`)
    .get(id)) as { id: string } | undefined;
  if (!row) {
    // 尚未 seed 的內建：先插入再更新
    if (!BUILTIN_STRATEGY_TEMPLATES.some((t) => t.id === id)) return null;
    await seedBuiltinStrategyTemplates();
  }
  const name = patch.name !== undefined ? clip(patch.name.trim() || cur.name, 120) : cur.name;
  const description =
    patch.description !== undefined ? clip(patch.description.trim(), 500) : cur.description;
  const stages = patch.stages !== undefined ? patch.stages.map(String) : cur.stages;
  const quickPrompts =
    patch.quickPrompts !== undefined ? patch.quickPrompts.map(String) : cur.quickPrompts;
  const recommendedModels =
    patch.recommendedModels !== undefined ? patch.recommendedModels : cur.recommendedModels;
  const systemPrompt = patch.systemPrompt !== undefined ? String(patch.systemPrompt) : cur.systemPrompt;
  const streamLeadPreface =
    patch.streamLeadPreface !== undefined ? String(patch.streamLeadPreface) : cur.streamLeadPreface;
  const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled === false ? 0 : 1;
  const sortOrder =
    patch.sortOrder !== undefined && Number.isFinite(patch.sortOrder)
      ? Number(patch.sortOrder)
      : (cur.sortOrder ?? 100);
  const ts = nowMs();
  await db()
    .prepare(
      `UPDATE strategy_templates SET
        name = ?, description = ?, stages_json = ?, quick_prompts_json = ?, recommended_models_json = ?,
        system_prompt = ?, stream_lead_preface = ?, enabled = ?, sort_order = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      name,
      description,
      JSON.stringify(stages),
      JSON.stringify(quickPrompts),
      JSON.stringify(recommendedModels),
      systemPrompt,
      streamLeadPreface,
      enabled,
      sortOrder,
      ts,
      id,
    );
  return getStrategyTemplateById(id);
}

export async function deleteStrategyTemplate(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
  await ensureTables();
  const row = (await db()
    .prepare(`SELECT id, is_builtin FROM strategy_templates WHERE id = ?`)
    .get(id)) as { id: string; is_builtin: number } | undefined;
  if (!row) {
    if (BUILTIN_STRATEGY_TEMPLATES.some((t) => t.id === id)) {
      return { ok: false, error: "內建範本不可刪除" };
    }
    return { ok: false, error: "not found" };
  }
  if (Number(row.is_builtin) !== 0) {
    return { ok: false, error: "內建範本不可刪除（可停用）" };
  }
  await db().prepare(`DELETE FROM strategy_templates WHERE id = ?`).run(id);
  return { ok: true };
}

/** 從模型回覆抽出 JSON 物件 */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const tryParseObj = (s: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(s.trim());
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const trimmed = text.trim();
  const delim = "<<<STRATEGY_STATE_JSON>>>";
  const delimIdx = trimmed.lastIndexOf(delim);
  const target = delimIdx >= 0 ? trimmed.slice(delimIdx + delim.length).trim() : trimmed;

  const direct = tryParseObj(target);
  if (direct) return direct;

  const fences = [...target.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fences.length - 1; i >= 0; i--) {
    const inner = fences[i]?.[1];
    if (inner) {
      const hit = tryParseObj(inner);
      if (hit) return hit;
    }
  }

  const start = target.indexOf("{");
  const end = target.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const hit = tryParseObj(target.slice(start, end + 1));
    if (hit) return hit;
  }
  return null;
}
