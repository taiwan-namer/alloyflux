/**
 * 登入失敗限流（單程序記憶體）。
 *
 * 主額度＝請求「來源」；email 額度僅為額外防線，不可代替來源額度。
 * Next.js App Router 的 Web `Request` **不提供** socket peer／remoteAddress；
 * 預設不得採信客戶端 XFF／X-Real-IP，亦不得假定代理已清洗標頭。
 * 唯有明確啟用並注入的可信代理路徑，才可使用已清洗來源；否則落入有界共享 fallback。
 *
 * 不提供跨實例／分散式防護；不得宣稱完成 DDoS 防護或可識別真實 IP。
 */

export type Clock = { now(): number };

export type LoginRateLimitEntry = {
  count: number;
  /** 視窗起始（epoch ms） */
  windowStart: number;
};

export type LoginRateLimitStore = {
  get(key: string): LoginRateLimitEntry | undefined;
  set(key: string, entry: LoginRateLimitEntry): void;
  delete(key: string): void;
  keys(): IterableIterator<string> | string[];
  readonly size: number;
};

export type LoginRateLimitPolicy = {
  /** 視窗長度 ms */
  windowMs: number;
  /** 視窗內允許的失敗次數（超過則 429） */
  maxFailures: number;
  /** 記憶體鍵數上限 */
  maxKeys: number;
};

/** 未知／不可信來源共用的有界 fallback 來源 id（非真實 IP） */
export const SHARED_FALLBACK_SOURCE_ID = "source:fallback:untrusted";

export type LoginSourceKind = "trusted" | "fallback";

export type LoginSourceResolution = {
  sourceId: string;
  kind: LoginSourceKind;
};

/** 可注入：由呼叫端決定如何解析來源（產品預設見 defaultLoginSourceResolver） */
export type LoginSourceResolver = (req: Request) => LoginSourceResolution;

/** 產品預設（部署可覆寫）；離線驗收測試使用更嚴的固定政策，見測試檔。 */
export const PRODUCT_LOGIN_RATE_LIMIT_POLICY: LoginRateLimitPolicy = {
  windowMs: 60_000,
  maxFailures: 20,
  maxKeys: 10_000,
};

/** 離線驗收固定測試政策：每來源每 60 秒最多 5 次失敗 */
export const TEST_LOGIN_RATE_LIMIT_POLICY: LoginRateLimitPolicy = {
  windowMs: 60_000,
  maxFailures: 5,
  maxKeys: 64,
};

const systemClock: Clock = { now: () => Date.now() };

export class MemoryLoginRateLimitStore implements LoginRateLimitStore {
  private readonly map = new Map<string, LoginRateLimitEntry>();

  get(key: string): LoginRateLimitEntry | undefined {
    return this.map.get(key);
  }

  set(key: string, entry: LoginRateLimitEntry): void {
    this.map.set(key, entry);
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  keys(): IterableIterator<string> {
    return this.map.keys();
  }

  get size(): number {
    return this.map.size;
  }
}

/** 預設單程序 store（產品路徑共用） */
const defaultStore = new MemoryLoginRateLimitStore();

export type LoginRateLimitDeps = {
  clock?: Clock;
  store?: LoginRateLimitStore;
  policy?: LoginRateLimitPolicy;
  /** 來源解析；未提供則用產品預設（幾乎總是 fallback） */
  resolveSource?: LoginSourceResolver;
};

/**
 * 產品預設來源解析：
 * - App Router `Request` 無 peer IP API（查核 next@16 Request／web adapter：無 remoteAddress）。
 * - 不讀取客戶端 X-Forwarded-For／X-Real-IP。
 * - 一律回共享 fallback（可能造成多客戶共用額度誤限流；見報告取捨）。
 */
export function defaultLoginSourceResolver(_req: Request): LoginSourceResolution {
  return { sourceId: SHARED_FALLBACK_SOURCE_ID, kind: "fallback" };
}

/**
 * 僅在明確配置可信代理路徑時使用。
 * `getCleanedClientIp` 必須由呼叫端保證只在「連線端為可信代理且標頭已由該代理寫入」時回傳值；
 * 本函式本身**不**驗證 peer，也不直接採信原始 XFF。
 */
export function createTrustedProxySourceResolver(opts: {
  enabled: boolean;
  getCleanedClientIp: (req: Request) => string | null;
}): LoginSourceResolver {
  return (req: Request): LoginSourceResolution => {
    if (!opts.enabled) return defaultLoginSourceResolver(req);
    const ip = opts.getCleanedClientIp(req)?.trim();
    if (!ip) return { sourceId: SHARED_FALLBACK_SOURCE_ID, kind: "fallback" };
    // 不宣稱此為「真實 IP」；僅為部署方注入的已清洗標識
    return { sourceId: `source:trusted:${ip}`, kind: "trusted" };
  };
}

/** 是否啟用產品可信代理路徑（需另注入 getCleanedClientIp；預設關閉） */
export function isLoginTrustProxySourceEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.LOGIN_TRUST_PROXY_SOURCE === "1";
}

