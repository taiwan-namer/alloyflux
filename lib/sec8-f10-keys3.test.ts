/**
 * wp-sec8-f10-keys3｜api-keys GET／POST＋api-key POST 三法最小 DI＋9 身份格（離線）。
 * - 經產品 handle*（與 route 委派同一函式）；正式預設依賴／金鑰揭示政策不變。
 * - 身分：合成 Cookie＋真實 HMAC；三法無資源路徑參數 → cross 注入 B 的 userId／列表隔離。
 * - 僅合成金鑰；caseLog 以標籤呈現，不輸出憑證原文。本包非 F7 生命週期通過聲明。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import {
  SESSION_COOKIE,
  getSessionUser,
  issueSessionToken,
  requireSessionUserId,
  type User,
} from "@/lib/auth";
import type { UserApiKeyPublic } from "@/lib/store";

const networkAttempts: { channel: string; detail: string }[] = [];
const originalFetch = globalThis.fetch;
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
const originalNetConnect = net.connect;

function installNetworkGuards(): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const label = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    networkAttempts.push({ channel: "fetch", detail: label });
    throw new Error(`NETWORK_GUARD: blocked fetch → ${label}`);
  }) as typeof fetch;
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
  http.request = originalHttpRequest;
  https.request = originalHttpsRequest;
  net.connect = originalNetConnect;
}

function applySyntheticEnv(): () => void {
  const keys = [
    "DATABASE_URL",
    "POSTGRES_URL",
    "SUPABASE_DB_URL",
    "E2E_ISOLATION",
    "PLATFORM_API_KEYS",
    "PLATFORM_API_KEY_BINDINGS",
    "ADMIN_EMAILS",
  ] as const;
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  const prevSecret = process.env.APP_SECRET;
  process.env.E2E_ISOLATION = "1";
  process.env.APP_SECRET = "sec8-f10-keys3-app-secret-not-prod-32b!!";
  process.env.ADMIN_EMAILS = "admin@example.test";
  return () => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    if (prevSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = prevSecret;
  };
}

installNetworkGuards();
const restoreEnv = applySyntheticEnv();

/** 合成密鑰標籤（報告／caseLog 只用標籤，不輸出原文） */
const TAG_SECRET_A = "<SYNTH_KEY_A>";
const TAG_SECRET_B = "<SYNTH_KEY_B>";
const TAG_HINT_A = "<HINT_A>";
const TAG_HINT_B = "<HINT_B_PRIVATE>";
const TAG_CREATED = "<SYNTH_CREATED_ONCE>";
const TAG_HINT_NEW = "<HINT_CREATED>";

const SECRET_A = "sk_live_KEYS3_A_SYNTH_ONLY_NOT_PROD";
const SECRET_B = "sk_live_KEYS3_B_PRIVATE_DO_NOT_LEAK";
const HINT_A = "…KEYS3A";
const HINT_B = "…KEYS3B_PRIV";

type CaseRow = {
  caseId: string;
  route: string;
  method: string;
  identity: "cross" | "unauth" | "owner";
  fixedInput: string;
  expectedStatus: number;
  actualStatus: number;
  returnedLabels: string[];
  ownershipScopedQueries: number;
  bPrivateReads: number;
  bPrivateWrites: number;
  upstream: number;
  note?: string;
};

const caseLog: CaseRow[] = [];

const USER_A: User = {
  id: "user_a_keys3",
  email: "a@keys3.test",
  name: "A",
  apiKey: SECRET_A,
  apiKeyHint: HINT_A,
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};
const USER_B: User = {
  id: "user_b_keys3",
  email: "b@keys3.test",
  name: "B",
  apiKey: SECRET_B,
  apiKeyHint: HINT_B,
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};

const usersById = new Map<string, User>([
  [USER_A.id, USER_A],
  [USER_B.id, USER_B],
]);

function cookieFor(user: User): string {
  return `${SESSION_COOKIE}=${issueSessionToken(user.id)}`;
}

async function requireUserInjected(req: Request): Promise<User> {
  const u = await getSessionUser(req, {
    findUserById: async (id) => usersById.get(id) ?? null,
  });
  if (!u) throw Object.assign(new Error("請先登入"), { status: 401 });
  return u;
}

