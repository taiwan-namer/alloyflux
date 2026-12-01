/**
 * C8／S1–S3：派送時間顯示、主持回合 durations、穩定 system 前綴。
 * 不新增 DB 欄；host durations 寫入既有 structured_json。
 */
import { createHash } from "node:crypto";
import { STRATEGY_LIMITS } from "./strategy-loop";
import { ledgerProtocolBlock } from "./strategy-ledger";
import {
  STRATEGY_STATE_DELIMITER,
  STREAM_REPLY_EMPTY_RULE,
  type StrategyTemplate,
} from "./strategy-templates";

export type DispatchDurations = {
  queueMs: number | null;
  startupMs: number | null;
  runMs: number | null;
};

/** 主持回合四段計時（寫進 assistant structured.durations；非 DB 新欄） */
export type HostTurnDurations = {
  assemblePromptMs: number;
  modelCallMs: number;
  parseJsonMs: number;
  writeLedgerMs: number;
};

export function emptyHostTurnDurations(): HostTurnDurations {
  return {
    assemblePromptMs: 0,
    modelCallMs: 0,
    parseJsonMs: 0,
    writeLedgerMs: 0,
  };
}

/** S1：缺值顯示「—」；有值顯示整數 ms */
export function formatDispatchPhaseMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  return `${Math.max(0, Math.round(ms))}ms`;
}

/** S1：排隊／啟動／執行三段文案（供抽屜與測試） */
export function formatDispatchTimeline(durations: DispatchDurations | null | undefined): {
  queue: string;
  startup: string;
  run: string;
  label: string;
} {
  const queue = formatDispatchPhaseMs(durations?.queueMs);
  const startup = formatDispatchPhaseMs(durations?.startupMs);
  const run = formatDispatchPhaseMs(durations?.runMs);
  return {
    queue,
    startup,
    run,
    label: `排隊 ${queue} · 啟動 ${startup} · 執行 ${run}`,
  };
}

export function hostTurnDurationsAllNonNegative(d: HostTurnDurations): boolean {
  return (
    Number.isFinite(d.assemblePromptMs) &&
    d.assemblePromptMs >= 0 &&
    Number.isFinite(d.modelCallMs) &&
    d.modelCallMs >= 0 &&
    Number.isFinite(d.parseJsonMs) &&
    d.parseJsonMs >= 0 &&
    Number.isFinite(d.writeLedgerMs) &&
    d.writeLedgerMs >= 0
  );
}

/** 與 message/route limitsBlock 同文（S3 不變前綴） */
export function strategyLimitsBlock(execLabel = "Cursor"): string {
  const L = STRATEGY_LIMITS;
  return `## 資料量限制（很重要）
- 平台每回合只看得到：主線帳本、dossier（≤${L.dossierMaxChars} 字）、你上一回合之後新上傳的報告正文（同系列 _p1/_p2 自動合併，合計 ≤${L.reportsInjectMaxChars} 字）、最近幾則對話。
- 舊報告只有索引；需要再看時在 JSON 填 "reportFocus": ["srep_…"]（最多 ${L.reportFocusMax} 份），下一回合注入正文。
- ${execLabel} 單則訊息 ≤${L.messageMaxChars} 字；單份報告 ≤${L.reportMaxChars} 字。
- 不要要求貼原始 K 線／完整 fills／decision_trace；只要本機彙總。
- 重要結論寫進 memoryUpdates；summary ≤${L.summaryMaxChars} 字；roomQueries 每回合最多 ${L.roomQueriesPerTurn} 個。`;
}

/**
 * S3：不變 system 前綴＝systemPrompt → limits → 帳本協定（固定順序）。
 * 不得含 session id、時間戳、回合序。
 */
export function buildStableJsonSystemPrefix(
  template: StrategyTemplate,
  execLabel = "Cursor",
): string {
  return `${template.systemPrompt}\n\n${strategyLimitsBlock(execLabel)}\n\n${ledgerProtocolBlock(execLabel)}`;
}

/** JSON-only 完整 system（穩定前綴＋固定尾段） */
export function buildJsonOnlySystem(
  template: StrategyTemplate,
  lean: boolean,
  execLabel = "Cursor",
  leanSop: string,
): string {
  if (lean) {
    return `${template.systemPrompt}\n\n${leanSop}\nJSON 物件可另含欄位：ledgerOps, workPackage, verdict, verdictReason, conclusion, escalationDecision, suggestedAsks。\nsuggestedAsks 寫 3 到 4 句使用者可直接送出的問句，每句點名 summary 裡的項目或缺口，禁止泛用盤點句，每句 40 字內。\n可見回覆只寫「判定」（最多 5 行）和「交付命令」，命令原文同時放入 instructions。寫完後單獨一行輸出 ${STRATEGY_STATE_DELIMITER}，再輸出 JSON。\n${STREAM_REPLY_EMPTY_RULE}`;
  }
  return `${buildStableJsonSystemPrefix(template, execLabel)}\nJSON 物件可另含欄位：ledgerOps, workPackage, verdict, verdictReason, conclusion, escalationDecision, reportFocus, suggestedAsks。\nsuggestedAsks 寫 3 到 4 句使用者可直接送出的問句，每句點名 summary 裡的項目或缺口，禁止泛用盤點句，每句 40 字內。\n可見回覆只寫「判定」（最多 5 行）和「交付命令」，命令原文同時放入 instructions。寫完後單獨一行輸出 ${STRATEGY_STATE_DELIMITER}，再輸出 JSON。\n${STREAM_REPLY_EMPTY_RULE}`;
}

export function buildStreamLeadSystem(
  template: StrategyTemplate,
  lean: boolean,
  execLabel = "Cursor",
  leanSop: string,
): string {
  const mid = lean ? leanSop : `${strategyLimitsBlock(execLabel)}\n\n${ledgerProtocolBlock(execLabel)}`;
  return `${template.streamLeadPreface}

${mid}

分隔標記必須單獨一行：${STRATEGY_STATE_DELIMITER}
分隔線後 JSON 採「極簡差異輸出」——只填本回合真的有變動的欄位（可選欄位：phase, instructions, ledgerOps, workPackage, verdict, verdictReason, conclusion, escalationDecision, reportRequests, memoryUpdates, canStartRun, openQuestions, summary, suggestedAsks, roomQueries${lean ? "" : ", reportFocus"}），未變動或空陣列一律省略。
要 ${execLabel} 做事時，分隔線前只寫「判定」（最多 5 行）和「交付命令」，命令原文放入 instructions。
${STREAM_REPLY_EMPTY_RULE}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 前綴不得含 session id 或常見時間戳樣式 */
export function stablePrefixViolations(prefix: string, sessionId?: string): string[] {
  const hits: string[] = [];
  if (sessionId && sessionId.trim() && prefix.includes(sessionId.trim())) {
    hits.push("sessionId");
  }
  if (/sess_[a-z0-9]{10,}/i.test(prefix)) hits.push("sess_pattern");
  if (/\b20\d{2}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(prefix)) hits.push("timestamp");
  if (/Date\.now\(|startedAt|回合\s*#?\s*\d{3,}/.test(prefix)) hits.push("turnOrClock");
  return hits;
}
