/**
 * wp-sec13-rotation-dependencies-local｜使用者 API 金鑰輪替合成案（離線）。
 * 合成金鑰＋memory store；只呼叫產品函式；不複製驗證邏輯；不改產品碼／環境檔／lockfile。
 * APP_SECRET 僅程序內合成覆寫並於 finally／after 還原。
 * 缺口：無雙 APP_SECRET 相容窗口契約→不自行新增雙密鑰政策。
 */
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { hashApiKey, isHashedApiKey } from "@/lib/crypto";
import {
  createHashedUserApiKey,
  createMemoryUserApiKeyStore,
  listPublicUserApiKeys,
  revokeUserApiKey,
  verifyPresentedUserApiKey,
} from "@/lib/user-api-key-lifecycle";

const networkAttempts: { channel: string; detail: string }[] = [];
const originalFetch = globalThis.fetch;
const originalLookup = dns.lookup;
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
const originalNetConnect = net.connect;
const prevAppSecret = process.env.APP_SECRET;
const prevCompat = process.env.USER_API_KEY_PLAINTEXT_COMPAT;

const SECRET_A = "sec13-rotation-local-app-secret-AAAA-32b!!";
const SECRET_B = "sec13-rotation-local-app-secret-BBBB-32b!!";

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

function setAppSecret(v: string | undefined): void {
  if (v === undefined) delete process.env.APP_SECRET;
  else process.env.APP_SECRET = v;
}

installNetworkGuards();

type CaseRow = {
  id: string;
  expected: string;
  actual: string;
  networkAttempts: number;
  writesDelta?: number;
  listLeak?: boolean;
};

const caseLog: CaseRow[] = [];

