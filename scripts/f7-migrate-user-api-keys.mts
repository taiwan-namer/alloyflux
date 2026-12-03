/**
 * F7｜使用者 API 金鑰明文→雜湊離線遷移（預設 dry-run）。
 * 不接真實 DB；不在應用啟動時呼叫。
 *
 * 用法：
 *   .\node_modules\.bin\tsx.cmd scripts/f7-migrate-user-api-keys.mts
 *   .\node_modules\.bin\tsx.cmd scripts/f7-migrate-user-api-keys.mts --apply
 */
import { hashApiKey } from "../lib/crypto.ts";
import {
  createMemoryUserApiKeyStore,
  migrateUserApiKeyRecords,
  type UserApiKeyRecord,
} from "../lib/user-api-key-lifecycle.ts";

const apply = process.argv.includes("--apply");

async function main(): Promise<void> {
  process.env.APP_SECRET ??= "sec8-f7-migrate-script-app-secret-32b!";

  const fixtures: UserApiKeyRecord[] = [
    {
      id: "fix_legacy_active",
      userId: "user_a",
      label: "legacy-active",
      keyHint: "…aaaa",
      secretMaterial: "sk_live_f7_fixture_plain_aaaaaaaa",
      status: "active",
      createdAt: 1,
      revokedAt: null,
    },
    {
      id: "fix_legacy_revoked",
      userId: "user_a",
      label: "legacy-revoked",
      keyHint: "…bbbb",
      secretMaterial: "sk_live_f7_fixture_revoked_bbbbbbbb",
      status: "revoked",
      createdAt: 2,
      revokedAt: 3,
    },
    {
      id: "fix_hashed",
      userId: "user_b",
      label: "already-hashed",
      keyHint: "…cccc",
      secretMaterial: hashApiKey("sk_live_f7_fixture_hashed_cccccccc"),
      status: "active",
      createdAt: 4,
      revokedAt: null,
    },
    {
      id: "fix_anomalous",
      userId: "user_b",
      label: "anomalous",
      keyHint: "…????",
      secretMaterial: "not-a-key@@",
      status: "active",
      createdAt: 5,
      revokedAt: null,
    },
  ];

  const store = createMemoryUserApiKeyStore(fixtures);

  const dry = await migrateUserApiKeyRecords(store, await store.listAll(), { dryRun: true });
  console.log(
    JSON.stringify(
      {
        mode: "dry-run",
        writes: dry.writes,
        changedCount: dry.changedCount,
        anomalousCount: dry.anomalousCount,
        results: dry.results.map((r) => ({
          id: r.id,
          kind: r.kind,
          changed: r.changed,
          skippedAnomalous: r.skippedAnomalous,
          beforeStatus: r.beforeStatus,
          afterStatus: r.afterStatus,
          beforeHasPlaintext: r.beforeHasPlaintext,
          afterHasPlaintext: r.afterHasPlaintext,
        })),
      },
      null,
      2,
    ),
  );

  if (!apply) {
    console.log("[f7-migrate] default dry-run complete; pass --apply for synthetic apply demo");
    return;
  }

  const applied = await migrateUserApiKeyRecords(store, await store.listAll(), { dryRun: false });
  const rerun = await migrateUserApiKeyRecords(store, await store.listAll(), { dryRun: false });
  console.log(
    JSON.stringify(
      {
        mode: "apply-synthetic",
        firstWrites: applied.writes,
        firstChanged: applied.changedCount,
        rerunWrites: rerun.writes,
        rerunChanged: rerun.changedCount,
        anomalousPreserved: (await store.listAll()).some((r) => r.id === "fix_anomalous"),
      },
      null,
      2,
    ),
  );
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
