import { createHash } from "node:crypto";
import { readCookie } from "./auth";
import { hmacSign, hmacVerify, randomToken } from "./crypto";
import { db } from "./db";
import { MODELS, type ModelInfo } from "./models";
import {
  SHARED_FALLBACK_SOURCE_ID,
  createTrustedProxySourceResolver,
  defaultLoginSourceResolver,
  isLoginTrustProxySourceEnabled,
  type LoginSourceResolver,
  type LoginSourceResolution,
} from "./login-rate-limit";

export const GUEST_COOKIE = "aup_guest";

/** 與登入同源：未知／不可信來源共用有界 fallback（非真實 IP） */
export { SHARED_FALLBACK_SOURCE_ID };

export type GuestSourceResolver = LoginSourceResolver;
export type GuestSourceResolution = LoginSourceResolution;

/**
 * 產品預設訪客來源：不讀 X-Forwarded-For／X-Real-IP（App Router Request 無 peer）。
 * 與 `defaultLoginSourceResolver` 同源契約。
 */
export function defaultGuestSourceResolver(req: Request): GuestSourceResolution {
  return defaultLoginSourceResolver(req);
}

/** 可注入可信代理清洗來源；未 enabled 或無清洗值 → fallback */
export const createTrustedGuestSourceResolver = createTrustedProxySourceResolver;

/** 是否啟用與登入相同的可信代理 opt-in（僅旗標；仍需部署注入清洗函式） */
export function isGuestTrustProxySourceEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isLoginTrustProxySourceEnabled(env);
}

export function freeDailyMessageLimit(): number {
  const n = Number(process.env.FREE_DAILY_MESSAGES ?? 20);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 20;
}

/** 台灣時間（UTC+8）當日 00:00 的 Unix ms */
export function taipeiDayStartMs(now = Date.now()): number {
  const tzOffsetMs = 8 * 3_600_000;
  const shifted = now + tzOffsetMs;
  const dayMs = 86_400_000;
  return Math.floor(shifted / dayMs) * dayMs - tzOffsetMs;
}

/** 將已解析來源標識雜湊為短 bucket 種子（不宣稱真實 IP） */
export function hashGuestSourceId(sourceId: string): string {
  return createHash("sha256").update(`ip:${sourceId}`).digest("hex").slice(0, 16);
}

/**
 * 訪客 IP／來源 bucket 雜湊。
 * 預設不採信客戶端 XFF／X-Real-IP；僅依 `resolveSource`（預設共享 fallback）。
 */
export function clientIpHash(req: Request, resolveSource?: GuestSourceResolver): string {
  const resolve = resolveSource ?? defaultGuestSourceResolver;
  const { sourceId } = resolve(req);
  return hashGuestSourceId(sourceId);
}

export function guestIpBucketId(req: Request, resolveSource?: GuestSourceResolver): string {
  return `guest_ip_${clientIpHash(req, resolveSource)}`;
}

export function parseGuestCookie(token: string | null): string | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const guestId = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^guest_[a-zA-Z0-9_-]{8,48}$/.test(guestId)) return null;
  if (!hmacVerify(guestId, sig)) return null;
  return guestId;
}

export function issueGuestCookieValue(guestId: string): string {
  return `${guestId}.${hmacSign(guestId)}`;
}

