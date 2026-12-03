/**
 * wp-sec8-f7-key-lifecycle-local｜使用者 API 金鑰雜湊生命週期離線驗收。
 * 合成 store／handler DI；攔截外連；不讀憑證、不接真實 DB。
 */
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { hashApiKey, isHashedApiKey, isPlaintextApiKey } from "@/lib/crypto";
import {
  createHashedUserApiKey,
  createMemoryUserApiKeyStore,
  listPublicUserApiKeys,
  migrateUserApiKeyRecords,
  revealStoredPlaintextIfAny,
  revokeUserApiKey,
  verifyPresentedUserApiKey,
  type UserApiKeyRecord,
} from "@/lib/user-api-key-lifecycle";
import { handleApiKeysGet, handleApiKeysPost } from "@/app/api/account/api-keys/route";
import { handleDeleteApiKey } from "@/app/api/account/api-keys/[id]/route";

const networkAttempts: { channel: string; detail: string }[] = [];
const originalFetch = globalThis.fetch;
const originalLookup = dns.lookup;
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
const originalNetConnect = net.connect;
const prevAppSecret = process.env.APP_SECRET;
const prevCompat = process.env.USER_API_KEY_PLAINTEXT_COMPAT;

function installNetworkGuards(): void {
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const label = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    networkAttempts.push({ channel: "fetch", detail: label });
    throw new Error(`NETWORK_GUARD: blocked fetch → ${label}`);
  }) as typeof fetch;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (dns as any).lookup = (...args: unknown[]) => {
    networkAttempts.push({ channel: "dns.lookup", detail: String(args[0]) });
    const cb = args[args.length - 1];
    if (typeof cb === "function") {
      (cb as (err: Error) => void)(new Error("NETWORK_GUARD: blocked dns"));
      return;
    }
    throw new Error("NETWORK_GUARD: blocked dns");
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (http as any).request = (...args: unknown[]) => {
    networkAttempts.push({ channel: "http.request", detail: String(args[0]) });
    throw new Error("NETWORK_GUARD: blocked http.request");
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (https as any).request = (...args: unknown[]) => {
    networkAttempts.push({ channel: "https.request", detail: String(args[0]) });
    throw new Error("NETWORK_GUARD: blocked https.request");
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (net as any).connect = (...args: unknown[]) => {
    networkAttempts.push({ channel: "net.connect", detail: String(args[0]) });
    throw new Error("NETWORK_GUARD: blocked net.connect");
  };
}

function restoreNetworkGuards(): void {
  globalThis.fetch = originalFetch;
  dns.lookup = originalLookup;
  http.request = originalHttpRequest;
  https.request = originalHttpsRequest;
  net.connect = originalNetConnect;
}

installNetworkGuards();

type CaseRow = {
  id: string;
  expected: string;
  actual: string;
  networkAttempts: number;
  writesDelta?: number;
};

const caseLog: CaseRow[] = [];

describe("sec8-f7 key lifecycle local", { concurrency: false }, () => {
  before(() => {
    process.env.APP_SECRET = "sec8-f7-key-lifecycle-local-app-secret-32b!";
    delete process.env.USER_API_KEY_PLAINTEXT_COMPAT;
  });

  after(() => {
    restoreNetworkGuards();
    if (prevAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = prevAppSecret;
    if (prevCompat === undefined) delete process.env.USER_API_KEY_PLAINTEXT_COMPAT;
    else process.env.USER_API_KEY_PLAINTEXT_COMPAT = prevCompat;
    console.log("[sec8-f7] cases=", caseLog.length, "networkAttempts=", networkAttempts.length, JSON.stringify(caseLog));
  });

  it("lifecycle matrix + migrate fixtures + authz writes=0; outbound 0", async () => {
    // ========== 建立：一次揭示；儲存無明文 ==========
    {
      networkAttempts.length = 0;
      const store = createMemoryUserApiKeyStore();
      const w0 = store.writes;
      const { record, apiKeyOnce } = await createHashedUserApiKey(store, {
        userId: "user_a",
        label: "primary",
        id: "key_a1",
      });
      assert.equal(apiKeyOnce.startsWith("sk_live_"), true);
      assert.equal(isHashedApiKey(record.secretMaterial), true);
      assert.equal(isPlaintextApiKey(record.secretMaterial), false);
      assert.equal(record.secretMaterial.includes(apiKeyOnce), false);
      const listed = await listPublicUserApiKeys(store, "user_a");
      assert.equal(listed.length, 1);
      assert.equal("secretMaterial" in listed[0]!, false);
      assert.equal(JSON.stringify(listed).includes(apiKeyOnce), false);
      assert.equal(JSON.stringify(listed).includes(record.secretMaterial), false);
      assert.equal(await revealStoredPlaintextIfAny(store, "user_a", "key_a1"), null);
      const v = await verifyPresentedUserApiKey(store, apiKeyOnce);
      assert.equal(v.ok, true);
      caseLog.push({
        id: "CREATE_HASH_ONCE",
        expected: "reveal_once;store_hashed;list_no_secret;verify_ok",
        actual: "ok",
        networkAttempts: networkAttempts.length,
        writesDelta: store.writes - w0,
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== 驗證：有效／錯誤／撤銷 ==========
    {
      networkAttempts.length = 0;
      const plain = "sk_live_f7_verify_valid_key_xxxx";
      const store = createMemoryUserApiKeyStore([
        {
          id: "key_ok",
          userId: "user_a",
          label: "ok",
          keyHint: "…xxxx",
          secretMaterial: hashApiKey(plain),
          status: "active",
          createdAt: 1,
          revokedAt: null,
        },
        {
          id: "key_rev",
          userId: "user_a",
          label: "rev",
          keyHint: "…yyyy",
          secretMaterial: hashApiKey("sk_live_f7_verify_revoked_key_yyyy"),
          status: "revoked",
          createdAt: 2,
          revokedAt: 3,
        },
      ]);
      const ok = await verifyPresentedUserApiKey(store, plain);
      const bad = await verifyPresentedUserApiKey(store, "sk_live_f7_verify_wrong_zzzzzzzz");
      const rev = await verifyPresentedUserApiKey(store, "sk_live_f7_verify_revoked_key_yyyy");
      assert.equal(ok.ok, true);
      assert.equal(bad.ok, false);
      if (!bad.ok) assert.equal(bad.reason, "not_found");
      assert.equal(rev.ok, false);
      if (!rev.ok) assert.equal(rev.reason, "revoked");
      caseLog.push({
        id: "VERIFY_OK_BAD_REVOKED",
        expected: "ok/not_found/revoked",
        actual: `${ok.ok}/${!bad.ok && !bad.ok ? bad.reason : "?"}/${!rev.ok ? rev.reason : "?"}`,
        networkAttempts: networkAttempts.length,
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== 產品接點：列表無秘密；建立回應一次揭示 ==========
    {
      networkAttempts.length = 0;
      const store = createMemoryUserApiKeyStore();
      let lastPlain: string | null = null;
      const create = async (userId: string, label?: string) => {
        const { record, apiKeyOnce } = await createHashedUserApiKey(store, { userId, label });
        lastPlain = apiKeyOnce;
        return {
          id: record.id,
          label: record.label,
          keyHint: record.keyHint,
          createdAt: record.createdAt,
          apiKey: apiKeyOnce,
        };
      };
      const list = async (userId: string) => listPublicUserApiKeys(store, userId);
      const post = await handleApiKeysPost(
        new Request("http://127.0.0.1/api/account/api-keys", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ label: "via-route" }),
        }),
        {
          cloudDbProxy: async () => null,
          requireSessionUserId: () => "user_a",
          createUserApiKey: create,
          syncLegacyUserApiKey: async () => undefined,
          scheduleAfter: (t) => {
            void t();
          },
        },
      );
      assert.equal(post.status, 200);
      const postBody = (await post.json()) as { apiKey?: string; key?: { keyHint?: string } };
      assert.equal(postBody.apiKey, lastPlain);
      assert.equal(typeof postBody.key?.keyHint, "string");
      assert.equal(JSON.stringify(postBody.key).includes("ak_hmac$"), false);

      const get = await handleApiKeysGet(new Request("http://127.0.0.1/api/account/api-keys"), {
        cloudDbProxy: async () => null,
        requireSessionUserId: () => "user_a",
        listUserApiKeys: list,
      });
      assert.equal(get.status, 200);
      const getBody = (await get.json()) as { keys: unknown[] };
      const dumped = JSON.stringify(getBody);
      assert.equal(dumped.includes(lastPlain!), false);
      assert.equal(dumped.includes("ak_hmac$"), false);
      assert.equal(dumped.includes("sk_live_"), false);
      caseLog.push({
        id: "ROUTE_CREATE_LIST",
        expected: "post_has_once;list_no_secret_or_hash",
        actual: "ok",
        networkAttempts: networkAttempts.length,
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== 未登入／跨帳撤銷：寫入 0 ==========
    {
      networkAttempts.length = 0;
      const store = createMemoryUserApiKeyStore();
      await createHashedUserApiKey(store, { userId: "user_b", id: "key_b1", label: "b" });
      const w0 = store.writes;

      const unauth = await handleDeleteApiKey(
        new Request("http://127.0.0.1/api/account/api-keys/key_b1", { method: "DELETE" }),
        { params: Promise.resolve({ id: "key_b1" }) },
        {
          cloudProxy: async () => null,
          requireSessionUserId: () => {
            throw Object.assign(new Error("Unauthorized"), { status: 401 });
          },
          deleteUserApiKey: async () => {
            throw new Error("MUST_NOT_DELETE");
          },
        },
      );
      assert.equal(unauth.status, 401);

      let crossDeletes = 0;
      const cross = await handleDeleteApiKey(
        new Request("http://127.0.0.1/api/account/api-keys/key_b1", { method: "DELETE" }),
        { params: Promise.resolve({ id: "key_b1" }) },
        {
          cloudProxy: async () => null,
          requireSessionUserId: () => "user_a",
          deleteUserApiKey: async (uid, kid) => {
            crossDeletes += 1;
            // 產品契約：以 session userId 約束；A 撤 B → deleted false、無變更
            if (uid !== "user_b") return { deleted: false };
            return revokeUserApiKey(store, uid, kid).then((r) => ({
              deleted: r.revoked,
              deletedApiKey: r.record?.secretMaterial,
            }));
          },
        },
      );
      assert.equal(cross.status, 404);
      assert.equal(crossDeletes, 1);
      assert.equal(store.writes, w0);
      const still = await store.getById("user_b", "key_b1");
      assert.equal(still?.status, "active");
      caseLog.push({
        id: "UNAUTH_AND_CROSS_REVOKE",
        expected: "401;404;writes0",
        actual: `${unauth.status};${cross.status};writesDelta=${store.writes - w0}`,
        networkAttempts: networkAttempts.length,
        writesDelta: store.writes - w0,
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== 遷移：dry-run 0 寫入；apply 後可驗證；重跑 0；異常保留 ==========
    {
      networkAttempts.length = 0;
      const plainActive = "sk_live_f7_mig_active_aaaaaaaa";
      const plainRevoked = "sk_live_f7_mig_revoked_bbbbbbbb";
      const hashedPlain = "sk_live_f7_mig_hashed_cccccccc";
      const seed: UserApiKeyRecord[] = [
        {
          id: "mig_active",
          userId: "u1",
          label: "a",
          keyHint: "…aaaa",
          secretMaterial: plainActive,
          status: "active",
          createdAt: 1,
          revokedAt: null,
        },
        {
          id: "mig_revoked",
          userId: "u1",
          label: "r",
          keyHint: "…bbbb",
          secretMaterial: plainRevoked,
          status: "revoked",
          createdAt: 2,
          revokedAt: 9,
        },
        {
          id: "mig_hashed",
          userId: "u2",
          label: "h",
          keyHint: "…cccc",
          secretMaterial: hashApiKey(hashedPlain),
          status: "active",
          createdAt: 3,
          revokedAt: null,
        },
        {
          id: "mig_anom",
          userId: "u2",
          label: "x",
          keyHint: "…????",
          secretMaterial: "weird::material",
          status: "active",
          createdAt: 4,
          revokedAt: null,
        },
      ];
      const store = createMemoryUserApiKeyStore(seed);
      const w0 = store.writes;
      const dry = await migrateUserApiKeyRecords(store, await store.listAll(), { dryRun: true });
      assert.equal(dry.writes, 0);
      assert.equal(store.writes, w0);
      assert.equal(dry.changedCount, 2);
      assert.equal(dry.anomalousCount, 1);
      // dry-run 後仍為明文
      assert.equal(isPlaintextApiKey((await store.getById("u1", "mig_active"))!.secretMaterial), true);

      const applied = await migrateUserApiKeyRecords(store, await store.listAll(), { dryRun: false });
      assert.equal(applied.writes, 2);
      assert.equal(applied.changedCount, 2);
      const afterActive = await store.getById("u1", "mig_active");
      const afterRev = await store.getById("u1", "mig_revoked");
      const afterAnom = await store.getById("u2", "mig_anom");
      assert.equal(afterActive?.status, "active");
      assert.equal(isHashedApiKey(afterActive!.secretMaterial), true);
      assert.equal(isPlaintextApiKey(afterActive!.secretMaterial), false);
      assert.equal(afterRev?.status, "revoked");
      assert.equal(isHashedApiKey(afterRev!.secretMaterial), true);
      assert.equal(afterAnom?.secretMaterial, "weird::material");

      const vActive = await verifyPresentedUserApiKey(store, plainActive, { allowPlaintext: false });
      const vRev = await verifyPresentedUserApiKey(store, plainRevoked, { allowPlaintext: false });
      const vHashed = await verifyPresentedUserApiKey(store, hashedPlain, { allowPlaintext: false });
      assert.equal(vActive.ok, true);
      assert.equal(vRev.ok, false);
      if (!vRev.ok) assert.equal(vRev.reason, "revoked");
      assert.equal(vHashed.ok, true);

      const w1 = store.writes;
      const rerun = await migrateUserApiKeyRecords(store, await store.listAll(), { dryRun: false });
      assert.equal(rerun.changedCount, 0);
      assert.equal(rerun.writes, 0);
      assert.equal(store.writes, w1);

      caseLog.push({
        id: "MIGRATE_DRY_APPLY_RERUN",
        expected: "dryWrites0;apply2;rerun0;anomKept;validity",
        actual: `dryW=${dry.writes};applyW=${applied.writes};rerunW=${rerun.writes};anom=${afterAnom?.secretMaterial === "weird::material"}`,
        networkAttempts: networkAttempts.length,
        writesDelta: applied.writes,
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== 相容窗：僅 mock；預設關 ==========
    {
      networkAttempts.length = 0;
      const plain = "sk_live_f7_compat_plain_dddddddd";
      const store = createMemoryUserApiKeyStore([
        {
          id: "compat1",
          userId: "u1",
          label: "c",
          keyHint: "…dddd",
          secretMaterial: plain,
          status: "active",
          createdAt: 1,
          revokedAt: null,
        },
      ]);
      const off = await verifyPresentedUserApiKey(store, plain, { allowPlaintext: false });
      const on = await verifyPresentedUserApiKey(store, plain, { allowPlaintext: true });
      assert.equal(off.ok, false);
      assert.equal(on.ok, true);
      caseLog.push({
        id: "COMPAT_WINDOW_MOCK",
        expected: "default_off_fail;mock_on_ok",
        actual: `off=${off.ok};on=${on.ok}`,
        networkAttempts: networkAttempts.length,
      });
      assert.equal(networkAttempts.length, 0);
    }

    assert.equal(caseLog.every((c) => c.networkAttempts === 0), true);
    assert.equal(networkAttempts.length, 0);
  });
});
