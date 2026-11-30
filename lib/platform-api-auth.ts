import {
  findUserByApiKey,
  findUserByEmail,
  getSessionUser,
  isAdminEmail,
  requireSessionUserId,
  type User,
} from "./auth";

/**
 * v1 API Key 驗證：
 * 1) users.api_key（sk_live_…）→ 該買家
 * 2) PLATFORM_API_KEYS 白名單 → 對應 ADMIN_EMAILS 第一位管理員（後門測試）
 */
export async function authenticatePlatformApiKey(req: Request): Promise<{ user: User; keyHint: string } | null> {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  const raw = m?.[1]?.trim() || "";
  if (!raw.startsWith("sk_")) return null;

  const byUser = await findUserByApiKey(raw);
  if (byUser) return { user: byUser, keyHint: byUser.apiKeyHint };

  const allow = (process.env.PLATFORM_API_KEYS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!allow.includes(raw)) return null;

  const adminEmail = (process.env.ADMIN_EMAILS || "").split(",")[0]?.trim();
  if (adminEmail && isAdminEmail(adminEmail)) {
    const admin = await findUserByEmail(adminEmail);
    if (admin) return { user: admin, keyHint: `…${raw.slice(-4)}` };
  }
  // 後門金鑰但尚無管理員帳號：拒絕（避免誤扣到幽靈 user）
  return null;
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
