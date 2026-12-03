/**
 * 跨實例共享限流產品接點（SEC8／WP-I 應用側）。
 * - local：不走此後端（產品維持既有單程序預留）。
 * - shared：必須注入 SharedRateLimitBackend；缺失／拋錯 → 拒絕（不得靜默退回程序內額度）。
 * 合成 adapter 僅證明契約；不宣稱真實 Redis／兩程序原子性。
 */

export type SharedLimiterClock = { now(): number };

export type SharedConsumeInput = {
  /** 身分／額度鍵（沿用 freeQuotaBucketId） */
  key: string;
  limit: number;
  windowMs: number;
  cost?: number;
  /** 帳本已用（與 in-flight 一併計入原子檢查） */
  used?: number;
};

export type SharedConsumeFailReason = "limit" | "backend_missing" | "backend_error";

export type SharedConsumeResult =
  | { ok: true; remaining: number; resetAtMs: number }
  | {
      ok: false;
      reason: SharedConsumeFailReason;
      remaining?: number;
      resetAtMs?: number;
    };

/**
 * 共享後端契約：單次呼叫內完成「檢查＋扣用＋視窗到期」原子語意。
 * 禁止以分離 read/write 冒充；正式 adapter 未提供時產品不得假裝已跨實例。
 */
export type SharedRateLimitBackend = {
  tryConsume(input: SharedConsumeInput & { nowMs: number }): SharedConsumeResult | Promise<SharedConsumeResult>;
  /** 釋放未 settle 的 in-flight 扣用（失敗／結束） */
  release?(input: { key: string; cost?: number; nowMs: number; windowMs: number }): void | Promise<void>;
};

export type SharedLimiterMode = "local" | "shared";

export type SharedRateLimiterDeps = {
  mode?: SharedLimiterMode;
  backend?: SharedRateLimitBackend | null;
  clock?: SharedLimiterClock;
  /** 覆蓋時間窗（ms）；未設時產品入口以 resetAt 推算 */
  windowMs?: number;
};

export const SHARED_RATE_LIMIT_MODE_ENV = "SHARED_RATE_LIMIT_MODE";

export function resolveSharedLimiterMode(
  env: NodeJS.ProcessEnv = process.env,
): SharedLimiterMode {
  return env[SHARED_RATE_LIMIT_MODE_ENV] === "shared" ? "shared" : "local";
}

/** 正式共享 adapter：本倉庫未內建可離線 Redis／外部後端 → 恒 null（未實作／未啟用） */
export function getConfiguredSharedRateLimitBackend(): SharedRateLimitBackend | null {
  return null;
}

export type SharedRateLimiter = {
  mode: SharedLimiterMode;
  tryConsume(input: SharedConsumeInput): Promise<SharedConsumeResult>;
  release(input: { key: string; cost?: number; windowMs: number }): Promise<void>;
};

/**
 * 產品用共享限流器。shared 且無 backend → tryConsume 回 backend_missing（不退回 local Map）。
 */
export function createSharedRateLimiter(deps: SharedRateLimiterDeps = {}): SharedRateLimiter {
  const mode = deps.mode ?? resolveSharedLimiterMode();
  const clock = deps.clock ?? { now: () => Date.now() };
  const backend = deps.backend === undefined ? getConfiguredSharedRateLimitBackend() : deps.backend;

  return {
    mode,
    async tryConsume(input: SharedConsumeInput): Promise<SharedConsumeResult> {
      if (mode !== "shared") {
        // local 模式：呼叫端應走既有 tryReserveFreeDailySlot；此處不提供程序內替代額度
        return { ok: false, reason: "backend_missing" };
      }
      if (!backend) {
        return { ok: false, reason: "backend_missing" };
      }
      try {
        return await backend.tryConsume({ ...input, nowMs: clock.now() });
      } catch {
        return { ok: false, reason: "backend_error" };
      }
    },
    async release(input: { key: string; cost?: number; windowMs: number }): Promise<void> {
      if (mode !== "shared" || !backend?.release) return;
      try {
        await backend.release({
          key: input.key,
          cost: input.cost ?? 1,
          nowMs: clock.now(),
          windowMs: input.windowMs,
        });
      } catch {
        /* 釋放失敗不升級為成功扣用 */
      }
    },
  };
}

type SynthBucket = { windowStart: number; count: number };

/**
 * 合成共享後端（僅契約／離線測）：單一記憶體物件可被多個 limiter 實例共用。
 * 不宣稱跨 OS 程序或 Redis 原子性。
 */
export class SyntheticSharedRateLimitBackend implements SharedRateLimitBackend {
  private readonly buckets = new Map<string, SynthBucket>();

  tryConsume(input: SharedConsumeInput & { nowMs: number }): SharedConsumeResult {
    const cost = input.cost ?? 1;
    const used = input.used ?? 0;
    const st = this.ensure(input.key, input.nowMs, input.windowMs);
    const total = used + st.count;
    if (total + cost > input.limit) {
      return {
        ok: false,
        reason: "limit",
        remaining: Math.max(0, input.limit - total),
        resetAtMs: st.windowStart + input.windowMs,
      };
    }
    st.count += cost;
    return {
      ok: true,
      remaining: Math.max(0, input.limit - used - st.count),
      resetAtMs: st.windowStart + input.windowMs,
    };
  }

  release(input: { key: string; cost?: number; nowMs: number; windowMs: number }): void {
    const st = this.buckets.get(input.key);
    if (!st) return;
    if (input.nowMs - st.windowStart >= input.windowMs) {
      this.buckets.delete(input.key);
      return;
    }
    st.count = Math.max(0, st.count - (input.cost ?? 1));
    if (st.count <= 0) this.buckets.delete(input.key);
  }

  /** 測試觀測：目前 in-flight／合成扣用 */
  peekCount(key: string): number {
    return this.buckets.get(key)?.count ?? 0;
  }

  clear(): void {
    this.buckets.clear();
  }

  private ensure(key: string, nowMs: number, windowMs: number): SynthBucket {
    const cur = this.buckets.get(key);
    if (!cur || nowMs - cur.windowStart >= windowMs) {
      const next = { windowStart: nowMs, count: 0 };
      this.buckets.set(key, next);
      return next;
    }
    return cur;
  }
}
