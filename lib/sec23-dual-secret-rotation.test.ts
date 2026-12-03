/**
 * wp-sec23-dual-secret-rotation｜API 金鑰雙密有界相容窗口（離線）。
 * 經產品 verifyPresentedUserApiKey／createHashedUserApiKey／listPublicUserApiKeys／revoke；
 * 可注入時鐘；不複製驗證邏輯；不讀真實 env／憑證；不改 ADMIN／enabled-only／session 密鑰語意。
 */
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import {
  hashApiKey,
  isHashedApiKey,
  isPreviousApiKeyHmacWindowOpen,
  listApiKeyHashLookupCandidates,
  resolveApiKeyHmacConfig,
  setApiKeyHmacConfigOverride,
  USER_API_KEY_HMAC_PREVIOUS_SECRET_ENV,
  USER_API_KEY_HMAC_PREVIOUS_UNTIL_MS_ENV,
  type ApiKeyHmacConfig,
} from "@/lib/crypto";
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
const prevPrevSecret = process.env[USER_API_KEY_HMAC_PREVIOUS_SECRET_ENV];
const prevUntil = process.env[USER_API_KEY_HMAC_PREVIOUS_UNTIL_MS_ENV];

const K_OLD = "sec23-dual-secret-OLD-app-secret-32b!!!!";
const K_NEW = "sec23-dual-secret-NEW-app-secret-32b!!!!";
const USER_A = "user_a_sec23";
const T0 = 1_700_000_000_000;
const UNTIL = T0 + 60_000;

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

function clearDualEnv(): void {
  delete process.env[USER_API_KEY_HMAC_PREVIOUS_SECRET_ENV];
  delete process.env[USER_API_KEY_HMAC_PREVIOUS_UNTIL_MS_ENV];
  delete process.env.USER_API_KEY_PLAINTEXT_COMPAT;
}

function cfgAt(
  now: number,
  parts: {
    current?: string;
    previous?: string;
    until?: number;
  } = {},
): ApiKeyHmacConfig {
  return {
    currentSecret: parts.current ?? K_NEW,
    previousSecret: parts.previous,
    previousUntilMs: parts.until,
    clock: { now: () => now },
  };
}

installNetworkGuards();

type CaseRow = {
  id: string;
  ok: boolean;
  networkAttempts: number;
};

const caseLog: CaseRow[] = [];

function record(id: string, ok: boolean): void {
  caseLog.push({ id, ok, networkAttempts: networkAttempts.length });
  assert.equal(networkAttempts.length, 0, `${id}: external calls must be 0`);
}

