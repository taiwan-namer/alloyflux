/**
 * GPTS1｜一般聊天 GPT 分段計時（本機記錄，不外送）。
 *
 * - 前端／後端各用自身單調時鐘；區間只在同一 trace 內相減，不跨程序相減。
 * - 未發生事件 → "unavailable"；搜尋未執行 → "skipped"；不以 0 代替。
 * - 只記事件名、相對時間、狀態與匿名請求 id；不含訊息正文、憑證或來源網址。
 * - 「畫面提交」＝React commit 後的 layout effect；「繪製機會」＝其後下一個 rAF 回呼；皆非人眼實測。
 */

export type LatencyClock = { now(): number };
export type LatencyRaf = (cb: () => void) => unknown;
export type LatencyTerminal = "completed" | "aborted" | "error";
export type LatencyDuration = number | "unavailable" | "skipped";

export const GPT_LATENCY_HEADER = "x-gpt-latency-id";

export const SERVER_LATENCY_EVENTS = [
  "server_received",
  "context_start",
  "context_end",
  "search_start",
  "search_end",
  "upstream_call_start",
  "upstream_first_text",
  "server_first_text_forward",
  "stream_end",
] as const;
export type ServerLatencyEvent = (typeof SERVER_LATENCY_EVENTS)[number];

export const CLIENT_LATENCY_EVENTS = [
  "user_submit",
  "browser_first_text",
  "first_text_commit",
  "first_paint_opportunity",
  "stream_end",
  "final_commit",
] as const;
export type ClientLatencyEvent = (typeof CLIENT_LATENCY_EVENTS)[number];

export type LatencyEventRecord = { rid: string; name: string; at: number; status?: LatencyTerminal };

const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function newLatencyRequestId(): string {
  return crypto.randomUUID();
}

/** 只接受 UUID 形狀；其餘一律重發，避免把任意字串帶進記錄 */
export function acceptLatencyRequestId(raw: string | null | undefined): string {
  const v = raw?.trim() ?? "";
  return REQUEST_ID_RE.test(v) ? v.toLowerCase() : newLatencyRequestId();
}

export function monotonicClock(): LatencyClock {
  return { now: () => performance.now() };
}

/** 首字判定：僅非空白回答文字；stage／source／thinking／心跳／metadata 不算 */
export function isAnswerTextEvent(ev: unknown): boolean {
  if (!ev || typeof ev !== "object") return false;
  const e = ev as { type?: unknown; text?: unknown };
  return e.type === "text" && typeof e.text === "string" && e.text.trim() !== "";
}

function span(a: number | undefined, b: number | undefined): LatencyDuration {
  return a === undefined || b === undefined ? "unavailable" : b - a;
}

class LatencyTrace<E extends string> {
  readonly rid: string;
  readonly events: LatencyEventRecord[] = [];
  private readonly at = new Map<string, number>();
  private readonly origin: number;
  terminal: LatencyTerminal | null = null;

  constructor(
    rid: string,
    protected readonly clock: LatencyClock,
    origin?: number,
  ) {
    this.rid = rid;
    this.origin = origin ?? clock.now();
  }

  /** 每個事件只記第一次 */
  mark(name: E, at?: number): boolean {
    if (this.at.has(name)) return false;
    const t = (at ?? this.clock.now()) - this.origin;
    this.at.set(name, t);
    this.events.push({ rid: this.rid, name, at: t });
    return true;
  }

  has(name: E): boolean {
    return this.at.has(name);
  }

  time(name: E): number | undefined {
    return this.at.get(name);
  }

  /** 終態唯一：第一次呼叫生效，之後回傳 false */
  finishTrace(status: LatencyTerminal): boolean {
    if (this.terminal) return false;
    this.terminal = status;
    this.events.push({ rid: this.rid, name: "terminal", at: this.clock.now() - this.origin, status });
    return true;
  }

  eventTable(names: readonly E[]): Record<string, number | "unavailable"> {
    const out: Record<string, number | "unavailable"> = {};
    for (const n of names) out[n] = this.at.get(n) ?? "unavailable";
    return out;
  }
}

// ── 伺服器 ───────────────────────────────────────────────

export type ServerLatencySummary = {
  rid: string;
  side: "server";
  terminal: LatencyTerminal | "unavailable";
  search: "ran" | "skipped" | "unavailable";
  events: Record<string, number | "unavailable">;
  log: LatencyEventRecord[];
  durations: {
    context_ms: LatencyDuration;
    search_ms: LatencyDuration;
    upstream_first_text_wait_ms: LatencyDuration;
    forward_gap_ms: LatencyDuration;
    upstream_stream_ms: LatencyDuration;
  };
};

