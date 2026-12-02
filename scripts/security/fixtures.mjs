/**
 * 合成帳號與記憶體資源夾具（非正式 DB）。
 * A／B／admin／guest；金鑰與會議室僅存於此。
 */

export const FIXTURE_USERS = {
  A: {
    id: "user_a_sec3",
    email: "a@example.test",
    name: "User A",
    password: "correct-a",
    apiKey: "sk_live_SEC3_USER_A_KEY",
    apiKeyHint: "…A_KEY",
    role: "buyer",
    isAdmin: false,
    isSupplier: false,
    isBuyer: true,
    createdAt: 1,
  },
  B: {
    id: "user_b_sec3",
    email: "b@example.test",
    name: "User B",
    password: "correct-b",
    apiKey: "sk_live_SEC3_USER_B_KEY",
    apiKeyHint: "…B_KEY",
    role: "buyer",
    isAdmin: false,
    isSupplier: false,
    isBuyer: true,
    createdAt: 1,
  },
  admin: {
    id: "user_admin_sec3",
    email: "admin@example.test",
    name: "Admin",
    password: "correct-admin",
    apiKey: "sk_live_SEC3_ADMIN_KEY",
    apiKeyHint: "…ADMIN",
    role: "buyer",
    isAdmin: true,
    isSupplier: true,
    isBuyer: true,
    createdAt: 1,
  },
};

export const FIXTURE_API_KEYS = {
  key_a: { id: "key_a", ownerId: FIXTURE_USERS.A.id, secret: "sk_live_SEC3_REVEAL_A" },
  key_b: { id: "key_b", ownerId: FIXTURE_USERS.B.id, secret: "sk_live_SEC3_REVEAL_B" },
};

/** 合成會議室：ownership = userId */
export const FIXTURE_SESSIONS = {
  sess_a: {
    id: "sess_a_sec3",
    userId: FIXTURE_USERS.A.id,
    summary: "A private summary",
    reports: [],
  },
  sess_b: {
    id: "sess_b_sec3",
    userId: FIXTURE_USERS.B.id,
    summary: "B private summary",
    reports: [],
  },
};

export const REPORT_MAX_CHARS = 30000; // 對齊 STRATEGY_LIMITS.reportMaxChars

export function findUserByEmail(email) {
  const e = String(email || "")
    .trim()
    .toLowerCase();
  return Object.values(FIXTURE_USERS).find((u) => u.email === e) || null;
}

export function findUserById(id) {
  return Object.values(FIXTURE_USERS).find((u) => u.id === id) || null;
}

export function findUserByApiKey(apiKey) {
  return Object.values(FIXTURE_USERS).find((u) => u.apiKey === apiKey) || null;
}

export function toAuthUser(u) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    apiKey: u.apiKey,
    apiKeyHint: u.apiKeyHint,
    role: u.role,
    createdAt: u.createdAt,
    isAdmin: u.isAdmin,
    isSupplier: u.isSupplier,
    isBuyer: u.isBuyer,
  };
}

export function getSessionOwned(userId, sessionId) {
  const s = Object.values(FIXTURE_SESSIONS).find((x) => x.id === sessionId);
  if (!s || s.userId !== userId) return null;
  return s;
}

export function resetFixtureReports() {
  for (const s of Object.values(FIXTURE_SESSIONS)) s.reports = [];
}
