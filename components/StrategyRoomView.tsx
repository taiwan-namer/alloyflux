"use client";

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  DISPATCH_STATUS_LABEL,
  LEDGER_STATUS_LABEL,
  MEMBER_ROLE_LABEL,
  PAUSE_STATE_LABEL,
  dispatchText,
  speakerBadge,
  strategyStatusLabel,
  type LocalRunnerStatus,
  type PauseAction,
  type RunnerExecutorId,
  type StrategyDispatchItem,
  type StrategyLedger,
  type StrategyLedgerItem,
  type StrategyMemberConfig,
  type StrategyMemberRole,
  type StrategyModelOption,
  type StrategySessionDetail,
  type StrategySessionMessage,
  type StrategyStreamEvent,
  type StrategySyncResponse,
  type StrategyTemplateInfo,
  type StreamingMemberBubble,
  type ViewMode,
} from "@/components/strategy-types";
import SafeLightMarkdown from "@/components/SafeLightMarkdown";
import { createRoomAdaptiveDripDriver } from "@/lib/adaptive-drip";
import { previewUserText, shouldCollapseUserText } from "@/lib/user-message-display";
import {
  asksFromSummary,
  extractDecisionAsksFromReply,
  normalizeSuggestedAsks,
} from "@/lib/strategy-suggested-asks";
import {
  REPORT_FOCUS_MAX,
  applyStickyScroll,
  formatLastSuccessLabel,
  jumpToBottomFromNewContentHint,
  noteContentArrivedWhileReading,
  reconcileNewContentHintWithStick,
  reduceStreamHintPhase,
  streamFailureHintVisible,
  toggleReportFocus,
  updateStickToBottom,
  type StreamHintPhase,
} from "@/lib/strategy-ux-c9";
import {
  createReturnSyncPhase,
  reduceReturnSyncPhase,
} from "@/lib/strategy-open-cache";
import {
  applyServerTemplateId,
  beginTemplateSave,
  displayTemplateId,
  markTemplateSaveOk,
  shouldPatchTemplateSelection,
  shouldRollbackTemplate,
  type SopTemplateGate,
} from "@/lib/sop-template-sync";
import {
  buildModelFamilies,
  familyIdOf,
  familyOptionText,
  familyOptionTitle,
  resolveFamilyModelId,
  stripEffortSuffix,
  uiEffortOf,
  type ModelFamilyOption,
} from "@/lib/strategy-model-family";

export type StrategyRoomViewProps = {
  detail: StrategySessionDetail;
  draft: string;
  onDraftChange: (v: string) => void;
  dispatchSelected: Set<string>;
  onDispatchSelectedChange: (next: Set<string>) => void;
  wsMemoryDraft: string;
  onWsMemoryChange: (v: string) => void;
  wsMemoryDirty: boolean;
  busy: boolean;
  error: string | null;
  onError: (msg: string | null) => void;
  canSplit: boolean;
  viewMode: ViewMode;
  models: StrategyModelOption[];
  templates: StrategyTemplateInfo[];
  default3AiPreset: StrategyMemberConfig[];
  onToggleSplit: () => void;
  onBackToChat: () => void;
  onOpenSidebar: () => void;
  onRefresh: () => void;
  onStreamCommitted: (sessionId: string) => Promise<void>;
  onRefreshWallet: () => void;
  onStreamingChange: (streaming: boolean) => void;
  onDecideDispatch: (action: "dispatch" | "reject", overrideIds?: string[]) => void;
  onToggleAutoDispatch: (next: boolean, opts?: { localOnly?: boolean }) => void;
  onSaveMemory: () => void;
  onPauseAction: (action: PauseAction) => void;
  onMarkDispatchDone: (dispatchId: string) => void;
  onSyncPatch: (data: Extract<StrategySyncResponse, { changed: true }>) => void;
  /** 4A：prepend 更舊歷史 */
  onOlderMessages?: (payload: {
    messages: StrategySessionMessage[];
    hasMore: boolean;
    nextCursor: string | null;
    messageTotal: number;
  }) => void;
  onPatchSessionMeta: (patch: {
    models?: StrategyMemberConfig[];
    templateId?: string;
  }) => Promise<boolean>;
  /** 路線圖 PATCH／清空：立刻套用本機 ledger（不等背景 sync） */
  onApplyLedger?: (payload: {
    ledger: StrategyLedger | null;
    ledgerText?: string;
  }) => void;
  onOpenApiConnect?: () => void;
  wsMemorySaving?: boolean;
};

/** 台北時間，標出這則是幾點回的。跨日加上月／日，避免同一小時對不上。 */
function formatReplyClock(createdAt: number): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return "";
  const parts = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(createdAt));
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  const hour = pick("hour");
  const minute = pick("minute");
  if (!hour || !minute) return "";
  return `${pick("month")}/${pick("day")} ${hour}:${minute}`;
}

function ReplyClock({ at }: { at: number }) {
  const label = formatReplyClock(at);
  if (!label) return null;
  return (
    <time className="strategy-msg-time" dateTime={new Date(at).toISOString()}>
      {label}
    </time>
  );
}

function messageRoleLabel(m: StrategySessionMessage) {
  if (m.role === "assistant") {
    return (
      <>
        <span className="strategy-role-badge">{speakerBadge(m)}</span>
        {m.speakerModel ? <span className="muted"> · {m.speakerModel}</span> : null}
      </>
    );
  }
  if (m.role === "user") {
    if (m.structured?.source === "web") return "你（網頁）";
    if (m.structured?.source === "cursor") return "Cursor";
    return "Cursor／你";
  }
  return "系統";
}

type MessageItemProps = {
  m: StrategySessionMessage;
};

const EXECUTOR_DISPLAY: Record<RunnerExecutorId, string> = {
  direct: "⚡ 主導直改（純手腳）",
  alloyflux: "AlloyFlux 內建",
  cursor: "Cursor",
  antigravity: "Antigravity",
  codex: "Codex",
  claude: "Claude",
};

const EXECUTOR_MODEL_PRESETS: Record<RunnerExecutorId, { value: string; label: string }[]> = {
  direct: [
    { value: "", label: "由主導 AI 直接控制（免第二 AI）" },
  ],
  alloyflux: [
    { value: "", label: "預設（Flash Medium）" },
    { value: "gemini-3.5-flash-lite", label: "⚡ Flash Lite（最省點）" },
    { value: "gemini-3.8-flash-low", label: "⚡ Flash Low（低階省點）" },
    { value: "gemini-3.8-flash-medium", label: "Flash Medium（均衡）" },
    { value: "gemini-3.1-pro", label: "Gemini 3.1 Pro（高階）" },
  ],
  cursor: [
    { value: "", label: "本機預設" },
    { value: "auto", label: "⚡ Auto（自動省點）" },
    { value: "gemini-2.5-flash", label: "⚡ Gemini 2.5 Flash（低階省點）" },
    { value: "gpt-5-mini", label: "⚡ GPT-5 Mini（低階省點）" },
    { value: "claude-4-sonnet", label: "Claude 4 Sonnet（均衡）" },
    { value: "gpt-5", label: "GPT-5（高階）" },
  ],
  antigravity: [
    { value: "", label: "本機預設" },
    { value: "gemini-2.5-flash", label: "⚡ Gemini 2.5 Flash（低階省點）" },
    { value: "claude-sonnet-4-5", label: "Claude Sonnet（均衡）" },
    { value: "gemini-2.5-pro", label: "Gemini 2.5 Pro（高階）" },
  ],
  codex: [
    { value: "", label: "本機預設" },
    { value: "gpt-5-mini", label: "⚡ GPT-5 Mini（低階省點）" },
    { value: "o4-mini", label: "⚡ o4-mini（輕量推理）" },
    { value: "gpt-5-codex", label: "GPT-5 Codex（主力寫碼）" },
    { value: "gpt-5", label: "GPT-5（高階）" },
  ],
  claude: [
    { value: "", label: "本機預設" },
    { value: "haiku", label: "⚡ Claude Haiku（低階省點）" },
    { value: "sonnet", label: "Claude Sonnet（均衡）" },
    { value: "opus", label: "Claude Opus（旗艦高階）" },
  ],
};

function executorDisplayName(id: RunnerExecutorId | string | undefined): string {
  if (!id) return "Cursor";
  return (EXECUTOR_DISPLAY as Record<string, string>)[id] ?? "Cursor";
}

function StrategyCopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  if (!text.trim()) return null;
  return (
    <button
      type="button"
      className="ghost strategy-msg-copy-btn"
      title={done ? "已複製" : "複製全文"}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          /* ignore */
        }
      }}
    >
      {done ? "已複製 ✓" : "複製"}
    </button>
  );
}

const DIRECT_TOOL_LABELS: Record<string, string> = {
  list_dir: "📁 列出目錄",
  glob_files: "🔍 搜尋檔名",
  search_files: "🔎 搜尋程式碼",
  read_file: "📄 讀取檔案",
  edit_file: "✏️ 修改檔案",
  write_file: "📝 寫入檔案",
  delete_file: "🗑️ 刪除檔案",
  run_command: "💻 執行指令",
};

type ParsedDirectToolItem = {
  idx: number;
  tool: string;
  ok: boolean;
  summary: string;
  body: string;
};

