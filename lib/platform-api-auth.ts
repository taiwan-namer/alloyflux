import {
  findUserByApiKey,
  findUserByEmail,
  getSessionUser,
  requireSessionUserId,
  type User,
} from "./auth";
import { hintOf } from "./crypto";

/**
 * v1／策略 API Key 驗證：
 * 1) users.api_key 或 user_api_keys（sk_live_…）→ 該使用者既有身分（含 isAdmin 僅依 ADMIN_EMAILS）
 * 2) 可選明確綁定 PLATFORM_API_KEY_BINDINGS=sk_xxx:email,... → 映射至該 email 使用者（不自動升管理員）
 * 3) 舊版 PLATFORM_API_KEYS 白名單若無明確綁定 → fail-closed（拒絕；不再映射 ADMIN_EMAILS[0]）
 */
export function parsePlatformApiKeyBindings(
  raw: string | undefined = process.env.PLATFORM_API_KEY_BINDINGS,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (raw || "").split(",")) {
    const item = part.trim();
    if (!item) continue;
    const colon = item.indexOf(":");
    if (colon <= 0) continue;
    const key = item.slice(0, colon).trim();
    const email = item.slice(colon + 1).trim().toLowerCase();
    if (!key.startsWith("sk_") || !email.includes("@")) continue;
    out.set(key, email);
  }
  return out;
}

/** 舊 PLATFORM_API_KEYS 清單（無綁定則不得授與任何身分） */
export function parseLegacyPlatformApiKeys(
  raw: string | undefined = process.env.PLATFORM_API_KEYS,
): Set<string> {
  return new Set(
    (raw || "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.startsWith("sk_")),
  );
}

export type PlatformApiKeyLookup = {
  findUserByApiKey: (apiKey: string) => Promise<User | null>;
  findUserByEmail: (email: string) => Promise<(User & { passwordHash: string | null }) | null>;
};

const defaultLookup: PlatformApiKeyLookup = {
  findUserByApiKey,
  findUserByEmail,
};

/**
 * 解析 Bearer sk_ → 使用者。可注入 lookup／bindings 供離線測試。
 * 回傳 null = 未授權（含 legacy 無映射）。
 */
export async function resolvePlatformApiKeyUser(
  rawKey: string,
  opts?: {
    lookup?: PlatformApiKeyLookup;
    bindingsRaw?: string;
    legacyKeysRaw?: string;
  },
): Promise<{ user: User; keyHint: string } | null> {
  const raw = rawKey.trim();
  if (!raw.startsWith("sk_")) return null;
  const lookup = opts?.lookup ?? defaultLookup;

  const byUser = await lookup.findUserByApiKey(raw);
  if (byUser) {
    return { user: byUser, keyHint: byUser.apiKeyHint || hintOf(raw) };
  }

  const bindings = parsePlatformApiKeyBindings(opts?.bindingsRaw);
  const boundEmail = bindings.get(raw);
  if (boundEmail) {
    const bound = await lookup.findUserByEmail(boundEmail);
    if (bound) {
      // 沿用該使用者既有 isAdmin（僅 email∈ADMIN_EMAILS）；不因 legacy key 升權
      return { user: bound, keyHint: hintOf(raw) };
    }
    return null;
  }

  // 舊白名單命中但無明確身分映射：fail-closed（移除 ADMIN_EMAILS[0] 隱含升權）
  const legacy = parseLegacyPlatformApiKeys(opts?.legacyKeysRaw);
  if (legacy.has(raw)) return null;

  return null;
}

export async function authenticatePlatformApiKey(
  req: Request,
): Promise<{ user: User; keyHint: string } | null> {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  const raw = m?.[1]?.trim() || "";
  if (!raw.startsWith("sk_")) return null;
  return resolvePlatformApiKeyUser(raw);
}

/**
 * 策略會議室：API Key（Cursor）或網頁登入 session 皆可。
 * via 讓路由區分來源，例如網頁不能改 phase／pendingInstructions，那些仍只限 Cursor。
 */
export async function authenticateStrategyActor(
  req: Request,
): Promise<{ user: User; via: "api_key" | "session" } | null> {
  const byKey = await authenticatePlatformApiKey(req);
  if (byKey) return { user: byKey.user, via: "api_key" };
  const session = await getSessionUser(req);
  if (session) return { user: session, via: "session" };
  return null;
}

export async function authenticateStrategyReader(req: Request): Promise<{ user: User } | null> {
  return authenticateStrategyActor(req);
}

/**
 * 輕量版驗證（僅需 userId）：網頁 Cookie 走純本地 HMAC 驗證（0 DB 查詢），
 * Bearer sk_ 金鑰才查 DB。適合高頻互動（派送／Autopilot／切換設定）。
 */
export async function authenticateStrategyActorId(
  req: Request,
): Promise<{ userId: string; via: "api_key" | "session" } | null> {
  const h = req.headers.get("authorization") || "";
  if (/^Bearer\s+sk_/i.test(h)) {
    const byKey = await authenticatePlatformApiKey(req);
    if (byKey) return { userId: byKey.user.id, via: "api_key" };
  }
  try {
    const userId = requireSessionUserId(req);
    return { userId, via: "session" };
  } catch {
    return null;
  }
}
