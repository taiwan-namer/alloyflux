import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

function deriveKeyMaterial(secret: string, label = "APP_SECRET"): Buffer {
  if (!secret || secret.length < 32) {
    throw new Error(`${label} 未設定或少於 32 個字元，請在 .env.local 設定`);
  }
  return createHash("sha256").update(secret).digest();
}

function key(): Buffer {
  return deriveKeyMaterial(process.env.APP_SECRET || "");
}

function hmacSecret(): Buffer {
  return key();
}

/** API 金鑰 HMAC 雙密窗口：前一密鑰 env（≠ session／登入 cookie 密鑰語意） */
export const USER_API_KEY_HMAC_PREVIOUS_SECRET_ENV = "USER_API_KEY_HMAC_PREVIOUS_SECRET";
/** 前一密鑰可用截止（Unix ms）；採拒絕語義：now >= until → 拒舊 */
export const USER_API_KEY_HMAC_PREVIOUS_UNTIL_MS_ENV = "USER_API_KEY_HMAC_PREVIOUS_UNTIL_MS";

export type ApiKeyHmacClock = { now: () => number };

export type ApiKeyHmacConfig = {
  /** 目前密鑰（對齊 APP_SECRET）；新建雜湊只使用此值 */
  currentSecret: string;
  /** 可選前一密鑰；僅驗證用 */
  previousSecret?: string;
  /** 截止時刻（ms）；未設／無效 → 不開窗口（禁止無限窗） */
  previousUntilMs?: number;
  clock: ApiKeyHmacClock;
};

let apiKeyHmacConfigOverride: ApiKeyHmacConfig | null = null;

/** 測試注入；正式路徑勿呼叫。傳 null 清除。 */
export function setApiKeyHmacConfigOverride(cfg: ApiKeyHmacConfig | null): void {
  apiKeyHmacConfigOverride = cfg;
}

export function getApiKeyHmacConfigOverride(): ApiKeyHmacConfig | null {
  return apiKeyHmacConfigOverride;
}

function parsePreviousUntilMs(raw: string | undefined): number | undefined {
  if (raw == null) return undefined;
  const t = String(raw).trim();
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n)) return undefined;
  return Math.trunc(n);
}

/**
 * 解析 API 金鑰 HMAC 設定（可注入覆寫／時鐘）。
 * 無效截止或缺少前一密鑰 → 不啟用舊密驗證（≠無限窗口）。
 */
export function resolveApiKeyHmacConfig(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { clock?: ApiKeyHmacClock; override?: ApiKeyHmacConfig | null },
): ApiKeyHmacConfig {
  if (opts?.override !== undefined) {
    if (opts.override === null) {
      /* fall through to env */
    } else {
      return {
        ...opts.override,
        clock: opts.clock ?? opts.override.clock,
      };
    }
  }
  if (apiKeyHmacConfigOverride) {
    return {
      ...apiKeyHmacConfigOverride,
      clock: opts?.clock ?? apiKeyHmacConfigOverride.clock,
    };
  }
  const currentSecret = env.APP_SECRET || "";
  const previousRaw = (env[USER_API_KEY_HMAC_PREVIOUS_SECRET_ENV] || "").trim();
  const previousUntilMs = parsePreviousUntilMs(env[USER_API_KEY_HMAC_PREVIOUS_UNTIL_MS_ENV]);
  return {
    currentSecret,
    previousSecret: previousRaw.length >= 32 ? previousRaw : undefined,
    previousUntilMs,
    clock: opts?.clock ?? { now: () => Date.now() },
  };
}

/**
 * 前一密鑰窗口是否開啟：須同時具備有效 previousSecret 與有限 until，且 now < until。
 * 截止時刻當下（now === until）採拒絕。
 */
export function isPreviousApiKeyHmacWindowOpen(cfg: ApiKeyHmacConfig): boolean {
  const prev = cfg.previousSecret?.trim() || "";
  if (prev.length < 32) return false;
  if (cfg.previousUntilMs == null || !Number.isFinite(cfg.previousUntilMs)) return false;
  const now = cfg.clock.now();
  if (!Number.isFinite(now)) return false;
  return now < cfg.previousUntilMs;
}

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, data].map((b) => b.toString("base64")).join(".");
}