function parseDirectToolReport(content: string): {
  header: string;
  footer: string;
  items: ParsedDirectToolItem[];
} | null {
  const raw = content.trim();
  if (!raw.startsWith("【direct 本機自動執行回報") || !raw.includes("### 工具 ")) return null;
  const lines = raw.split(/\r?\n/);
  const header = lines[0] ?? "";
  let footer = "";
  const restLines = lines.slice(1);
  for (let i = restLines.length - 1; i >= 0; i--) {
    const ln = restLines[i]?.trim() ?? "";
    if (!ln) continue;
    if (ln.startsWith("（主導直改純手腳執行完畢")) {
      footer = ln;
      restLines.splice(i, 1);
    }
    break;
  }
  const restText = restLines.join("\n");
  const blocks = restText.split(/(?=^### 工具 \d+: )/m).map((b) => b.trim()).filter(Boolean);
  const items: ParsedDirectToolItem[] = [];
  for (const block of blocks) {
    const m = /^### 工具 (\d+): ([a-zA-Z0-9_]+) \((OK|ERROR)\)\s*\r?\n?([\s\S]*)$/i.exec(block);
    if (!m) continue;
    const body = (m[4] ?? "").trim();
    const firstLine = body.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
    items.push({
      idx: Number(m[1]) || items.length + 1,
      tool: m[2] ?? "tool",
      ok: (m[3] ?? "").toUpperCase() === "OK",
      summary: firstLine.slice(0, 96),
      body,
    });
  }
  if (!items.length) return null;
  return { header, footer, items };
}

function DirectToolDiffBody({ tool, body }: { tool: string; body: string }) {
  const lines = body.split(/\r?\n/);
  const hasDiff =
    tool === "edit_file" ||
    (lines.some((l) => l.startsWith("- ")) && lines.some((l) => l.startsWith("+ ")));
  if (!hasDiff) {
    return (
      <pre
        style={{
          margin: 0,
          padding: "8px 10px",
          fontSize: 12,
          lineHeight: 1.5,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          maxHeight: 280,
          overflow: "auto",
          fontFamily: 'Consolas, "Cascadia Code", monospace',
        }}
      >
        {body || "（無輸出）"}
      </pre>
    );
  }
  return (
    <div
      style={{
        padding: "6px 0",
        fontSize: 12,
        lineHeight: 1.55,
        maxHeight: 300,
        overflow: "auto",
        fontFamily: 'Consolas, "Cascadia Code", monospace',
      }}
    >
      {lines.map((line, i) => {
        const isDel = line.startsWith("- ");
        const isAdd = line.startsWith("+ ");
        return (
          <div
            key={i}
            style={{
              padding: "0 10px",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              background: isDel
                ? "rgba(248, 113, 113, 0.16)"
                : isAdd
                  ? "rgba(50, 196, 141, 0.16)"
                  : "transparent",
              color: isDel ? "#fca5a5" : isAdd ? "#6ee7b7" : "inherit",
            }}
          >
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

function DirectToolCard({ item }: { item: ParsedDirectToolItem }) {
  const defaultOpen = !item.ok || item.tool === "edit_file" || item.tool === "write_file";
  const [open, setOpen] = useState(defaultOpen);
  const label = DIRECT_TOOL_LABELS[item.tool] ?? `🔧 ${item.tool}`;
  return (
    <div
      style={{
        border: "1px solid rgba(148, 163, 184, 0.22)",
        borderRadius: 8,
        background: "rgba(15, 23, 42, 0.45)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "7px 10px",
          background: "rgba(255, 255, 255, 0.03)",
          border: "none",
          color: "inherit",
          cursor: "pointer",
          textAlign: "left",
          fontSize: 12.5,
        }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
          <span style={{ fontWeight: 600, whiteSpace: "nowrap" }}>{label}</span>
          {item.summary ? (
            <span
              className="muted"
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontSize: 12,
              }}
            >
              {item.summary}
            </span>
          ) : null}
        </span>
        <span style={{ display: "flex", alignItems: "center", gap: 6, whiteSpace: "nowrap", fontSize: 11.5 }}>
          <span style={{ color: item.ok ? "#32c48d" : "#f87171", fontWeight: 700 }}>
            {item.ok ? "✓ 成功" : "✕ 錯誤"}
          </span>
          <span className="muted">{open ? "▲" : "▼"}</span>
        </span>
      </button>
      {open ? (
        <div style={{ borderTop: "1px solid rgba(148, 163, 184, 0.16)" }}>
          <DirectToolDiffBody tool={item.tool} body={item.body} />
        </div>
      ) : null}
    </div>
  );
}

function StrategyUserBody({ content }: { content: string }) {
  const directReport = useMemo(() => parseDirectToolReport(content), [content]);
  const collapse = shouldCollapseUserText(content);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    setExpanded(false);
  }, [content]);

  if (directReport) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12 }}>
          <span className="muted">{directReport.header}</span>
          {directReport.footer ? (
            <span style={{ color: "#32c48d", fontSize: 11.5 }}>{directReport.footer.replace(/^[（(]|[）)]$/g, "")}</span>
          ) : null}
        </div>
        {directReport.items.map((it) => (
          <DirectToolCard key={`${it.idx}-${it.tool}`} item={it} />
        ))}
      </div>
    );
  }

  if (!collapse) {
    return <pre className="strategy-msg-body">{content}</pre>;
  }
  return (
    <div className="strategy-msg-collapse">
      <pre className="strategy-msg-body">{expanded ? content : previewUserText(content)}</pre>
      <button
        type="button"
        className="ghost strategy-msg-collapse-btn"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        {expanded ? "收合" : `展開全文（${content.length.toLocaleString("zh-TW")} 字）`}
      </button>
    </div>
  );
}

const MessageItem = memo(
  function MessageItem({ m }: MessageItemProps) {
    return (
      <div className={`strategy-msg strategy-msg-${m.role}${m.structured?.source === "cursor" ? " is-cursor" : ""}`}>
        <div className="strategy-msg-role">
          {messageRoleLabel(m)}
          <ReplyClock at={m.createdAt} />
          <StrategyCopyButton text={m.content} />
        </div>
        {m.role === "assistant" && m.completionStatus === "partial" ? (
          <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
            還在寫，先顯示已經保存的部分
          </div>
        ) : null}
        {m.role === "assistant" ? (
          m.completionStatus === "aborted" && !m.content.trim() ? null : (
            <div className="strategy-msg-body strategy-md-body">
              <SafeLightMarkdown content={m.content} />
            </div>
          )
        ) : (
          <StrategyUserBody content={m.content} />
        )}
      </div>
    );
  },
  (a, b) =>
    a.m.id === b.m.id &&
    a.m.content === b.m.content &&
    a.m.role === b.m.role &&
    a.m.speakerLabel === b.m.speakerLabel &&
    a.m.speakerModel === b.m.speakerModel &&
    a.m.speakerRole === b.m.speakerRole &&
    a.m.structured?.source === b.m.structured?.source &&
    a.m.completionStatus === b.m.completionStatus &&
    a.m.createdAt === b.m.createdAt,
);

function isDirectRunnerReportMsg(m: StrategySessionMessage): boolean {
  return m.role === "user" && m.content.trim().startsWith("【direct 本機自動執行回報");
}

function isDirectIntermediateAssistantMsg(
  m: StrategySessionMessage,
  next: StrategySessionMessage | undefined,
): boolean {
  if (m.role !== "assistant" || !next || !isDirectRunnerReportMsg(next)) return false;
  const ins = (m.structured as Record<string, unknown> | null | undefined)?.instructions;
  return Array.isArray(ins) && ins.length > 0;
}

function DirectRunTraceGroup({ items }: { items: StrategySessionMessage[] }) {
  const [open, setOpen] = useState(false);
  const reportCount = items.filter(isDirectRunnerReportMsg).length;
  const toolCount = items.reduce((sum, m) => {
    if (!isDirectRunnerReportMsg(m)) return sum;
    const parsed = parseDirectToolReport(m.content);
    return sum + (parsed ? parsed.items.length : 1);
  }, 0);
  const editCount = items.reduce((sum, m) => {
    if (!isDirectRunnerReportMsg(m)) return sum;
    const parsed = parseDirectToolReport(m.content);
    if (!parsed) return sum;
    return sum + parsed.items.filter((t) => t.tool === "edit_file" || t.tool === "write_file" || t.tool === "delete_file").length;
  }, 0);

  return (
    <div
      style={{
        margin: "4px 0 8px",
        border: "1px solid rgba(148, 163, 184, 0.22)",
        borderRadius: 10,
        background: "rgba(15, 23, 42, 0.35)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: "8px 12px",
          background: "transparent",
          border: "none",
          color: "inherit",
          cursor: "pointer",
          fontSize: 12.5,
          textAlign: "left",
        }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span>🔧</span>
          <span>
            主導已在本機自動排查與執行（<strong>{reportCount}</strong> 輪 ·{" "}
            <strong>{toolCount}</strong> 個工具
            {editCount > 0 ? ` · 含 ${editCount} 次改檔` : ""}）
          </span>
        </span>
        <span className="muted" style={{ fontSize: 12, whiteSpace: "nowrap" }}>
          {open ? "收合過程 ▲" : "展開過程與 Diff ▼"}
        </span>
      </button>
      {open ? (
        <div
          style={{
            padding: "8px 10px",
            borderTop: "1px solid rgba(148, 163, 184, 0.16)",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          {items.map((m) => (
            <MessageItem key={m.id} m={m} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 歷史訊息：串流更新（streamBubbles／pendingUser）不會重繪此區 */
const HistoryMessages = memo(function HistoryMessages(props: {
  messages: StrategySessionMessage[];
}) {
  const { messages } = props;
  const blocks = useMemo(() => {
    const out: ({ kind: "single"; m: StrategySessionMessage } | { kind: "trace"; key: string; items: StrategySessionMessage[] })[] = [];
    let i = 0;
    while (i < messages.length) {
      const cur = messages[i]!;
      const next = messages[i + 1];
      if (isDirectRunnerReportMsg(cur) || isDirectIntermediateAssistantMsg(cur, next)) {
        const group: StrategySessionMessage[] = [];
        while (i < messages.length) {
          const item = messages[i]!;
          const peek = messages[i + 1];
          if (isDirectRunnerReportMsg(item) || isDirectIntermediateAssistantMsg(item, peek)) {
            group.push(item);
            i += 1;
          } else {
            break;
          }
        }
        out.push({ kind: "trace", key: `trace_${group[0]!.id}`, items: group });
      } else {
        out.push({ kind: "single", m: cur });
        i += 1;
      }
    }
    return out;
  }, [messages]);

  return (
    <>
      {blocks.map((b) =>
        b.kind === "trace" ? (
          <DirectRunTraceGroup key={b.key} items={b.items} />
        ) : (
          <MessageItem key={b.m.id} m={b.m} />
        ),
      )}
    </>
  );
});

function modelOptionTitle(opt: StrategyModelOption): string {
  const parts = [opt.label];
  if (opt.categoryLabel) parts.push(opt.categoryLabel);
  if (!opt.available) parts.push(opt.note?.trim() || "暫不可用");
  else if (opt.note?.trim()) parts.push(opt.note.trim());
  return parts.join("｜");
}

/** 往上滑一次補一屏，不要 5 則一趟來回。下一頁在背景先抓好。 */
const STRATEGY_OLDER_PAGE = 30;

type OlderPage = {
  messages: StrategySessionMessage[];
  hasMore: boolean;
  nextCursor: string | null;
  messageTotal: number;
};

function olderRequestKey(sessionId: string, cursor: string) {
  return `${sessionId}\n${cursor}`;
}

/** 連線先斷時，看伺服器是不是還有進行中的主持人回覆。有的話不要喊斷線。 */
async function hostReplyVisible(sessionId: string): Promise<boolean> {
  await new Promise((r) => setTimeout(r, 700));
  try {
    const res = await fetch(`/api/strategy/sessions/${encodeURIComponent(sessionId)}/tail`, {
      cache: "no-store",
    });
    if (!res.ok) return false;
    const data = (await res.json()) as {
      tail?: { completionStatus?: string | null; content?: string } | null;
    };
    const tail = data.tail;
    if (!tail) return false;
    if (tail.completionStatus === "partial") return true;
    return Boolean(tail.content?.trim());
  } catch {
    return false;
  }
}

async function requestOlderPage(sessionId: string, cursor: string): Promise<OlderPage | null> {
  const res = await fetch(
    `/api/strategy/sessions/${encodeURIComponent(sessionId)}?limit=${STRATEGY_OLDER_PAGE}&lite=1&part=thread&before=${encodeURIComponent(cursor)}`,
    { cache: "no-store" },
  );
  if (!res.ok) return null;
  const data = (await res.json()) as {
    messages?: StrategySessionMessage[];
    hasMore?: boolean;
    nextCursor?: string | null;
    messageTotal?: number;
  };
  if (!Array.isArray(data.messages) || !data.messages.length) return null;
  return {
    messages: data.messages,
    hasMore: Boolean(data.hasMore),
    nextCursor: data.nextCursor ?? null,
    messageTotal: typeof data.messageTotal === "number" ? data.messageTotal : 0,
  };
}

export default function StrategyRoomView(props: StrategyRoomViewProps) {
  const {
    detail,
    draft,
    onDraftChange,
    dispatchSelected,
    onDispatchSelectedChange,
    wsMemoryDraft,
    onWsMemoryChange,
    busy,
    error,
    onError,
    canSplit,
    viewMode,
    models,
    templates,
    default3AiPreset,
    onToggleSplit,
    onBackToChat,
    onOpenSidebar,
    onRefresh,
    onStreamCommitted,
    onRefreshWallet,
    onStreamingChange,
    onDecideDispatch,
    onToggleAutoDispatch,
    onSaveMemory,
    onPauseAction,
    onMarkDispatchDone,
    onSyncPatch,
    onOlderMessages,
    onPatchSessionMeta,
    onApplyLedger,
    onOpenApiConnect,
    wsMemorySaving,
  } = props;

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [roadmapOpenSeq, setRoadmapOpenSeq] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mobileToolbarOpen, setMobileToolbarOpen] = useState(false);
  const [runnerStatus, setRunnerStatus] = useState<LocalRunnerStatus | null>(null);
  const [runnerDir, setRunnerDir] = useState(detail.session.runnerTargetDir ?? "");
  const [runnerExecutor, setRunnerExecutor] = useState<RunnerExecutorId>(
    detail.session.runnerExecutor ?? "cursor",
  );
  const [runnerModel, setRunnerModel] = useState(detail.session.runnerModel ?? "");
  const [autopilot, setAutopilot] = useState(Boolean(detail.session.autopilot));
  const [workElapsedSec, setWorkElapsedSec] = useState(0);
  const [lastWorkedSec, setLastWorkedSec] = useState(0);
  const [stepsCollapsed, setStepsCollapsed] = useState(false);
  useEffect(() => {
    if (typeof window !== "undefined" && window.innerWidth <= 768) {
      setStepsCollapsed(true);
    }
  }, []);
  const workStartedAtRef = useRef<number | null>(null);
  const [runnerSaving, setRunnerSaving] = useState(false);
  useEffect(() => {
    setRunnerDir(detail.session.runnerTargetDir ?? "");
    setRunnerExecutor(detail.session.runnerExecutor ?? "cursor");
    setRunnerModel(detail.session.runnerModel ?? "");
    setAutopilot(Boolean(detail.session.autopilot));
  }, [
    detail.session.id,
    detail.session.runnerTargetDir,
    detail.session.runnerExecutor,
    detail.session.runnerModel,
    detail.session.autopilot,
  ]);
  const executorLabel = executorDisplayName(runnerExecutor);

  async function mutateLedger(nextLedger: StrategyLedger, doneMsg: string) {
    const prevLedger = detail.ledger ?? null;
    const prevText = detail.ledgerText ?? "";
    // 先畫清空／刪除結果，PATCH 放背景；失敗再回滾
    onApplyLedger?.({ ledger: nextLedger, ledgerText: "" });
    setToast({ key: Date.now(), text: doneMsg });
    setRunnerSaving(true);
    try {
      const res = await fetch(`/api/strategy/sessions/${encodeURIComponent(detail.session.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ledger: nextLedger }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        ledger?: StrategyLedger | null;
        ledgerText?: string;
      };
      if (!res.ok) {
        onApplyLedger?.({ ledger: prevLedger, ledgerText: prevText });
        setToast({ key: Date.now(), text: data.error || "更新路線圖失敗" });
        return;
      }
      if (data.ledger !== undefined) {
        onApplyLedger?.({ ledger: data.ledger, ledgerText: data.ledgerText ?? "" });
      }
      void onStreamCommittedRef.current(detail.session.id);
      void syncPullRef.current(true);
    } catch {
      onApplyLedger?.({ ledger: prevLedger, ledgerText: prevText });
      setToast({ key: Date.now(), text: "網路異常，更新路線圖失敗" });
    } finally {
      setRunnerSaving(false);
    }
  }

  async function clearRoadmapAll() {
    const cur = detail.ledger;
    if (!cur || !cur.items?.length) return;
    if (!confirm(`確定清空全部 ${cur.items.length} 個路線圖項目？（不會刪除程式、對話與報告）`)) return;
    await mutateLedger(
      {
        ...cur,
        items: [],
        currentItemId: null,
        currentPackage: null,
      },
      `已清空全部 ${cur.items.length} 個路線圖項目`,
    );
  }

  async function deleteRoadmapItem(itemId: string, title: string) {
    const cur = detail.ledger;
    if (!cur) return;
    const nextItems = (cur.items ?? [])
      .filter((i) => i.id !== itemId)
      .map((i) => (i.parentId === itemId ? { ...i, parentId: undefined } : i));
    await mutateLedger(
      {
        ...cur,
        items: nextItems,
        currentItemId: cur.currentItemId === itemId ? null : cur.currentItemId,
        currentPackage: cur.currentPackage?.itemId === itemId ? null : cur.currentPackage,
      },
      `已刪除路線圖項目 ${itemId}（${title}）`,
    );
  }

  async function toggleAutopilot(next: boolean) {
    const prev = autopilot;
    const prevAutoDispatch = detail.session.autoDispatch;
    // 樂觀更新：點擊瞬間立刻切換＋提示，背景單次 PATCH 同時寫入 autopilot 與 autoDispatch
    setAutopilot(next);
    if (next && prevAutoDispatch === false) {
      onToggleAutoDispatch(true, { localOnly: true });
    }
    setToast({
      key: Date.now(),
      text: next
        ? `🚀 已開啟 Autopilot：本機回報後主導將自動驗收並推進下一項（上限 ${detail.session.autopilotMaxStreak ?? 300} 輪）`
        : "已關閉 Autopilot 自動連續推進",
    });
    try {
      const res = await fetch(`/api/strategy/sessions/${encodeURIComponent(detail.session.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autopilot: next }),
      });
      if (!res.ok) {
        setAutopilot(prev);
        if (next && prevAutoDispatch === false) {
          onToggleAutoDispatch(false, { localOnly: true });
        }
        setToast({ key: Date.now(), text: "切換 Autopilot 失敗，請重試" });
      }
    } catch {
      setAutopilot(prev);
      if (next && prevAutoDispatch === false) {
        onToggleAutoDispatch(false, { localOnly: true });
      }
      setToast({ key: Date.now(), text: "切換 Autopilot 失敗，請檢查網路" });
    }
  }
  /** generating：串流接收中；committing 保留相容（#9 後收尾改背景，不再擋輸入／送出） */
  const [generating, setGenerating] = useState(false);
  /** C9／U1：下一回合要注入正文的報告 id（最多 REPORT_FOCUS_MAX；採拒絕第 4 份） */
  const [reportFocusIds, setReportFocusIds] = useState<string[]>([]);
  const [committing, setCommitting] = useState(false);
  const [applyingTail, setApplyingTail] = useState(false);
  const streaming = generating;
  const [pendingUser, setPendingUser] = useState<string | null>(null);
  const [streamBubbles, setStreamBubbles] = useState<StreamingMemberBubble[]>([]);
  /** 上一輪串流氣泡尚未進歷史時又開新回合：暫留顯示，避免主持人回覆被清掉 */
  const [parkedBubbles, setParkedBubbles] = useState<StreamingMemberBubble[]>([]);
  const [notices, setNotices] = useState<string[]>([]);
  /** 查資料或排隊時的說明，不是錯誤 */
  const [holdHint, setHoldHint] = useState<string | null>(null);
  const [degradedHint, setDegradedHint] = useState(false);
  const [memberDraft, setMemberDraft] = useState<StrategyMemberConfig[]>([]);
  const [templateDraft, setTemplateDraft] = useState("");
  const [metaSaving, setMetaSaving] = useState(false);
  const templateGateRef = useRef<SopTemplateGate | null>(null);
  const [toast, setToast] = useState<{ key: number; text: string } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const reconcileRunRef = useRef<number | null>(null);

  const roomScrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  /** UX8：上捲時有新內容提示（無未讀數） */
  const [newContentHint, setNewContentHint] = useState(false);
  /** UX8：串流生命週期（正常結束≠斷線） */
  const [streamPhase, setStreamPhase] = useState<StreamHintPhase>("idle");
  /** UX8：房間隔離 lastSuccessAt */
  const [lastSuccessAt, setLastSuccessAt] = useState<number | null>(null);
  const syncClockRef = useRef(createReturnSyncPhase(null));
  /** 補上更早訊息後維持原本視線，避免捲動被拉回頂端 */
  const olderScrollAdjustRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);
  const loadingOlderRef = useRef(false);
  /** 一次上滑只補一頁；離開頂端後才允許再補，避免連載整段歷史 */
  const olderArmedRef = useRef(true);
  /** 下一頁更早訊息：游標沒變就共用同一個請求，點下去不用再等一趟 */
  const olderPrefetchRef = useRef<{
    key: string;
    promise: Promise<OlderPage | null>;
    ready: boolean;
  } | null>(null);
  const syncAbortRef = useRef<AbortController | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const streamReaderRef = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null);
  const streamRunIdRef = useRef(0);
  const streamContentRef = useRef("");
  const streamCommittingRef = useRef(false);
  /** done 後保留串流氣泡直到歷史訊息進畫面，避免閃空白 */
  const handoffPendingRef = useRef(false);
  const abortReasonRef = useRef<"user" | "switch" | null>(null);
  const streamErrorRef = useRef<string | null>(null);
  /** 已接收串流緩衝（權威內容；動畫不得改寫） */
  const bubblesRef = useRef<StreamingMemberBubble[]>([]);
  /** UX5：會議室有界拆吐（roomAdaptiveTakeCount）；聊天仍用吃光 backlog 行為 */
  const dripDriverRef = useRef(createRoomAdaptiveDripDriver());
  const [hostTail, setHostTail] = useState<{
    id: string;
    content: string;
    speakerModel: string | null;
    speakerRole: string | null;
    speakerLabel: string | null;
    completionStatus: string | null;
    createdAt?: number;
  } | null>(null);
  const seenMessageIdsRef = useRef<Set<string>>(new Set());
  const seenSessionIdRef = useRef<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  /** UX5：背景 reconcile 延遲拉 sync 的計時器，卸載／切房必須清掉 */
  const reconcileTimersRef = useRef<number[]>([]);
  const toastSeqRef = useRef(0);
  const onStreamingChangeRef = useRef(onStreamingChange);
  const lastUpdatedAtRef = useRef(detail.session.updatedAt || 0);
  const lastMessageCountRef = useRef(detail.messages.length || 0);
  const sessionIdRef = useRef(detail.session.id);
  const streamingRef = useRef(false);
  const onSyncPatchRef = useRef(onSyncPatch);
  /** 本機最新一則的游標（createdAt:id），sync 用來補齊之後的訊息 */
  const newestCursorRef = useRef("");
  const onStreamCommittedRef = useRef(onStreamCommitted);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const pauseState = detail.session.pauseState ?? "none";
  const paused = pauseState !== "none";
  const pending = detail.dispatch.filter((d) => d.status === "pending");
  const dispatchedItems = detail.dispatch.filter((d) => d.status === "dispatched");
  const dispatchedCount = dispatchedItems.length;
  const latestChecklistSteps = useMemo(() => {
    for (let i = detail.messages.length - 1; i >= 0; i--) {
      const m = detail.messages[i];
      if (m?.role !== "assistant") continue;
      const rawSteps = (m.structured as Record<string, unknown> | null | undefined)?.steps;
      if (Array.isArray(rawSteps) && rawSteps.length > 0) {
        return rawSteps
          .filter((s): s is { title: string; status: string } => Boolean(s && typeof s === "object" && typeof (s as { title?: unknown }).title === "string"))
          .map((s) => ({
            title: String(s.title),
            status:
              s.status === "done" || s.status === "in_progress" || s.status === "failed"
                ? s.status
                : "pending",
          }));
      }
      break;
    }
    return [] as { title: string; status: "pending" | "in_progress" | "done" | "failed" }[];
  }, [detail.messages]);

  const lastMsg = detail.messages.length > 0 ? detail.messages[detail.messages.length - 1] : null;
  const lastMsgStructured = (lastMsg?.structured as Record<string, unknown> | null | undefined) ?? null;
  const lastMsgIsNote = lastMsgStructured?.kind === "note" || Boolean(lastMsgStructured?.gated);
  const awaitingLeadAfterReport = Boolean(
    !streaming &&
      dispatchedCount === 0 &&
      lastMsg &&
      lastMsg.role === "user" &&
      !lastMsgIsNote &&
      (lastMsgStructured?.source === "cursor" ||
        lastMsg.content.startsWith("【direct 本機自動執行回報")) &&
      Date.now() - (lastMsg.createdAt || 0) < 90_000,
  );
  const lastAssistantHasInstructions = Boolean(
    lastMsg &&
      lastMsg.role === "assistant" &&
      Array.isArray(lastMsgStructured?.instructions) &&
      (lastMsgStructured.instructions as unknown[]).length > 0,
  );
  const awaitingRunnerPickup = Boolean(
    !streaming &&
      dispatchedCount === 0 &&
      lastAssistantHasInstructions &&
      lastMsg &&
      Date.now() - (lastMsg.createdAt || 0) < 25_000,
  );

  const isActivelyWorking =
    streaming || dispatchedCount > 0 || awaitingLeadAfterReport || awaitingRunnerPickup;
  const isActivelyWorkingRef = useRef(isActivelyWorking);
  isActivelyWorkingRef.current = isActivelyWorking;
  useEffect(() => {
    if (isActivelyWorking) {
      if (workStartedAtRef.current === null) {
        workStartedAtRef.current = Date.now();
        setWorkElapsedSec(0);
      }
      const tick = () => {
        if (workStartedAtRef.current !== null) {
          setWorkElapsedSec(Math.max(0, Math.floor((Date.now() - workStartedAtRef.current) / 1000)));
        }
      };
      tick();
      const iv = window.setInterval(tick, 1000);
      return () => window.clearInterval(iv);
    }
    if (workStartedAtRef.current !== null) {
      const total = Math.max(1, Math.round((Date.now() - workStartedAtRef.current) / 1000));
      setLastWorkedSec(total);
      workStartedAtRef.current = null;
      setWorkElapsedSec(0);
    }
  }, [isActivelyWorking]);
  useEffect(() => {
    workStartedAtRef.current = null;
    setWorkElapsedSec(0);
    setLastWorkedSec(0);
  }, [detail.session.id]);
  const autopilotStreak = detail.session.autopilotStreak ?? 0;
  const autopilotMaxStreak = detail.session.autopilotMaxStreak ?? 300;
  const autopilotHitCap = autopilot && autopilotStreak >= autopilotMaxStreak;
  const sessionId = detail.session.id;

  const fallbackTemplateId =
    templates.find((t) => t.id === "automax")?.id || templates[0]?.id || "automax";
  const serverTemplateRaw = detail.session.templateId ?? null;
  const activeTemplateId = displayTemplateId(templateDraft, serverTemplateRaw, fallbackTemplateId);
  const activeTemplate = templates.find((t) => t.id === activeTemplateId) ?? templates[0];
  const latestLeadText = useMemo(() => {
    for (let i = streamBubbles.length - 1; i >= 0; i -= 1) {
      const b = streamBubbles[i];
      if (b?.role === "lead" && b.content?.trim()) return b.content;
    }
    for (let i = detail.messages.length - 1; i >= 0; i -= 1) {
      const m = detail.messages[i];
      if (!m) continue;
      if (m.speakerRole === "lead" || (m.role === "assistant" && !m.speakerRole)) {
        return m.content || "";
      }
    }
    return "";
  }, [streamBubbles, detail.messages]);
  const hostAsks = useMemo(() => {
    // 判定正文的 A／B／C 優先於可能過期的 meta.suggestedAsks
    const fromReply = extractDecisionAsksFromReply(latestLeadText);
    if (fromReply.length) return fromReply;
    return normalizeSuggestedAsks(detail.session.suggestedAsks);
  }, [latestLeadText, detail.session.suggestedAsks]);
  const hostAsksFingerprint = useMemo(() => hostAsks.join("\n"), [hostAsks]);
  const fallbackChips = useMemo(() => {
    if (hostAsks.length) return [];
    const fromSummary = asksFromSummary(detail.session.summary || "");
    if (fromSummary.length) return fromSummary;
    return activeTemplate?.quickPrompts ?? [];
  }, [hostAsks.length, detail.session.summary, activeTemplate?.quickPrompts]);
  const [decisionOpen, setDecisionOpen] = useState(false);
  const [decisionOtherMode, setDecisionOtherMode] = useState(false);
  const [decisionOtherText, setDecisionOtherText] = useState("");
  const dismissedAsksFpRef = useRef("");

  streamingRef.current = streaming;
  const generatingRef = useRef(false);
  generatingRef.current = generating;
  /** 主持人還在回時先排著，這則結束再送。跟 Cursor 一樣，不拒掉。 */
  const outboundRef = useRef<string[]>([]);
  const [outbound, setOutbound] = useState<string[]>([]);
  onSyncPatchRef.current = onSyncPatch;
  const newestMsg = detail.messages[detail.messages.length - 1];
  newestCursorRef.current = newestMsg ? `${newestMsg.createdAt}:${newestMsg.id}` : "";
  onStreamingChangeRef.current = onStreamingChange;
  onStreamCommittedRef.current = onStreamCommitted;

  const publishDrip = useCallback((snap: ReturnType<typeof dripDriverRef.current.snapshot>) => {
    const mapped: StreamingMemberBubble[] = snap.map((b) => ({
      key: b.key,
      role: b.role,
      modelId: b.modelId,
      label: b.label,
      content: b.displayed,
      done: b.done,
    }));
    // 不用 flushSync：每幀強制同步 render＋Markdown 會卡住主執行緒（體感當機）
    setStreamBubbles(mapped);
    // UX5：產品貼底接點（上捲中 callCount=0）
    const stick = stickToBottomRef.current;
    applyStickyScroll(roomScrollRef.current, stick);
    // UX8：上捲閱讀中內容增長 → 提示（不改 scrollTop）
    if (!stick) {
      setNewContentHint((prev) => noteContentArrivedWhileReading(false, prev));
    }
  }, []);

  const syncDripFromReceived = useCallback(() => {
    const driver = dripDriverRef.current;
    for (const b of bubblesRef.current) {
      driver.upsert({
        key: b.key,
        role: b.role,
        modelId: b.modelId,
        label: b.label,
        received: b.content,
        done: b.done,
      });
    }
    driver.schedule(publishDrip);
  }, [publishDrip]);

  const flushDripNow = useCallback(() => {
    const driver = dripDriverRef.current;
    for (const b of bubblesRef.current) {
      driver.upsert({
        key: b.key,
        role: b.role,
        modelId: b.modelId,
        label: b.label,
        received: b.content,
        done: b.done,
      });
    }
    publishDrip(driver.flushDisplay());
  }, [publishDrip]);

  /** 可見文字結束：立刻解鎖 composer；歷史 sync 仍等 done */
  const unlockComposerAfterVisible = useCallback(() => {
    flushDripNow();
    bubblesRef.current = bubblesRef.current.map((b) => ({ ...b, done: true }));
    setStreamBubbles((prev) => prev.map((b) => ({ ...b, done: true })));
    handoffPendingRef.current = true;
    streamCommittingRef.current = false;
    setCommitting(false);
    setGenerating(false);
    // 本回合已消耗 reportFocus；清空釘選（伺服器亦會由主持 JSON 覆寫）
    setReportFocusIds([]);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [flushDripNow]);
  const unlockComposerAfterVisibleRef = useRef(unlockComposerAfterVisible);
  unlockComposerAfterVisibleRef.current = unlockComposerAfterVisible;

  const clearReconcileTimers = useCallback(() => {
    for (const id of reconcileTimersRef.current) window.clearTimeout(id);
    reconcileTimersRef.current = [];
  }, []);

  const clearDripAndBubbles = useCallback(() => {
    dripDriverRef.current.stopAndClear();
    bubblesRef.current = [];
  }, []);

  /** 失效目前串流：++runId、停止拆吐、cancel reader、abort controller、清空緩衝 */
  const invalidateStream = useCallback(
    (reason: "user" | "switch") => {
      streamRunIdRef.current += 1;
      abortReasonRef.current = reason;
      clearReconcileTimers();
      clearDripAndBubbles();
      const reader = streamReaderRef.current;
      streamReaderRef.current = null;
      if (reader) {
        try {
          void reader.cancel().catch(() => {});
        } catch {
          /* ignore */
        }
      }
      const ctrl = streamAbortRef.current;
      streamAbortRef.current = null;
      ctrl?.abort();
      streamCommittingRef.current = false;
    },
    [clearDripAndBubbles, clearReconcileTimers],
  );

  const scrollIfSticky = useCallback(() => {
    const stick = stickToBottomRef.current;
    applyStickyScroll(roomScrollRef.current, stick);
    if (!stick) {
      setNewContentHint((prev) => noteContentArrivedWhileReading(false, prev));
    }
  }, []);

  const onJumpToBottomHint = useCallback(() => {
    const r = jumpToBottomFromNewContentHint(roomScrollRef.current);
    stickToBottomRef.current = r.stickToBottom;
    setNewContentHint(r.hintVisible);
  }, []);

  useEffect(() => {
    onStreamingChange(streaming);
  }, [streaming, onStreamingChange]);

  // 卸載：失效串流、drip 排程、reconcile／toast 計時器（不還原草稿）
  useEffect(() => {
    return () => {
      invalidateStream("switch");
      clearReconcileTimers();
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      onStreamingChangeRef.current(false);
    };
  }, [invalidateStream, clearReconcileTimers]);

  useEffect(() => {
    const prev = sessionIdRef.current;
    if (prev !== detail.session.id) {
      invalidateStream("switch");
      handoffPendingRef.current = false;
      setGenerating(false);
      setCommitting(false);
      setPendingUser(null);
      setStreamBubbles([]);
      setParkedBubbles([]);
      setHostTail(null);
      setNotices([]);
      setHoldHint(null);
      setDegradedHint(false);
      setSettingsOpen(false);
      setToast(null);
      templateGateRef.current = null;
      // UX8：切房清空提示／串流相位／成功同步時間（不沿用前房）
      setNewContentHint(false);
      setStreamPhase(reduceStreamHintPhase("idle", { type: "switch" }));
      syncClockRef.current = reduceReturnSyncPhase(syncClockRef.current, {
        type: "switch",
        sessionId: detail.session.id,
      });
      setLastSuccessAt(null);
      onError(null);
    }
    sessionIdRef.current = detail.session.id;
    // 切房重置；同房僅單調遞增，避免 session.updatedAt 覆寫掉較大的 sync watermark
    // count 必須用總則數，不可用視窗長度，否則 sync 會誤判缺口並整頁重載把對話吃掉
    const totalHint =
      typeof detail.messageTotal === "number" && detail.messageTotal > 0
        ? detail.messageTotal
        : detail.messages.length || 0;
    if (prev !== detail.session.id) {
      lastUpdatedAtRef.current = detail.session.updatedAt || 0;
      lastMessageCountRef.current = totalHint;
      olderArmedRef.current = true;
      setReportFocusIds([]);
    } else {
      lastUpdatedAtRef.current = Math.max(
        lastUpdatedAtRef.current,
        detail.session.updatedAt || 0,
      );
      lastMessageCountRef.current = Math.max(lastMessageCountRef.current, totalHint);
    }
  }, [
    detail.session.id,
    detail.session.updatedAt,
    detail.messages.length,
    detail.messageTotal,
    invalidateStream,
  ]);

  // 首次載入／切房：現有訊息全部標記為已看過（不重播）；同房外部新訊息才逐步顯示
  useLayoutEffect(() => {
    const seen = seenMessageIdsRef.current;
    if (seenSessionIdRef.current !== sessionId) {
      seenSessionIdRef.current = sessionId;
      seen.clear();
      handoffPendingRef.current = false;
      for (const m of detail.messages) seen.add(m.id);
      return;
    }
    const fresh = detail.messages.filter((m) => !seen.has(m.id));
    if (!fresh.length) return;
    for (const m of fresh) seen.add(m.id);

    const liveBubbles = bubblesRef.current.length > 0;
    const freshHasAssistant = fresh.some((m) => m.role === "assistant");
    const freshUserTexts = new Set(
      fresh.filter((m) => m.role === "user").map((m) => m.content.trim()),
    );
    // B1：歷史已見主持人且不在串流中 → 結束 handoff 並清 live／parked，避免雙顯
    const handoffActive =
      handoffPendingRef.current || liveBubbles || parkedBubbles.length > 0 || streamingRef.current;
    if (handoffActive && freshHasAssistant && !streamingRef.current) {
      handoffPendingRef.current = false;
      setParkedBubbles([]);
      setStreamBubbles([]);
      clearDripAndBubbles();
      setPendingUser((p) => (p && freshUserTexts.has(p.trim()) ? null : p));
      return;
    }
    // 仍在串流：只清已對上的 pending user，保留本則氣泡
    if (streamingRef.current || handoffPendingRef.current || liveBubbles || parkedBubbles.length) {
      if (freshUserTexts.size) {
        setPendingUser((p) => (p && freshUserTexts.has(p.trim()) ? null : p));
      }
      return;
    }
  }, [sessionId, detail.messages, clearDripAndBubbles, parkedBubbles.length]);

  const modelsKey = JSON.stringify(detail.session.models ?? null);

  useEffect(() => {
    const families = buildModelFamilies(models);
    const normalizeMemberModelId = (modelId: string) => {
      const raw = modelId.trim();
      if (!raw) return raw;
      if (models.some((m) => m.id === raw)) return raw;
      // 裸 family id（如 claude-opus-5-5）→ 預設 Low，與聊天介面一致
      const fam =
        families.find((f) => f.familyId === raw) ||
        families.find((f) => f.familyId === stripEffortSuffix(raw));
      return fam ? resolveFamilyModelId(fam, "low") : raw;
    };
    const modelsCfg =
      detail.session.models && detail.session.models.length > 0
        ? detail.session.models.map((m) => ({
            ...m,
            modelId: normalizeMemberModelId(m.modelId),
          }))
        : [
            {
              modelId: normalizeMemberModelId(detail.session.model || "gemini-4-neon-low"),
              role: "lead" as const,
              label: "主導",
            },
          ];
    setMemberDraft(modelsCfg);
    // 以 modelsKey（內容）而非陣列參照為依賴：sync／套用範本重新載入時不會洗掉尚未儲存的成員編輯
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.session.id, modelsKey, detail.session.model, models]);

  useEffect(() => {
    const sid = detail.session.id;
    const serverRaw = detail.session.templateId ?? null;
    const decision = applyServerTemplateId({
      sessionId: sid,
      serverRaw,
      saving: metaSaving,
      gate: templateGateRef.current,
      nowMs: Date.now(),
    });
    if (decision.action === "ignore") return;
    if (decision.clearGate) templateGateRef.current = null;
    setTemplateDraft(decision.nextLocal);
  }, [detail.session.id, detail.session.templateId, metaSaving]);

  // 離散事件貼底（送出、新訊息、notice）；串流文字chunk 僅在 rAF flush 內貼底
  useEffect(() => {
    scrollIfSticky();
  }, [detail.messages.length, pendingUser, parkedBubbles.length, notices, scrollIfSticky]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 72), 220)}px`;
  }, [draft]);

  const syncPullRef = useRef<(force?: boolean) => Promise<void>>(async () => {});
  const syncInFlightRef = useRef(false);
  const syncStartedAtRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const sid = sessionId;

    async function pull(force = false) {
      if (cancelled) return;
      // 串流中預設跳過；force=true 用於結束／abort／commit 後的 reconciliation
      if (!force && document.visibilityState === "hidden") return;
      // 上一輪還沒回來就不要中止；但超過 15 秒視為卡死強制重置，絕不永久鎖死
      if (syncInFlightRef.current) {
        const stuckMs = Date.now() - syncStartedAtRef.current;
        if (!force && stuckMs < 15_000) return;
        syncAbortRef.current?.abort();
        syncInFlightRef.current = false;
      }

      const ac = new AbortController();
      syncAbortRef.current = ac;
      syncInFlightRef.current = true;
      syncStartedAtRef.current = Date.now();
      const syncTimeout = window.setTimeout(() => ac.abort(), 12_000);
      // UX8：request_start 推進世代；成功時刻用完成時 now，不用開始時間
      syncClockRef.current = reduceReturnSyncPhase(syncClockRef.current, { type: "request_start" });
      const responseGeneration = syncClockRef.current.syncGeneration;
      const since = lastUpdatedAtRef.current || 0;
      const count = lastMessageCountRef.current || 0;
      const after = newestCursorRef.current;
      try {
        const res = await fetch(
          `/api/strategy/sessions/${encodeURIComponent(sid)}/sync?since=${encodeURIComponent(String(since))}&count=${encodeURIComponent(String(count))}&limit=5${after ? `&after=${encodeURIComponent(after)}` : ""}`,
          { cache: "no-store", signal: ac.signal },
        );
        if (!res.ok || cancelled || ac.signal.aborted) {
          if (!res.ok && !cancelled && !ac.signal.aborted && sid === sessionIdRef.current) {
            syncClockRef.current = reduceReturnSyncPhase(syncClockRef.current, {
              type: "request_error",
              error: "sync_http_error",
              responseGeneration,
            });
          }
          return;
        }
        const data = (await res.json()) as StrategySyncResponse;
        if (!data || typeof data !== "object") return;
        if (sid !== sessionIdRef.current) return;
        const successNow = Date.now();
        if (!data.changed) {
          if (typeof data.updatedAt === "number") {
            lastUpdatedAtRef.current = Math.max(lastUpdatedAtRef.current, data.updatedAt);
          }
          if (typeof data.messageCount === "number") {
            lastMessageCountRef.current = Math.max(lastMessageCountRef.current, data.messageCount);
          }
          syncClockRef.current = reduceReturnSyncPhase(syncClockRef.current, {
            type: "changed_false",
            updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : undefined,
            now: successNow,
            responseGeneration,
          });
          setLastSuccessAt(syncClockRef.current.lastSuccessAt);
          return;
        }
        lastUpdatedAtRef.current = Math.max(lastUpdatedAtRef.current, data.updatedAt || 0);
        if (typeof data.messageCount === "number") {
          lastMessageCountRef.current = Math.max(lastMessageCountRef.current, data.messageCount);
        } else if (Array.isArray(data.messages)) {
          lastMessageCountRef.current = Math.max(lastMessageCountRef.current, data.messages.length);
        }
        onSyncPatchRef.current(data);
        syncClockRef.current = reduceReturnSyncPhase(syncClockRef.current, {
          type: "sync_patch",
          patch: data,
          now: successNow,
          responseGeneration,
        });
        setLastSuccessAt(syncClockRef.current.lastSuccessAt);
        if (!stickToBottomRef.current) {
          setNewContentHint((prev) => noteContentArrivedWhileReading(false, prev));
        }
      } catch (e) {
        if ((e as Error)?.name === "AbortError") return;
        if (sid === sessionIdRef.current) {
          syncClockRef.current = reduceReturnSyncPhase(syncClockRef.current, {
            type: "request_error",
            error: e instanceof Error ? e.message : "sync_failed",
            responseGeneration,
          });
        }
      } finally {
        window.clearTimeout(syncTimeout);
        if (syncAbortRef.current === ac) syncInFlightRef.current = false;
      }
    }

    syncPullRef.current = pull;
    void pull(true);
    let lastTickPullAt = Date.now();
    const timer = window.setInterval(() => {
      const now = Date.now();
      const gap = isActivelyWorkingRef.current ? 1_500 : 3_500;
      if (now - lastTickPullAt < gap) return;
      lastTickPullAt = now;
      void pull(false);
    }, 500);
    const onVis = () => {
      if (document.visibilityState === "visible") void pull(true);
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
      syncAbortRef.current?.abort();
      syncInFlightRef.current = false;
    };
  }, [sessionId]);

  useEffect(() => {
    let cancelled = false;
    let flying = false;
    let tailAc: AbortController | null = null;
    const sid = sessionId;
    async function pullTail() {
      if (cancelled || flying || document.visibilityState === "hidden") return;
      // 本機正在串流時不需輪詢遠端 tail，避免重複渲染與網路塞車
      if (streamingRef.current) return;
      flying = true;
      const ac = new AbortController();
      tailAc = ac;
      const timeout = window.setTimeout(() => ac.abort(), 6_000);
      try {
        const res = await fetch(`/api/strategy/sessions/${encodeURIComponent(sid)}/tail`, {
          cache: "no-store",
          signal: ac.signal,
        });
        if (!res.ok || cancelled || ac.signal.aborted) return;
        const data = (await res.json()) as { tail?: typeof hostTail };
        if (cancelled || ac.signal.aborted) return;
        const next = data.tail ?? null;
        setHostTail((cur) => {
          if (!next) return cur;
          if (next.completionStatus !== "partial" && cur?.id !== next.id) return cur;
          if (
            cur &&
            cur.id === next.id &&
            cur.content === next.content &&
            cur.completionStatus === next.completionStatus
          ) {
            return cur;
          }
          return next;
        });
      } catch {
        /* 下一輪再問 */
      } finally {
        window.clearTimeout(timeout);
        if (tailAc === ac) tailAc = null;
        flying = false;
      }
    }
    void pullTail();
    let lastTailAt = Date.now();
    const timer = window.setInterval(() => {
      const now = Date.now();
      const gap = isActivelyWorkingRef.current ? 1_200 : 5_000;
      if (now - lastTailAt < gap) return;
      lastTailAt = now;
      void pullTail();
    }, 500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      tailAc?.abort();
    };
  }, [sessionId]);

  const localStreamLive =
    generating ||
    streamBubbles.some((b) => b.content.trim()) ||
    parkedBubbles.some((b) => b.content.trim());
  const remotePartial = localStreamLive ? null : hostTail;

  useEffect(() => {
    if (!hostTail || hostTail.completionStatus === "partial") return;
    const hist = detail.messages.find((m) => m.id === hostTail.id);
    if (hist && hist.content.length >= hostTail.content.length && hist.completionStatus !== "partial") {
      setHostTail(null);
    }
  }, [detail.messages, hostTail]);

  const historyMessages = useMemo(() => {
    const hideAbortedEmpty = (m: StrategySessionMessage) =>
      !(m.role === "assistant" && m.completionStatus === "aborted" && !m.content.trim());
    const live =
      streamBubbles.some((b) => b.content.trim()) || parkedBubbles.some((b) => b.content.trim());
    if (!live && !remotePartial) return detail.messages.filter(hideAbortedEmpty);
    return detail.messages.filter((m) => {
      if (!hideAbortedEmpty(m)) return false;
      if (remotePartial && m.id === remotePartial.id) return false;
      if (live && m.role === "assistant" && m.completionStatus === "partial") return false;
      return true;
    });
  }, [detail.messages, streamBubbles, parkedBubbles, remotePartial]);

  const remoteTyping = remotePartial?.completionStatus === "partial";
  const remoteIndex = remotePartial ? detail.messages.findIndex((m) => m.id === remotePartial.id) : -1;
  const historyBefore = remoteIndex >= 0 ? detail.messages.slice(0, remoteIndex) : historyMessages;
  const historyAfter = remoteIndex >= 0 ? detail.messages.slice(remoteIndex + 1) : [];

  useEffect(() => {
    applyStickyScroll(roomScrollRef.current, stickToBottomRef.current);
  }, [hostTail?.content]);

  function onScroll() {
    const el = roomScrollRef.current;
    if (!el) return;
    // 內容還不夠長時仍算貼底，回覆變長才會跟著往下。只有真的往上捲才停止跟隨。
    stickToBottomRef.current = updateStickToBottom({
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
    });
    setNewContentHint((prev) =>
      reconcileNewContentHintWithStick(stickToBottomRef.current, prev),
    );
    const overflows = el.scrollHeight > el.clientHeight + 8;
    if (el.scrollTop > 120) olderArmedRef.current = true;
    // 短內容 scrollTop 會是 0，不能因此把更早訊息一次補進來
    if (overflows && el.scrollTop < 72 && olderArmedRef.current && !stickToBottomRef.current) {
      olderArmedRef.current = false;
      void loadOlderMessages();
    }
  }

  useLayoutEffect(() => {
    const adj = olderScrollAdjustRef.current;
    const el = roomScrollRef.current;
    if (!adj || !el) return;
    olderScrollAdjustRef.current = null;
    el.scrollTop = adj.prevTop + (el.scrollHeight - adj.prevHeight);
  }, [detail.messages]);

  /** #9：輕量 reconciliation——force sync＋背景刷側欄；不重開整房 */
  async function reconcileOnce(runId: number, sid: string) {
    if (reconcileRunRef.current === runId) return;
    reconcileRunRef.current = runId;
    await syncPullRef.current(true);
    void onStreamCommittedRef.current(sid);
  }

  /** done／中斷後立刻可打字、可再送；背景 sync 不擋 composer */
  function beginBackgroundReconcile(runId: number, sid: string, refreshWallet = false) {
    streamCommittingRef.current = false;
    setCommitting(false);
    void reconcileOnce(runId, sid)
      .catch(() => {})
      .finally(() => {
        if (refreshWallet && sid === sessionIdRef.current) void onRefreshWallet();
        // sync 若未帶進新訊息：旗標與氣泡一起留著，等歷史到再清；不要只清旗標，否則會變成兩個對話窗
        // 第一次 sync 若 races 在落庫前，短間隔再拉，避免要重新整理才看得到
        for (const wait of [1000, 3000]) {
          const tid = window.setTimeout(() => {
            reconcileTimersRef.current = reconcileTimersRef.current.filter((x) => x !== tid);
            if (sid !== sessionIdRef.current || !handoffPendingRef.current) return;
            void syncPullRef.current(true);
          }, wait);
          reconcileTimersRef.current.push(tid);
        }
      });
  }

  function prefetchOlder(sid: string, cursor: string) {
    const key = olderRequestKey(sid, cursor);
    const hit = olderPrefetchRef.current;
    if (hit?.key === key) return hit.promise;
    const entry = {
      key,
      ready: false,
      promise: Promise.resolve(null as OlderPage | null),
    };
    entry.promise = requestOlderPage(sid, cursor).then((page) => {
      entry.ready = true;
      if (!page && olderPrefetchRef.current?.key === key) olderPrefetchRef.current = null;
      return page;
    });
    olderPrefetchRef.current = entry;
    return entry.promise;
  }

  useEffect(() => {
    if (!detail.hasMore || !detail.nextCursor) return;
    void prefetchOlder(detail.session.id, detail.nextCursor);
  }, [detail.session.id, detail.hasMore, detail.nextCursor]);

  async function loadOlderMessages() {
    if (!onOlderMessages || loadingOlderRef.current || !detail.hasMore || !detail.nextCursor) {
      return;
    }
    const sid = sessionId;
    const cursor = detail.nextCursor;
    const key = olderRequestKey(sid, cursor);
    const instant = olderPrefetchRef.current?.key === key && olderPrefetchRef.current.ready;
    loadingOlderRef.current = true;
    if (!instant) setLoadingOlder(true);
    const el = roomScrollRef.current;
    const prevHeight = el?.scrollHeight ?? 0;
    const prevTop = el?.scrollTop ?? 0;
    try {
      const page = await prefetchOlder(sid, cursor);
      if (sid !== sessionIdRef.current) return;
      if (!page) {
        olderArmedRef.current = true;
        return;
      }
      if (olderPrefetchRef.current?.key === olderRequestKey(sid, cursor)) {
        olderPrefetchRef.current = null;
      }
      olderScrollAdjustRef.current = { prevHeight, prevTop };
      onOlderMessages({
        messages: page.messages,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
        messageTotal: page.messageTotal || detail.messageTotal || 0,
      });
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }

  function stopGeneration() {
    // 跟聊天介面一樣：以 AbortController／reader 為準，不依賴可能過期的 generating state
    const hasLive =
      generatingRef.current ||
      Boolean(streamAbortRef.current) ||
      Boolean(streamReaderRef.current);
    if (!hasLive) return;
    if (streamCommittingRef.current) return;
    const content = streamContentRef.current;
    const sid = sessionIdRef.current;
    const runId = streamRunIdRef.current;
    // 立即失效本輪：清拆吐佇列，殘留非同步因 runId 不符靜默結束
    invalidateStream("user");
    handoffPendingRef.current = false;
    setStreamBubbles([]);
    setParkedBubbles([]);
    setPendingUser(null);
    setHostTail(null);
    setHoldHint(null);
    setNotices([]);
    setDegradedHint(false);
    setGenerating(false);
    setCommitting(false);
    onError(null);
    if (content) onDraftChange(content);
    requestAnimationFrame(() => textareaRef.current?.focus());
    // 停止後立刻可打字／可重送；背景 sync 只對齊狀態，不要把 aborted 片段再掛回畫面
    beginBackgroundReconcile(runId, sid, true);
  }

  async function sendStream(text: string) {
    const sid = sessionId;
    const content = text.trim();
    if (!content || generatingRef.current || committing || detail.session.status === "closed") return;
    generatingRef.current = true;

    const runId = ++streamRunIdRef.current;
    const isCurrent = () => runId === streamRunIdRef.current && sid === sessionIdRef.current;

    streamContentRef.current = content;
    streamCommittingRef.current = false;
    reconcileRunRef.current = null;
    abortReasonRef.current = null;
    clearDripAndBubbles();
    stickToBottomRef.current = true;

    onError(null);
    streamErrorRef.current = null;
    setStreamPhase(reduceStreamHintPhase("idle", { type: "start" }));
    setHoldHint("AI 正在思考中…");
    setDegradedHint(false);
    setNotices([]);
    // 先畫出使用者訊息，勿等 handoff sync（否則會卡約數秒才出現在會議訊息）
    setPendingUser(content);
    setStreamBubbles([]);
    onDraftChange("");
    setCommitting(false);
    setGenerating(true);

    // 上一輪可見回覆尚未進歷史：背景對齊；若仍未進則暫留上一則氣泡，避免吃掉主持人回覆
    if (handoffPendingRef.current) {
      try {
        await syncPullRef.current(true);
      } catch {
        /* ignore */
      }
      if (!isCurrent()) {
        generatingRef.current = false;
        return;
      }
      if (handoffPendingRef.current && bubblesRef.current.some((b) => b.content.trim())) {
        setParkedBubbles(bubblesRef.current.map((b) => ({ ...b, done: true })));
      }
      handoffPendingRef.current = false;
    }

    const controller = new AbortController();
    streamAbortRef.current = controller;

    let lineBuffer = "";
    let sawDone = false;
    let completion: (StrategyStreamEvent & { type: "done" }) | null = null;

    try {
      const res = await fetch(`/api/strategy/sessions/${encodeURIComponent(sid)}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content, stream: true }),
        signal: controller.signal,
      });
      if (!isCurrent()) {
        void res.body?.cancel().catch(() => {});
        return;
      }
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (!isCurrent()) return;
        onError(data.error || "送出失敗");
        onDraftChange(content);
        setPendingUser(null);
        setStreamBubbles([]);
        setGenerating(false);
        return;
      }
      if (!res.body) throw new Error("無串流回應");

      const reader = res.body.getReader();
      streamReaderRef.current = reader;
      const decoder = new TextDecoder();

      while (true) {
        const { done, value } = await reader.read();
        if (!isCurrent()) {
          void reader.cancel().catch(() => {});
          return;
        }
        if (done) break;
        lineBuffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = lineBuffer.indexOf("\n")) >= 0) {
          const line = lineBuffer.slice(0, nl);
          lineBuffer = lineBuffer.slice(nl + 1);
          if (!line.trim()) continue;
          let ev: StrategyStreamEvent;
          try {
            ev = JSON.parse(line) as StrategyStreamEvent;
          } catch {
            continue;
          }
          if (!isCurrent()) {
            void reader.cancel().catch(() => {});
            return;
          }
          handleStreamEvent(ev, isCurrent);
          if (ev.type === "done") {
            sawDone = true;
            completion = ev;
          }
        }
      }

      if (!isCurrent()) return;

      if (completion?.aborted || completion?.completionStatus === "failed") {
        // 先留著已吐出的字，等 sync 把庫裡的回覆接上再收掉氣泡
        setPendingUser(null);
        setHoldHint(null);
        if (abortReasonRef.current !== "user") {
          setStreamPhase(reduceStreamHintPhase("live", { type: "end_fail" }));
          onError(streamErrorRef.current || "生成失敗或已中斷");
        }
        setGenerating(false);
        beginBackgroundReconcile(runId, sid);
        return;
      }

      if (sawDone && (completion?.completionStatus === "ok" || completion?.completionStatus === "degraded")) {
        setApplyingTail(false);
        if (completion.completionStatus === "degraded") setDegradedHint(true);
        setHoldHint(null);
        // UX8：正常結束 → ended_ok；不得標斷線
        setStreamPhase(reduceStreamHintPhase("live", { type: "end_ok" }));
        onError(null);
        // input_ready 多半已解鎖；舊後端無此事件時在此補解鎖
        unlockComposerAfterVisible();
        beginBackgroundReconcile(runId, sid, true);
        return;
      }

      // 串流 prematurely 結束：僅在確認無進行中回覆時標失敗（非「網路在線」宣稱）
      setApplyingTail(false);
      setPendingUser(null);
      setGenerating(false);
      beginBackgroundReconcile(runId, sid);
      if (!(await hostReplyVisible(sid)) && isCurrent()) {
        setHoldHint(null);
        setStreamPhase(reduceStreamHintPhase("live", { type: "end_fail" }));
        onError("回覆未完成");
      } else if (isCurrent()) {
        setHoldHint(null);
        setStreamPhase(reduceStreamHintPhase("live", { type: "end_ok" }));
      }
    } catch (e) {
      if (!isCurrent()) return;
      setApplyingTail(false);
      setPendingUser(null);
      if ((e as Error)?.name === "AbortError") {
        // 使用者停止：stopGeneration 已 reconcileOnce，這裡略過
        if (abortReasonRef.current === "user") return;
        setGenerating(false);
        beginBackgroundReconcile(runId, sid);
        if (await hostReplyVisible(sid)) return;
        if (!isCurrent()) return;
        setStreamPhase(reduceStreamHintPhase("live", { type: "end_fail" }));
        onError("回覆未完成");
      } else {
        setStreamPhase(reduceStreamHintPhase("live", { type: "end_fail" }));
        onError(e instanceof Error ? e.message : String(e));
      }
      onDraftChange(content);
      setGenerating(false);
      beginBackgroundReconcile(runId, sid);
    } finally {
      if (runId === streamRunIdRef.current) {
        if (streamAbortRef.current === controller) streamAbortRef.current = null;
        streamReaderRef.current = null;
        streamCommittingRef.current = false;
        abortReasonRef.current = null;
        if (sid === sessionIdRef.current) {
          setGenerating(false);
        }
      }
    }
  }

  function handleStreamEvent(ev: StrategyStreamEvent, isCurrent: () => boolean) {
    if (!isCurrent()) return;
    // thinking：靜默忽略
    if (ev.type === "thinking" || ev.type === "ping") return;
    if (ev.type === "stage") {
      if (ev.stage === "queued") setHoldHint("上一則還在查資料，這則已排隊");
      else if (ev.stage === "thinking" && !bubblesRef.current.some((b) => b.content.trim())) {
        setHoldHint("AI 正在深度思考中…");
      } else if (!bubblesRef.current.some((b) => b.content.trim())) {
        setHoldHint("主持人正在整理");
      }
      return;
    }
    if (ev.type === "notice" && ev.message) {
      setNotices((prev) => [...prev, ev.message]);
      return;
    }
    if (ev.type === "error" && ev.message && !ev.aborted) {
      streamErrorRef.current = ev.message;
      setStreamPhase(reduceStreamHintPhase("live", { type: "end_fail" }));
      onError(ev.message);
      return;
    }
    if (ev.type === "member_start") {
      const key = `${ev.role || "m"}-${ev.modelId || "x"}-${Date.now()}-${bubblesRef.current.length}`;
      bubblesRef.current.push({
        key,
        role: String(ev.role || "custom"),
        modelId: String(ev.modelId || ""),
        label: String(ev.label || ev.role || "AI"),
        content: "",
        done: false,
      });
      syncDripFromReceived();
      return;
    }
    if (ev.type === "text" && ev.text) {
      setHoldHint(null);
      const buf = bubblesRef.current;
      const target =
        [...buf]
          .reverse()
          .find(
            (b) =>
              !b.done &&
              (!ev.role || b.role === ev.role) &&
              (!ev.modelId || b.modelId === ev.modelId),
          ) ?? buf[buf.length - 1];
      if (!target) {
        buf.push({
          key: `lead-${Date.now()}`,
          role: String(ev.role || "lead"),
          modelId: String(ev.modelId || ""),
          label: "主導",
          content: ev.text,
          done: false,
        });
      } else {
        target.content += ev.text;
      }
      syncDripFromReceived();
      return;
    }
    if (ev.type === "member_done") {
      const buf = bubblesRef.current;
      const target =
        [...buf]
          .reverse()
          .find(
            (b) =>
              !b.done &&
              (!ev.role || b.role === ev.role) &&
              (!ev.modelId || b.modelId === ev.modelId),
          ) ?? buf[buf.length - 1];
      if (target) target.done = true;
      syncDripFromReceived();
      return;
    }
    if (ev.type === "input_ready") {
      // 伺服器：可見文字已完，落庫仍在跑 → 立刻可打字，但顯示套用中提示
      setApplyingTail(true);
      unlockComposerAfterVisibleRef.current();
      return;
    }
    if (ev.type === "done") {
      // 收尾：顯示立刻對齊已接收全文（不卡住 committing）
      setApplyingTail(false);
      flushDripNow();
    }
  }

  function queueOutbound(text: string) {
    outboundRef.current = [...outboundRef.current, text];
    setOutbound(outboundRef.current);
  }

  function closeDecisionSheet(markDismissed: boolean) {
    if (markDismissed && hostAsksFingerprint) {
      dismissedAsksFpRef.current = hostAsksFingerprint;
    }
    setDecisionOpen(false);
    setDecisionOtherMode(false);
    setDecisionOtherText("");
  }

  function sendOrQueue(text: string) {
    const trimmed = text.trim();
    if (!trimmed || detail.session.status === "closed") return;
    onDraftChange("");
    closeDecisionSheet(true);
    if (generatingRef.current || outboundRef.current.length > 0) {
      queueOutbound(trimmed);
      return;
    }
    void sendStream(trimmed);
  }

  function submit(e?: FormEvent) {
    e?.preventDefault();
    sendOrQueue(draft);
  }

  useEffect(() => {
    outboundRef.current = [];
    setOutbound([]);
    setApplyingTail(false);
    dismissedAsksFpRef.current = "";
    setDecisionOpen(false);
    setDecisionOtherMode(false);
    setDecisionOtherText("");
  }, [sessionId]);

  useEffect(() => {
    if (!hostAsksFingerprint) {
      setDecisionOpen(false);
      setDecisionOtherMode(false);
      setDecisionOtherText("");
      return;
    }
    if (detail.session.status === "closed") return;
    if (streaming) return;
    if (hostAsksFingerprint === dismissedAsksFpRef.current) return;
    setDecisionOpen(true);
    setDecisionOtherMode(false);
    setDecisionOtherText("");
  }, [hostAsksFingerprint, streaming, detail.session.status]);

  useEffect(() => {
    if (generating || committing || !outboundRef.current.length) return;
    const next = outboundRef.current[0];
    if (!next) return;
    outboundRef.current = outboundRef.current.slice(1);
    setOutbound(outboundRef.current);
    void sendStream(next);
  }, [generating, committing]);

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  function onDecisionOtherKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      sendOrQueue(decisionOtherText);
    }
  }

  function toggleSelect(id: string, checked: boolean) {
    const next = new Set(dispatchSelected);
    if (checked) next.add(id);
    else next.delete(id);
    onDispatchSelectedChange(next);
  }

  function applyChip(prompt: string) {
    const cur = draft.trim();
    onDraftChange(cur ? `${cur}\n${prompt}` : prompt);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function ensureOneLead(list: StrategyMemberConfig[]): StrategyMemberConfig[] {
    const copy = list.map((m) => ({ ...m }));
    const leads = copy.filter((m) => m.role === "lead");
    if (leads.length === 1) return copy;
    if (copy.length === 0) {
      return [{ modelId: "gemini-4-neon-low", role: "lead", label: "主導" }];
    }
    copy.forEach((m, i) => {
      m.role = i === 0 ? "lead" : m.role === "lead" ? "custom" : m.role;
      if (i === 0) m.label = m.label || "主導";
    });
    return copy;
  }

  function setAsLead(index: number) {
    setMemberDraft((prev) =>
      ensureOneLead(
        prev.map((m, i) => ({
          ...m,
          role: i === index ? "lead" : m.role === "lead" ? "custom" : m.role,
          label: i === index ? m.label || "主導" : m.label,
        })),
      ),
    );
  }

  function addMember() {
    setMemberDraft((prev) => {
      if (prev.length >= 4) return prev;
      const usedFamilies = new Set(
        prev.map((p) => {
          const opt = models.find((m) => m.id === p.modelId);
          return opt ? familyIdOf(opt) : stripEffortSuffix(p.modelId);
        }),
      );
      const fam =
        allFamilies.find((f) => f.available && !usedFamilies.has(f.familyId)) ||
        allFamilies.find((f) => f.available) ||
        null;
      // 新增成員預設 Low（無 Low 則退到唯一／最低可用強度）
      const modelId = fam
        ? resolveFamilyModelId(fam, "low")
        : models.find((m) => m.available)?.id || "gemini-4-neon-low";
      const nextRole: StrategyMemberRole =
        prev.length === 1 ? "critic" : prev.length === 2 ? "verifier" : "custom";
      const defaultRoleLabel =
        nextRole === "critic"
          ? "紅隊總監"
          : nextRole === "verifier"
            ? "獨立驗收官"
            : fam?.familyLabel.replace(/（.*?）\s*$/, "").trim() ||
              models.find((m) => m.id === modelId)?.label?.split("·")[0]?.trim() ||
              "顧問";
      return ensureOneLead([...prev, { modelId, role: nextRole, label: defaultRoleLabel }]);
    });
  }

  function removeMember(index: number) {
    setMemberDraft((prev) => {
      if (prev.length <= 1) return prev;
      return ensureOneLead(prev.filter((_, i) => i !== index));
    });
  }

  function applyPreset(list: StrategyMemberConfig[]) {
    setMemberDraft(ensureOneLead(list.map((m) => ({ ...m }))));
  }

  async function quickChangeLeadModel(nextModelId: string) {
    if (!nextModelId) return;
    const currentRoster = memberDraft.length ? memberDraft : detail.session.models ?? [];
    const base = ensureOneLead(currentRoster);
    const nextModels = base.map((m) => (m.role === "lead" ? { ...m, modelId: nextModelId } : m));
    setMemberDraft(nextModels);
    const ok = await onPatchSessionMeta({
      models: nextModels,
      templateId: activeTemplateId,
    });
    if (ok) {
      const label = models.find((o) => o.id === nextModelId)?.label ?? nextModelId;
      setToast({ key: Date.now(), text: `主導模型已切為 ${label}` });
    }
  }

  async function saveMeta() {
    const modelsOk = ensureOneLead(memberDraft);
    if (modelsOk.length < 1 || modelsOk.length > 4) {
      onError("成員須為 1–4 位");
      return;
    }
    if (modelsOk.filter((m) => m.role === "lead").length !== 1) {
      onError("必須剛好 1 位主導");
      return;
    }
    setMetaSaving(true);
    onError(null);
    try {
      const ok = await onPatchSessionMeta({
        models: modelsOk,
        templateId: activeTemplateId,
      });
      if (!ok) onError("儲存成員／範本失敗");
      else setSettingsOpen(false);
    } finally {
      setMetaSaving(false);
    }
  }

  function showToast(text: string) {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastSeqRef.current += 1;
    setToast({ key: toastSeqRef.current, text });
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 2600);
  }

  /** C9／U1：報告索引「帶入」→ 寫入 session.meta.reportFocus（上限 3；第 4 份拒絕） */
  async function pinReportFocus(reportId: string) {
    const result = toggleReportFocus(reportFocusIds, reportId, REPORT_FOCUS_MAX);
    if (!result.ok) {
      showToast(`最多帶入 ${REPORT_FOCUS_MAX} 份報告（已拒絕第 4 份）`);
      return;
    }
    const prev = reportFocusIds;
    setReportFocusIds(result.next);
    showToast(
      result.action === "remove"
        ? "已取消帶入此報告"
        : `已帶入報告（${result.next.length}/${REPORT_FOCUS_MAX}）`,
    );
    try {
      const res = await fetch(`/api/strategy/sessions/${encodeURIComponent(detail.session.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reportFocus: result.next }),
      });
      if (!res.ok) {
        setReportFocusIds(prev);
        showToast("帶入報告失敗，請重試");
      }
    } catch {
      setReportFocusIds(prev);
      showToast("帶入報告失敗，請檢查網路");
    }
  }

  /** SOP 範本：選擇即儲存；null 顯示預設仍可 PATCH；防晚到舊 sync；失敗僅 rollback 同世代 */
  async function changeTemplate(nextId: string) {
    const sid = sessionId;
    const prevDraft = templateDraft;
    const serverBefore = serverTemplateRaw;
    if (
      !shouldPatchTemplateSelection(nextId, serverBefore, templateDraft) &&
      nextId === activeTemplateId
    ) {
      return;
    }
    const gate = beginTemplateSave({
      sessionId: sid,
      nextId,
      serverBefore,
      prevGen: templateGateRef.current?.gen ?? 0,
    });
    templateGateRef.current = gate;
    setTemplateDraft(nextId);
    setMetaSaving(true);
    onError(null);
    let ok = false;
    try {
      ok = await onPatchSessionMeta({ templateId: nextId });
    } catch {
      ok = false;
    } finally {
      if (sid === sessionIdRef.current) setMetaSaving(false);
    }
    if (sid !== sessionIdRef.current) {
      templateGateRef.current = null;
      return;
    }
    if (ok) {
      templateGateRef.current = markTemplateSaveOk(gate, Date.now());
      showToast("已套用範本");
    } else if (
      shouldRollbackTemplate({
        gate: templateGateRef.current,
        sessionId: sid,
        expectedGen: gate.gen,
        currentLocal: nextId,
      })
    ) {
      templateGateRef.current = null;
      setTemplateDraft(prevDraft);
      onError("套用範本失敗");
    }
  }

  const allFamilies = buildModelFamilies(models);

  const familiesForSelect = (selectedId: string) => {
    const selected = models.find((m) => m.id === selectedId);
    const selectedFamilyId = selected ? familyIdOf(selected) : stripEffortSuffix(selectedId);
    const list = allFamilies.filter((f) => f.available || f.familyId === selectedFamilyId);
    if (selected && !list.some((f) => f.familyId === selectedFamilyId)) {
      // 目前選到的模型若不在清單（例如僅剩 xhigh），補一列以免 select 空白
      list.unshift({
        familyId: selectedFamilyId,
        familyLabel:
          selected.familyLabel?.trim() ||
          selected.label.replace(/\s*·\s*(Low|Medium|High|Extra High)\s*/gi, "").trim() ||
          selectedFamilyId,
        categoryLabel: selected.categoryLabel?.trim() || "其他",
        available: selected.available,
        note: selected.note,
        efforts: [],
        byEffort: {},
        singleton: selected,
      });
    }
    return list;
  };

  /** 依 categoryLabel 分組（保留首次出現順序） */
  const groupedFamilyOptions = (selectedId: string) => {
    const groups: { label: string; items: ModelFamilyOption[] }[] = [];
    for (const fam of familiesForSelect(selectedId)) {
      const label = fam.categoryLabel || "其他";
      let g = groups.find((x) => x.label === label);
      if (!g) {
        g = { label, items: [] };
        groups.push(g);
      }
      g.items.push(fam);
    }
    return groups;
  };

  function patchMemberModel(index: number, nextModelId: string) {
    const opt = models.find((x) => x.id === nextModelId);
    setMemberDraft((prev) =>
      prev.map((row, j) =>
        j === index
          ? {
              ...row,
              modelId: nextModelId,
              label:
                row.role === "lead"
                  ? row.label
                  : opt?.familyLabel?.replace(/（.*?）\s*$/, "").trim() ||
                    opt?.label?.split("·")[0]?.trim() ||
                    row.label,
            }
          : row,
      ),
    );
  }

  return (
    <section className="strategy-room-view" aria-label="策略會議室">
      {toast ? (
        <div key={toast.key} className="strategy-toast" role="status">
          {toast.text}
        </div>
      ) : null}
      <header className="strategy-room-topbar">
        <div className="strategy-room-topbar-left">
          <button type="button" className="strategy-room-menu-btn" aria-label="開啟側欄" onClick={onOpenSidebar}>
            選單
          </button>
          <button type="button" className="ghost" onClick={onBackToChat}>
            返回聊天
          </button>
          <div className="strategy-room-title-block" style={{ minWidth: 0 }}>
            <strong className="strategy-room-title">{detail.session.name || "策略會議室"}</strong>
            {detail.session.topic ? (
              <span className="muted strategy-room-topic">主題：{detail.session.topic}</span>
            ) : null}
            <span className="muted strategy-last-sync" title="僅反映成功完成的同步往返">
              {formatLastSuccessLabel(lastSuccessAt)}
            </span>
          </div>
        </div>
        <div className="strategy-room-topbar-right">
          <span className="strategy-status-chip">{strategyStatusLabel(detail.session.status)}</span>
          {pauseState !== "none" ? (
            <span className={`strategy-pause-chip is-${pauseState}`}>{PAUSE_STATE_LABEL[pauseState]}</span>
          ) : null}
          <span
            className={`strategy-exec-chip${dispatchedCount > 0 ? " is-running" : ""}`}
            title="依平台派送狀態統計"
          >
            {dispatchedCount > 0 ? <span className="strategy-live-dot" aria-hidden /> : null}
            執行中 {dispatchedCount}
          </span>
          {dispatchedCount > 0 ? (
            <button
              type="button"
              className="ghost"
              title={`若 ${executorLabel} 閒置未接上，一鍵複製目前執行中指令直接貼給 ${executorLabel}`}
              onClick={async () => {
                const active = detail.dispatch.filter((d) => d.status === "dispatched");
                const text = active
                  .map((d, idx) => `【指令 ${idx + 1}｜${d.id}】\n${dispatchText(d.instruction)}`)
                  .join("\n\n");
                try {
                  await navigator.clipboard.writeText(text);
                  setToast({ key: Date.now(), text: `已複製 ${active.length} 條執行中指令，可直接貼給 ${executorLabel}` });
                } catch {
                  /* ignore */
                }
              }}
            >
              📋 複製派工
            </button>
          ) : null}
          <button
            type="button"
            className={`ghost${settingsOpen ? " is-active" : ""}`}
            disabled={streaming}
            onClick={() => setSettingsOpen((v) => !v)}
          >
            成員與範本
          </button>
          {pauseState === "none" ? (
            <button type="button" className="ghost" disabled={busy || streaming} onClick={() => onPauseAction("graceful_pause")}>
              優雅暫停
            </button>
          ) : null}
          {pauseState === "pausing" ? (
            <button type="button" className="ghost" disabled={busy || streaming} onClick={() => onPauseAction("force_pause")}>
              強制立即暫停
            </button>
          ) : null}
          {pauseState === "pausing" || pauseState === "paused" ? (
            <button type="button" className="ghost" disabled={busy || streaming} onClick={() => onPauseAction("resume")}>
              恢復執行
            </button>
          ) : null}
          {canSplit ? (
            <button
              type="button"
              className={`ghost${viewMode === "split" ? " is-active" : ""}`}
              onClick={onToggleSplit}
            >
              {viewMode === "split" ? "取消並排" : "並排檢視"}
            </button>
          ) : null}
          <button
            type="button"
            className={`ghost${drawerOpen ? " is-active" : ""}`}
            onClick={() => setDrawerOpen((v) => !v)}
          >
            資訊
            {(() => {
              const items = detail.ledger?.items ?? [];
              const done = items.filter((i) => i.status === "done").length;
              if (items.length) return ` ${done}/${items.length}`;
              return pending.length ? `（${pending.length}）` : "";
            })()}
          </button>
          <button type="button" className="ghost" disabled={busy || streaming} onClick={onRefresh}>
            重新整理
          </button>
        </div>
      </header>

      {settingsOpen ? (
        <div className="strategy-settings-panel" aria-label="成員與範本設定">
          <div className="strategy-settings-row">
            <label>
              SOP 範本
              <select
                value={activeTemplateId}
                disabled={metaSaving || streaming}
                onChange={(e) => void changeTemplate(e.target.value)}
              >
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <span className="muted" style={{ fontSize: 12 }}>
              {activeTemplate?.description}
            </span>
          </div>
          <div className="strategy-settings-actions">
            <button
              type="button"
              className="ghost"
              disabled={metaSaving || streaming}
              onClick={() => applyPreset(activeTemplate?.recommendedModels ?? default3AiPreset)}
            >
              套用範本推薦
            </button>
            <button
              type="button"
              className="ghost"
              disabled={metaSaving || streaming}
              onClick={() => applyPreset(default3AiPreset)}
            >
              一鍵 3 AI
            </button>
            <button type="button" className="ghost" disabled={metaSaving || streaming || memberDraft.length >= 4} onClick={addMember}>
              新增成員
            </button>
          </div>
          <ul className="strategy-member-edit-list">
            {memberDraft.map((m, i) => {
              const cur = models.find((x) => x.id === m.modelId);
              const familyId = cur ? familyIdOf(cur) : stripEffortSuffix(m.modelId);
              const fam =
                allFamilies.find((f) => f.familyId === familyId) ||
                familiesForSelect(m.modelId).find((f) => f.familyId === familyId);
              const uiEffort = uiEffortOf(cur, m.modelId);
              const canMedium = Boolean(fam?.byEffort.medium);
              const showEffortToggles = Boolean(fam && fam.efforts.includes("medium"));
              return (
              <li key={`${m.modelId}-${i}`}>
                <select
                  value={familyId}
                  title={fam ? familyOptionTitle(fam) : cur ? modelOptionTitle(cur) : m.modelId}
                  disabled={metaSaving || streaming}
                  onChange={(e) => {
                    const nextFam = allFamilies.find((f) => f.familyId === e.target.value);
                    if (!nextFam) return;
                    // 換家族：預設 Low（無則退最低可用）
                    patchMemberModel(i, resolveFamilyModelId(nextFam, "low"));
                  }}
                >
                  {!fam ? <option value={familyId}>{familyId}</option> : null}
                  {groupedFamilyOptions(m.modelId).map((g) => (
                    <optgroup key={g.label} label={g.label}>
                      {g.items.map((f) => (
                        <option key={f.familyId} value={f.familyId} title={familyOptionTitle(f)}>
                          {familyOptionText(f)}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                <div className="strategy-effort-toggles" title="預設 Low；打勾＝Medium（無 High）">
                  {showEffortToggles ? (
                    <label className={!canMedium ? "is-disabled" : undefined}>
                      <input
                        type="checkbox"
                        checked={uiEffort === "medium"}
                        disabled={metaSaving || streaming || !canMedium || !fam}
                        onChange={(e) => {
                          if (!fam) return;
                          patchMemberModel(
                            i,
                            resolveFamilyModelId(fam, e.target.checked ? "medium" : "low"),
                          );
                        }}
                      />
                      <span>Medium</span>
                    </label>
                  ) : (
                    <span className="muted strategy-effort-fixed">
                      {uiEffort ? uiEffort : "—"}
                    </span>
                  )}
                </div>
                <input
                  value={m.label}
                  maxLength={80}
                  disabled={metaSaving || streaming}
                  placeholder="稱呼"
                  onChange={(e) =>
                    setMemberDraft((prev) => prev.map((row, j) => (j === i ? { ...row, label: e.target.value } : row)))
                  }
                />
                {m.role === "lead" ? (
                  <span className={`strategy-role-badge is-${m.role}`}>
                    {MEMBER_ROLE_LABEL[m.role as StrategyMemberRole] ?? m.role}
                  </span>
                ) : (
                  <select
                    className={`strategy-role-badge is-${m.role}`}
                    value={m.role}
                    disabled={metaSaving || streaming}
                    title="選擇成員職責（紅隊總監每 12 輪介入審計；獨立驗收官在結案／達標時用空白記憶獨立踢館）"
                    onChange={(e) => {
                      const nextRole = e.target.value as StrategyMemberRole;
                      setMemberDraft((prev) =>
                        prev.map((row, j) => (j === i ? { ...row, role: nextRole } : row)),
                      );
                    }}
                  >
                    <option value="critic">紅隊總監</option>
                    <option value="verifier">獨立驗收官</option>
                    <option value="engineer">工程</option>
                    <option value="custom">顧問</option>
                  </select>
                )}
                <button type="button" className="ghost" disabled={metaSaving || streaming || m.role === "lead"} onClick={() => setAsLead(i)}>
                  設為主導
                </button>
                <button type="button" className="ghost" disabled={metaSaving || streaming || memberDraft.length <= 1} onClick={() => removeMember(i)}>
                  移除
                </button>
              </li>
              );
            })}
          </ul>
          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <button type="button" className="ghost" disabled={metaSaving} onClick={() => setSettingsOpen(false)}>
              取消
            </button>
            <button type="button" disabled={metaSaving || streaming} onClick={() => void saveMeta()}>
              {metaSaving ? "儲存中…" : "儲存"}
            </button>
          </div>
        </div>
      ) : null}

      <div className={`strategy-room-body${drawerOpen ? " drawer-open" : ""}`}>
        <div className="strategy-room-main">
          <button
            type="button"
            className="strategy-mobile-controls-toggle"
            aria-expanded={mobileToolbarOpen}
            onClick={() => setMobileToolbarOpen((v) => !v)}
          >
            <span className="strategy-mobile-controls-summary">
              {runnerStatus?.online ? "🟢" : "⚪"}{" "}
              {runnerDir ? runnerDir.split(/[\\/]/).pop() : "本機"} ·{" "}
              {activeTemplate?.name || "範本"} ·{" "}
              {models.find(
                (o) =>
                  o.id ===
                  (memberDraft.find((m) => m.role === "lead") ??
                    (detail.session.models ?? []).find((m) => m.role === "lead"))?.modelId,
              )?.label || "主導"}
            </span>
            <span className="strategy-mobile-controls-caret">
              {mobileToolbarOpen ? "收合設定 ▴" : "展開設定 ▾"}
            </span>
          </button>
          <div className={`strategy-mobile-controls${mobileToolbarOpen ? " is-open" : ""}`}>
          <LocalRunnerBar
            sessionId={detail.session.id}
            runnerStatus={runnerStatus}
            selectedDir={runnerDir}
            selectedExecutor={runnerExecutor}
            selectedModel={runnerModel}
            saving={runnerSaving}
            onStatusLoaded={setRunnerStatus}
            onChangeDir={async (nextDir) => {
              const prev = runnerDir;
              setRunnerDir(nextDir);
              setRunnerSaving(true);
              try {
                const res = await fetch(`/api/strategy/sessions/${encodeURIComponent(detail.session.id)}`, {
                  method: "PATCH",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ runnerTargetDir: nextDir }),
                });
                if (!res.ok) {
                  setRunnerDir(prev);
                  const err = (await res.json().catch(() => ({}))) as { error?: string };
                  setToast({ key: Date.now(), text: err.error || "目標資料夾儲存失敗" });
                  return;
                }
                setToast({
                  key: Date.now(),
                  text: nextDir ? `目標資料夾：${nextDir.split(/[\\/]/).pop()}` : "已重設為預設資料夾",
                });
                void onStreamCommittedRef.current(detail.session.id);
              } catch {
                setRunnerDir(prev);
                setToast({ key: Date.now(), text: "網路異常，目標資料夾未儲存" });
              } finally {
                setRunnerSaving(false);
              }
            }}
            onChangeExecutor={async (nextExec) => {
              const prevExec = runnerExecutor;
              const prevModel = runnerModel;
              setRunnerExecutor(nextExec);
              setRunnerModel("");
              setRunnerSaving(true);
              try {
                const res = await fetch(`/api/strategy/sessions/${encodeURIComponent(detail.session.id)}`, {
                  method: "PATCH",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ runnerExecutor: nextExec, runnerModel: "" }),
                });
                if (!res.ok) {
                  setRunnerExecutor(prevExec);
                  setRunnerModel(prevModel);
                  const err = (await res.json().catch(() => ({}))) as { error?: string };
                  setToast({ key: Date.now(), text: err.error || "執行引擎儲存失敗，主持人仍用舊設定" });
                  return;
                }
                setToast({ key: Date.now(), text: `執行引擎已切為 ${executorDisplayName(nextExec)}` });
                // 立刻重讀房間，避免畫面預設 Cursor、資料庫卻仍是 Antigravity
                void onStreamCommittedRef.current(detail.session.id);
              } catch {
                setRunnerExecutor(prevExec);
                setRunnerModel(prevModel);
                setToast({ key: Date.now(), text: "網路異常，執行引擎未儲存" });
              } finally {
                setRunnerSaving(false);
              }
            }}
            onChangeModel={async (nextModel) => {
              const prev = runnerModel;
              setRunnerModel(nextModel);
              setRunnerSaving(true);
              try {
                const res = await fetch(`/api/strategy/sessions/${encodeURIComponent(detail.session.id)}`, {
                  method: "PATCH",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ runnerModel: nextModel }),
                });
                if (!res.ok) {
                  setRunnerModel(prev);
                  const err = (await res.json().catch(() => ({}))) as { error?: string };
                  setToast({ key: Date.now(), text: err.error || "本機模型儲存失敗" });
                  return;
                }
                setToast({
                  key: Date.now(),
                  text: nextModel ? `本機執行模型已鎖定：${nextModel}` : "本機執行模型已切回預設",
                });
                void onStreamCommittedRef.current(detail.session.id);
              } catch {
                setRunnerModel(prev);
                setToast({ key: Date.now(), text: "網路異常，本機模型未儲存" });
              } finally {
                setRunnerSaving(false);
              }
            }}
            onOpenApiConnect={onOpenApiConnect}
            onCopiedCmd={() =>
              setToast({
                key: Date.now(),
                text: "已複製本機代理啟動指令（貼進終端機填入 API Key 即可常駐）",
              })
            }
          />
          <div className="strategy-runner-bar strategy-quick-roster-bar" role="region" aria-label="範本與主導模型快選">
            <label className="strategy-runner-field">
              <span>📋 範本</span>
              <select
                value={activeTemplateId}
                disabled={streaming}
                title={activeTemplate?.description || "選擇會議室 SOP 範本"}
                onChange={(e) => void changeTemplate(e.target.value)}
              >
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="strategy-runner-field">
              <span>👑 主導</span>
              <select
                value={
                  (memberDraft.find((m) => m.role === "lead") ??
                    (detail.session.models ?? []).find((m) => m.role === "lead"))?.modelId ?? ""
                }
                disabled={streaming}
                title="一鍵更換會議室主導模型（立即生效）"
                onChange={(e) => void quickChangeLeadModel(e.target.value)}
              >
                {models
                  .filter(
                    (o) =>
                      o.available ||
                      o.id ===
                        (memberDraft.find((m) => m.role === "lead") ??
                          (detail.session.models ?? []).find((m) => m.role === "lead"))?.modelId,
                  )
                  .map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.label}
                    </option>
                  ))}
              </select>
            </label>
            <span className="muted" style={{ fontSize: 11.5 }}>
              👥 共 {(memberDraft.length ? memberDraft : detail.session.models ?? []).length} 位成員
            </span>
            <button
              type="button"
              className={`ghost strategy-runner-cmd-btn${settingsOpen ? " is-active" : ""}`}
              disabled={streaming}
              onClick={() => setSettingsOpen((v) => !v)}
            >
              {settingsOpen ? "收合詳細成員" : "⚙️ 編輯成員／顧問"}
            </button>
          </div>
          <RoadmapMiniBar
            ledger={detail.ledger ?? null}
            drawerOpen={drawerOpen}
            onOpenRoadmap={() => {
              setDrawerOpen(true);
              setRoadmapOpenSeq((n) => n + 1);
            }}
          />
          </div>
          <div className="strategy-room-msg-list" ref={roomScrollRef} onScroll={onScroll}>
            {/* spacer：短對話貼底；min-height:0 可收縮，桌面可上捲到第一則 */}
            <div className="strategy-room-msg-spacer" aria-hidden />
            {detail.hasMore && detail.nextCursor ? (
              <div className="row" style={{ justifyContent: "center", padding: "8px 0" }}>
                <button
                  type="button"
                  className="ghost strategy-room-load-older"
                  disabled={loadingOlder}
                  onClick={() => void loadOlderMessages()}
                  title="訊息太短無法上滑時，請直接點此載入"
                >
                  {loadingOlder ? "載入更早的訊息…" : "載入更早的訊息"}
                </button>
              </div>
            ) : null}
            {detail.messages.length === 0 &&
            !pendingUser &&
            streamBubbles.length === 0 &&
            parkedBubbles.length === 0 ? (
              <div className="muted strategy-room-loading-copy">
                {busy ? "載入中…" : "尚無訊息"}
              </div>
            ) : (
              <>
                <HistoryMessages messages={historyBefore} />
                {remotePartial ? (
                  <div className={`strategy-msg strategy-msg-assistant${remoteTyping ? " is-streaming" : ""}`}>
                    <div className="strategy-msg-role">
                      <span className={`strategy-role-badge is-${remotePartial.speakerRole || "lead"}`}>
                        {remotePartial.speakerLabel || "主導"}
                      </span>
                      {remotePartial.speakerModel ? (
                        <span className="muted"> · {remotePartial.speakerModel}</span>
                      ) : null}
                      {remotePartial.createdAt ? <ReplyClock at={remotePartial.createdAt} /> : null}
                    </div>
                    <div className="strategy-msg-body strategy-md-body">
                      <SafeLightMarkdown content={remotePartial.content || ""} streaming={remoteTyping} />
                      {remoteTyping ? <span className="stream-caret" aria-hidden /> : null}
                    </div>
                  </div>
                ) : null}
                {historyAfter.length ? <HistoryMessages messages={historyAfter} /> : null}
              </>
            )}

            {parkedBubbles.map((b) => (
              <div key={`parked-${b.key}`} className="strategy-msg strategy-msg-assistant is-streaming is-done">
                <div className="strategy-msg-role">
                  <span className={`strategy-role-badge is-${b.role}`}>{b.label}</span>
                  {b.modelId ? <span className="muted"> · {b.modelId}</span> : null}
                </div>
                <div className="strategy-msg-body strategy-md-body">
                  <SafeLightMarkdown content={b.content || ""} streaming={false} />
                </div>
              </div>
            ))}

            {outbound.map((text, i) => (
              <div key={`queued-${i}`} className="strategy-msg strategy-msg-user is-pending">
                <div className="strategy-msg-role">你（網頁）· 排隊</div>
                <pre className="strategy-msg-body">{text}</pre>
              </div>
            ))}

            {pendingUser ? (
              <div className="strategy-msg strategy-msg-user is-pending">
                <div className="strategy-msg-role">
                  {generating ? "你（網頁）· 送出中" : "你（網頁）"}
                </div>
                <pre className="strategy-msg-body">{pendingUser}</pre>
              </div>
            ) : null}

            {streamBubbles.map((b) => (
              <div key={b.key} className={`strategy-msg strategy-msg-assistant is-streaming${b.done ? " is-done" : ""}`}>
                <div className="strategy-msg-role">
                  <span className={`strategy-role-badge is-${b.role}`}>{b.label}</span>
                  {b.modelId ? <span className="muted"> · {b.modelId}</span> : null}
                </div>
                <div className="strategy-msg-body strategy-md-body">
                  {b.content.trim() ? (
                    <>
                      <SafeLightMarkdown content={b.content} streaming={!b.done} />
                      {!b.done ? <span className="stream-caret" aria-hidden /> : null}
                    </>
                  ) : !b.done ? (
                    <div className="strategy-thinking-pill" role="status" aria-live="polite">
                      <span className="strategy-thinking-icon" aria-hidden>
                        ✦
                      </span>
                      <span>思考中</span>
                      <span className="strategy-thinking-dots" aria-hidden>
                        <i />
                        <i />
                        <i />
                      </span>
                    </div>
                  ) : null}
                </div>
              </div>
            ))}

            {holdHint ? (
              <div className="strategy-stream-notice strategy-thinking-notice" role="status" aria-live="polite">
                <span className="strategy-thinking-icon" aria-hidden>
                  ✦
                </span>
                <span>{holdHint}</span>
                <span className="strategy-thinking-dots" aria-hidden>
                  <i />
                  <i />
                  <i />
                </span>
              </div>
            ) : null}
            {notices.map((n, i) => (
              <div key={`n-${i}`} className="strategy-stream-notice">
                {n}
              </div>
            ))}
            {degradedHint ? (
              <div className="strategy-stream-notice is-degraded">本回合因時限降級為純文字收尾（可能未更新記憶／派送）</div>
            ) : null}
          </div>

          {newContentHint ? (
            <div className="strategy-new-content-hint-bar">
              <button
                type="button"
                className="strategy-new-content-hint"
                onClick={onJumpToBottomHint}
              >
                有新內容 · 回到底部
              </button>
            </div>
          ) : null}

          {/* UX8：ended_ok 不得顯示斷線／失敗；其他 error（含 ended_fail／非串流）照常 */}
          {error && streamPhase !== "ended_ok" ? (
            <div
              className="strategy-room-error"
              role="alert"
              data-stream-fail={streamFailureHintVisible(streamPhase) ? "1" : "0"}
            >
              {error}
            </div>
          ) : null}

          {autopilotHitCap && !streaming && dispatchedCount === 0 ? (
            <div className="strategy-pending-banner" role="status" aria-live="polite">
              <div className="strategy-pending-banner-text">
                <strong>🛑 Autopilot 已連續推進滿 {autopilotMaxStreak} 輪安全上限，暫停自動派工</strong>
                <span className="muted">
                  主導已彙總目前進度等你確認；點右側按鈕將歸零計數並立刻繼續推進。
                </span>
              </div>
              <div className="strategy-pending-banner-actions">
                <button
                  type="button"
                  disabled={paused || busy || detail.session.status === "closed"}
                  onClick={() => {
                    void (async () => {
                      await fetch(`/api/strategy/sessions/${encodeURIComponent(sessionId)}`, {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ autopilot: true }),
                      }).catch(() => {});
                      await sendStream("繼續");
                    })();
                  }}
                >
                  ▶ 繼續再跑 {autopilotMaxStreak} 輪
                </button>
              </div>
            </div>
          ) : null}

          {pending.length > 0 ? (
            <div className="strategy-pending-banner" role="region" aria-label="待批准指令">
              <div className="strategy-pending-banner-text">
                <strong>🚀 有 {pending.length} 項待批准指令（含部署／派工）</strong>
                <span className="muted">
                  {dispatchText(pending[0]?.instruction).slice(0, 90)}
                  {dispatchText(pending[0]?.instruction).length > 90 ? "…" : ""}
                </span>
              </div>
              <div className="strategy-pending-banner-actions">
                <button
                  type="button"
                  disabled={paused || busy}
                  onClick={() => onDecideDispatch("dispatch", pending.map((p) => p.id))}
                >
                  全部批准並派給 {executorLabel}
                </button>
                <button
                  type="button"
                  className="ghost"
                  disabled={busy}
                  title="一鍵駁回並清空全部待批准指令"
                  onClick={() => {
                    if (!confirm(`確定駁回並清空這 ${pending.length} 項待批准指令？`)) return;
                    onDecideDispatch("reject", pending.map((p) => p.id));
                  }}
                >
                  🗑 全部清除
                </button>
                <button type="button" className="ghost" onClick={() => setDrawerOpen(true)}>
                  查看明細
                </button>
              </div>
            </div>
          ) : null}

          {isActivelyWorking || lastWorkedSec > 0 || latestChecklistSteps.length > 0 ? (
            <div
              className="strategy-local-running-banner strategy-work-banner"
              role="status"
              aria-live="polite"
              style={{
                marginBottom: 8,
                flexDirection: "column",
                alignItems: "stretch",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  {isActivelyWorking ? <span className="strategy-live-dot" aria-hidden /> : <span style={{ color: "#32c48d", fontWeight: 700 }}>✓</span>}
                  <span className="strategy-local-running-text">
                    {isActivelyWorking ? (
                      <>
                        ⚡ <strong>已工作 {workElapsedSec} 秒</strong> ·{" "}
                        {streaming
                          ? "主導 AI 思考與生成中…"
                          : dispatchedCount > 0
                            ? `本機終端機執行工具中（${dispatchedCount} 項）…`
                            : awaitingLeadAfterReport
                              ? "終端機已回報，主導 AI 正在分析結果並進行下一步…"
                              : "已派送給本機終端機，等待接單執行…"}
                      </>
                    ) : (
                      <>
                        <strong>已工作 {lastWorkedSec || 1} 秒</strong>
                        {latestChecklistSteps.length > 0
                          ? ` · 進度 ${latestChecklistSteps.filter((s) => s.status === "done").length} / ${latestChecklistSteps.length}`
                          : " · 本輪已完成"}
                      </>
                    )}
                  </span>
                </div>
                {latestChecklistSteps.length > 0 ? (
                  <button
                    type="button"
                    className="ghost"
                    style={{ fontSize: 12, padding: "2px 8px" }}
                    onClick={() => setStepsCollapsed((v) => !v)}
                  >
                    {stepsCollapsed ? "展開步驟" : "收合步驟"}
                  </button>
                ) : null}
              </div>

              {latestChecklistSteps.length > 0 && !stepsCollapsed ? (
                <div className="strategy-work-checklist" style={{ display: "flex", flexDirection: "column", gap: 5, paddingTop: 4, borderTop: "1px solid rgba(255,255,255,0.08)" }}>
                  {latestChecklistSteps.map((st, idx) => {
                    const icon =
                      st.status === "done"
                        ? "✓"
                        : st.status === "in_progress"
                          ? "●"
                          : st.status === "failed"
                            ? "✕"
                            : "○";
                    const label =
                      st.status === "done"
                        ? "已完成"
                        : st.status === "in_progress"
                          ? "進行中"
                          : st.status === "failed"
                            ? "失敗"
                            : "待處理";
                    const color =
                      st.status === "done"
                        ? "#32c48d"
                        : st.status === "in_progress"
                          ? "#60a5fa"
                          : st.status === "failed"
                            ? "#f87171"
                            : "var(--muted, #94a3b8)";
                    return (
                      <div
                        key={`${idx}-${st.title}`}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                          fontSize: 13,
                        }}
                      >
                        <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span style={{ color, fontWeight: 700, width: 14, textAlign: "center" }}>{icon}</span>
                          <span style={{ opacity: st.status === "done" ? 0.85 : 1 }}>{st.title}</span>
                        </span>
                        <span
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            color,
                            whiteSpace: "nowrap",
                          }}
                        >
                          {label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          {dispatchedCount > 0 && runnerStatus?.online && !streaming ? (
            <div className="strategy-local-running-banner strategy-dispatch-wait-banner" role="status" aria-live="polite">
              <span className="strategy-live-dot" aria-hidden />
              <span className="strategy-local-running-text">
                ⚡ <strong>{executorLabel}</strong>
                {runnerModel ? `（${runnerModel}）` : ""} 本機尚有{" "}
                {dispatchedCount} 項已派送、等待回報
                {runnerDir ? `（${runnerDir.split(/[\\/]/).pop()}）` : ""}
                。完成後會自動回報；若已做完卻還掛著，可清除卡住的舊單。
              </span>
              <button
                type="button"
                className="ghost"
                disabled={busy || runnerSaving}
                title="把仍顯示執行中、但已不會再跑的舊派工標成完成"
                onClick={() => {
                  if (
                    !confirm(
                      `確定清除這 ${dispatchedCount} 項未回報的派工？這不會停掉本機正在跑的程式，只是拿掉會議室的「執行中」狀態。`,
                    )
                  ) {
                    return;
                  }
                  void (async () => {
                    setRunnerSaving(true);
                    try {
                      const res = await fetch(
                        `/api/strategy/sessions/${encodeURIComponent(detail.session.id)}/dispatch`,
                        {
                          method: "POST",
                          headers: { "content-type": "application/json" },
                          body: JSON.stringify({ action: "clear_dispatched" }),
                        },
                      );
                      if (!res.ok) {
                        const err = (await res.json().catch(() => ({}))) as { error?: string };
                        setToast({ key: Date.now(), text: err.error || "清除失敗" });
                        return;
                      }
                      setToast({ key: Date.now(), text: "已清除卡住的執行中派工" });
                      void onStreamCommittedRef.current(detail.session.id);
                      void syncPullRef.current(true);
                    } catch {
                      setToast({ key: Date.now(), text: "網路異常，清除失敗" });
                    } finally {
                      setRunnerSaving(false);
                    }
                  })();
                }}
              >
                清除卡住的執行中
              </button>
            </div>
          ) : null}

          {applyingTail ? (
            <div className="strategy-runner-setup-banner" role="status" aria-live="polite">
              <span className="strategy-runner-setup-msg">
                ⏳ 正在保存本回合狀態…
              </span>
            </div>
          ) : null}

          {hostAsks.length && decisionOpen ? (
            <div
              className="strategy-decision-sheet"
              role="dialog"
              aria-label="輪到你回覆"
              aria-modal="false"
            >
              <div className="strategy-decision-sheet-head">
                <div>
                  <div className="strategy-decision-sheet-title">輪到你回覆</div>
                  <div className="strategy-decision-sheet-sub">點選項即可送出；或選「其他」自行輸入</div>
                </div>
                <button
                  type="button"
                  className="ghost strategy-decision-sheet-dismiss"
                  disabled={detail.session.status === "closed"}
                  onClick={() => closeDecisionSheet(true)}
                >
                  稍後再說
                </button>
              </div>
              <div className="strategy-decision-options" role="list">
                {hostAsks.map((ask, i) => {
                  const letter = String.fromCharCode(65 + i);
                  return (
                    <button
                      key={ask}
                      type="button"
                      role="listitem"
                      className="strategy-decision-option"
                      disabled={detail.session.status === "closed"}
                      title={ask}
                      onClick={() => sendOrQueue(ask)}
                    >
                      <span className="strategy-decision-option-letter">{letter}</span>
                      <span className="strategy-decision-option-text">{ask}</span>
                    </button>
                  );
                })}
                <button
                  type="button"
                  className={`strategy-decision-option is-other${decisionOtherMode ? " is-active" : ""}`}
                  disabled={detail.session.status === "closed"}
                  onClick={() => setDecisionOtherMode((v) => !v)}
                >
                  <span className="strategy-decision-option-letter">⋯</span>
                  <span className="strategy-decision-option-text">其他（自己輸入）</span>
                </button>
              </div>
              {decisionOtherMode ? (
                <div className="strategy-decision-other">
                  <textarea
                    value={decisionOtherText}
                    maxLength={8000}
                    rows={3}
                    disabled={detail.session.status === "closed"}
                    placeholder="輸入你的回覆（Enter 送出，Shift+Enter 換行）"
                    onChange={(e) => setDecisionOtherText(e.target.value)}
                    onKeyDown={onDecisionOtherKeyDown}
                    autoFocus
                  />
                  <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
                    <button
                      type="button"
                      className="primary"
                      disabled={!decisionOtherText.trim() || detail.session.status === "closed"}
                      onClick={() => sendOrQueue(decisionOtherText)}
                    >
                      {generating ? "排隊送出" : "送出"}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {hostAsks.length && !decisionOpen ? (
            <div className="strategy-quick-chips" aria-label="主持人建議回覆">
              {hostAsks.map((p, i) => (
                <button
                  key={p}
                  type="button"
                  className="strategy-chip"
                  title={p}
                  disabled={detail.session.status === "closed"}
                  onClick={() => sendOrQueue(p)}
                >
                  {String.fromCharCode(65 + i)}. {p}
                </button>
              ))}
              <button
                type="button"
                className="strategy-chip"
                disabled={detail.session.status === "closed"}
                onClick={() => {
                  dismissedAsksFpRef.current = "";
                  setDecisionOpen(true);
                  setDecisionOtherMode(true);
                }}
              >
                其他…
              </button>
            </div>
          ) : null}

          {!hostAsks.length && fallbackChips.length ? (
            <div className="strategy-quick-chips" aria-label="依摘要的快捷問句">
              {fallbackChips.map((p) => (
                <button
                  key={p}
                  type="button"
                  className="strategy-chip"
                  title={p}
                  disabled={streaming}
                  onClick={() => applyChip(p)}
                >
                  {p}
                </button>
              ))}
            </div>
          ) : null}

          <form className="strategy-room-composer" onSubmit={submit}>
            <textarea
              ref={textareaRef}
              value={draft}
              maxLength={8000}
              rows={3}
              disabled={detail.session.status === "closed"}
              placeholder={
                detail.session.status === "closed"
                  ? "會議室已關閉"
                  : "在會議室發言（Enter 送出，Shift+Enter 換行）"
              }
              onChange={(e) => onDraftChange(e.target.value)}
              onKeyDown={onKeyDown}
            />
            <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                每次發言會依 token 扣點
              </span>
              {generating ? (
                <>
                  <button type="submit" disabled={!draft.trim() || detail.session.status === "closed"}>
                    排隊
                  </button>
                  <button
                    type="button"
                    className="strategy-stop-btn"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      stopGeneration();
                    }}
                  >
                    停止
                  </button>
                </>
              ) : (
                <button type="submit" disabled={!draft.trim() || detail.session.status === "closed"}>
                  送出
                </button>
              )}
            </div>
          </form>
        </div>

        {drawerOpen ? (
          <aside className="strategy-room-drawer" aria-label="會議室資訊抽屜">
            <div className="modal-section">
              <h3>會議室摘要</h3>
              {detail.session.summary ? (
                <RoomSummary text={detail.session.summary} />
              ) : (
                <div className="muted" style={{ fontSize: 13 }}>
                  尚無摘要
                </div>
              )}
            </div>

            <LedgerRoadmapPanel
              ledger={detail.ledger ?? null}
              sessionName={detail.session.name || "策略會議室"}
              forceOpenSeq={roadmapOpenSeq}
              disabled={streaming || runnerSaving || detail.session.status === "closed"}
              onApplyPrompt={(prompt) => {
                applyChip(prompt);
              }}
              onClearAll={() => void clearRoadmapAll()}
              onDeleteItem={(id, title) => void deleteRoadmapItem(id, title)}
            />

            <div className="modal-section">
              <label className="strategy-auto-toggle">
                <input
                  type="checkbox"
                  checked={detail.session.autoDispatch !== false}
                  onChange={(e) => onToggleAutoDispatch(e.target.checked)}
                />
                <span>自動派送給 {executorLabel}</span>
              </label>
              <label className="strategy-auto-toggle" style={{ marginTop: 8 }}>
                <input
                  type="checkbox"
                  checked={autopilot}
                  onChange={(e) => void toggleAutopilot(e.target.checked)}
                />
                <span>
                  🚀 Autopilot 自動連續推進（上限 {autopilotMaxStreak} 輪
                  {autopilot && autopilotStreak > 0 ? `｜目前 ${autopilotStreak}/${autopilotMaxStreak}` : ""}）
                </span>
              </label>
            </div>

            <DispatchDrawer
              executorLabel={executorLabel}
              pending={pending}
              recent={detail.dispatch.filter((d) => d.status !== "pending").slice(0, 12)}
              selected={dispatchSelected}
              paused={paused}
              onToggle={toggleSelect}
              onSelectAll={() =>
                onDispatchSelectedChange(
                  dispatchSelected.size === pending.length ? new Set() : new Set(pending.map((d) => d.id)),
                )
              }
              onDecide={onDecideDispatch}
              onMarkDone={onMarkDispatchDone}
            />

            <div className="modal-section">
              <h3>主體共用記憶</h3>
              <textarea
                className="strategy-ws-memory"
                value={wsMemoryDraft}
                maxLength={4000}
                rows={3}
                placeholder="例如：只做 paper／testnet"
                onChange={(e) => onWsMemoryChange(e.target.value)}
              />
              <div className="row" style={{ justifyContent: "flex-end", marginTop: 6 }}>
                <button type="button" className="ghost" disabled={wsMemorySaving} onClick={onSaveMemory}>
                  {wsMemorySaving ? "儲存中…" : "儲存共用記憶"}
                </button>
              </div>
            </div>

            {(detail.dossier.findings.length > 0 ||
              detail.dossier.decisions.length > 0 ||
              detail.dossier.fPlan) && (
              <div className="modal-section">
                <h3>dossier 摘要</h3>
                {detail.dossier.fPlan ? (
                  <p className="strategy-dossier-line">
                    定案方案：{String((detail.dossier.fPlan as { name?: unknown }).name ?? "已定案")}
                  </p>
                ) : null}
                {detail.dossier.decisions.slice(-3).map((d, i) => (
                  <p key={`d-${i}`} className="strategy-dossier-line">
                    決策：{d}
                  </p>
                ))}
                {detail.dossier.findings.slice(-3).map((f, i) => (
                  <p key={`f-${i}`} className="strategy-dossier-line">
                    發現：{f}
                  </p>
                ))}
              </div>
            )}

            {detail.reports.length > 0 ? (
              <DrawerFold title={`報告索引（${detail.reports.length}${detail.reports.length >= 30 ? "+" : ""}）`}>
                <ul className="strategy-report-list">
                  {detail.reports.map((r) => {
                    const pinned = reportFocusIds.includes(r.id);
                    return (
                      <li key={r.id}>
                        <span className="title" title={r.title}>
                          {r.title}
                        </span>
                        <span className="strategy-report-list-actions">
                          <span className="muted">{r.chars.toLocaleString("zh-TW")} 字</span>
                          <button
                            type="button"
                            className={`ghost strategy-report-focus-btn${pinned ? " is-on" : ""}`}
                            title={
                              pinned
                                ? "取消帶入 reportFocus"
                                : `帶入 reportFocus（最多 ${REPORT_FOCUS_MAX} 份）`
                            }
                            disabled={detail.session.status === "closed"}
                            onClick={() => void pinReportFocus(r.id)}
                          >
                            {pinned ? "已帶入" : "帶入"}
                          </button>
                        </span>
                      </li>
                    );
                  })}
                </ul>
                {reportFocusIds.length > 0 ? (
                  <p className="muted strategy-fold-note">
                    下一回合將帶入正文：{reportFocusIds.length}/{REPORT_FOCUS_MAX}
                  </p>
                ) : null}
                {detail.reports.length >= 30 ? (
                  <p className="muted strategy-fold-note">這裡只列最近 30 份標題。更早的報告仍留在資料庫。</p>
                ) : null}
              </DrawerFold>
            ) : null}
          </aside>
        ) : null}
      </div>
    </section>
  );
}

type SummaryBlock = { lead: string; lines: string[] };

/** 把主持人寫成一整段的摘要拆成句子；冒號與分號後面的補充另起一行。 */
function formatRoomSummary(text: string): SummaryBlock[] {
  const sentences = text
    .replace(/\s+/g, " ")
    .split(/。+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return sentences.map((sentence) => {
    const semi = sentence.split(/；+/).map((s) => s.trim()).filter(Boolean);
    let lead = semi[0] ?? sentence;
    const lines = semi.slice(1);
    const colon = lead.indexOf("：");
    if (colon > 0 && colon <= 42) {
      const after = lead.slice(colon + 1).trim();
      lead = lead.slice(0, colon).trim();
      if (after) lines.unshift(after);
    } else if (!lines.length && lead.length > 28 && lead.includes("，")) {
      const bits = lead.split("，").map((s) => s.trim()).filter(Boolean);
      lead = bits[0] ?? lead;
      lines.push(...bits.slice(1));
    }
    return { lead, lines };
  });
}

function RoomSummary({ text }: { text: string }) {
  const blocks = formatRoomSummary(text);
  if (!blocks.length) return <p className="strategy-summary">{text}</p>;
  return (
    <ul className="strategy-summary-list">
      {blocks.map((block, i) => (
        <li key={`${i}-${block.lead.slice(0, 12)}`}>
          <div className="strategy-summary-lead">{block.lead}</div>
          {block.lines.map((line, j) => (
            <div key={j} className="strategy-summary-detail">
              {line}
            </div>
          ))}
        </li>
      ))}
    </ul>
  );
}

function DrawerFold({
  title,
  children,
  forceOpenSeq,
}: {
  title: string;
  children: ReactNode;
  forceOpenSeq?: number;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (forceOpenSeq && forceOpenSeq > 0) setOpen(true);
  }, [forceOpenSeq]);
  return (
    <div className="modal-section">
      <button
        type="button"
        className="strategy-fold-btn"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="strategy-fold-mark" aria-hidden>
          {open ? "▾" : "▸"}
        </span>
        <span>{title}</span>
      </button>
      {open ? <div className="strategy-fold-body">{children}</div> : null}
    </div>
  );
}

const PKG_STATUS_LABEL: Record<string, string> = {
  executing: "施工中",
  reviewing: "驗收中",
  accepted: "已通過",
  escalated: "僵局處理",
};

function formatLedgerMarkdown(ledger: StrategyLedger, sessionName: string): string {
  const items = ledger.items ?? [];
  const done = items.filter((i) => i.status === "done").length;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;
  const lines: string[] = [`# ${sessionName}｜路線圖進度（${done}/${items.length}，${pct}%）`];
  if (ledger.brief?.topic) lines.push(`- 主題：${ledger.brief.topic}`);
  if (ledger.currentPackage) {
    const pkg = ledger.currentPackage;
    lines.push(
      `\n## 目前工作包（${PKG_STATUS_LABEL[pkg.status] ?? pkg.status}${pkg.rejectCount > 0 ? `｜退回 ${pkg.rejectCount} 次` : ""}）`,
    );
    lines.push(`- 項目：${pkg.itemId}｜目標：${pkg.goal}`);
    if (pkg.acceptance?.length) {
      lines.push(`- 驗收標準：`);
      for (const a of pkg.acceptance) lines.push(`  - ${a}`);
    }
    if (pkg.lastRejectReason) lines.push(`- 上次退回原因：${pkg.lastRejectReason}`);
  }
  if (items.length) {
    lines.push(`\n## 項目清單`);
    for (const it of items) {
      const mark = it.status === "done" ? "[x]" : "[ ]";
      const cur = ledger.currentItemId === it.id ? "（目前）" : "";
      const tail = it.conclusion
        ? ` — ${it.conclusion}`
        : it.parkedReason
          ? ` — 暫停：${it.parkedReason}`
          : it.note
            ? ` — ${it.note}`
            : "";
      lines.push(`- ${mark} **${it.id}** ${it.title}${cur} [${LEDGER_STATUS_LABEL[it.status]}]${tail}`);
    }
  }
  if (ledger.brief?.constraints?.length) {
    lines.push(`\n## 硬性邊界`);
    for (const c of ledger.brief.constraints) lines.push(`- ${c}`);
  }
  return lines.join("\n");
}

function LocalRunnerBar(props: {
  sessionId: string;
  runnerStatus: LocalRunnerStatus | null;
  selectedDir: string;
  selectedExecutor: RunnerExecutorId;
  selectedModel: string;
  saving: boolean;
  onStatusLoaded: (s: LocalRunnerStatus) => void;
  onChangeDir: (dir: string) => void;
  onChangeExecutor: (exec: RunnerExecutorId) => void;
  onChangeModel: (model: string) => void;
  onOpenApiConnect?: () => void;
  onCopiedCmd: () => void;
}) {
  const {
    sessionId,
    runnerStatus,
    selectedDir,
    selectedExecutor,
    selectedModel,
    saving,
    onStatusLoaded,
    onChangeDir,
    onChangeExecutor,
    onChangeModel,
    onOpenApiConnect,
    onCopiedCmd,
  } = props;

  const [requestingSetup, setRequestingSetup] = useState(false);
  const [dismissedSetupId, setDismissedSetupId] = useState("");
  const [localSetupError, setLocalSetupError] = useState("");

  const setupStatus = runnerStatus?.setupStatus ?? null;
  const setupExecInfo = setupStatus
    ? (runnerStatus?.executors ?? []).find((e) => e.id === setupStatus.executor)
    : undefined;
  const setupLoginConfirmed =
    Boolean(setupStatus) &&
    (setupStatus?.state === "ready" ||
      (setupStatus?.state === "installed_needs_login" && Boolean(setupExecInfo?.authenticated)));
  const setupInProgress =
    requestingSetup ||
    setupStatus?.state === "queued" ||
    setupStatus?.state === "installing" ||
    (setupStatus?.state === "installed_needs_login" && !setupExecInfo?.authenticated);

  useEffect(() => {
    if (!setupStatus?.id || !setupLoginConfirmed || setupStatus.id === dismissedSetupId) return;
    const t = window.setTimeout(() => {
      setDismissedSetupId(setupStatus.id);
    }, 5_000);
    return () => window.clearTimeout(t);
  }, [setupStatus?.id, setupLoginConfirmed, dismissedSetupId]);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const res = await fetch("/api/strategy/runner/status", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as LocalRunnerStatus;
        if (alive) onStatusLoaded(data);
      } catch {
        /* ignore */
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), setupInProgress ? 3_000 : 5_000);
    const onVis = () => {
      if (!document.hidden) void poll();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [sessionId, onStatusLoaded, setupInProgress]);

  const folders = runnerStatus?.folders ?? [];
  const hasSelectedInList = !selectedDir || folders.some((f) => f.path === selectedDir);
  const executors = runnerStatus?.executors?.length
    ? runnerStatus.executors
    : ([
        { id: "alloyflux", label: "AlloyFlux 內建", mode: "cli", available: true },
        { id: "cursor", label: "Cursor", mode: "mailbox", available: false },
        { id: "antigravity", label: "Antigravity", mode: "mailbox", available: false },
        { id: "codex", label: "Codex", mode: "mailbox", available: false },
        { id: "claude", label: "Claude", mode: "mailbox", available: false },
      ] as LocalRunnerStatus["executors"]);
  const selectedExecInfo = executors.find((e) => e.id === selectedExecutor) ?? executors[0];

  async function triggerRunnerSetup(executor: RunnerExecutorId, action: "install" | "login") {
    setRequestingSetup(true);
    setLocalSetupError("");
    setDismissedSetupId("");
    try {
      const res = await fetch("/api/strategy/runner/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ executor, action }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        setupStatus?: LocalRunnerStatus["setupStatus"];
      };
      if (!res.ok || !data.ok) {
        setLocalSetupError(data.error || "無法送出安裝指令，請稍後再試。");
        return;
      }
      if (runnerStatus && data.setupStatus) {
        onStatusLoaded({ ...runnerStatus, setupStatus: data.setupStatus });
      }
    } catch {
      setLocalSetupError("網路異常，無法送出安裝指令。");
    } finally {
      setRequestingSetup(false);
    }
  }

  async function copyStartCommand() {
    const origin = typeof window !== "undefined" ? window.location.origin : "https://www.alloyflux.com";
    const cmd = [
      `node -e "fetch('${origin}/alloyflux-runner.mjs').then(r=>r.text()).then(t=>require('fs').writeFileSync('alloyflux-runner.mjs',t))"`,
      `node alloyflux-runner.mjs --key=sk_live_貼上你的金鑰`,
    ].join("\n");
    try {
      await navigator.clipboard.writeText(cmd);
      onCopiedCmd();
    } catch {
      /* ignore */
    }
  }

  const showSetupBanner =
    Boolean(localSetupError) ||
    Boolean(setupStatus && setupStatus.id !== dismissedSetupId && (runnerStatus?.online || setupStatus.state === "error"));

  return (
    <div className="strategy-runner-wrap" role="region" aria-label="本機代理與目標資料夾">
      <div className="strategy-runner-bar">
        {!runnerStatus?.online ? (
          <>
            <span className="strategy-runner-dot">⚪ 本機尚未連線</span>
            {onOpenApiConnect ? (
              <button
                type="button"
                className="strategy-runner-install-btn"
                title="開啟 API 金鑰與本機代理連線設定"
                onClick={onOpenApiConnect}
              >
                🔌 立即設定 API 連線
              </button>
            ) : (
              <button type="button" className="strategy-runner-install-btn" onClick={() => void copyStartCommand()}>
                📋 複製本機啟動指令
              </button>
            )}
            <span className="muted" style={{ fontSize: 11.5 }}>
              連線本機代理後，將自動顯示專案資料夾、執行引擎與模型選項
            </span>
          </>
        ) : (
          <>
            <span className="strategy-runner-dot is-online">
              {`🟢 本機已連線${runnerStatus.hostname ? `（${runnerStatus.hostname}）` : ""}`}
            </span>
            <label className="strategy-runner-field">
              <span>📁</span>
              <select
                value={selectedDir}
                title={selectedDir || "選擇本機專案資料夾"}
                onChange={(e) => onChangeDir(e.target.value)}
              >
                <option value="">{folders.length ? "自動（代理根目錄／auto）" : "尚未偵測到資料夾"}</option>
                {!hasSelectedInList && selectedDir ? (
                  <option value={selectedDir}>{selectedDir.split(/[\\/]/).pop() || selectedDir}（已儲存）</option>
                ) : null}
                {folders.map((f) => (
                  <option key={f.path} value={f.path} title={f.path}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="strategy-runner-field">
              <span>⚙️</span>
              <select
                value={selectedExecutor}
                aria-label="執行引擎"
                title="選擇收到派工指令的本機執行工具"
                onChange={(e) => onChangeExecutor(e.target.value as RunnerExecutorId)}
              >
                {executors.map((ex) => (
                  <option key={ex.id} value={ex.id}>
                    {ex.id === "alloyflux"
                      ? `${ex.label}（⚡ 免登入全自動）`
                      : `${ex.label}（${ex.mode === "cli" ? "⚡ 全自動" : "📥 信箱"}）`}
                  </option>
                ))}
              </select>
            </label>
            <label className="strategy-runner-field">
              <span>🧠</span>
              <select
                value={selectedModel}
                aria-label="本機執行模型"
                title="指定本機執行引擎使用的模型（派工時自動帶入 --model，可選低階省點模型）"
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === "__custom__") {
                    const entered = window.prompt(
                      `請輸入 ${executorDisplayName(selectedExecutor)} 要使用的模型代號（留空恢復預設）：`,
                      selectedModel,
                    );
                    if (entered !== null) onChangeModel(entered.trim());
                    return;
                  }
                  onChangeModel(v);
                }}
              >
                {(EXECUTOR_MODEL_PRESETS[selectedExecutor] ?? []).map((opt) => (
                  <option key={opt.value || "__default__"} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
                {selectedModel &&
                !(EXECUTOR_MODEL_PRESETS[selectedExecutor] ?? []).some((o) => o.value === selectedModel) ? (
                  <option value={selectedModel}>{selectedModel}（自訂）</option>
                ) : null}
                <option value="__custom__">✏️ 自訂模型代號…</option>
              </select>
            </label>
            {selectedExecInfo?.id === "alloyflux" ? (
              <span
                className="strategy-runner-builtin-pill"
                title="直接使用你連線的 AlloyFlux 金鑰與平台點數，在本機自動讀寫檔案與執行指令，免安裝、免登入任何外部工具"
              >
                ✨ 免登入・扣平台點數
              </span>
            ) : selectedExecInfo && selectedExecInfo.mode !== "cli" ? (
              <button
                type="button"
                className="strategy-runner-install-btn"
                disabled={setupInProgress}
                title={`透過已連線的本機代理一鍵安裝 ${selectedExecInfo.label} CLI，升級為全自動執行`}
                onClick={() => void triggerRunnerSetup(selectedExecInfo.id, "install")}
              >
                {setupInProgress && setupStatus?.executor === selectedExecInfo.id
                  ? `⏳ 安裝 ${selectedExecInfo.label} 中…`
                  : `⚡ 一鍵安裝並登入 ${selectedExecInfo.label}`}
              </button>
            ) : selectedExecInfo?.mode === "cli" && !selectedExecInfo.authenticated ? (
              <button
                type="button"
                className="ghost strategy-runner-login-btn"
                disabled={requestingSetup}
                title={`在本機開啟 ${selectedExecInfo.label} 登入視窗（首次使用或授權過期時點擊）`}
                onClick={() => void triggerRunnerSetup(selectedExecInfo.id, "login")}
              >
                🔑 登入
              </button>
            ) : null}
            {onOpenApiConnect ? (
              <button
                type="button"
                className="ghost strategy-runner-cmd-btn"
                title="開啟 API 金鑰與本機代理連線設定"
                onClick={onOpenApiConnect}
              >
                🔌 API 連線設定
              </button>
            ) : null}
          </>
        )}
      </div>
      {showSetupBanner ? (
        <div
          className={`strategy-runner-setup-banner${
            localSetupError || setupStatus?.state === "error"
              ? " is-error"
              : setupLoginConfirmed || setupStatus?.state === "installed_needs_login"
                ? " is-success"
                : ""
          }`}
        >
          <span className="strategy-runner-setup-msg">
            {localSetupError
              ? `⚠️ ${localSetupError}`
              : setupLoginConfirmed
                ? `✅ ${executorDisplayName(setupStatus?.executor)} 已登入！（5 秒後自動關閉）`
                : setupStatus?.state === "queued" || setupStatus?.state === "installing"
                  ? `⏳ ${setupStatus.message}`
                  : setupStatus?.state === "error"
                    ? `⚠️ ${setupStatus.message}`
                    : setupStatus?.message}
          </span>
          {!localSetupError && !setupLoginConfirmed && setupStatus?.state === "installed_needs_login" ? (
            <button
              type="button"
              className="ghost strategy-runner-setup-action"
              onClick={() => void triggerRunnerSetup(setupStatus.executor, "login")}
            >
              🔑 再開登入視窗
            </button>
          ) : null}
          {!localSetupError && setupStatus?.state === "error" ? (
            <button
              type="button"
              className="ghost strategy-runner-setup-action"
              onClick={() => void triggerRunnerSetup(setupStatus.executor, "install")}
            >
              重試安裝
            </button>
          ) : null}
          {setupStatus?.state !== "queued" && setupStatus?.state !== "installing" ? (
            <button
              type="button"
              className="ghost strategy-runner-setup-close"
              aria-label="關閉提示"
              onClick={() => {
                setLocalSetupError("");
                if (setupStatus?.id) setDismissedSetupId(setupStatus.id);
              }}
            >
              ✕
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RoadmapMiniBar({
  ledger,
  drawerOpen,
  onOpenRoadmap,
}: {
  ledger: StrategyLedger | null;
  drawerOpen: boolean;
  onOpenRoadmap: () => void;
}) {
  if (!ledger) return null;
  const items = ledger.items ?? [];
  const pkg = ledger.currentPackage;
  if (!items.length && !pkg) return null;
  const done = items.filter((i) => i.status === "done").length;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;
  const currentItem = items.find((i) => i.id === ledger.currentItemId) ?? items.find((i) => i.status === "in_progress");
  const attention = items.filter((i) => i.status === "blocked" || i.status === "parked").length;

  return (
    <button
      type="button"
      className="strategy-roadmap-minibar"
      onClick={onOpenRoadmap}
      title={drawerOpen ? "展開右側路線圖控制台" : "點擊開啟路線圖控制台"}
    >
      <span className="strategy-roadmap-minibar-label">
        {currentItem ? (
          <>
            <span className="strategy-roadmap-minibar-tag">目前主線</span>
            <strong>{currentItem.id}</strong> {currentItem.title}
          </>
        ) : pkg ? (
          <>
            <span className="strategy-roadmap-minibar-tag">目前工作包</span>
            {pkg.goal}
          </>
        ) : done === items.length && items.length > 0 ? (
          <>
            <span className="strategy-roadmap-minibar-tag is-done">全部完成</span>
            共 {items.length} 項已結案
          </>
        ) : (
          <>
            <span className="strategy-roadmap-minibar-tag">路線圖</span>
            共 {items.length} 項
          </>
        )}
      </span>
      <span className="strategy-roadmap-minibar-right">
        {attention > 0 ? <span className="strategy-roadmap-minibar-warn">卡住/暫停 {attention}</span> : null}
        {items.length > 0 ? (
          <>
            <span className="strategy-roadmap-minibar-bar" aria-hidden>
              <i style={{ width: `${pct}%` }} />
            </span>
            <span className="strategy-roadmap-minibar-pct">
              {done}/{items.length}
            </span>
          </>
        ) : null}
        <span className="strategy-roadmap-minibar-cta">路線圖 ▸</span>
      </span>
    </button>
  );
}

type RoadmapFilter = "all" | "active" | "attention" | "done";

function LedgerRoadmapPanel({
  ledger,
  sessionName,
  forceOpenSeq,
  disabled,
  onApplyPrompt,
  onClearAll,
  onDeleteItem,
}: {
  ledger: StrategyLedger | null;
  sessionName: string;
  forceOpenSeq?: number;
  disabled?: boolean;
  onApplyPrompt: (prompt: string) => void;
  onClearAll?: () => void;
  onDeleteItem?: (id: string, title: string) => void;
}) {
  const [filter, setFilter] = useState<RoadmapFilter>("all");
  const [copiedReport, setCopiedReport] = useState(false);

  if (!ledger) {
    return (
      <DrawerFold title="路線圖進度" forceOpenSeq={forceOpenSeq}>
        <p className="muted" style={{ fontSize: 12, margin: 0 }}>
          載入中…
        </p>
      </DrawerFold>
    );
  }
  if (!ledger.items?.length && !ledger.brief && !ledger.currentPackage) {
    return (
      <DrawerFold title="路線圖進度" forceOpenSeq={forceOpenSeq}>
        <p className="muted" style={{ fontSize: 12, margin: 0 }}>
          尚無路線圖。討論定案後由主持人排項目；完成時由主持人打勾，你也可以點項目直接下指令。
        </p>
      </DrawerFold>
    );
  }
  const items = ledger.items ?? [];
  const done = items.filter((i) => i.status === "done").length;
  const activeCount = items.filter((i) => i.status === "todo" || i.status === "in_progress").length;
  const attentionCount = items.filter((i) => i.status === "blocked" || i.status === "parked").length;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;

  const children = new Map<string, StrategyLedgerItem[]>();
  const roots: StrategyLedgerItem[] = [];
  const ids = new Set(items.map((i) => i.id));
  for (const it of items) {
    if (it.parentId && ids.has(it.parentId)) {
      const arr = children.get(it.parentId) ?? [];
      arr.push(it);
      children.set(it.parentId, arr);
    } else {
      roots.push(it);
    }
  }
  const pkg = ledger.currentPackage;
  const rows: { item: StrategyLedgerItem; depth: number }[] = [];
  const walk = (it: StrategyLedgerItem, depth: number) => {
    rows.push({ item: it, depth });
    for (const c of children.get(it.id) ?? []) walk(c, depth + 1);
  };
  for (const r of roots) walk(r, 0);

  const visibleRows = rows.filter(({ item }) => {
    if (filter === "active") return item.status === "todo" || item.status === "in_progress";
    if (filter === "attention") return item.status === "blocked" || item.status === "parked";
    if (filter === "done") return item.status === "done";
    return true;
  });

  async function copyReport() {
    if (!ledger) return;
    try {
      await navigator.clipboard.writeText(formatLedgerMarkdown(ledger, sessionName));
      setCopiedReport(true);
      setTimeout(() => setCopiedReport(false), 1500);
    } catch {
      /* ignore */
    }
  }

  return (
    <DrawerFold
      title={items.length ? `路線圖進度（${done}/${items.length} · ${pct}%）` : "路線圖進度"}
      forceOpenSeq={forceOpenSeq}
    >
      <div className="strategy-roadmap-head">
        <div className="strategy-roadmap-progress" aria-label={`總進度 ${pct}%`}>
          <div className="strategy-roadmap-progress-bar">
            <i style={{ width: `${pct}%` }} />
          </div>
          <span className="muted" style={{ fontSize: 11 }}>
            完成 {done}/{items.length}（{pct}%）
          </span>
        </div>
        <div className="row" style={{ gap: 4 }}>
          <button type="button" className="ghost strategy-roadmap-copy-btn" onClick={() => void copyReport()}>
            {copiedReport ? "已複製 ✓" : "📋 複製報告"}
          </button>
          {items.length > 0 && onClearAll ? (
            <button
              type="button"
              className="ghost strategy-roadmap-copy-btn"
              disabled={disabled}
              title="一鍵清空右側全部路線圖項目（不扣 Token）"
              onClick={onClearAll}
            >
              🗑 清空
            </button>
          ) : null}
        </div>
      </div>

      {pkg ? (
        <div className={`strategy-pkg-card status-${pkg.status}`}>
          <div className="strategy-pkg-head">
            <span className="strategy-pkg-badge">{PKG_STATUS_LABEL[pkg.status] ?? pkg.status}</span>
            <span className="strategy-pkg-id">{pkg.itemId}</span>
            {pkg.rejectCount > 0 ? <span className="strategy-pkg-reject">退回 {pkg.rejectCount} 次</span> : null}
          </div>
          <div className="strategy-pkg-goal">{pkg.goal}</div>
          {pkg.lastRejectReason ? (
            <div className="strategy-pkg-reason">上次退回：{pkg.lastRejectReason}</div>
          ) : null}
          {pkg.acceptance?.length ? (
            <ul className="strategy-pkg-acceptance">
              {pkg.acceptance.map((a, idx) => (
                <li key={idx}>{a}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {items.length > 0 ? (
        <div className="strategy-ledger-filters" role="tablist" aria-label="篩選路線圖項目">
          <button
            type="button"
            className={`ghost${filter === "all" ? " is-active" : ""}`}
            onClick={() => setFilter("all")}
          >
            全部 {items.length}
          </button>
          <button
            type="button"
            className={`ghost${filter === "active" ? " is-active" : ""}`}
            onClick={() => setFilter("active")}
          >
            未完成 {activeCount}
          </button>
          {attentionCount > 0 ? (
            <button
              type="button"
              className={`ghost${filter === "attention" ? " is-active" : ""}`}
              onClick={() => setFilter("attention")}
            >
              卡住/暫停 {attentionCount}
            </button>
          ) : null}
          <button
            type="button"
            className={`ghost${filter === "done" ? " is-active" : ""}`}
            onClick={() => setFilter("done")}
          >
            已完成 {done}
          </button>
        </div>
      ) : null}

      {visibleRows.length ? (
        <ul className="strategy-ledger-list" aria-label="路線圖項目">
          {visibleRows.map(({ item, depth }) => {
            const current = ledger.currentItemId === item.id;
            const checked = item.status === "done";
            return (
              <li
                key={item.id}
                className={`strategy-ledger-item status-${item.status}${current ? " is-current" : ""}`}
                style={{ paddingLeft: depth * 14 }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled
                  readOnly
                  tabIndex={-1}
                  aria-label={`${item.title}（${LEDGER_STATUS_LABEL[item.status]}）`}
                />
                <div className="strategy-ledger-body">
                  <div className="strategy-ledger-title">
                    <span className="id">{item.id}</span>
                    <span>{item.title}</span>
                    {current ? <span className="strategy-ledger-now">目前</span> : null}
                  </div>
                  <div className="strategy-ledger-meta muted">
                    {LEDGER_STATUS_LABEL[item.status]}
                    {item.conclusion ? `｜${item.conclusion}` : item.note ? `｜${item.note}` : ""}
                    {item.parkedReason ? `｜暫停：${item.parkedReason}` : ""}
                    {item.resumeTrigger ? `｜恢復條件：${item.resumeTrigger}` : ""}
                  </div>
                  <div className="strategy-ledger-actions">
                    <button
                      type="button"
                      className="ghost"
                      disabled={disabled}
                      onClick={() =>
                        onApplyPrompt(`針對 ${item.id}（${item.title}），目前進度、證據與缺口是什麼？`)
                      }
                    >
                      問進度
                    </button>
                    {!checked && !current ? (
                      <button
                        type="button"
                        className="ghost"
                        disabled={disabled}
                        onClick={() =>
                          onApplyPrompt(
                            `請把目前工作包切到 ${item.id}（${item.title}），並給出最小可驗收步驟。`,
                          )
                        }
                      >
                        {item.status === "parked" || item.status === "blocked" ? "恢復並切到這項" : "切到這項"}
                      </button>
                    ) : null}
                    {checked ? (
                      <button
                        type="button"
                        className="ghost"
                        disabled={disabled}
                        onClick={() =>
                          onApplyPrompt(
                            `針對已結案的 ${item.id}（${item.title}），請對照原始規格確認哪些已驗證、哪些不能宣稱。`,
                          )
                        }
                      >
                        抽查驗收
                      </button>
                    ) : null}
                    {onDeleteItem ? (
                      <button
                        type="button"
                        className="ghost"
                        disabled={disabled}
                        title={`刪除 ${item.id}（不扣 Token）`}
                        onClick={() => onDeleteItem(item.id, item.title)}
                      >
                        ✕ 刪除
                      </button>
                    ) : null}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : items.length > 0 ? (
        <p className="muted" style={{ fontSize: 12, margin: "6px 0 0" }}>
          此篩選條件下沒有項目。
        </p>
      ) : null}

      {ledger.brief &&
      (ledger.brief.topic ||
        ledger.brief.requirements?.length ||
        ledger.brief.constraints?.length ||
        ledger.brief.problems?.length) ? (
        <details className="strategy-ledger-subfold">
          <summary>專案目標與硬性邊界</summary>
          {ledger.brief.topic ? <p className="strategy-ledger-topic">主題：{ledger.brief.topic}</p> : null}
          {ledger.brief.requirements?.length ? (
            <div className="strategy-brief-group">
              <div className="muted">核心需求</div>
              <ul>
                {ledger.brief.requirements.map((r, idx) => (
                  <li key={idx}>{r}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {ledger.brief.constraints?.length ? (
            <div className="strategy-brief-group">
              <div className="muted">硬性邊界</div>
              <ul>
                {ledger.brief.constraints.map((c, idx) => (
                  <li key={idx}>{c}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {ledger.brief.problems?.length ? (
            <div className="strategy-brief-group">
              <div className="muted">已知問題</div>
              <ul>
                {ledger.brief.problems.map((p, idx) => (
                  <li key={idx}>{p}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </details>
      ) : null}

      {ledger.log?.length ? (
        <details className="strategy-ledger-subfold">
          <summary>帳本變更紀錄（最近 {ledger.log.length} 筆）</summary>
          <ul className="strategy-ledger-log">
            {[...ledger.log].reverse().map((entry, idx) => (
              <li key={idx}>{entry}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </DrawerFold>
  );
}

function formatDispatchPhaseMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  return `${Math.max(0, Math.round(ms))}ms`;
}

function dispatchTimelineLabel(d: StrategyDispatchItem): string {
  const dur = d.durations;
  return `排隊 ${formatDispatchPhaseMs(dur?.queueMs)} · 啟動 ${formatDispatchPhaseMs(dur?.startupMs)} · 執行 ${formatDispatchPhaseMs(dur?.runMs)}`;
}

function DispatchDrawer(props: {
  executorLabel: string;
  pending: StrategyDispatchItem[];
  recent: StrategyDispatchItem[];
  selected: Set<string>;
  paused: boolean;
  onToggle: (id: string, checked: boolean) => void;
  onSelectAll: () => void;
  onDecide: (action: "dispatch" | "reject") => void;
  onMarkDone: (id: string) => void;
}) {
  const { executorLabel, pending, recent, selected, paused, onToggle, onSelectAll, onDecide, onMarkDone } = props;
  if (!pending.length && !recent.length) return null;
  return (
    <DrawerFold title={`待派送給 ${executorLabel}${pending.length ? `（${pending.length}）` : ""}`}>
      {paused ? (
        <p className="muted" style={{ fontSize: 12 }}>
          會議室暫停中，無法新派送；仍可駁回或標記完成。
        </p>
      ) : null}
      {pending.length > 0 ? (
        <>
          <ul className="strategy-dispatch-list">
            {pending.map((d) => (
              <li key={d.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={selected.has(d.id)}
                    onChange={(e) => onToggle(d.id, e.target.checked)}
                  />
                  <span>{dispatchText(d.instruction)}</span>
                </label>
              </li>
            ))}
          </ul>
          <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: "wrap" }}>
            <button type="button" className="ghost" onClick={onSelectAll}>
              {selected.size === pending.length ? "取消全選" : "全選"}
            </button>
            <button type="button" disabled={!selected.size || paused} onClick={() => onDecide("dispatch")}>
              派給 {executorLabel}
            </button>
            <button type="button" className="ghost" disabled={!selected.size} onClick={() => onDecide("reject")}>
              駁回
            </button>
          </div>
        </>
      ) : null}
      {recent.length > 0 ? (
        <ul className="strategy-dispatch-list strategy-dispatch-history">
          {recent.map((d) => (
            <li key={d.id} style={{ flexWrap: "wrap" }}>
              <span className={`strategy-dispatch-chip is-${d.status}`}>{DISPATCH_STATUS_LABEL[d.status]}</span>
              <span style={{ flex: 1, minWidth: 0 }}>{dispatchText(d.instruction)}</span>
              {d.status === "dispatched" ? (
                <button type="button" className="ghost" onClick={() => onMarkDone(d.id)}>
                  標記完成
                </button>
              ) : null}
              <span className="muted" style={{ flexBasis: "100%", fontSize: 11, marginTop: 2 }}>
                {dispatchTimelineLabel(d)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </DrawerFold>
  );
}