export function loginSourceRateKey(sourceId: string): string {
  return `login_src:${sourceId}`;
}

/** email 額外防線鍵（不可代替來源額度） */
export function loginEmailRateKey(email: string): string {
  return `login_email:${email.trim().toLowerCase()}`;
}

function pruneExpired(
  store: LoginRateLimitStore,
  clock: Clock,
  policy: LoginRateLimitPolicy,
): void {
  const now = clock.now();
  for (const key of store.keys()) {
    const entry = store.get(key);
    if (!entry) continue;
    if (now - entry.windowStart >= policy.windowMs) store.delete(key);
  }
}

function enforceCapacity(
  store: LoginRateLimitStore,
  clock: Clock,
  policy: LoginRateLimitPolicy,
  retainKeys: string[],
): void {
  pruneExpired(store, clock, policy);
  if (store.size < policy.maxKeys) return;
  const retain = new Set(retainKeys);
  const ranked: { key: string; windowStart: number }[] = [];
  for (const key of store.keys()) {
    const entry = store.get(key);
    if (!entry) continue;
    ranked.push({ key, windowStart: entry.windowStart });
  }
  ranked.sort((a, b) => a.windowStart - b.windowStart);
  for (const row of ranked) {
    if (store.size < policy.maxKeys) break;
    if (retain.has(row.key)) continue;
    store.delete(row.key);
  }
}

export type LoginRateLimitDecision = {
  allowed: boolean;
  retryAfterSec: number;
  remainingFailures: number;
  key: string;
  sourceId: string;
  sourceKind: LoginSourceKind;
};

function decisionForKey(
  key: string,
  store: LoginRateLimitStore,
  clock: Clock,
  policy: LoginRateLimitPolicy,
  sourceId: string,
  sourceKind: LoginSourceKind,
): LoginRateLimitDecision {
  pruneExpired(store, clock, policy);
  const entry = store.get(key);
  if (!entry) {
    return {
      allowed: true,
      retryAfterSec: 0,
      remainingFailures: policy.maxFailures,
      key,
      sourceId,
      sourceKind,
    };
  }
  const elapsed = clock.now() - entry.windowStart;
  if (elapsed >= policy.windowMs) {
    store.delete(key);
    return {
      allowed: true,
      retryAfterSec: 0,
      remainingFailures: policy.maxFailures,
      key,
      sourceId,
      sourceKind,
    };
  }
  if (entry.count >= policy.maxFailures) {
    const retryAfterSec = Math.max(1, Math.ceil((policy.windowMs - elapsed) / 1000));
    return { allowed: false, retryAfterSec, remainingFailures: 0, key, sourceId, sourceKind };
  }
  return {
    allowed: true,
    retryAfterSec: 0,
    remainingFailures: Math.max(0, policy.maxFailures - entry.count),
    key,
    sourceId,
    sourceKind,
  };
}

function bumpKey(
  key: string,
  store: LoginRateLimitStore,
  clock: Clock,
  policy: LoginRateLimitPolicy,
): void {
  const now = clock.now();
  const prev = store.get(key);
  let entry: LoginRateLimitEntry;
  if (!prev || now - prev.windowStart >= policy.windowMs) {
    entry = { count: 1, windowStart: now };
  } else {
    entry = { count: prev.count + 1, windowStart: prev.windowStart };
  }
  enforceCapacity(store, clock, policy, [key]);
  if (store.size >= policy.maxKeys && !store.get(key)) {
    for (const k of store.keys()) {
      if (k !== key) {
        store.delete(k);
        break;
      }
    }
  }
  store.set(key, entry);
}

function decKey(key: string, store: LoginRateLimitStore): void {
  const entry = store.get(key);
  if (!entry) return;
  if (entry.count <= 1) {
    store.delete(key);
    return;
  }
  store.set(key, { count: entry.count - 1, windowStart: entry.windowStart });
}