export function decrypt(payload: string): string {
  const [iv, tag, data] = payload.split(".").map((s) => Buffer.from(s, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function hintOf(apiKey: string): string {
  return `…${apiKey.slice(-4)}`;
}

export function hmacSign(payload: string): string {
  return createHmac("sha256", hmacSecret()).update(payload).digest("base64url");
}

export function hmacVerify(payload: string, signature: string): boolean {
  const expected = hmacSign(payload);
  try {
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [algo, saltB64, hashB64] = stored.split("$");
  if (algo !== "scrypt" || !saltB64 || !hashB64) return false;
  const salt = Buffer.from(saltB64, "base64url");
  const expected = Buffer.from(hashB64, "base64url");
  const actual = scryptSync(password, salt, expected.length);
  try {
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString("base64url");
}

/** 使用者 API Key 單向雜湊前綴（高熵密鑰；HMAC-SHA256＋既有 APP_SECRET） */
export const API_KEY_HASH_PREFIX = "ak_hmac$";

function hashApiKeyWithSecret(apiKey: string, secret: string, label?: string): string {
  const material = deriveKeyMaterial(secret, label);
  const digest = createHmac("sha256", material).update(apiKey, "utf8").digest("base64url");
  return `${API_KEY_HASH_PREFIX}${digest}`;
}

/**
 * 將明文 sk_… 轉為可儲存／可索引的單向材料。
 * **新建／遷移只使用目前密鑰**（APP_SECRET／注入 currentSecret）；不含前一密鑰。
 */
export function hashApiKey(apiKey: string, cfg?: ApiKeyHmacConfig): string {
  const resolved = cfg ?? resolveApiKeyHmacConfig();
  return hashApiKeyWithSecret(apiKey, resolved.currentSecret, "APP_SECRET");
}

/**
 * 驗證用候選雜湊：目前密鑰必含；窗口開啟時附加前一密鑰雜湊。
 * 供 DB 等值查詢（findUserByApiKey）使用。
 */
export function listApiKeyHashLookupCandidates(
  apiKey: string,
  cfg?: ApiKeyHmacConfig,
): string[] {
  const resolved = cfg ?? resolveApiKeyHmacConfig();
  const out: string[] = [hashApiKeyWithSecret(apiKey, resolved.currentSecret, "APP_SECRET")];
  if (isPreviousApiKeyHmacWindowOpen(resolved) && resolved.previousSecret) {
    try {
      const prev = hashApiKeyWithSecret(
        apiKey,
        resolved.previousSecret,
        USER_API_KEY_HMAC_PREVIOUS_SECRET_ENV,
      );
      if (prev !== out[0]) out.push(prev);
    } catch {
      /* 前一密鑰無效 → 不加候選（不開窗） */
    }
  }
  return out;
}

export function isHashedApiKey(stored: string | null | undefined): boolean {
  return Boolean(stored && stored.startsWith(API_KEY_HASH_PREFIX));
}

/** 儲存值是否為仍可被「重複揭示」的明文 sk_（遷移前／相容窗） */
export function isPlaintextApiKey(stored: string | null | undefined): boolean {
  return Boolean(stored && stored.startsWith("sk_"));
}

function timingSafeStringEqual(a: string, b: string): boolean {
  try {
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    return ba.length === bb.length && timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

/**
 * 比對 Bearer 明文與儲存材料。
 * - 雜湊列：先目前密鑰；窗口內再試前一密鑰（有界；截止拒絕）
 * - 明文列：僅在 allowPlaintext 時比對（相容窗；正式預設關）
 * - session／登入 cookie 簽名不走此路徑
 */
export function apiKeyMaterialMatches(
  presented: string,
  stored: string,
  opts?: {
    allowPlaintext?: boolean;
    hmacConfig?: ApiKeyHmacConfig;
  },
): boolean {
  if (!presented || !stored) return false;
  if (isHashedApiKey(stored)) {
    const cfg = opts?.hmacConfig ?? resolveApiKeyHmacConfig();
    try {
      const current = hashApiKeyWithSecret(presented, cfg.currentSecret, "APP_SECRET");
      if (timingSafeStringEqual(current, stored)) return true;
    } catch {
      // 缺目前密鑰：維持既有安全失敗（拋錯由呼叫端／上層處理；此處視為不匹配）
      // 與「缺 APP_SECRET 時 hashApiKey 拋錯」契約對齊——若 current 無效則不嘗試無限舊窗
      if (!cfg.currentSecret || cfg.currentSecret.length < 32) {
        throw new Error("APP_SECRET 未設定或少於 32 個字元，請在 .env.local 設定");
      }
      return false;
    }
    if (isPreviousApiKeyHmacWindowOpen(cfg) && cfg.previousSecret) {
      try {
        const prev = hashApiKeyWithSecret(
          presented,
          cfg.previousSecret,
          USER_API_KEY_HMAC_PREVIOUS_SECRET_ENV,
        );
        if (timingSafeStringEqual(prev, stored)) return true;
      } catch {
        return false;
      }
    }
    return false;
  }
  if (opts?.allowPlaintext && isPlaintextApiKey(stored) && isPlaintextApiKey(presented)) {
    return timingSafeStringEqual(stored, presented);
  }
  return false;
}
