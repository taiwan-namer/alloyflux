/**
 * F7｜使用者 API 金鑰生命週期（與節點／OAuth 憑證分離）。
 * - 建立：高熵 sk_live_… 一次揭示；伺服器只存 ak_hmac$…
 * - 列表：僅 id／label／hint／狀態；不含秘密或雜湊
 * - 驗證／撤銷：雜湊比對；軟撤銷保留列
 * - 遷移：預設 dry-run；不自動啟動；不接真實 DB
 */
import {
  apiKeyMaterialMatches,
  hashApiKey,
  hintOf,
  isHashedApiKey,
  isPlaintextApiKey,
  randomToken,
  type ApiKeyHmacConfig,
} from "@/lib/crypto";

export type UserApiKeyStatus = "active" | "revoked";

/** 儲存列：secretMaterial＝雜湊或（遷移前）明文；永不在列表回傳 */
export type UserApiKeyRecord = {
  id: string;
  userId: string;
  label: string;
  keyHint: string;
  secretMaterial: string;
  status: UserApiKeyStatus;
  createdAt: number;
  revokedAt: number | null;
};

export type UserApiKeyListItem = {
  id: string;
  label: string;
  keyHint: string;
  createdAt: number;
  status: UserApiKeyStatus;
};

export type UserApiKeyStore = {
  listByUser(userId: string): Promise<UserApiKeyRecord[]>;
  /** 測試／遷移：列出全部合成列 */
  listAll(): Promise<UserApiKeyRecord[]>;
  getById(userId: string, keyId: string): Promise<UserApiKeyRecord | null>;
  findActiveBySecretMaterial(material: string): Promise<UserApiKeyRecord | null>;
  insert(row: UserApiKeyRecord): Promise<void>;
  update(row: UserApiKeyRecord): Promise<void>;
  /** 測試計數 */
  writes: number;
};