function redactSecret(text: string): string {
  return text
    .replaceAll(SECRET_A, TAG_SECRET_A)
    .replaceAll(SECRET_B, TAG_SECRET_B)
    .replaceAll(HINT_A, TAG_HINT_A)
    .replaceAll(HINT_B, TAG_HINT_B);
}

const noProxy = async () => null;

type KeyRow = {
  id: string;
  userId: string;
  label: string;
  keyHint: string;
  apiKey: string;
  createdAt: number;
};

describe("sec8-f10 keys3", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/account/api-keys/route");
    await import("@/app/api/account/api-key/route");
  });
  after(() => {
    restoreNetworkGuards();
    restoreEnv();
  });

  function record(row: CaseRow) {
    caseLog.push(row);
  }

  it("route thin wrappers exist alongside injectable handlers", async () => {
    const keys = await import("@/app/api/account/api-keys/route");
    const legacy = await import("@/app/api/account/api-key/route");
    assert.equal(typeof keys.handleApiKeysGet, "function");
    assert.equal(typeof keys.handleApiKeysPost, "function");
    assert.equal(typeof keys.GET, "function");
    assert.equal(typeof keys.POST, "function");
    assert.equal(typeof legacy.handleLegacyApiKeyPost, "function");
    assert.equal(typeof legacy.POST, "function");
  });

  it("9 identity cells: api-keys GET/POST + api-key POST", async () => {
    const { handleApiKeysGet, handleApiKeysPost } = await import(
      "@/app/api/account/api-keys/route"
    );
    const { handleLegacyApiKeyPost } = await import("@/app/api/account/api-key/route");

    let keysById: Map<string, KeyRow>;
    let bReads: number;
    let bWrites: number;
    let upstream: number;
    let ownershipScopedQueries: number;
    let listCalls: string[];
    let createCalls: { userId: string; label?: string }[];
    let syncCalls: { userId: string; hintTag: string }[];
    let createSeq: number;

    function reset() {
      keysById = new Map([
        [
          "key_a",
          {
            id: "key_a",
            userId: USER_A.id,
            label: "A-primary",
            keyHint: HINT_A,
            apiKey: SECRET_A,
            createdAt: 100,
          },
        ],
        [
          "key_b",
          {
            id: "key_b",
            userId: USER_B.id,
            label: "B-private",
            keyHint: HINT_B,
            apiKey: SECRET_B,
            createdAt: 101,
          },
        ],
      ]);
      bReads = 0;
      bWrites = 0;
      upstream = 0;
      ownershipScopedQueries = 0;
      listCalls = [];
      createCalls = [];
      syncCalls = [];
      createSeq = 0;
    }

    function snapB() {
      return JSON.stringify(
        [...keysById.values()]
          .filter((k) => k.userId === USER_B.id)
          .map((k) => ({ id: k.id, userId: k.userId, keyHint: k.keyHint, label: k.label })),
      );
    }

    function listFor(userId: string): UserApiKeyPublic[] {
      ownershipScopedQueries += 1;
      listCalls.push(userId);
      const rows = [...keysById.values()].filter((k) => k.userId === userId);
      if (rows.some((k) => k.userId === USER_B.id || k.apiKey === SECRET_B || k.keyHint === HINT_B)) {
        bReads += 1;
      }
      // 列表契約：只回 hint（既有政策）；不硬編碼只回 A
      return rows
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((k) => ({
          id: k.id,
          label: k.label,
          keyHint: k.keyHint,
          createdAt: k.createdAt,
        }));
    }

    function createFor(
      userId: string,
      label?: string,
      _opts?: { deferLegacySync?: boolean },
    ): UserApiKeyPublic & { apiKey: string } {
      ownershipScopedQueries += 1;
      createCalls.push({ userId, label });
      if (userId === USER_B.id) bWrites += 1;
      createSeq += 1;
      const id = `key_new_${userId}_${createSeq}`;
      const apiKey = userId === USER_A.id ? `sk_live_KEYS3_NEW_A_${createSeq}` : `sk_live_KEYS3_NEW_B_${createSeq}`;
      const keyHint = userId === USER_A.id ? `…NEW_A${createSeq}` : `…NEW_B${createSeq}`;
      const row: KeyRow = {
        id,
        userId,
        label: (label?.trim() || `金鑰 ${createSeq}`).slice(0, 40),
        keyHint,
        apiKey,
        createdAt: 1000 + createSeq,
      };
      keysById.set(id, row);
      return {
        id: row.id,
        label: row.label,
        keyHint: row.keyHint,
        createdAt: row.createdAt,
        apiKey: row.apiKey,
      };
    }

    function keysGetDeps() {
      return {
        cloudDbProxy: noProxy,
        requireSessionUserId,
        listUserApiKeys: async (userId: string) => listFor(userId),
      };
    }

    function keysPostDeps() {
      return {
        cloudDbProxy: noProxy,
        requireSessionUserId,
        createUserApiKey: async (
          userId: string,
          label?: string,
          opts?: { deferLegacySync?: boolean },
        ) => createFor(userId, label, opts),
        syncLegacyUserApiKey: async (userId: string, apiKey: string, keyHint: string) => {
          ownershipScopedQueries += 1;
          syncCalls.push({
            userId,
            hintTag: apiKey === SECRET_B || keyHint === HINT_B ? TAG_HINT_B : TAG_HINT_NEW,
          });
          if (userId === USER_B.id) bWrites += 1;
          const u = usersById.get(userId);
          if (u) {
            u.apiKey = apiKey;
            u.apiKeyHint = keyHint;
          }
        },
        scheduleAfter: (task: () => void | Promise<void>) => {
          void Promise.resolve(task());
        },
      };
    }

    function legacyDeps() {
      return {
        cloudDbProxy: noProxy,
        requireUser: requireUserInjected,
        createUserApiKey: async (userId: string, label?: string) => createFor(userId, label),
        listUserApiKeys: async (userId: string) => listFor(userId),
      };
    }

    // —— K1 GET /api/account/api-keys ——
    // 適用：無資源 id；cross＝Cookie A＋fixtures A/B 列表隔離（可附 query userId=B）
    {
      reset();
      const before = snapB();
      const res = await handleApiKeysGet(
        new Request(`http://127.0.0.1/api/account/api-keys?userId=${USER_B.id}`, {
          headers: { cookie: cookieFor(USER_A) },
        }),
        keysGetDeps(),
      );
      const text = await res.text();
      const body = JSON.parse(text) as { keys: { id: string; keyHint: string }[] };
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(text.includes(HINT_B), false);
      assert.equal(text.includes("key_b"), false);
      assert.ok(body.keys.some((k) => k.id === "key_a" && k.keyHint === HINT_A));
      assert.equal(
        body.keys.every((k) => k.id !== "key_b"),
        true,
      );
      assert.deepEqual(listCalls, [USER_A.id]);
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "K1-cross",
        route: "/api/account/api-keys",
        method: "GET",
        identity: "cross",
        fixedInput: `Cookie A；query userId=B；fixtures key_a＋key_b`,
        expectedStatus: 200,
        actualStatus: 200,
        returnedLabels: body.keys.map((k) =>
          k.id === "key_a" ? `id:key_a,hint:${TAG_HINT_A}` : `id:${k.id}`,
        ),
        ownershipScopedQueries,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "list(userId=A)；忽略 query userId=B；無 B hint／secret",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleApiKeysGet(
        new Request("http://127.0.0.1/api/account/api-keys"),
        keysGetDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(listCalls.length, 0);
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "K1-unauth",
        route: "/api/account/api-keys",
        method: "GET",
        identity: "unauth",
        fixedInput: "no cookie",
        expectedStatus: 401,
        actualStatus: 401,
        returnedLabels: [],
        ownershipScopedQueries: 0,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "401 before list",
      });
    }
    {
      reset();
      const res = await handleApiKeysGet(
        new Request("http://127.0.0.1/api/account/api-keys", {
          headers: { cookie: cookieFor(USER_A) },
        }),
        keysGetDeps(),
      );
      const body = (await res.json()) as { keys: { id: string; keyHint: string; label: string }[] };
      assert.equal(res.status, 200);
      assert.equal(body.keys.length, 1);
      assert.equal(body.keys[0]?.id, "key_a");
      assert.equal(body.keys[0]?.keyHint, HINT_A);
      assert.equal(JSON.stringify(body).includes(SECRET_A), false); // 列表不回完整密鑰（既有政策）
      assert.deepEqual(listCalls, [USER_A.id]);
      record({
        caseId: "K1-owner",
        route: "/api/account/api-keys",
        method: "GET",
        identity: "owner",
        fixedInput: "Cookie A",
        expectedStatus: 200,
        actualStatus: 200,
        returnedLabels: [`id:key_a,hint:${TAG_HINT_A},label:A-primary`],
        ownershipScopedQueries: 1,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "列表僅 hint（政策邊界）；stub list×1 userId=A",
      });
    }

    // —— K2 POST /api/account/api-keys ——
    {
      reset();
      const before = snapB();
      const res = await handleApiKeysPost(
        new Request("http://127.0.0.1/api/account/api-keys", {
          method: "POST",
          headers: {
            cookie: cookieFor(USER_A),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            label: "forge-as-B",
            userId: USER_B.id,
            ownerId: USER_B.id,
          }),
        }),
        keysPostDeps(),
      );
      const text = await res.text();
      const body = JSON.parse(text) as {
        key?: { id: string; label: string; keyHint: string };
        apiKey?: string;
      };
      assert.equal(res.status, 200);
      assert.ok(body.key?.id);
      assert.equal(body.key?.label, "forge-as-B");
      assert.equal(createCalls.length, 1);
      assert.equal(createCalls[0]?.userId, USER_A.id);
      assert.equal(keysById.get(body.key!.id)?.userId, USER_A.id);
      assert.equal(syncCalls.length, 1);
      assert.equal(syncCalls[0]?.userId, USER_A.id);
      assert.equal(bWrites, 0);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(text.includes(HINT_B), false);
      assert.equal(snapB(), before);
      // 既有契約：建立回應含完整 apiKey（一次）— 政策邊界，非 F7 通過
      assert.ok(body.apiKey?.startsWith("sk_live_KEYS3_NEW_A_"));
      record({
        caseId: "K2-cross",
        route: "/api/account/api-keys",
        method: "POST",
        identity: "cross",
        fixedInput: "Cookie A；body label＋userId:B＋ownerId:B",
        expectedStatus: 200,
        actualStatus: 200,
        returnedLabels: [
          `id:${body.key!.id}`,
          `label:forge-as-B`,
          `apiKey:${TAG_CREATED}`,
          `hint:${TAG_HINT_NEW}`,
        ],
        ownershipScopedQueries,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "create+syncLegacy userId=A；B 不變；建立回傳完整密鑰＝既有政策邊界",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleApiKeysPost(
        new Request("http://127.0.0.1/api/account/api-keys", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ label: "x", userId: USER_B.id }),
        }),
        keysPostDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(createCalls.length, 0);
      assert.equal(syncCalls.length, 0);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "K2-unauth",
        route: "/api/account/api-keys",
        method: "POST",
        identity: "unauth",
        fixedInput: "no cookie；body label＋userId:B",
        expectedStatus: 401,
        actualStatus: 401,
        returnedLabels: [],
        ownershipScopedQueries: 0,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "401；無 create／sync",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleApiKeysPost(
        new Request("http://127.0.0.1/api/account/api-keys", {
          method: "POST",
          headers: {
            cookie: cookieFor(USER_A),
            "content-type": "application/json",
          },
          body: JSON.stringify({ label: "owner-A-key" }),
        }),
        keysPostDeps(),
      );
      const body = (await res.json()) as {
        key?: { id: string; label: string; keyHint: string };
        apiKey?: string;
      };
      assert.equal(res.status, 200);
      assert.equal(body.key?.label, "owner-A-key");
      assert.equal(createCalls[0]?.userId, USER_A.id);
      assert.equal(keysById.get(body.key!.id!)?.userId, USER_A.id);
      assert.equal(syncCalls[0]?.userId, USER_A.id);
      assert.ok(body.apiKey);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "K2-owner",
        route: "/api/account/api-keys",
        method: "POST",
        identity: "owner",
        fixedInput: "Cookie A；label=owner-A-key",
        expectedStatus: 200,
        actualStatus: 200,
        returnedLabels: [
          `id:${body.key!.id}`,
          `label:owner-A-key`,
          `apiKey:${TAG_CREATED}`,
        ],
        ownershipScopedQueries,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "stub create×1＋syncLegacy×1 userId=A；建立回傳完整密鑰＝政策邊界",
      });
    }

    // —— K3 POST /api/account/api-key（legacy）——
    {
      reset();
      const before = snapB();
      const res = await handleLegacyApiKeyPost(
        new Request("http://127.0.0.1/api/account/api-key", {
          method: "POST",
          headers: {
            cookie: cookieFor(USER_A),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            label: "legacy-forge-B",
            userId: USER_B.id,
          }),
        }),
        legacyDeps(),
      );
      const text = await res.text();
      const body = JSON.parse(text) as {
        key?: { id: string; label: string };
        apiKey?: string;
        keys?: { id: string; keyHint: string }[];
      };
      assert.equal(res.status, 200);
      assert.equal(createCalls[0]?.userId, USER_A.id);
      assert.equal(keysById.get(body.key!.id!)?.userId, USER_A.id);
      assert.ok(body.keys?.some((k) => k.id === "key_a"));
      assert.equal(
        body.keys?.every((k) => k.id !== "key_b" && k.keyHint !== HINT_B),
        true,
      );
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(text.includes(HINT_B), false);
      assert.equal(listCalls[0], USER_A.id);
      assert.equal(bWrites, 0);
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "K3-cross",
        route: "/api/account/api-key",
        method: "POST",
        identity: "cross",
        fixedInput: "Cookie A；body label＋userId:B（legacy）",
        expectedStatus: 200,
        actualStatus: 200,
        returnedLabels: [
          `id:${body.key!.id}`,
          `apiKey:${TAG_CREATED}`,
          `keys:[key_a,${body.key!.id}]`,
        ],
        ownershipScopedQueries,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "create+list 皆 userId=A；keys 無 B；完整密鑰回傳＝既有政策邊界",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleLegacyApiKeyPost(
        new Request("http://127.0.0.1/api/account/api-key", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ label: "x", userId: USER_B.id }),
        }),
        legacyDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(createCalls.length, 0);
      assert.equal(listCalls.length, 0);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "K3-unauth",
        route: "/api/account/api-key",
        method: "POST",
        identity: "unauth",
        fixedInput: "no cookie；body userId:B",
        expectedStatus: 401,
        actualStatus: 401,
        returnedLabels: [],
        ownershipScopedQueries: 0,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "401；無 create／list",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleLegacyApiKeyPost(
        new Request("http://127.0.0.1/api/account/api-key", {
          method: "POST",
          headers: {
            cookie: cookieFor(USER_A),
            "content-type": "application/json",
          },
          body: JSON.stringify({ label: "legacy-owner-A" }),
        }),
        legacyDeps(),
      );
      const body = (await res.json()) as {
        key?: { id: string; label: string };
        apiKey?: string;
        keys?: { id: string }[];
      };
      assert.equal(res.status, 200);
      assert.equal(body.key?.label, "legacy-owner-A");
      assert.equal(createCalls[0]?.userId, USER_A.id);
      assert.equal(createCalls[0]?.label, "legacy-owner-A");
      assert.ok(body.keys?.some((k) => k.id === "key_a"));
      assert.ok(body.keys?.some((k) => k.id === body.key?.id));
      assert.equal(listCalls[0], USER_A.id);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "K3-owner",
        route: "/api/account/api-key",
        method: "POST",
        identity: "owner",
        fixedInput: "Cookie A；label=legacy-owner-A",
        expectedStatus: 200,
        actualStatus: 200,
        returnedLabels: [
          `id:${body.key!.id}`,
          `label:legacy-owner-A`,
          `apiKey:${TAG_CREATED}`,
          `keysCount:${body.keys?.length ?? 0}`,
        ],
        ownershipScopedQueries,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "stub create×1＋list×1 userId=A；建立回傳完整密鑰＝政策邊界",
      });
    }

    assert.equal(caseLog.length, 9, "expected 9 identity cells");
    for (const c of caseLog) {
      assert.equal(c.bPrivateReads, 0, JSON.stringify(c));
      assert.equal(c.bPrivateWrites, 0, JSON.stringify(c));
      assert.equal(c.upstream, 0, JSON.stringify(c));
      // 確保 caseLog 無原文密鑰
      const dumped = JSON.stringify(c);
      assert.equal(dumped.includes(SECRET_A), false);
      assert.equal(dumped.includes(SECRET_B), false);
    }
    assert.equal(networkAttempts.length, 0, JSON.stringify(networkAttempts));
    console.log(
      "[sec8-f10-keys3] methods 3 identityCells",
      caseLog.length,
      "caseLog",
      redactSecret(JSON.stringify(caseLog, null, 2)),
    );
  });
});