describe("sec23 dual secret rotation window", { concurrency: false }, () => {
  before(() => {
    process.env.APP_SECRET = K_NEW;
    clearDualEnv();
    setApiKeyHmacConfigOverride(null);
  });

  after(() => {
    setApiKeyHmacConfigOverride(null);
    restoreNetworkGuards();
    if (prevAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = prevAppSecret;
    if (prevCompat === undefined) delete process.env.USER_API_KEY_PLAINTEXT_COMPAT;
    else process.env.USER_API_KEY_PLAINTEXT_COMPAT = prevCompat;
    if (prevPrevSecret === undefined) delete process.env[USER_API_KEY_HMAC_PREVIOUS_SECRET_ENV];
    else process.env[USER_API_KEY_HMAC_PREVIOUS_SECRET_ENV] = prevPrevSecret;
    if (prevUntil === undefined) delete process.env[USER_API_KEY_HMAC_PREVIOUS_UNTIL_MS_ENV];
    else process.env[USER_API_KEY_HMAC_PREVIOUS_UNTIL_MS_ENV] = prevUntil;
  });

  it("fixed cases: window / deadline / unset / invalid / revoke / missing current", async () => {
    networkAttempts.length = 0;
    caseLog.length = 0;

    // —— 準備：K_old 下建立舊金鑰；切到 K_new 後建立新金鑰 ——
    const store = createMemoryUserApiKeyStore();
    const cfgOldOnly = cfgAt(T0, { current: K_OLD });
    setApiKeyHmacConfigOverride(cfgOldOnly);
    process.env.APP_SECRET = K_OLD;
    const createdOld = await createHashedUserApiKey(store, {
      userId: USER_A,
      id: "key_old_sec23",
      label: "old",
      now: T0,
    });
    const plainOld = createdOld.apiKeyOnce;
    assert.ok(isHashedApiKey(createdOld.record.secretMaterial));
    assert.equal(createdOld.record.secretMaterial, hashApiKey(plainOld, cfgOldOnly));

    // 輪替前：舊金鑰可用
    {
      const v = await verifyPresentedUserApiKey(store, plainOld, { hmacConfig: cfgOldOnly });
      assert.equal(v.ok, true);
      record("C1_BEFORE_ROTATION_OLD_OK", v.ok === true);
    }

    // 切目前密鑰＝K_new；窗口開啟（previous=K_old, until）
    const cfgWindow = cfgAt(T0 + 1, {
      current: K_NEW,
      previous: K_OLD,
      until: UNTIL,
    });
    setApiKeyHmacConfigOverride(cfgWindow);
    process.env.APP_SECRET = K_NEW;

    const createdNew = await createHashedUserApiKey(store, {
      userId: USER_A,
      id: "key_new_sec23",
      label: "new",
      now: T0 + 1,
    });
    const plainNew = createdNew.apiKeyOnce;
    // 新建只用目前密鑰
    assert.equal(createdNew.record.secretMaterial, hashApiKey(plainNew, cfgWindow));
    assert.notEqual(
      createdNew.record.secretMaterial,
      hashApiKey(plainNew, cfgAt(T0, { current: K_OLD })),
    );
    record("C2_CREATE_USES_CURRENT_ONLY", true);

    // 窗口內：新舊均可用
    {
      const vOld = await verifyPresentedUserApiKey(store, plainOld, { hmacConfig: cfgWindow });
      const vNew = await verifyPresentedUserApiKey(store, plainNew, { hmacConfig: cfgWindow });
      assert.equal(vOld.ok, true);
      assert.equal(vNew.ok, true);
      assert.equal(isPreviousApiKeyHmacWindowOpen(cfgWindow), true);
      const candidates = listApiKeyHashLookupCandidates(plainOld, cfgWindow);
      assert.equal(candidates.length, 2);
      record("C3_IN_WINDOW_BOTH_OK", vOld.ok === true && vNew.ok === true);
    }

    // 截止時刻：拒絕舊、新仍可用
    {
      const cfgAtDeadline = cfgAt(UNTIL, {
        current: K_NEW,
        previous: K_OLD,
        until: UNTIL,
      });
      assert.equal(isPreviousApiKeyHmacWindowOpen(cfgAtDeadline), false);
      const vOld = await verifyPresentedUserApiKey(store, plainOld, { hmacConfig: cfgAtDeadline });
      const vNew = await verifyPresentedUserApiKey(store, plainNew, { hmacConfig: cfgAtDeadline });
      assert.equal(vOld.ok, false);
      assert.equal(vNew.ok, true);
      record("C4_AT_DEADLINE_OLD_REJECT_NEW_OK", vOld.ok === false && vNew.ok === true);
    }

    // 截止之後
    {
      const cfgAfter = cfgAt(UNTIL + 1, {
        current: K_NEW,
        previous: K_OLD,
        until: UNTIL,
      });
      const vOld = await verifyPresentedUserApiKey(store, plainOld, { hmacConfig: cfgAfter });
      const vNew = await verifyPresentedUserApiKey(store, plainNew, { hmacConfig: cfgAfter });
      assert.equal(vOld.ok, false);
      assert.equal(vNew.ok, true);
      record("C5_AFTER_DEADLINE_OLD_REJECT_NEW_OK", vOld.ok === false && vNew.ok === true);
    }

    // 未啟用窗口（無 previous／until）：舊拒、新可
    {
      const cfgNoWindow = cfgAt(T0 + 1, { current: K_NEW });
      assert.equal(isPreviousApiKeyHmacWindowOpen(cfgNoWindow), false);
      const vOld = await verifyPresentedUserApiKey(store, plainOld, { hmacConfig: cfgNoWindow });
      const vNew = await verifyPresentedUserApiKey(store, plainNew, { hmacConfig: cfgNoWindow });
      assert.equal(vOld.ok, false);
      assert.equal(vNew.ok, true);
      record("C6_NO_WINDOW_OLD_REJECT", vOld.ok === false && vNew.ok === true);
    }

    // 無效截止（有 previous 但 until 無效）→ 不接受舊
    {
      const cfgBadUntil = cfgAt(T0 + 1, {
        current: K_NEW,
        previous: K_OLD,
        until: Number.NaN,
      });
      // 明確傳 previousUntilMs: undefined 模擬無效
      const cfgInvalid = {
        currentSecret: K_NEW,
        previousSecret: K_OLD,
        previousUntilMs: undefined,
        clock: { now: () => T0 + 1 },
      } satisfies ApiKeyHmacConfig;
      assert.equal(isPreviousApiKeyHmacWindowOpen(cfgInvalid), false);
      assert.equal(isPreviousApiKeyHmacWindowOpen(cfgBadUntil), false);
      const vOld = await verifyPresentedUserApiKey(store, plainOld, { hmacConfig: cfgInvalid });
      assert.equal(vOld.ok, false);
      // env 無效字串
      process.env.APP_SECRET = K_NEW;
      process.env[USER_API_KEY_HMAC_PREVIOUS_SECRET_ENV] = K_OLD;
      process.env[USER_API_KEY_HMAC_PREVIOUS_UNTIL_MS_ENV] = "not-a-number";
      setApiKeyHmacConfigOverride(null);
      const fromEnv = resolveApiKeyHmacConfig(process.env, {
        clock: { now: () => T0 + 1 },
      });
      assert.equal(isPreviousApiKeyHmacWindowOpen(fromEnv), false);
      const vEnv = await verifyPresentedUserApiKey(store, plainOld, { hmacConfig: fromEnv });
      assert.equal(vEnv.ok, false);
      clearDualEnv();
      record("C7_INVALID_UNTIL_NO_OLD", vOld.ok === false && vEnv.ok === false);
    }

    // 撤銷：窗口內舊／新撤銷後均拒絕
    {
      const cfgWin = cfgAt(T0 + 10, {
        current: K_NEW,
        previous: K_OLD,
        until: UNTIL,
      });
      setApiKeyHmacConfigOverride(cfgWin);
      const revOld = await revokeUserApiKey(store, USER_A, "key_old_sec23", { now: T0 + 10 });
      const revNew = await revokeUserApiKey(store, USER_A, "key_new_sec23", { now: T0 + 10 });
      assert.equal(revOld.revoked, true);
      assert.equal(revNew.revoked, true);
      const vOld = await verifyPresentedUserApiKey(store, plainOld, { hmacConfig: cfgWin });
      const vNew = await verifyPresentedUserApiKey(store, plainNew, { hmacConfig: cfgWin });
      assert.equal(vOld.ok, false);
      if (vOld.ok === false) assert.equal(vOld.reason, "revoked");
      assert.equal(vNew.ok, false);
      if (vNew.ok === false) assert.equal(vNew.reason, "revoked");
      record("C8_REVOKED_IN_WINDOW_BOTH_REJECT", vOld.ok === false && vNew.ok === false);
    }

    // 列表不含全文；再建一把僅目前密鑰雜湊
    {
      const cfgWin = cfgAt(T0 + 20, {
        current: K_NEW,
        previous: K_OLD,
        until: UNTIL,
      });
      setApiKeyHmacConfigOverride(cfgWin);
      process.env.APP_SECRET = K_NEW;
      const created = await createHashedUserApiKey(store, {
        userId: USER_A,
        id: "key_list_sec23",
        label: "list",
        now: T0 + 20,
      });
      const list = await listPublicUserApiKeys(store, USER_A, { includeRevoked: true });
      const dump = JSON.stringify(list);
      assert.equal(dump.includes(created.apiKeyOnce), false);
      assert.equal(dump.includes("ak_hmac$"), false);
      assert.equal(dump.includes(K_OLD), false);
      assert.equal(dump.includes(K_NEW), false);
      assert.equal(created.record.secretMaterial, hashApiKey(created.apiKeyOnce, cfgWin));
      record("C9_LIST_NO_SECRETS_CREATE_CURRENT", true);
    }

    // 缺少目前密鑰 → 既有安全失敗契約
    {
      setApiKeyHmacConfigOverride(null);
      const cfgMissing = {
        currentSecret: "",
        previousSecret: K_OLD,
        previousUntilMs: UNTIL,
        clock: { now: () => T0 + 1 },
      } satisfies ApiKeyHmacConfig;
      assert.throws(() => hashApiKey("sk_live_sec23_probe_xxxxxxxxxxxx", cfgMissing), /APP_SECRET/);
      await assert.rejects(
        async () =>
          verifyPresentedUserApiKey(store, "sk_live_sec23_probe_xxxxxxxxxxxx", {
            hmacConfig: cfgMissing,
          }),
        /APP_SECRET/,
      );
      record("C10_MISSING_CURRENT_FAIL_CLOSED", true);
    }

    setApiKeyHmacConfigOverride(null);
    process.env.APP_SECRET = K_NEW;
    clearDualEnv();

    assert.equal(caseLog.length, 10);
    assert.ok(caseLog.every((c) => c.ok && c.networkAttempts === 0));
  });
});
