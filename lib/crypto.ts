import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

function key(): Buffer {
  const secret = process.env.APP_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("APP_SECRET 未設定或少於 32 個字元，請在 .env.local 設定");
  }
  return createHash("sha256").update(secret).digest();
}

function hmacSecret(): Buffer {
  return key();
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

/** 將明文 sk_… 轉為可儲存／可索引的單向材料（非自製演算法） */
export function hashApiKey(apiKey: string): string {
  const digest = createHmac("sha256", hmacSecret()).update(apiKey, "utf8").digest("base64url");
  return `${API_KEY_HASH_PREFIX}${digest}`;
}

export function isHashedApiKey(stored: string | null | undefined): boolean {
  return Boolean(stored && stored.startsWith(API_KEY_HASH_PREFIX));
}

/** 儲存值是否為仍可被「重複揭示」的明文 sk_（遷移前／相容窗） */
export function isPlaintextApiKey(stored: string | null | undefined): boolean {
  return Boolean(stored && stored.startsWith("sk_"));
}

/**
 * 比對 Bearer 明文與儲存材料。
 * - 雜湊列：HMAC 再 timing-safe 比對
 * - 明文列：僅在 allowPlaintext 時比對（相容窗；正式預設關）
 */
export function apiKeyMaterialMatches(
  presented: string,
  stored: string,
  opts?: { allowPlaintext?: boolean },
): boolean {
  if (!presented || !stored) return false;
  if (isHashedApiKey(stored)) {
    const expected = hashApiKey(presented);
    try {
      const a = Buffer.from(expected);
      const b = Buffer.from(stored);
      return a.length === b.length && timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }
  if (opts?.allowPlaintext && isPlaintextApiKey(stored) && isPlaintextApiKey(presented)) {
    try {
      const a = Buffer.from(stored);
      const b = Buffer.from(presented);
      return a.length === b.length && timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }
  return false;
}