export type ServerGptLatency = {
  readonly active: boolean;
  readonly rid: string | null;
  mark(name: ServerLatencyEvent): void;
  skipSearch(): void;
  finish(status: LatencyTerminal): void;
  summary(): ServerLatencySummary | null;
};

export const NOOP_SERVER_LATENCY: ServerGptLatency = {
  active: false,
  rid: null,
  mark() {},
  skipSearch() {},
  finish() {},
  summary: () => null,
};

export type ServerLatencySink = (summary: ServerLatencySummary) => void;

export type ServerLatencyOptions = {
  /** 未指定＝讀 GPT_LATENCY（"0" 關閉，其餘開啟） */
  enabled?: boolean;
  clock?: LatencyClock;
  sink?: ServerLatencySink;
};

export function isServerGptLatencyEnabled(opts?: ServerLatencyOptions): boolean {
  if (typeof opts?.enabled === "boolean") return opts.enabled;
  return process.env.GPT_LATENCY !== "0";
}

class ServerTrace extends LatencyTrace<ServerLatencyEvent> implements ServerGptLatency {
  readonly active = true;
  private searchSkipped = false;

  constructor(
    rid: string,
    clock: LatencyClock,
    receivedAt: number,
    private readonly sink: ServerLatencySink,
  ) {
    super(rid, clock, receivedAt);
    this.mark("server_received", receivedAt);
  }

  skipSearch(): void {
    if (!this.has("search_start")) this.searchSkipped = true;
  }

  finish(status: LatencyTerminal): void {
    if (this.finishTrace(status)) this.sink(this.summary());
  }

  summary(): ServerLatencySummary {
    const t = (n: ServerLatencyEvent) => this.time(n);
    return {
      rid: this.rid,
      side: "server",
      terminal: this.terminal ?? "unavailable",
      search: this.searchSkipped ? "skipped" : this.has("search_start") ? "ran" : "unavailable",
      events: this.eventTable(SERVER_LATENCY_EVENTS),
      log: this.events.map((e) => ({ ...e })),
      durations: {
        context_ms: span(t("context_start"), t("context_end")),
        search_ms: this.searchSkipped ? "skipped" : span(t("search_start"), t("search_end")),
        upstream_first_text_wait_ms: span(t("upstream_call_start"), t("upstream_first_text")),
        forward_gap_ms: span(t("upstream_first_text"), t("server_first_text_forward")),
        upstream_stream_ms: span(t("upstream_call_start"), t("stream_end")),
      },
    };
  }
}

export function createServerGptLatency(input: {
  isGpt: boolean;
  requestIdHeader: string | null;
  receivedAt: number;
  options?: ServerLatencyOptions;
}): ServerGptLatency {
  if (!input.isGpt || !isServerGptLatencyEnabled(input.options)) return NOOP_SERVER_LATENCY;
  const clock = input.options?.clock ?? monotonicClock();
  const sink = input.options?.sink ?? pushLocalLatencyRecord;
  return new ServerTrace(acceptLatencyRequestId(input.requestIdHeader), clock, input.receivedAt, sink);
}

// ── 瀏覽器 ───────────────────────────────────────────────

export type ClientLatencySummary = {
  rid: string;
  side: "client";
  terminal: LatencyTerminal | "unavailable";
  events: Record<string, number | "unavailable">;
  log: LatencyEventRecord[];
  durations: {
    submit_to_first_text_ms: LatencyDuration;
    first_text_to_commit_ms: LatencyDuration;
    commit_to_paint_opportunity_ms: LatencyDuration;
    submit_to_stream_end_ms: LatencyDuration;
    stream_end_to_final_commit_ms: LatencyDuration;
  };
};

export type ClientGptLatency = {
  readonly active: boolean;
  readonly rid: string | null;
  requestHeaders(): Record<string, string>;
  submit(): void;
  /** 每個 NDJSON 事件呼叫一次；僅非空回答文字會記 browser_first_text */
  observeStreamEvent(ev: unknown): void;
  /** typewriter 把回答文字交給 setState 時呼叫；首段非空才武裝 commit 觀察 */
  onAnswerTextFlushed(chunk: string): void;
  /** 每次 React commit（layout effect）呼叫；回傳 true＝已記最後提交，可停止觀察 */
  onCommit(): boolean;
  streamEnd(): void;
  /** 設定終態並武裝「最後畫面提交」 */
  finish(status: LatencyTerminal): void;
  summary(): ClientLatencySummary | null;
};