export function guestCookieHeader(value: string): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${GUEST_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${180 * 86_400}${secure}`;
}

export function getOrCreateGuestIdentity(
  req: Request,
  opts?: { resolveSource?: GuestSourceResolver },
): {
  guestUserId: string;
  ipBucketId: string;
  setCookieHeader: string | null;
  sourceKind: GuestSourceResolution["kind"];
  sourceId: string;
} {
  const resolve = opts?.resolveSource ?? defaultGuestSourceResolver;
  const resolved = resolve(req);
  const existing = parseGuestCookie(readCookie(req, GUEST_COOKIE));
  const ipBucketId = `guest_ip_${hashGuestSourceId(resolved.sourceId)}`;
  if (existing) {
    return {
      guestUserId: existing,
      ipBucketId,
      setCookieHeader: null,
      sourceKind: resolved.kind,
      sourceId: resolved.sourceId,
    };
  }
  const guestUserId = `guest_${randomToken(12)}`;
  const signed = issueGuestCookieValue(guestUserId);
  return {
    guestUserId,
    ipBucketId,
    setCookieHeader: guestCookieHeader(signed),
    sourceKind: resolved.kind,
    sourceId: resolved.sourceId,
  };
}

export function isFreeTierModel(model: ModelInfo): boolean {
  return Boolean(model.freeTier);
}

export function freeTierModelIds(): string[] {
  return MODELS.filter((m) => m.freeTier).map((m) => m.id);
}

/**
 * 統計免費層今日已用則數：
 * - 已登入未付費會員：統計該 userId 今日由免費層（charged_points = 0）產生的回覆數
 * - 未登入訪客：取「該 guest cookie 對話回覆數」與「同來源 bucket 訪客今日回覆數」較大值（防清 Cookie 刷量）
 */
export async function getFreeDailyStatus(input: {
  userId: string;
  isGuest: boolean;
  ipBucketId?: string;
}): Promise<{ used: number; limit: number; remaining: number; resetAtMs: number }> {
  const limit = freeDailyMessageLimit();
  const since = taipeiDayStartMs();
  const resetAtMs = since + 86_400_000;

  const selfRow = (await db()
    .prepare(
      `SELECT COUNT(*) AS n
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE c.user_id = ?
         AND m.role = 'assistant'
         AND COALESCE(m.charged_points, 0) = 0
         AND m.created_at >= ?`,
    )
    .get(input.userId, since)) as { n: number | string } | undefined;
  let used = Number(selfRow?.n ?? 0);

  if (input.isGuest && input.ipBucketId) {
    const ipRow = (await db()
      .prepare(
        `SELECT COUNT(*) AS n
         FROM ledger
         WHERE user_id = ?
           AND type = 'source_usage'
           AND created_at >= ?`,
      )
      .get(input.ipBucketId, since)) as { n: number | string } | undefined;
    used = Math.max(used, Number(ipRow?.n ?? 0));
  }

  return {
    used,
    limit,
    remaining: Math.max(0, limit - used),
    resetAtMs,
  };
}

/* ── 並行預留（單程序記憶體；與登入限流同型，非跨實例） ── */

export type FreeDailyReservationStore = {
  get(bucketId: string): number;
  set(bucketId: string, n: number): void;
};

class MemoryFreeDailyReservationStore implements FreeDailyReservationStore {
  private readonly map = new Map<string, number>();
  get(bucketId: string): number {
    return this.map.get(bucketId) ?? 0;
  }
  set(bucketId: string, n: number): void {
    if (n <= 0) this.map.delete(bucketId);
    else this.map.set(bucketId, n);
  }
  clear(): void {
    this.map.clear();
  }
}

const defaultReservationStore = new MemoryFreeDailyReservationStore();

export type FreeDailyReservationDeps = {
  store?: FreeDailyReservationStore;
};

/** 測試用：清空預設預留桶 */
export function resetFreeDailyReservationsForTests(): void {
  defaultReservationStore.clear();
}

/**
 * 同步預留一則免費額度（含 in-flight），避免 remaining=1 時雙請求皆過關。
 * 成功 settle 後仍須 release（永久記帳在 ledger／messages；預留僅防並行）。
 */
export function tryReserveFreeDailySlot(
  input: { bucketId: string; used: number; limit: number },
  deps: FreeDailyReservationDeps = {},
): { ok: true } | { ok: false } {
  const store = deps.store ?? defaultReservationStore;
  const inflight = store.get(input.bucketId);
  if (input.used + inflight >= input.limit) return { ok: false };
  store.set(input.bucketId, inflight + 1);
  return { ok: true };
}

export function releaseFreeDailySlot(
  bucketId: string,
  deps: FreeDailyReservationDeps = {},
): void {
  const store = deps.store ?? defaultReservationStore;
  const inflight = store.get(bucketId);
  store.set(bucketId, Math.max(0, inflight - 1));
}

export function freeQuotaBucketId(input: {
  isGuest: boolean;
  userId: string;
  ipBucketId?: string;
}): string {
  if (input.isGuest && input.ipBucketId) return input.ipBucketId;
  return `user_free_${input.userId}`;
}

/**
 * 隔離測試用記憶體記帳（對齊產品契約）：
 * - 成功 settle（freeMode）→ guest 以 ipBucket source_usage 計；亦記 assistant 則數
 * - 上游失敗未 settle → 不記帳（無需退款）
 */
export class MemoryFreeTierLedger {
  /** guest ipBucket → source_usage 則數 */
  readonly ipUsage = new Map<string, number>();
  /** userId → free assistant 則數 */
  readonly userAssistant = new Map<string, number>();

  reset(): void {
    this.ipUsage.clear();
    this.userAssistant.clear();
  }

  used(input: { userId: string; isGuest: boolean; ipBucketId?: string }): number {
    const self = this.userAssistant.get(input.userId) ?? 0;
    if (input.isGuest && input.ipBucketId) {
      return Math.max(self, this.ipUsage.get(input.ipBucketId) ?? 0);
    }
    return self;
  }

  status(input: {
    userId: string;
    isGuest: boolean;
    ipBucketId?: string;
  }): { used: number; limit: number; remaining: number; resetAtMs: number } {
    const limit = freeDailyMessageLimit();
    const used = this.used(input);
    const since = taipeiDayStartMs();
    return {
      used,
      limit,
      remaining: Math.max(0, limit - used),
      resetAtMs: since + 86_400_000,
    };
  }

  /** 對齊 settleAssistantMessage freeMode 記帳 */
  recordFreeSettle(input: { userId: string; ipBucketId?: string }): void {
    this.userAssistant.set(input.userId, (this.userAssistant.get(input.userId) ?? 0) + 1);
    const bucket = input.ipBucketId || input.userId;
    this.ipUsage.set(bucket, (this.ipUsage.get(bucket) ?? 0) + 1);
  }
}