export function resolveLoginSource(
  req: Request,
  deps: LoginRateLimitDeps = {},
): LoginSourceResolution {
  const resolve = deps.resolveSource ?? defaultLoginSourceResolver;
  return resolve(req);
}

/**
 * 同步預留失敗額度（來源主鍵＋email 副鍵）。
 * 必須在 await 認證之前呼叫，避免並行通過 inspect 後再記錄而繞過門檻。
 * 成功登入時呼叫 releaseLoginFailureReservation；失敗則保留計數。
 */
export function reserveLoginFailureSlot(
  req: Request,
  email: string,
  deps: LoginRateLimitDeps = {},
): LoginRateLimitDecision {
  const clock = deps.clock ?? systemClock;
  const store = deps.store ?? defaultStore;
  const policy = deps.policy ?? PRODUCT_LOGIN_RATE_LIMIT_POLICY;
  const source = resolveLoginSource(req, deps);
  const sourceKey = loginSourceRateKey(source.sourceId);
  const emailKey = loginEmailRateKey(email);

  const srcDec = decisionForKey(sourceKey, store, clock, policy, source.sourceId, source.kind);
  if (!srcDec.allowed) return srcDec;
  const emailDec = decisionForKey(emailKey, store, clock, policy, source.sourceId, source.kind);
  if (!emailDec.allowed) {
    return { ...emailDec, key: emailKey };
  }

  // 原子預留：同步遞增兩個鍵（Node 單執行緒下 check＋bump 之間無 await）
  bumpKey(sourceKey, store, clock, policy);
  bumpKey(emailKey, store, clock, policy);
  return {
    allowed: true,
    retryAfterSec: 0,
    remainingFailures: Math.max(0, srcDec.remainingFailures - 1),
    key: sourceKey,
    sourceId: source.sourceId,
    sourceKind: source.kind,
  };
}

/** 認證成功：撤銷剛才的預留（該次非失敗） */
export function releaseLoginFailureReservation(
  req: Request,
  email: string,
  deps: LoginRateLimitDeps = {},
): void {
  const store = deps.store ?? defaultStore;
  const source = resolveLoginSource(req, deps);
  decKey(loginSourceRateKey(source.sourceId), store);
  decKey(loginEmailRateKey(email), store);
}

/** 認證失敗：預留已計入，無需再加；保留 API 語意清晰 */
export function commitLoginFailureReservation(
  _req: Request,
  _email: string,
  _deps: LoginRateLimitDeps = {},
): void {
  /* reservation already counted */
}

/** @deprecated 改用 reserve／來源鍵；保留給容量測試等直接灌鍵場景 */
export function recordLoginFailure(
  emailOrKey: string,
  deps: LoginRateLimitDeps = {},
): LoginRateLimitDecision {
  const clock = deps.clock ?? systemClock;
  const store = deps.store ?? defaultStore;
  const policy = deps.policy ?? PRODUCT_LOGIN_RATE_LIMIT_POLICY;
  const key = emailOrKey.startsWith("login_")
    ? emailOrKey
    : loginEmailRateKey(emailOrKey);
  const before = decisionForKey(key, store, clock, policy, SHARED_FALLBACK_SOURCE_ID, "fallback");
  if (!before.allowed) return before;
  bumpKey(key, store, clock, policy);
  return decisionForKey(key, store, clock, policy, SHARED_FALLBACK_SOURCE_ID, "fallback");
}

export function inspectLoginRateLimit(
  email: string,
  deps: LoginRateLimitDeps = {},
): LoginRateLimitDecision {
  const clock = deps.clock ?? systemClock;
  const store = deps.store ?? defaultStore;
  const policy = deps.policy ?? PRODUCT_LOGIN_RATE_LIMIT_POLICY;
  // 無 req 時僅能檢查 email 副鍵（相容舊呼叫）；產品路徑請用 reserveLoginFailureSlot
  return decisionForKey(
    loginEmailRateKey(email),
    store,
    clock,
    policy,
    SHARED_FALLBACK_SOURCE_ID,
    "fallback",
  );
}

export function clearLoginFailures(email: string, deps: LoginRateLimitDeps = {}): void {
  const store = deps.store ?? defaultStore;
  store.delete(loginEmailRateKey(email));
}

export function loginRateLimitStoreSize(deps: LoginRateLimitDeps = {}): number {
  return (deps.store ?? defaultStore).size;
}

/** 測試用：清空預設 store */
export function resetDefaultLoginRateLimitStoreForTests(): void {
  for (const key of [...defaultStore.keys()]) defaultStore.delete(key);
}