export function createMemoryUserApiKeyStore(
  seed: UserApiKeyRecord[] = [],
): UserApiKeyStore {
  const rows = new Map<string, UserApiKeyRecord>();
  for (const r of seed) rows.set(r.id, { ...r });
  return {
    writes: 0,
    async listByUser(userId) {
      return [...rows.values()]
        .filter((r) => r.userId === userId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((r) => ({ ...r }));
    },
    async listAll() {
      return [...rows.values()].map((r) => ({ ...r }));
    },
    async getById(userId, keyId) {
      const r = rows.get(keyId);
      if (!r || r.userId !== userId) return null;
      return { ...r };
    },
    async findActiveBySecretMaterial(material) {
      for (const r of rows.values()) {
        if (r.status === "active" && r.secretMaterial === material) return { ...r };
      }
      return null;
    },
    async insert(row) {
      this.writes += 1;
      rows.set(row.id, { ...row });
    },
    async update(row) {
      this.writes += 1;
      rows.set(row.id, { ...row });
    },
  };
}

/** 正式相容窗開關名；預設未設＝關閉（本包不自行啟用） */
export const USER_API_KEY_PLAINTEXT_COMPAT_ENV = "USER_API_KEY_PLAINTEXT_COMPAT";

export function isPlaintextCompatEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const v = (env[USER_API_KEY_PLAINTEXT_COMPAT_ENV] || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function toPublicListItem(row: UserApiKeyRecord): UserApiKeyListItem {
  return {
    id: row.id,
    label: row.label,
    keyHint: row.keyHint,
    createdAt: row.createdAt,
    status: row.status,
  };
}

export function mintUserApiKeySecret(): string {
  return `sk_live_${randomToken(24)}`;
}

export async function createHashedUserApiKey(
  store: UserApiKeyStore,
  input: { userId: string; label?: string; id?: string; now?: number },
): Promise<{ record: UserApiKeyRecord; apiKeyOnce: string }> {
  const apiKeyOnce = mintUserApiKeySecret();
  const now = input.now ?? Date.now();
  const active = (await store.listByUser(input.userId)).filter((r) => r.status === "active");
  const label =
    (input.label?.trim() || "").slice(0, 40) || `金鑰 ${active.length + 1}`;
  const record: UserApiKeyRecord = {
    id: input.id ?? `k_${randomToken(12)}`,
    userId: input.userId,
    label,
    keyHint: hintOf(apiKeyOnce),
    secretMaterial: hashApiKey(apiKeyOnce),
    status: "active",
    createdAt: now,
    revokedAt: null,
  };
  await store.insert(record);
  return { record, apiKeyOnce };
}

export async function listPublicUserApiKeys(
  store: UserApiKeyStore,
  userId: string,
  opts?: { includeRevoked?: boolean },
): Promise<UserApiKeyListItem[]> {
  const rows = await store.listByUser(userId);
  return rows
    .filter((r) => (opts?.includeRevoked ? true : r.status === "active"))
    .map(toPublicListItem);
}

/** 雜湊列無法重複揭示；明文殘列僅相容／遷移前可回（產品揭示政策衝突見報告） */
export async function revealStoredPlaintextIfAny(
  store: UserApiKeyStore,
  userId: string,
  keyId: string,
): Promise<string | null> {
  const row = await store.getById(userId, keyId);
  if (!row || row.status !== "active") return null;
  if (isPlaintextApiKey(row.secretMaterial)) return row.secretMaterial;
  return null;
}

export type VerifyApiKeyResult =
  | { ok: true; userId: string; keyId: string }
  | { ok: false; reason: "invalid" | "revoked" | "not_found" };

/** 驗證 Bearer；含撤銷／錯誤；可掃合成 store 全表；可注入 HMAC 雙密設定／時鐘 */
export async function verifyPresentedUserApiKey(
  store: UserApiKeyStore,
  presented: string,
  opts?: { allowPlaintext?: boolean; hmacConfig?: ApiKeyHmacConfig },
): Promise<VerifyApiKeyResult> {
  if (!presented?.startsWith("sk_")) return { ok: false, reason: "invalid" };
  const allowPlaintext = opts?.allowPlaintext ?? isPlaintextCompatEnabled();
  const records = await store.listAll();
  let sawRevoked = false;
  for (const r of records) {
    if (
      !apiKeyMaterialMatches(presented, r.secretMaterial, {
        allowPlaintext,
        hmacConfig: opts?.hmacConfig,
      })
    ) {
      continue;
    }
    if (r.status === "revoked") {
      sawRevoked = true;
      continue;
    }
    if (r.status === "active") return { ok: true, userId: r.userId, keyId: r.id };
  }
  if (sawRevoked) return { ok: false, reason: "revoked" };
  return { ok: false, reason: "not_found" };
}

export async function revokeUserApiKey(
  store: UserApiKeyStore,
  userId: string,
  keyId: string,
  opts?: { now?: number },
): Promise<{ revoked: boolean; record?: UserApiKeyRecord }> {
  const row = await store.getById(userId, keyId);
  if (!row || row.status !== "active") return { revoked: false };
  const next: UserApiKeyRecord = {
    ...row,
    status: "revoked",
    revokedAt: opts?.now ?? Date.now(),
    // 保留雜湊材料；若仍是明文則先轉雜湊再撤銷，避免撤銷列殘留明文
    secretMaterial: isPlaintextApiKey(row.secretMaterial)
      ? hashApiKey(row.secretMaterial)
      : row.secretMaterial,
  };
  await store.update(next);
  return { revoked: true, record: next };
}

export type MigrateFixtureKind = "legacy_active" | "legacy_revoked" | "hashed" | "anomalous";

export type MigrateRowResult = {
  id: string;
  kind: MigrateFixtureKind;
  beforeStatus: UserApiKeyStatus;
  afterStatus: UserApiKeyStatus;
  beforeHasPlaintext: boolean;
  afterHasPlaintext: boolean;
  beforeHashed: boolean;
  afterHashed: boolean;
  changed: boolean;
  skippedAnomalous: boolean;
};

export type MigrateReport = {
  dryRun: boolean;
  writes: number;
  results: MigrateRowResult[];
  changedCount: number;
  anomalousCount: number;
};

function classify(row: UserApiKeyRecord): MigrateFixtureKind {
  if (isHashedApiKey(row.secretMaterial)) return "hashed";
  if (isPlaintextApiKey(row.secretMaterial)) {
    return row.status === "revoked" ? "legacy_revoked" : "legacy_active";
  }
  return "anomalous";
}

/**
 * 將合成列之明文轉雜湊並移除明文；異常列不靜默刪除。
 * dryRun=true（預設）時 writes 不增加於 store。
 */
export async function migrateUserApiKeyRecords(
  store: UserApiKeyStore,
  records: UserApiKeyRecord[],
  opts?: { dryRun?: boolean },
): Promise<MigrateReport> {
  const dryRun = opts?.dryRun !== false;
  const writesBefore = store.writes;
  const results: MigrateRowResult[] = [];

  for (const row of records) {
    const kind = classify(row);
    const beforeHasPlaintext = isPlaintextApiKey(row.secretMaterial);
    const beforeHashed = isHashedApiKey(row.secretMaterial);

    if (kind === "anomalous") {
      results.push({
        id: row.id,
        kind,
        beforeStatus: row.status,
        afterStatus: row.status,
        beforeHasPlaintext,
        afterHasPlaintext: beforeHasPlaintext,
        beforeHashed,
        afterHashed: beforeHashed,
        changed: false,
        skippedAnomalous: true,
      });
      continue;
    }

    if (kind === "hashed") {
      results.push({
        id: row.id,
        kind,
        beforeStatus: row.status,
        afterStatus: row.status,
        beforeHasPlaintext,
        afterHasPlaintext: false,
        beforeHashed: true,
        afterHashed: true,
        changed: false,
        skippedAnomalous: false,
      });
      continue;
    }

    // legacy plaintext → hash（撤銷狀態保留）
    const next: UserApiKeyRecord = {
      ...row,
      secretMaterial: hashApiKey(row.secretMaterial),
      status: row.status,
      revokedAt: row.status === "revoked" ? row.revokedAt ?? row.createdAt : null,
    };
    if (!dryRun) await store.update(next);
    results.push({
      id: row.id,
      kind,
      beforeStatus: row.status,
      afterStatus: next.status,
      beforeHasPlaintext: true,
      afterHasPlaintext: false,
      beforeHashed: false,
      afterHashed: true,
      changed: true,
      skippedAnomalous: false,
    });
  }

  return {
    dryRun,
    writes: dryRun ? 0 : store.writes - writesBefore,
    results,
    changedCount: results.filter((r) => r.changed).length,
    anomalousCount: results.filter((r) => r.skippedAnomalous).length,
  };
}
