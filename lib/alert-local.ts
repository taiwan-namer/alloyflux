/**
 * 本機／可注入告警聚合與通知出口（SEC18）。
 * - 預設停用；無真實外送 adapter（呼叫端必須注入 notifier 才會送）。
 * - 門檻／時鐘／notifier 皆可注入；正式告警政策不由此檔寫死為「已啟用」。
 * - 閘門回應仍由產品路徑決定；emit 失敗不得向外拋以改寫來源結果。
 */

export type AlertCategory = "cost" | "error_rate" | "abnormal_login" | "traffic";

export type AlertClock = { now(): number };

export type AlertNotifyPayload = {
  eventId: string;
  category: AlertCategory;
  sourceId: string;
  code?: string;
  aggregatedCount: number;
  atMs: number;
};

export type AlertNotifier = {
  notify(payload: AlertNotifyPayload): Promise<void>;
};

export type AlertEmitInput = {
  category: AlertCategory;
  sourceId: string;
  code?: string;
  /** 僅允許非機密純量；含憑證鍵名會被丟棄 */
  meta?: Record<string, unknown>;
};

export type AlertDeliveryStatus = "sent" | "suppressed" | "disabled" | "failed";

export type AlertEmitResult = {
  delivery: AlertDeliveryStatus;
  attempts: number;
  eventId: string | null;
  lastError?: string;
};

export type AlertLocalDeps = {
  /** 預設 false：未顯式啟用則不送 */
  enabled?: boolean;
  clock?: AlertClock;
  /** 同類同來源聚合窗；僅在啟用時生效。測試常用 60_000；非正式政策 */
  windowMs?: number;
  /** 單次觸發之最大發送嘗試；測試常用 3；非正式政策 */
  maxAttempts?: number;
  notifier?: AlertNotifier | null;
};

const SECRET_KEY =
  /pass(word)?|secret|token|api[_-]?key|authorization|cookie|credential|bearer|sk_|ak_hmac/i;

type WindowEntry = {
  windowStartMs: number;
  eventId: string;
  count: number;
};

const systemClock: AlertClock = { now: () => Date.now() };

function sanitizeSourceId(sourceId: string): string {
  const s = sourceId.trim();
  if (!s) return "source:unknown";
  // 避免把疑似金鑰字串當來源 id 外送
  if (SECRET_KEY.test(s) || s.startsWith("sk_") || s.includes("ak_hmac")) return "source:redacted";
  return s.slice(0, 256);
}

function sanitizeMeta(
  meta: Record<string, unknown> | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (!meta) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (SECRET_KEY.test(k)) continue;
    if (v === null || typeof v === "boolean" || typeof v === "number") {
      out[k] = v as number | boolean | null;
      continue;
    }
    if (typeof v === "string") {
      if (SECRET_KEY.test(v) || v.startsWith("sk_") || v.includes("ak_hmac")) continue;
      out[k] = v.slice(0, 256);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export type AlertLocal = {
  emit(input: AlertEmitInput): Promise<AlertEmitResult>;
  /** 測試觀測：歷次 emit 結果（含 suppressed／disabled） */
  readonly results: readonly AlertEmitResult[];
  /** 測試觀測：實際呼叫 notifier 的 payload（成功或最終失敗前的各次嘗試不重複列 payload，僅成功送達列） */
  readonly delivered: readonly AlertNotifyPayload[];
  reset(): void;
};

/**
 * 建立可注入告警匯流排。產品預設請用 {@link createDisabledProductAlertLocal}。
 */
export function createAlertLocal(deps: AlertLocalDeps = {}): AlertLocal {
  const enabled = deps.enabled === true;
  const clock = deps.clock ?? systemClock;
  const windowMs = Math.max(1, deps.windowMs ?? 60_000);
  const maxAttempts = Math.max(1, deps.maxAttempts ?? 3);
  const notifier = deps.notifier ?? null;

  const windows = new Map<string, WindowEntry>();
  const results: AlertEmitResult[] = [];
  const delivered: AlertNotifyPayload[] = [];
  let seq = 0;

  async function emit(input: AlertEmitInput): Promise<AlertEmitResult> {
    if (!enabled || !notifier) {
      const r: AlertEmitResult = { delivery: "disabled", attempts: 0, eventId: null };
      results.push(r);
      return r;
    }

    const category = input.category;
    const sourceId = sanitizeSourceId(input.sourceId);
    const now = clock.now();
    const key = `${category}\0${sourceId}`;
    const existing = windows.get(key);
    if (existing && now - existing.windowStartMs < windowMs) {
      existing.count += 1;
      const r: AlertEmitResult = {
        delivery: "suppressed",
        attempts: 0,
        eventId: existing.eventId,
      };
      results.push(r);
      return r;
    }

    const eventId = `al_${category}_${now}_${++seq}`;
    const payload: AlertNotifyPayload = {
      eventId,
      category,
      sourceId,
      code: input.code,
      aggregatedCount: 1,
      atMs: now,
    };
    // meta 僅供內部／未來擴充；不進入 notify payload，避免誤送
    void sanitizeMeta(input.meta);

    let attempts = 0;
    let lastError: string | undefined;
    while (attempts < maxAttempts) {
      attempts += 1;
      try {
        await notifier.notify(payload);
        windows.set(key, { windowStartMs: now, eventId, count: 1 });
        delivered.push(payload);
        const r: AlertEmitResult = { delivery: "sent", attempts, eventId };
        results.push(r);
        return r;
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
      }
    }

    windows.set(key, { windowStartMs: now, eventId, count: 1 });
    const r: AlertEmitResult = {
      delivery: "failed",
      attempts,
      eventId,
      lastError,
    };
    results.push(r);
    return r;
  }

  return {
    emit,
    get results() {
      return results;
    },
    get delivered() {
      return delivered;
    },
    reset() {
      windows.clear();
      results.length = 0;
      delivered.length = 0;
      seq = 0;
    },
  };
}

/** 產品正式路徑預設：停用且無 notifier（真實外送 adapter 不提供） */
export function createDisabledProductAlertLocal(): AlertLocal {
  return createAlertLocal({ enabled: false, notifier: null });
}

/**
 * 產品接線用：吞掉一切錯誤，確保告警不得改寫來源 HTTP 結果。
 */
export async function emitProductAlert(
  alerts: AlertLocal | undefined | null,
  input: AlertEmitInput,
): Promise<void> {
  if (!alerts) return;
  try {
    await alerts.emit(input);
  } catch {
    /* 告警路徑 fail-open：不影響閘門回應 */
  }
}
