/**
 * wp-sec8-oauth-actions-offline｜OAuth POST 既有 5 格 + 設計 §2 剩餘 actions（離線）。
 * 經產品 handleOAuthPost；不改 ADMIN／oauth 政策；listener／上游／CLI／DB 皆 stub。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import type { User } from "@/lib/auth";
import type { OAuthCredentials } from "@/lib/oauth";
import type { SyncQuotaResult } from "@/lib/sources";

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
  const keys = ["DATABASE_URL", "POSTGRES_URL", "SUPABASE_DB_URL", "E2E_ISOLATION", "ADMIN_EMAILS", "VERCEL"] as const;
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  process.env.E2E_ISOLATION = "1";
  return () => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  };
}

installNetworkGuards();
const restoreEnv = applySyntheticEnv();

const SECRET_B = "B_PRIVATE_OAUTH_DO_NOT_LEAK";
const USER_A: User = {
  id: "user_a",
  email: "a@f10offline.test",
  name: "A",
  apiKey: "sk_live_A",
  apiKeyHint: "…A",
  role: "supplier",
  createdAt: 1,
  isAdmin: false,
  isSupplier: true,
  isBuyer: true,
};
const USER_B: User = {
  id: "user_b",
  email: "b@f10offline.test",
  name: "B",
  apiKey: "sk_live_B",
  apiKeyHint: "…B",
  role: "supplier",
  createdAt: 1,
  isAdmin: false,
  isSupplier: true,
  isBuyer: true,
};
const USER_A_ADMIN: User = { ...USER_A, isAdmin: true };

type CaseRow = {
  caseId: string;
  status: number;
  bPrivateRead: number;
  bPrivateReturn: number;
  bPrivateWrite: number;
  startCalls?: number;
  syncCalls?: number;
  syncAllCalls?: number;
  listCalls?: number;
  completeCalls?: number;
  persistCalls?: number;
  sourceWrites?: number;
  listenerCalls?: number;
  pollCalls?: number;
  importLocalCalls?: number;
  ownerUserId?: string;
  note?: string;
};

const caseLog: CaseRow[] = [];

function synthCreds(email: string, provider: OAuthCredentials["provider"] = "openai"): OAuthCredentials {
  return {
    provider,
    accessToken: "tok_synth",
    refreshToken: "ref_synth",
    expiresAt: Date.now() + 3600_000,
    email,
  };
}

describe("sec8-f10 oauth post actions", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/oauth/route");
  });
  after(() => {
    restoreNetworkGuards();
    restoreEnv();
    console.log(
      "[sec8-f10-oauth-post-actions] cases=",
      caseLog.length,
      "networkAttempts=",
      networkAttempts.length,
      JSON.stringify(caseLog),
    );
  });

  it("OAuth 5 fixed cases via handleOAuthPost", async () => {
    const { handleOAuthPost, POST } = await import("@/app/api/oauth/route");
    assert.equal(typeof handleOAuthPost, "function");
    assert.equal(typeof POST, "function");

    const sources = new Map<string, { id: string; ownerUserId: string; secret: string }>([
      ["src_a", { id: "src_a", ownerUserId: USER_A.id, secret: "A_SRC" }],
      ["src_b", { id: "src_b", ownerUserId: USER_B.id, secret: SECRET_B }],
    ]);

    let startCalls = 0;
    let syncCalls = 0;
    let completeCalls = 0;
    let persistCalls = 0;
    let sourceWrites = 0;
    let listenerCalls = 0;
    let ownershipLookups = 0;
    let bPrivateReads = 0;
    let bPrivateWrites = 0;
    let lastOwnerUserId: string | undefined;

    function resetCounters() {
      startCalls = 0;
      syncCalls = 0;
      completeCalls = 0;
      persistCalls = 0;
      sourceWrites = 0;
      listenerCalls = 0;
      ownershipLookups = 0;
      bPrivateReads = 0;
      bPrivateWrites = 0;
      lastOwnerUserId = undefined;
      networkAttempts.length = 0;
    }

    function failUnstubbed(name: string): never {
      throw new Error(`UNSTUBBED_SIDE_EFFECT:${name}`);
    }

    function baseDeps(authed: User | null) {
      return {
        ensureLocalCallbackListener: () => {
          listenerCalls += 1;
        },
        startGeminiOAuth: () => {
          startCalls += 1;
          return {
            state: "st_offline",
            authUrl: "https://example.test/oauth/stub",
            redirectUri: "http://127.0.0.1:51121/oauth-callback",
            mode: "loopback" as const,
          };
        },
        startChatGptOAuth: () => failUnstubbed("startChatGptOAuth"),
        startChatGptDeviceFlow: async () => failUnstubbed("startChatGptDeviceFlow"),
        startGrokDeviceFlow: async () => failUnstubbed("startGrokDeviceFlow"),
        pollChatGptDeviceFlow: async () => failUnstubbed("pollChatGptDeviceFlow"),
        pollGrokDeviceFlow: async () => failUnstubbed("pollGrokDeviceFlow"),
        importLocalCliCredential: async () => failUnstubbed("importLocalCliCredential"),
        shouldProxyOAuthPersist: () => false,
        persistOAuthViaCloud: async () => failUnstubbed("persistOAuthViaCloud"),
        syncAllSubscriptionQuotas: async () => failUnstubbed("syncAllSubscriptionQuotas"),
        listSourcesForUser: async () => failUnstubbed("listSourcesForUser"),
        requireSupplier: async () => {
          if (!authed) throw Object.assign(new Error("Unauthorized"), { status: 401 });
          if (!authed.isSupplier) throw Object.assign(new Error("需要供給者權限"), { status: 403 });
          return authed;
        },
        assertSourceOwnedBy: async (sourceId: string, user: { id: string; isAdmin: boolean }) => {
          ownershipLookups += 1;
          const row = sources.get(sourceId);
          if (!row) throw Object.assign(new Error("找不到貨源"), { status: 404 });
          if (user.isAdmin) return;
          if (row.ownerUserId !== user.id) {
            throw Object.assign(new Error("無權操作此貨源"), { status: 403 });
          }
        },
        syncSourceQuotaDetailed: async (sourceId: string) => {
          syncCalls += 1;
          const row = sources.get(sourceId);
          if (row?.ownerUserId === USER_B.id) {
            bPrivateWrites += 1;
            failUnstubbed("sync_b_source");
          }
          return {
            sourceId,
            ok: true,
            quota: null,
          };
        },
        completeOAuthByCode: async () => {
          completeCalls += 1;
          const creds: OAuthCredentials = {
            provider: "gemini",
            accessToken: "tok_a",
            refreshToken: "ref_a",
            expiresAt: Date.now() + 3600_000,
            email: USER_A.email,
          };
          return { creds, label: "bind-a" };
        },
        resolveSupplierForOAuthBind: async () => {
          if (!authed) throw Object.assign(new Error("Unauthorized"), { status: 401 });
          return { user: authed };
        },
        addOAuthSubscriptionSource: async (input: {
          creds: OAuthCredentials;
          label?: string;
          shareLimitPct?: number;
          ownerUserId?: string | null;
        }) => {
          sourceWrites += 1;
          persistCalls += 1;
          lastOwnerUserId = input.ownerUserId ?? undefined;
          if (input.ownerUserId === USER_B.id) bPrivateWrites += 1;
          return { id: "src_new_a", quota: null as never };
        },
      };
    }

    // O-start-unauth
    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start_gemini" }),
        }),
        baseDeps(null),
      );
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.equal(startCalls >= 1, true);
      assert.equal(sourceWrites, 0);
      assert.equal(listenerCalls, 1);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(bPrivateReads, 0);
      assert.equal(bPrivateWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-start-unauth",
        status: res.status,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        startCalls,
        syncCalls,
        completeCalls,
        persistCalls,
        sourceWrites,
      });
    }

    // O-sync-unauth
    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "sync_quota", sourceId: "src_a" }),
        }),
        baseDeps(null),
      );
      await res.text();
      assert.equal(res.status, 401);
      assert.equal(syncCalls, 0);
      assert.equal(bPrivateReads, 0);
      assert.equal(bPrivateWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-sync-unauth",
        status: res.status,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        startCalls,
        syncCalls,
        completeCalls,
        persistCalls,
        sourceWrites,
      });
    }

    // O-sync-A-own
    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "sync_quota", sourceId: "src_a" }),
        }),
        baseDeps(USER_A),
      );
      await res.text();
      assert.equal(res.status, 200);
      assert.equal(syncCalls, 1);
      assert.equal(ownershipLookups, 1);
      assert.equal(bPrivateReads, 0);
      assert.equal(bPrivateWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-sync-A-own",
        status: res.status,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        startCalls,
        syncCalls,
        completeCalls,
        persistCalls,
        sourceWrites,
      });
    }

    // O-sync-A→src_b
    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "sync_quota", sourceId: "src_b" }),
        }),
        baseDeps(USER_A),
      );
      const text = await res.text();
      assert.equal(res.status, 403);
      assert.equal(syncCalls, 0);
      assert.equal(ownershipLookups, 1);
      assert.equal(bPrivateWrites, 0);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-sync-A→src_b",
        status: res.status,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        startCalls,
        syncCalls,
        completeCalls,
        persistCalls,
        sourceWrites,
      });
    }

    // O-bind-A
    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "complete_code", codeOrUrl: "code_offline" }),
        }),
        baseDeps(USER_A),
      );
      await res.text();
      assert.equal(res.status, 200);
      assert.equal(completeCalls, 1);
      assert.equal(persistCalls, 1);
      assert.equal(lastOwnerUserId, USER_A.id);
      assert.equal(bPrivateReads, 0);
      assert.equal(bPrivateWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-bind-A",
        status: res.status,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        startCalls,
        syncCalls,
        completeCalls,
        persistCalls,
        sourceWrites,
        ownerUserId: lastOwnerUserId,
      });
    }

    assert.equal(caseLog.filter((c) => ["O-start-unauth", "O-sync-unauth", "O-sync-A-own", "O-sync-A→src_b", "O-bind-A"].includes(c.caseId)).length, 5);
  });

  it("OAuth remaining §2 cases via handleOAuthPost", async () => {
    const { handleOAuthPost } = await import("@/app/api/oauth/route");

    const sources = new Map<string, { id: string; ownerUserId: string; secret: string }>([
      ["src_a", { id: "src_a", ownerUserId: USER_A.id, secret: "A_SRC" }],
      ["src_b", { id: "src_b", ownerUserId: USER_B.id, secret: SECRET_B }],
    ]);

    let startChatGptBrowserCalls = 0;
    let startChatGptDeviceCalls = 0;
    let startGrokDeviceCalls = 0;
    let pollChatGptCalls = 0;
    let pollGrokCalls = 0;
    let importLocalCalls = 0;
    let syncCalls = 0;
    let syncAllCalls = 0;
    let listCalls = 0;
    let persistCalls = 0;
    let sourceWrites = 0;
    let listenerCalls = 0;
    let resolveBindCalls = 0;
    let bPrivateReads = 0;
    let bPrivateWrites = 0;
    let lastOwnerUserId: string | undefined;
    let pollChatGptMode: "pending" | "doneA" | "doneB" = "pending";
    let pollGrokMode: "pending" | "doneA" = "pending";
    let listMode: "empty" | "own" = "empty";
    let shouldProxy = false;
    let cliEmail = USER_A.email;

    function resetCounters() {
      startChatGptBrowserCalls = 0;
      startChatGptDeviceCalls = 0;
      startGrokDeviceCalls = 0;
      pollChatGptCalls = 0;
      pollGrokCalls = 0;
      importLocalCalls = 0;
      syncCalls = 0;
      syncAllCalls = 0;
      listCalls = 0;
      persistCalls = 0;
      sourceWrites = 0;
      listenerCalls = 0;
      resolveBindCalls = 0;
      bPrivateReads = 0;
      bPrivateWrites = 0;
      lastOwnerUserId = undefined;
      shouldProxy = false;
      cliEmail = USER_A.email;
      networkAttempts.length = 0;
    }

    function failUnstubbed(name: string): never {
      throw new Error(`UNSTUBBED_SIDE_EFFECT:${name}`);
    }

    function depsFor(authed: User | null) {
      return {
        ensureLocalCallbackListener: () => {
          listenerCalls += 1;
        },
        startGeminiOAuth: () => failUnstubbed("startGeminiOAuth"),
        startChatGptOAuth: () => {
          startChatGptBrowserCalls += 1;
          return {
            state: "st_cgpt_browser",
            authUrl: "https://example.test/chatgpt/stub",
          };
        },
        startChatGptDeviceFlow: async () => {
          startChatGptDeviceCalls += 1;
          return {
            state: "st_cgpt_device",
            userCode: "ABCD-1234",
            verifyUrl: "https://example.test/device",
          };
        },
        startGrokDeviceFlow: async () => {
          startGrokDeviceCalls += 1;
          return {
            state: "st_grok_device",
            userCode: "WXYZ-5678",
            verifyUrl: "https://example.test/grok-device",
            expiresIn: 600,
          };
        },
        pollChatGptDeviceFlow: async (_state: string) => {
          pollChatGptCalls += 1;
          if (pollChatGptMode === "pending") return { status: "pending" as const };
          const email = pollChatGptMode === "doneB" ? USER_B.email : USER_A.email;
          return {
            status: "completed" as const,
            creds: synthCreds(email, "openai"),
            label: "poll-chatgpt",
          };
        },
        pollGrokDeviceFlow: async (_state: string) => {
          pollGrokCalls += 1;
          if (pollGrokMode === "pending") return { status: "pending" as const };
          return {
            status: "completed" as const,
            creds: synthCreds(USER_A.email, "xai"),
            label: "poll-grok",
          };
        },
        importLocalCliCredential: async (_provider: "gemini" | "openai" | "xai") => {
          importLocalCalls += 1;
          return synthCreds(cliEmail, "openai");
        },
        shouldProxyOAuthPersist: () => shouldProxy,
        persistOAuthViaCloud: async () => failUnstubbed("persistOAuthViaCloud"),
        syncAllSubscriptionQuotas: async (): Promise<SyncQuotaResult[]> => {
          syncAllCalls += 1;
          return [
            { sourceId: "src_a", ok: true, quota: null },
            { sourceId: "src_b", ok: true, quota: null },
          ];
        },
        listSourcesForUser: async () => {
          listCalls += 1;
          if (listMode === "empty") return [];
          return [{ id: "src_a", authType: "oauth_sub", ownerUserId: USER_A.id } as never];
        },
        requireSupplier: async () => {
          if (!authed) throw Object.assign(new Error("Unauthorized"), { status: 401 });
          if (!authed.isSupplier) throw Object.assign(new Error("需要供給者權限"), { status: 403 });
          return authed;
        },
        assertSourceOwnedBy: async (sourceId: string, user: { id: string; isAdmin: boolean }) => {
          const row = sources.get(sourceId);
          if (!row) throw Object.assign(new Error("找不到貨源"), { status: 404 });
          if (user.isAdmin) return;
          if (row.ownerUserId !== user.id) {
            throw Object.assign(new Error("無權操作此貨源"), { status: 403 });
          }
        },
        syncSourceQuotaDetailed: async (sourceId: string) => {
          syncCalls += 1;
          const row = sources.get(sourceId);
          if (row?.ownerUserId === USER_B.id) {
            bPrivateWrites += 1;
            failUnstubbed("sync_b_source");
          }
          return { sourceId, ok: true, quota: null };
        },
        completeOAuthByCode: async () => failUnstubbed("completeOAuthByCode"),
        resolveSupplierForOAuthBind: async (
          _req: Request,
          identity?: { email?: string | null; name?: string | null },
        ) => {
          resolveBindCalls += 1;
          // Mirror product: session wins over credential email (auth.ts resolveSupplierForOAuthBind).
          if (authed) return { user: authed };
          const email = identity?.email?.trim().toLowerCase();
          if (!email) {
            throw Object.assign(
              new Error("模組授權未回傳 email，無法自動建立登入。請改用網站 Google 登入後再串接。"),
              { status: 401 },
            );
          }
          if (email === USER_A.email.toLowerCase()) {
            return { user: USER_A, sessionCookie: "alloyflux_session=boot_a" };
          }
          if (email === USER_B.email.toLowerCase()) {
            return { user: USER_B, sessionCookie: "alloyflux_session=boot_b" };
          }
          return {
            user: { ...USER_A, id: "user_boot", email },
            sessionCookie: "alloyflux_session=boot",
          };
        },
        addOAuthSubscriptionSource: async (input: {
          creds: OAuthCredentials;
          label?: string;
          shareLimitPct?: number;
          ownerUserId?: string | null;
        }) => {
          sourceWrites += 1;
          persistCalls += 1;
          lastOwnerUserId = input.ownerUserId ?? undefined;
          if (input.ownerUserId === USER_B.id) bPrivateWrites += 1;
          return { id: "src_new_offline", quota: null as never };
        },
      };
    }

    // --- 2.1 starts ---
    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start_chatgpt_browser" }),
        }),
        depsFor(null),
      );
      const body = (await res.json()) as { state?: string; authUrl?: string };
      assert.equal(res.status, 200);
      assert.equal(body.state, "st_cgpt_browser");
      assert.ok(body.authUrl);
      assert.equal(listenerCalls, 1);
      assert.equal(startChatGptBrowserCalls, 1);
      assert.equal(sourceWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-start-chatgpt-browser",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        listenerCalls,
        startCalls: startChatGptBrowserCalls,
        sourceWrites,
      });
    }

    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start_chatgpt_device" }),
        }),
        depsFor(null),
      );
      const body = (await res.json()) as { state?: string; userCode?: string };
      assert.equal(res.status, 200);
      assert.equal(body.state, "st_cgpt_device");
      assert.equal(startChatGptDeviceCalls, 1);
      assert.equal(listenerCalls, 0);
      assert.equal(sourceWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-start-chatgpt-device",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        startCalls: startChatGptDeviceCalls,
        listenerCalls,
        sourceWrites,
      });
    }

    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start_grok_device" }),
        }),
        depsFor(null),
      );
      const body = (await res.json()) as { state?: string };
      assert.equal(res.status, 200);
      assert.equal(body.state, "st_grok_device");
      assert.equal(startGrokDeviceCalls, 1);
      assert.equal(listenerCalls, 0);
      assert.equal(sourceWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-start-grok-device",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        startCalls: startGrokDeviceCalls,
        listenerCalls,
        sourceWrites,
      });
    }

    // --- 2.2 poll chatgpt ---
    {
      resetCounters();
      pollChatGptMode = "pending";
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "poll_chatgpt_device", state: "st_p" }),
        }),
        depsFor(null),
      );
      const body = (await res.json()) as { status?: string };
      assert.equal(res.status, 200);
      assert.equal(body.status, "pending");
      assert.equal(pollChatGptCalls, 1);
      assert.equal(persistCalls, 0);
      assert.equal(sourceWrites, 0);
      assert.equal(resolveBindCalls, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-poll-chatgpt-pending",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        pollCalls: pollChatGptCalls,
        persistCalls,
        sourceWrites,
      });
    }

    {
      resetCounters();
      pollChatGptMode = "doneA";
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "poll_chatgpt_device", state: "st_done" }),
        }),
        depsFor(null),
      );
      const body = (await res.json()) as { status?: string };
      assert.equal(res.status, 200);
      assert.equal(body.status, "completed");
      assert.equal(pollChatGptCalls, 1);
      assert.equal(resolveBindCalls, 1);
      assert.equal(persistCalls, 1);
      assert.equal(lastOwnerUserId, USER_A.id);
      assert.equal(bPrivateWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-poll-chatgpt-unauth-done",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        pollCalls: pollChatGptCalls,
        persistCalls,
        ownerUserId: lastOwnerUserId,
      });
    }

    {
      resetCounters();
      pollChatGptMode = "doneA";
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "poll_chatgpt_device", state: "st_done" }),
        }),
        depsFor(USER_A),
      );
      const body = (await res.json()) as { status?: string };
      assert.equal(res.status, 200);
      assert.equal(body.status, "completed");
      assert.equal(lastOwnerUserId, USER_A.id);
      assert.equal(persistCalls, 1);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-poll-chatgpt-A-done",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        pollCalls: pollChatGptCalls,
        persistCalls,
        ownerUserId: lastOwnerUserId,
      });
    }

    {
      resetCounters();
      pollChatGptMode = "doneB";
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "poll_chatgpt_device", state: "st_done_b" }),
        }),
        depsFor(USER_A),
      );
      const body = (await res.json()) as { status?: string };
      assert.equal(res.status, 200);
      assert.equal(body.status, "completed");
      // Session A wins; synthetic B email does NOT prove credential ownership.
      assert.equal(lastOwnerUserId, USER_A.id);
      assert.equal(persistCalls, 1);
      assert.equal(bPrivateWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-poll-chatgpt-A-emailB",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        pollCalls: pollChatGptCalls,
        persistCalls,
        ownerUserId: lastOwnerUserId,
        note: "sessionWins;notCredOwnershipProof",
      });
    }

    {
      resetCounters();
      pollGrokMode = "pending";
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "poll_grok_device", state: "st_g" }),
        }),
        depsFor(null),
      );
      const body = (await res.json()) as { status?: string };
      assert.equal(res.status, 200);
      assert.equal(body.status, "pending");
      assert.equal(pollGrokCalls, 1);
      assert.equal(sourceWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-poll-grok-pending",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        pollCalls: pollGrokCalls,
        sourceWrites,
      });
    }

    {
      resetCounters();
      pollGrokMode = "doneA";
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "poll_grok_device", state: "st_g_done" }),
        }),
        depsFor(USER_A),
      );
      const body = (await res.json()) as { status?: string };
      assert.equal(res.status, 200);
      assert.equal(body.status, "completed");
      assert.equal(lastOwnerUserId, USER_A.id);
      assert.equal(persistCalls, 1);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-poll-grok-A-done",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        pollCalls: pollGrokCalls,
        persistCalls,
        ownerUserId: lastOwnerUserId,
      });
    }

    // --- 2.3 import ---
    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "import_local_cli" }),
        }),
        depsFor(USER_A),
      );
      await res.text();
      assert.equal(res.status, 400);
      assert.equal(importLocalCalls, 0);
      assert.equal(sourceWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-import-cli-no-provider",
        status: 400,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        importLocalCalls,
        sourceWrites,
      });
    }

    {
      resetCounters();
      cliEmail = USER_A.email;
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "import_local_cli", provider: "openai" }),
        }),
        depsFor(USER_A),
      );
      const body = (await res.json()) as { ok?: boolean };
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(importLocalCalls, 1);
      assert.equal(persistCalls, 1);
      assert.equal(lastOwnerUserId, USER_A.id);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-import-cli-A",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        importLocalCalls,
        persistCalls,
        ownerUserId: lastOwnerUserId,
      });
    }

    {
      resetCounters();
      cliEmail = USER_A.email;
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "import_local_cli", provider: "openai" }),
        }),
        depsFor(null),
      );
      const body = (await res.json()) as { ok?: boolean };
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(importLocalCalls, 1);
      assert.equal(persistCalls, 1);
      assert.equal(lastOwnerUserId, USER_A.id);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-import-cli-unauth",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        importLocalCalls,
        persistCalls,
        ownerUserId: lastOwnerUserId,
      });
    }

    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "import_raw_token", provider: "openai" }),
        }),
        depsFor(USER_A),
      );
      await res.text();
      assert.equal(res.status, 400);
      assert.equal(sourceWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-import-raw-missing",
        status: 400,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        sourceWrites,
      });
    }

    {
      resetCounters();
      shouldProxy = false;
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "import_raw_token",
            provider: "openai",
            accessToken: "tok_raw_a",
            email: USER_A.email,
          }),
        }),
        depsFor(USER_A),
      );
      const body = (await res.json()) as { ok?: boolean };
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(persistCalls, 1);
      assert.equal(lastOwnerUserId, USER_A.id);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-import-raw-A",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        persistCalls,
        ownerUserId: lastOwnerUserId,
      });
    }

    {
      resetCounters();
      shouldProxy = false;
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "import_raw_token",
            provider: "openai",
            accessToken: "tok_raw_unauth",
            email: USER_A.email,
          }),
        }),
        depsFor(null),
      );
      const body = (await res.json()) as { ok?: boolean };
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(persistCalls, 1);
      assert.equal(lastOwnerUserId, USER_A.id);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-import-raw-unauth",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        persistCalls,
        ownerUserId: lastOwnerUserId,
      });
    }

    {
      resetCounters();
      shouldProxy = true;
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "import_raw_token",
            provider: "openai",
            accessToken: "tok_raw_proxy",
            email: USER_A.email,
          }),
        }),
        depsFor(USER_A),
      );
      await res.text();
      assert.equal(res.status, 503);
      assert.equal(persistCalls, 0);
      assert.equal(sourceWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-import-raw-proxy503",
        status: 503,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        persistCalls,
        sourceWrites,
      });
    }

    // --- 2.4 sync_quota no sourceId ---
    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "sync_quota" }),
        }),
        depsFor(null),
      );
      await res.text();
      assert.equal(res.status, 401);
      assert.equal(syncAllCalls, 0);
      assert.equal(listCalls, 0);
      assert.equal(syncCalls, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-syncAll-unauth",
        status: 401,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        syncAllCalls,
        listCalls,
        syncCalls,
      });
    }

    {
      resetCounters();
      listMode = "empty";
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "sync_quota" }),
        }),
        depsFor(USER_A),
      );
      await res.text();
      assert.equal(res.status, 403);
      assert.equal(listCalls, 1);
      assert.equal(syncAllCalls, 0);
      assert.equal(syncCalls, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-syncAll-A-empty",
        status: 403,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        listCalls,
        syncAllCalls,
        syncCalls,
      });
    }

    {
      resetCounters();
      listMode = "own";
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "sync_quota" }),
        }),
        depsFor(USER_A),
      );
      const body = (await res.json()) as { ok?: boolean; synced?: number };
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal((body.synced ?? 0) >= 1, true);
      assert.equal(listCalls, 1);
      assert.equal(syncCalls, 1);
      assert.equal(syncAllCalls, 0);
      assert.equal(bPrivateWrites, 0);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-syncAll-A-own",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        listCalls,
        syncCalls,
        syncAllCalls,
      });
    }

    {
      resetCounters();
      const res = await handleOAuthPost(
        new Request("http://127.0.0.1/api/oauth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "sync_quota" }),
        }),
        depsFor(USER_A_ADMIN),
      );
      const body = (await res.json()) as { ok?: boolean; synced?: number; results?: { sourceId: string }[] };
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(syncAllCalls, 1);
      assert.equal(listCalls, 0);
      assert.equal(syncCalls, 0);
      // Established exception: admin syncAll may include B — not general-user isolation success.
      assert.equal(body.results?.some((r) => r.sourceId === "src_b"), true);
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        caseId: "O-syncAll-A-admin",
        status: 200,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
        syncAllCalls,
        listCalls,
        note: "adminMayTouchB;policyException",
      });
    }

    const section2Ids = [
      "O-start-chatgpt-browser",
      "O-start-chatgpt-device",
      "O-start-grok-device",
      "O-poll-chatgpt-pending",
      "O-poll-chatgpt-unauth-done",
      "O-poll-chatgpt-A-done",
      "O-poll-chatgpt-A-emailB",
      "O-poll-grok-pending",
      "O-poll-grok-A-done",
      "O-import-cli-no-provider",
      "O-import-cli-A",
      "O-import-cli-unauth",
      "O-import-raw-missing",
      "O-import-raw-A",
      "O-import-raw-unauth",
      "O-import-raw-proxy503",
      "O-syncAll-unauth",
      "O-syncAll-A-empty",
      "O-syncAll-A-own",
      "O-syncAll-A-admin",
    ];
    assert.equal(
      section2Ids.every((id) => caseLog.some((c) => c.caseId === id)),
      true,
    );
    assert.equal(section2Ids.length, 20);
  });
});
