/**
 * wp-sec8-f7-secret-boundary-local｜APP_SECRET 邊界與 API 金鑰 HMAC 離線案。
 * 合成金鑰／兩組合成 APP_SECRET；產品 hashApiKey／verify／create；不複製驗證邏輯。
 * 不讀 env 檔、不輸出秘密或雜湊值；攔截外連。
 */
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import {
  createHashedUserApiKey,
  createMemoryUserApiKeyStore,
  verifyPresentedUserApiKey,
  type UserApiKeyRecord,
} from "@/lib/user-api-key-lifecycle";
import {
  apiKeyMaterialMatches,
  hashApiKey,
  isHashedApiKey,
} from "@/lib/crypto";

/** 固定合成 API 金鑰（非真實憑證） */
const FIXED_API_KEY = "sk_live_f7_boundary_fixed_key_aaaaaa";
/** 兩組合成 APP_SECRET（≥32；僅測用） */
const SECRET_A = "sec8-f7-boundary-secret-A-32bytes-ok!!";
const SECRET_B = "sec8-f7-boundary-secret-B-32bytes-ok!!";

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
  assertAt: string;
  networkAttempts: number;
  writesDelta: number;
};

const caseLog: CaseRow[] = [];

/** 獨立載入 crypto 模組實例（cache-bust）；不改共用簽章政策 */
async function loadHashApiKeyIndependent(tag: string): Promise<typeof hashApiKey> {
  const href = `${pathToFileURL(path.join(process.cwd(), "lib", "crypto.ts")).href}?f7sb=${encodeURIComponent(tag)}`;
  const mod = (await import(href)) as { hashApiKey: typeof hashApiKey };
  return mod.hashApiKey;
}

function setSecret(v: string | undefined): void {
  if (v === undefined) delete process.env.APP_SECRET;
  else process.env.APP_SECRET = v;
}