describe("sec13 key rotation local", { concurrency: false }, () => {
  before(() => {
    setAppSecret(SECRET_A);
    delete process.env.USER_API_KEY_PLAINTEXT_COMPAT;
  });

  after(() => {
    restoreNetworkGuards();
    if (prevAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = prevAppSecret;
    if (prevCompat === undefined) delete process.env.USER_API_KEY_PLAINTEXT_COMPAT;
    else process.env.USER_API_KEY_PLAINTEXT_COMPAT = prevCompat;
    console.log(
      "[sec13] cases=",
      caseLog.length,
      "networkAttempts=",
      networkAttempts.length,
      JSON.stringify(caseLog),
    );
  });

  it("rotation cases via product fns; outbound 0", async () => {
    // ---------- R1 fixture（執行前）----------
    // userId=u_sec13；先建 old（id=key_old），再建替代 new（id=key_new）
    // 產品契約：可同時存在多把 active；createHashedUserApiKey 各 insert 1
    // 預期：old／new 皆 verify ok；writesΔ=2；列表無明文／雜湊
    {
      networkAttempts.length = 0;
      setAppSecret(SECRET_A);
      const store = createMemoryUserApiKeyStore();
      const w0 = store.writes;
      const old = await createHashedUserApiKey(store, {
        userId: "u_sec13",
        label: "old",
        id: "key_old",
        now: 1000,
      });
      const neu = await createHashedUserApiKey(store, {
        userId: "u_sec13",
        label: "new",
        id: "key_new",
        now: 2000,
      });
      const vOld = await verifyPresentedUserApiKey(store, old.apiKeyOnce);
      const vNew = await verifyPresentedUserApiKey(store, neu.apiKeyOnce);
      const listed = await listPublicUserApiKeys(store, "u_sec13", { includeRevoked: true });
      const dump = JSON.stringify(listed);
      const listLeak =
        dump.includes(old.apiKeyOnce) ||
        dump.includes(neu.apiKeyOnce) ||
        dump.includes(old.record.secretMaterial) ||
        dump.includes(neu.record.secretMaterial);
      assert.equal(vOld.ok, true);
      assert.equal(vNew.ok, true);
      if (vOld.ok) assert.equal(vOld.keyId, "key_old");
      if (vNew.ok) assert.equal(vNew.keyId, "key_new");
      assert.equal(isHashedApiKey(old.record.secretMaterial), true);
      assert.equal(isHashedApiKey(neu.record.secretMaterial), true);
      assert.equal(listLeak, false);
      assert.equal(store.writes - w0, 2);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        id: "R1_CREATE_REPLACEMENT_BOTH_VALID",
        expected: "old_ok;new_ok;writes2;list_no_secret",
        actual: `old=${vOld.ok};new=${vNew.ok};writesΔ=${store.writes - w0};listLeak=${listLeak}`,
        networkAttempts: networkAttempts.length,
        writesDelta: store.writes - w0,
        listLeak,
      });

      // ---------- R2 fixture（承接 R1 store）----------
      // 撤銷 key_old；預期：old→revoked；new 仍 ok；writesΔ=+1；列表無秘密
      networkAttempts.length = 0;
      const w1 = store.writes;
      const rev = await revokeUserApiKey(store, "u_sec13", "key_old", { now: 3000 });
      const vOldAfter = await verifyPresentedUserApiKey(store, old.apiKeyOnce);
      const vNewAfter = await verifyPresentedUserApiKey(store, neu.apiKeyOnce);
      const listed2 = await listPublicUserApiKeys(store, "u_sec13", { includeRevoked: true });
      const dump2 = JSON.stringify(listed2);
      const listLeak2 =
        dump2.includes(old.apiKeyOnce) ||
        dump2.includes(neu.apiKeyOnce) ||
        dump2.includes(old.record.secretMaterial) ||
        dump2.includes(neu.record.secretMaterial);
      assert.equal(rev.revoked, true);
      assert.equal(rev.record?.status, "revoked");
      assert.equal(vOldAfter.ok, false);
      if (!vOldAfter.ok) assert.equal(vOldAfter.reason, "revoked");
      assert.equal(vNewAfter.ok, true);
      assert.equal(store.writes - w1, 1);
      assert.equal(listLeak2, false);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        id: "R2_REVOKE_OLD_NEW_STILL_VALID",
        expected: "old_revoked;new_ok;writes1;list_no_secret",
        actual: `old=${!vOldAfter.ok ? vOldAfter.reason : "ok"};new=${vNewAfter.ok};writesΔ=${store.writes - w1};listLeak=${listLeak2}`,
        networkAttempts: networkAttempts.length,
        writesDelta: store.writes - w1,
        listLeak: listLeak2,
      });

      // ---------- R3 fixture：撤銷重跑（既有契約 revoke 對非 active→revoked:false）----------
      // 預期：revoked=false；writesΔ=0；new 仍 ok；old 仍 revoked
      networkAttempts.length = 0;
      const w2 = store.writes;
      const rerun = await revokeUserApiKey(store, "u_sec13", "key_old", { now: 4000 });
      const vOldRerun = await verifyPresentedUserApiKey(store, old.apiKeyOnce);
      const vNewRerun = await verifyPresentedUserApiKey(store, neu.apiKeyOnce);
      assert.equal(rerun.revoked, false);
      assert.equal(store.writes - w2, 0);
      assert.equal(vOldRerun.ok, false);
      if (!vOldRerun.ok) assert.equal(vOldRerun.reason, "revoked");
      assert.equal(vNewRerun.ok, true);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        id: "R3_REVOKE_RERUN_IDEMPOTENT",
        expected: "revoked_false;writes0;old_revoked;new_ok",
        actual: `rerun=${rerun.revoked};writesΔ=${store.writes - w2};old=${!vOldRerun.ok ? vOldRerun.reason : "ok"};new=${vNewRerun.ok}`,
        networkAttempts: networkAttempts.length,
        writesDelta: store.writes - w2,
      });
    }

    // ---------- R4 fixture：APP_SECRET 切換與還原（僅程序內）----------
    // 於 SECRET_A 雜湊固定明文；預期 A 下 verify ok；切 B 後 not_found（無雙密鑰窗）；還原 A 後 ok
    // 不新增雙 APP_SECRET 政策；writes=0（僅驗證）
    {
      networkAttempts.length = 0;
      const plain = "sk_live_sec13_app_secret_probe_key_zzzz";
      let secretDuring = SECRET_A;
      try {
        setAppSecret(SECRET_A);
        secretDuring = SECRET_A;
        const materialA = hashApiKey(plain);
        const store = createMemoryUserApiKeyStore([
          {
            id: "key_secret_probe",
            userId: "u_sec13",
            label: "probe",
            keyHint: "…zzzz",
            secretMaterial: materialA,
            status: "active",
            createdAt: 1,
            revokedAt: null,
          },
        ]);
        const w0 = store.writes;
        const underA = await verifyPresentedUserApiKey(store, plain);
        assert.equal(underA.ok, true);

        setAppSecret(SECRET_B);
        secretDuring = SECRET_B;
        const underB = await verifyPresentedUserApiKey(store, plain);
        assert.equal(underB.ok, false);
        if (!underB.ok) assert.equal(underB.reason, "not_found");

        setAppSecret(SECRET_A);
        secretDuring = SECRET_A;
        const restored = await verifyPresentedUserApiKey(store, plain);
        assert.equal(restored.ok, true);
        assert.equal(store.writes - w0, 0);
        assert.equal(networkAttempts.length, 0);
        caseLog.push({
          id: "R4_APP_SECRET_SWITCH_AND_RESTORE",
          expected: "A_ok;B_not_found;A_restore_ok;writes0;no_dual_secret_policy",
          actual: `A=${underA.ok};B=${!underB.ok ? underB.reason : "ok"};restore=${restored.ok};writesΔ=${store.writes - w0}`,
          networkAttempts: networkAttempts.length,
          writesDelta: store.writes - w0,
        });
      } finally {
        setAppSecret(SECRET_A);
        secretDuring = SECRET_A;
        void secretDuring;
      }
    }

    // 缺口紀錄（非 fail）：產品無「雙 APP_SECRET 同時驗證」契約 → 不測雙密通過
    caseLog.push({
      id: "GAP_NO_DUAL_APP_SECRET_WINDOW",
      expected: "named_gap_skip_inventing_policy",
      actual: "documented_no_product_dual_secret_compat",
      networkAttempts: 0,
    });

    assert.equal(
      networkAttempts.length,
      0,
      `non-zero outbound: ${JSON.stringify(networkAttempts)}`,
    );
  });
});