export const NOOP_CLIENT_LATENCY: ClientGptLatency = {
  active: false,
  rid: null,
  requestHeaders: () => ({}),
  submit() {},
  observeStreamEvent() {},
  onAnswerTextFlushed() {},
  onCommit: () => true,
  streamEnd() {},
  finish() {},
  summary: () => null,
};

export type ClientLatencySink = (trace: ClientGptLatency) => void;

export type ClientLatencyOptions = {
  /** 未指定＝讀 NEXT_PUBLIC_GPT_LATENCY（"0" 關閉，其餘開啟） */
  enabled?: boolean;
  clock?: LatencyClock;
  raf?: LatencyRaf;
  sink?: ClientLatencySink;
  requestId?: string;
};

export function isClientGptLatencyEnabled(opts?: ClientLatencyOptions): boolean {
  if (typeof opts?.enabled === "boolean") return opts.enabled;
  return process.env.NEXT_PUBLIC_GPT_LATENCY !== "0";
}

class ClientTrace extends LatencyTrace<ClientLatencyEvent> implements ClientGptLatency {
  readonly active = true;
  private firstCommitArmed = false;
  private finalCommitArmed = false;

  constructor(
    rid: string,
    clock: LatencyClock,
    private readonly raf: LatencyRaf,
    private readonly sink: ClientLatencySink,
  ) {
    super(rid, clock);
  }

  requestHeaders(): Record<string, string> {
    return { [GPT_LATENCY_HEADER]: this.rid };
  }

  submit(): void {
    this.mark("user_submit");
  }

  observeStreamEvent(ev: unknown): void {
    if (isAnswerTextEvent(ev)) this.mark("browser_first_text");
  }

  onAnswerTextFlushed(chunk: string): void {
    if (this.has("first_text_commit") || this.firstCommitArmed) return;
    if (chunk.trim() !== "") this.firstCommitArmed = true;
  }

  onCommit(): boolean {
    if (this.firstCommitArmed) {
      this.firstCommitArmed = false;
      if (this.mark("first_text_commit")) {
        this.raf(() => {
          this.mark("first_paint_opportunity");
        });
      }
    }
    if (this.finalCommitArmed) {
      this.finalCommitArmed = false;
      this.mark("final_commit");
    }
    return this.has("final_commit");
  }

  streamEnd(): void {
    this.mark("stream_end");
  }

  finish(status: LatencyTerminal): void {
    if (!this.finishTrace(status)) return;
    this.finalCommitArmed = true;
    this.sink(this);
  }

  summary(): ClientLatencySummary {
    const t = (n: ClientLatencyEvent) => this.time(n);
    return {
      rid: this.rid,
      side: "client",
      terminal: this.terminal ?? "unavailable",
      events: this.eventTable(CLIENT_LATENCY_EVENTS),
      log: this.events.map((e) => ({ ...e })),
      durations: {
        submit_to_first_text_ms: span(t("user_submit"), t("browser_first_text")),
        first_text_to_commit_ms: span(t("browser_first_text"), t("first_text_commit")),
        commit_to_paint_opportunity_ms: span(t("first_text_commit"), t("first_paint_opportunity")),
        submit_to_stream_end_ms: span(t("user_submit"), t("stream_end")),
        stream_end_to_final_commit_ms: span(t("stream_end"), t("final_commit")),
      },
    };
  }
}

export function createClientGptLatency(isGpt: boolean, opts?: ClientLatencyOptions): ClientGptLatency {
  if (!isGpt || !isClientGptLatencyEnabled(opts)) return NOOP_CLIENT_LATENCY;
  const raf =
    opts?.raf ??
    (typeof requestAnimationFrame === "function"
      ? (cb: () => void) => requestAnimationFrame(cb)
      : (cb: () => void) => setTimeout(cb, 0));
  return new ClientTrace(
    opts?.requestId ? acceptLatencyRequestId(opts.requestId) : newLatencyRequestId(),
    opts?.clock ?? monotonicClock(),
    raf,
    opts?.sink ?? pushLocalLatencyRecord,
  );
}

// ── 本機環狀緩衝（僅程序記憶體；不送出） ─────────────────

const LOCAL_RING_MAX = 50;
type LocalRingEntry = ServerLatencySummary | ClientGptLatency;
const RING_KEY = "__GPT_LATENCY__";

function pushLocalLatencyRecord(rec: LocalRingEntry): void {
  const g = globalThis as unknown as Record<string, LocalRingEntry[] | undefined>;
  const ring = (g[RING_KEY] ??= []);
  ring.push(rec);
  if (ring.length > LOCAL_RING_MAX) ring.splice(0, ring.length - LOCAL_RING_MAX);
}