describe("sec8-f7 secret-boundary local", { concurrency: false }, () => {
  before(() => {
    delete process.env.USER_API_KEY_PLAINTEXT_COMPAT;
    setSecret(SECRET_A);
  });

  after(() => {
    restoreNetworkGuards();
    if (prevAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = prevAppSecret;
    if (prevCompat === undefined) delete process.env.USER_API_KEY_PLAINTEXT_COMPAT;
    else process.env.USER_API_KEY_PLAINTEXT_COMPAT = prevCompat;
    // 不輸出秘密／雜湊
    console.log(
      "[sec8-f7-secret-boundary] cases=",
      caseLog.length,
      "networkAttempts=",
      networkAttempts.length,
      JSON.stringify(caseLog),
    );
  });

  it("six APP_SECRET / HMAC boundary groups via product fns; outbound 0", async () => {
    // ========== 1) 缺少 APP_SECRET：拒建立／驗證；寫入 0 ==========
    {
      networkAttempts.length = 0;
      const store = createMemoryUserApiKeyStore();
      const w0 = store.writes;
      setSecret(undefined);
      await assert.rejects(
        () => createHashedUserApiKey(store, { userId: "u1", id: "k_miss" }),
        /APP_SECRET/,
      );
      assert.equal(store.writes, w0);
      // 驗證亦拒（雜湊材料需 HMAC；缺設定時產品 hashApiKey 拋錯）
      const seeded: UserApiKeyRecord = {
        id: "k_pre",
        userId: "u1",
        label: "pre",
        keyHint: "…aaaa",
        secretMaterial: "ak_hmac$synthetic_placeholder_not_real",
        status: "active",
        createdAt: 1,
        revokedAt: null,
      };
      // placeholder 非合法產物僅觸發 isHashed 前綴路徑；改用先 A 建真雜湊再清密
      setSecret(SECRET_A);
      const realHash = hashApiKey(FIXED_API_KEY);
      assert.equal(isHashedApiKey(realHash), true);
      const store2 = createMemoryUserApiKeyStore([
        {
          id: "k_hash",
          userId: "u1",
          label: "h",
          keyHint: "…aaaa",
          secretMaterial: realHash,
          status: "active",
          createdAt: 1,
          revokedAt: null,
        },
      ]);
      const w2 = store2.writes;
      setSecret(undefined);
      await assert.rejects(
        () => verifyPresentedUserApiKey(store2, FIXED_API_KEY, { allowPlaintext: false }),
        /APP_SECRET/,
      );
      assert.equal(store2.writes, w2);
      void seeded;
      caseLog.push({
        id: "G1_MISSING_SECRET",
        expected: "reject_create_verify;writes0",
        actual: "reject_ok;writes0",
        assertAt: "createHashedUserApiKey+verifyPresentedUserApiKey+hashApiKey/key()",
        networkAttempts: networkAttempts.length,
        writesDelta: 0,
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== 2) 長度不足 32：拒建立／驗證；寫入 0 ==========
    {
      networkAttempts.length = 0;
      const store = createMemoryUserApiKeyStore();
      const w0 = store.writes;
      setSecret("short-secret-only-16"); // <32
      await assert.rejects(
        () => createHashedUserApiKey(store, { userId: "u1", id: "k_short" }),
        /APP_SECRET/,
      );
      assert.equal(store.writes, w0);
      setSecret(SECRET_A);
      const material = hashApiKey(FIXED_API_KEY);
      const storeV = createMemoryUserApiKeyStore([
        {
          id: "k_s",
          userId: "u1",
          label: "s",
          keyHint: "…aaaa",
          secretMaterial: material,
          status: "active",
          createdAt: 1,
          revokedAt: null,
        },
      ]);
      const wv = storeV.writes;
      setSecret("short-secret-only-16");
      await assert.rejects(
        () => verifyPresentedUserApiKey(storeV, FIXED_API_KEY, { allowPlaintext: false }),
        /APP_SECRET/,
      );
      assert.equal(storeV.writes, wv);
      caseLog.push({
        id: "G2_SHORT_SECRET",
        expected: "reject_create_verify;writes0",
        actual: "reject_ok;writes0",
        assertAt: "crypto.key() length<32 → hashApiKey",
        networkAttempts: networkAttempts.length,
        writesDelta: 0,
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== 3) 相同設定 × 兩次獨立模組初始化：雜湊一致且可驗證 ==========
    {
      networkAttempts.length = 0;
      setSecret(SECRET_A);
      const hashFn1 = await loadHashApiKeyIndependent("init1");
      const hashFn2 = await loadHashApiKeyIndependent("init2");
      const h1 = hashFn1(FIXED_API_KEY);
      const h2 = hashFn2(FIXED_API_KEY);
      assert.equal(h1, h2);
      assert.equal(isHashedApiKey(h1), true);
      // 與當前模組 hashApiKey 亦一致（同設定）
      assert.equal(h1, hashApiKey(FIXED_API_KEY));
      const store = createMemoryUserApiKeyStore([
        {
          id: "k_same",
          userId: "u1",
          label: "same",
          keyHint: "…aaaa",
          secretMaterial: h1,
          status: "active",
          createdAt: 1,
          revokedAt: null,
        },
      ]);
      const v = await verifyPresentedUserApiKey(store, FIXED_API_KEY, { allowPlaintext: false });
      assert.equal(v.ok, true);
      caseLog.push({
        id: "G3_SAME_SECRET_TWO_INITS",
        expected: "hash_equal;verify_ok",
        actual: v.ok ? "equal;verify_ok" : "fail",
        assertAt: "loadHashApiKeyIndependent×2 + verifyPresentedUserApiKey",
        networkAttempts: networkAttempts.length,
        writesDelta: 0,
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== 4) 設定 A 建立後：A 可驗、B 拒 ==========
    {
      networkAttempts.length = 0;
      setSecret(SECRET_A);
      const store = createMemoryUserApiKeyStore();
      const w0 = store.writes;
      const material = hashApiKey(FIXED_API_KEY);
      await store.insert({
        id: "k_ab",
        userId: "u1",
        label: "ab",
        keyHint: "…aaaa",
        secretMaterial: material,
        status: "active",
        createdAt: 1,
        revokedAt: null,
      });
      assert.equal(store.writes, w0 + 1);
      const withA = await verifyPresentedUserApiKey(store, FIXED_API_KEY, { allowPlaintext: false });
      assert.equal(withA.ok, true);
      // 改 B：產品 apiKeyMaterialMatches／verify 應拒（不複製邏輯）
      setSecret(SECRET_B);
      const withB = await verifyPresentedUserApiKey(store, FIXED_API_KEY, { allowPlaintext: false });
      assert.equal(withB.ok, false);
      if (!withB.ok) assert.equal(withB.reason, "not_found");
      // 直接產品 matches 亦 false
      assert.equal(apiKeyMaterialMatches(FIXED_API_KEY, material, { allowPlaintext: false }), false);
      setSecret(SECRET_A);
      caseLog.push({
        id: "G4_SECRET_A_THEN_B",
        expected: "A_ok;B_reject",
        actual: `A=${withA.ok};B=${withB.ok}`,
        assertAt: "hashApiKey(A)+verifyPresentedUserApiKey A/B",
        networkAttempts: networkAttempts.length,
        writesDelta: 1,
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== 5) 新雜湊不依賴相容開關；舊明文關拒／開僅 mock 成功 ==========
    {
      networkAttempts.length = 0;
      setSecret(SECRET_A);
      delete process.env.USER_API_KEY_PLAINTEXT_COMPAT;
      const hashed = hashApiKey(FIXED_API_KEY);
      const storeNew = createMemoryUserApiKeyStore([
        {
          id: "k_new",
          userId: "u1",
          label: "new",
          keyHint: "…aaaa",
          secretMaterial: hashed,
          status: "active",
          createdAt: 1,
          revokedAt: null,
        },
      ]);
      const offNew = await verifyPresentedUserApiKey(storeNew, FIXED_API_KEY, { allowPlaintext: false });
      const onNew = await verifyPresentedUserApiKey(storeNew, FIXED_API_KEY, { allowPlaintext: true });
      assert.equal(offNew.ok, true);
      assert.equal(onNew.ok, true);

      const plain = "sk_live_f7_boundary_legacy_plain_bbbb";
      const storeOld = createMemoryUserApiKeyStore([
        {
          id: "k_old",
          userId: "u1",
          label: "old",
          keyHint: "…bbbb",
          secretMaterial: plain,
          status: "active",
          createdAt: 2,
          revokedAt: null,
        },
      ]);
      const wOld = storeOld.writes;
      const offOld = await verifyPresentedUserApiKey(storeOld, plain, { allowPlaintext: false });
      const onOld = await verifyPresentedUserApiKey(storeOld, plain, { allowPlaintext: true });
      assert.equal(offOld.ok, false);
      assert.equal(onOld.ok, true);
      assert.equal(storeOld.writes, wOld);
      caseLog.push({
        id: "G5_NEW_HASH_LEGACY_COMPAT",
        expected: "new_ok_either;legacy_off_fail_on_ok;writes0",
        actual: `new=${offNew.ok}/${onNew.ok};legacy=${offOld.ok}/${onOld.ok}`,
        assertAt: "verifyPresentedUserApiKey allowPlaintext mock",
        networkAttempts: networkAttempts.length,
        writesDelta: 0,
      });
      assert.equal(networkAttempts.length, 0);
    }

    // ========== 6) 錯鑰／撤銷拒；寫入 0 ==========
    {
      networkAttempts.length = 0;
      setSecret(SECRET_A);
      const good = FIXED_API_KEY;
      const store = createMemoryUserApiKeyStore([
        {
          id: "k_ok",
          userId: "u1",
          label: "ok",
          keyHint: "…aaaa",
          secretMaterial: hashApiKey(good),
          status: "active",
          createdAt: 1,
          revokedAt: null,
        },
        {
          id: "k_rev",
          userId: "u1",
          label: "rev",
          keyHint: "…cccc",
          secretMaterial: hashApiKey("sk_live_f7_boundary_revoked_key_cccc"),
          status: "revoked",
          createdAt: 2,
          revokedAt: 3,
        },
      ]);
      const w0 = store.writes;
      const wrong = await verifyPresentedUserApiKey(store, "sk_live_f7_boundary_wrong_key_zzzzzz", {
        allowPlaintext: false,
      });
      const rev = await verifyPresentedUserApiKey(store, "sk_live_f7_boundary_revoked_key_cccc", {
        allowPlaintext: false,
      });
      assert.equal(wrong.ok, false);
      if (!wrong.ok) assert.equal(wrong.reason, "not_found");
      assert.equal(rev.ok, false);
      if (!rev.ok) assert.equal(rev.reason, "revoked");
      assert.equal(store.writes, w0);
      caseLog.push({
        id: "G6_WRONG_AND_REVOKED",
        expected: "wrong_not_found;revoked;writes0",
        actual: `wrong=${!wrong.ok && wrong.reason};rev=${!rev.ok && rev.reason};wΔ=0`,
        assertAt: "verifyPresentedUserApiKey",
        networkAttempts: networkAttempts.length,
        writesDelta: 0,
      });
      assert.equal(networkAttempts.length, 0);
    }

    assert.equal(caseLog.length, 6);
    assert.equal(
      caseLog.every((c) => c.networkAttempts === 0),
      true,
    );
    assert.equal(networkAttempts.length, 0);
  });
});
