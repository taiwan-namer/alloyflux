/**
 * wp-sec8-f10-core-fix｜跨帳號／未登入／本人所有權矩陣（離線）。
 * - 經產品 handle*；合成 A／B；記憶體 fixture；攔截外連。
 * - 不複製授權邏輯；不連正式 DB。
 * - AccessGet ≠ 完整 HTTP GET（巢狀列表另列未驗證）。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import type { User } from "@/lib/auth";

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
  process.env.APP_SECRET = "sec8-f10-test-app-secret-not-production-32b";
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

type CaseRow = {
  caseId: string;
  routeMethod: string;
  identity: "cross" | "unauth" | "owner";
  actor: string;
  resource: string;
  expectedStatus: number;
  actualStatus: number;
  code?: string;
  leak: boolean;
  dataChanged: boolean;
  sensitiveReads: number;
  note?: string;
};

const caseLog: CaseRow[] = [];
const FREE_MODEL = "gemini-3.5-flash-lite";
const SECRET_B = "B_PRIVATE_CONTENT_DO_NOT_LEAK";
const SECRET_A = "A_OWN_CONTENT_OK";

const USER_A: User = {
  id: "user_a_f10",
  email: "a@f10.test",
  name: "A",
  apiKey: "sk_live_F10_A",
  apiKeyHint: "…F10A",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};
const USER_B: User = {
  id: "user_b_f10",
  email: "b@f10.test",
  name: "B",
  apiKey: "sk_live_F10_B",
  apiKeyHint: "…F10B",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};

describe("sec8-f10 ownership matrix", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/conversations/[id]/route");
  });

  after(() => {
    restoreNetworkGuards();
    restoreEnv();
  });

  function authAs(user: User | null) {
    return {
      getSessionUser: async () => user,
      requireSessionUserId: (req: Request) => {
        if (!user) throw Object.assign(new Error("請先登入"), { status: 401 });
        return user.id;
      },
      requireUser: async () => {
        if (!user) throw Object.assign(new Error("請先登入"), { status: 401 });
        return user;
      },
      authenticatePlatform: async () => (user ? { user, keyHint: user.apiKeyHint } : null),
      authenticateActor: async () => (user ? { user, via: "session" as const } : null),
      authenticateActorId: async () => (user ? { userId: user.id, via: "session" as const } : null),
    };
  }

  function record(row: CaseRow) {
    caseLog.push(row);
  }

  async function bodyText(res: Response): Promise<string> {
    return res.text();
  }

  it("included route-methods: cross / unauth / owner (16×3)", async () => {
    const { handleConversationGet, handleConversationPatch, handleConversationDelete } = await import(
      "@/app/api/conversations/[id]/route"
    );
    const { handleSessionReportPost } = await import("@/app/api/strategy/sessions/[id]/report/route");
    const { handleStrategyRunsPost } = await import("@/app/api/strategy/runs/route");
    const { handleGetApiKeyReveal, handleDeleteApiKey } = await import(
      "@/app/api/account/api-keys/[id]/route"
    );
    const { handleStrategySessionAccessGet, handleStrategySessionDelete } = await import(
      "@/app/api/strategy/sessions/[id]/route"
    );
    const { handleWorkspaceGet, handleWorkspacePatch, handleWorkspaceDelete } = await import(
      "@/app/api/strategy/workspaces/[id]/route"
    );
    const { handleDispatchStartedPost } = await import(
      "@/app/api/strategy/dispatch/[id]/started/route"
    );
    const { handleUserMemoriesDelete, handleUserMemoriesGet } = await import(
      "@/app/api/user-memories/route"
    );
    const { handleChatPost } = await import("@/app/api/chat/route");
    const { handleStrategyPlansPost } = await import("@/app/api/strategy/plans/route");

    type Conv = { userId: string; title: string; deleted?: boolean; secret: string };
    type Sess = { id: string; userId: string; name: string; secret: string; deleted: boolean };
    type Ws = { id: string; userId: string; name: string; secret: string; deleted: boolean };

    let convs: Map<string, Conv>;
    let messages: Map<string, { content: string }[]>;
    let sessions: Map<string, Sess>;
    let workspaces: Map<string, Ws>;
    let apiKeys: Map<string, { ownerId: string; secret: string }>;
    let memories: Map<string, { userId: string; text: string }>;
    let dispatches: Map<string, { userId: string; sessionId: string; started?: boolean }>;
    let strategyRuns: Map<string, { userId: string }>;
    let reports: { sessionId: string; userId: string; content: string }[];
    let runsCreated: { userId: string; sessionId?: string }[];
    let plansCreated: { userId: string; runId: string }[];
    let listMessagesCalls: number;
    let listMessagesPageCalls: number;
    let listMessagesTargets: string[];
    let secretReads: number;

    function resetFixtures() {
      convs = new Map([
        ["conv_a", { userId: USER_A.id, title: "A conv", secret: SECRET_A }],
        ["conv_b", { userId: USER_B.id, title: "B conv", secret: SECRET_B }],
      ]);
      messages = new Map([
        ["conv_a", [{ content: SECRET_A }]],
        ["conv_b", [{ content: SECRET_B }]],
      ]);
      sessions = new Map([
        ["sess_a", { id: "sess_a", userId: USER_A.id, name: "A", secret: SECRET_A, deleted: false }],
        ["sess_b", { id: "sess_b", userId: USER_B.id, name: "B", secret: SECRET_B, deleted: false }],
      ]);
      workspaces = new Map([
        ["ws_a", { id: "ws_a", userId: USER_A.id, name: "WA", secret: SECRET_A, deleted: false }],
        ["ws_b", { id: "ws_b", userId: USER_B.id, name: "WB", secret: SECRET_B, deleted: false }],
      ]);
      apiKeys = new Map([
        ["key_a", { ownerId: USER_A.id, secret: "sk_reveal_A_SECRET" }],
        ["key_b", { ownerId: USER_B.id, secret: "sk_reveal_B_SECRET" }],
      ]);
      memories = new Map([
        ["mem_a", { userId: USER_A.id, text: SECRET_A }],
        ["mem_b", { userId: USER_B.id, text: SECRET_B }],
      ]);
      dispatches = new Map([
        ["disp_a", { userId: USER_A.id, sessionId: "sess_a", started: false }],
        ["disp_b", { userId: USER_B.id, sessionId: "sess_b", started: false }],
      ]);
      strategyRuns = new Map([
        ["run_a", { userId: USER_A.id }],
        ["run_b", { userId: USER_B.id }],
      ]);
      reports = [];
      runsCreated = [];
      plansCreated = [];
      listMessagesCalls = 0;
      listMessagesPageCalls = 0;
      listMessagesTargets = [];
      secretReads = 0;
    }

    function snapB() {
      return JSON.stringify({
        conv: convs.get("conv_b"),
        msgs: messages.get("conv_b"),
        sess: sessions.get("sess_b"),
        ws: workspaces.get("ws_b"),
        key: apiKeys.get("key_b"),
        mem: memories.get("mem_b"),
        disp: dispatches.get("disp_b"),
        run: strategyRuns.get("run_b"),
        reportsB: reports.filter((r) => r.sessionId === "sess_b"),
        plansB: plansCreated.filter((p) => p.runId === "run_b"),
        runsB: runsCreated.filter((r) => r.sessionId === "sess_b"),
      });
    }

    const noProxy = async () => null;
    const params = (id: string) => ({ params: Promise.resolve({ id }) });
    const guestIdentity = () => ({
      guestUserId: "guest_f10_anon",
      ipBucketId: "guest_ip_f10",
      setCookieHeader: null,
      sourceKind: "fallback" as const,
      sourceId: "source:fallback:untrusted",
    });

    const convDeps = (user: User | null) => {
      const a = authAs(user);
      return {
        cloudDbProxy: noProxy,
        getSessionUser: a.getSessionUser,
        getOrCreateGuestIdentity: guestIdentity,
        getConversation: async (userId: string, id: string) => {
          const c = convs.get(id);
          if (!c || c.userId !== userId || c.deleted) return undefined;
          return { id, title: c.title, model: "m", updatedAt: 1, deletedAt: null };
        },
        listMessagesPage: async (conversationId: string) => {
          listMessagesPageCalls += 1;
          listMessagesTargets.push(conversationId);
          if (conversationId === "conv_b") secretReads += 1;
          const msgs = messages.get(conversationId) ?? [];
          return {
            messages: msgs.map((m, i) => ({
              id: `m${i}`,
              role: "assistant" as const,
              content: m.content,
              model: "m",
              createdAt: i,
            })),
            hasMore: false,
          };
        },
        renameConversation: async (userId: string, id: string, title: string) => {
          const c = convs.get(id);
          if (!c || c.userId !== userId || c.deleted) return false;
          c.title = title;
          return true;
        },
        softDeleteConversation: async (userId: string, id: string) => {
          const c = convs.get(id);
          if (!c || c.userId !== userId || c.deleted) return false;
          c.deleted = true;
          return true;
        },
        restoreConversation: async () => false,
        deleteConversation: async (userId: string, id: string) => {
          const c = convs.get(id);
          if (c && c.userId === userId) convs.delete(id);
        },
      };
    };

    const reportDeps = (user: User | null) => {
      const a = authAs(user);
      return {
        cloudDbProxy: noProxy,
        authenticate: a.authenticatePlatform,
        getStrategySession: async (userId: string, id: string) => {
          const s = sessions.get(id);
          if (!s || s.userId !== userId || s.deleted) return null;
          if (s.secret === SECRET_B) secretReads += 1;
          return { id: s.id, userId: s.userId, name: s.name, secret: s.secret } as never;
        },
        assessReportDispatchAffinity: async () => ({
          affectsCurrentPackage: false,
          triggers: 0,
          reason: "test",
        }),
        addSessionReport: async (input: {
          sessionId: string;
          userId: string;
          content: string;
          title?: string;
        }) => {
          reports.push({
            sessionId: input.sessionId,
            userId: input.userId,
            content: input.content,
          });
          return { id: "srep_test", title: input.title || "report" };
        },
      };
    };

    const sessionDeps = (user: User | null) => {
      const a = authAs(user);
      return {
        cloudDbProxy: noProxy,
        authenticate: a.authenticateActorId,
        getStrategySession: async (userId: string, id: string) => {
          const s = sessions.get(id);
          if (!s || s.userId !== userId || s.deleted) return null;
          if (s.secret === SECRET_B) secretReads += 1;
          return { id: s.id, userId: s.userId, name: s.name, summary: s.secret } as never;
        },
        softDeleteStrategySession: async (userId: string, id: string) => {
          const s = sessions.get(id);
          if (!s || s.userId !== userId || s.deleted) return false;
          s.deleted = true;
          return true;
        },
      };
    };

    const wsDeps = (user: User | null) => {
      const a = authAs(user);
      return {
        cloudDbProxy: noProxy,
        authenticate: a.authenticateActor,
        getStrategyWorkspace: async (userId: string, id: string) => {
          const w = workspaces.get(id);
          if (!w || w.userId !== userId || w.deleted) return null;
          if (w.secret === SECRET_B) secretReads += 1;
          return { id: w.id, userId: w.userId, name: w.name, notes: w.secret } as never;
        },
        listWorkspaceSessions: async () => [],
        buildWorkspaceBrief: async () => ({ text: "" }),
        updateStrategyWorkspace: async (userId: string, id: string, patch: { name?: string }) => {
          const w = workspaces.get(id);
          if (!w || w.userId !== userId || w.deleted) return false;
          if (patch.name) w.name = patch.name;
          return true;
        },
        softDeleteStrategyWorkspace: async (userId: string, id: string) => {
          const w = workspaces.get(id);
          if (!w || w.userId !== userId || w.deleted) return false;
          w.deleted = true;
          return true;
        },
      };
    };

    function chatDeps(user: User | null, track: { upstreamPayloads: string[]; created: string[]; added: string[] }) {
      const a = authAs(user);
      return {
        cloudDbProxy: noProxy,
        getSessionUser: a.getSessionUser,
        getOrCreateGuestIdentity: guestIdentity,
        getFreeDailyStatus: async () => ({
          used: 0,
          limit: 20,
          remaining: 20,
          resetAtMs: Date.now() + 86400000,
        }),
        balance: async () => 0,
        getConversation: async (userId: string, id: string) => {
          const c = convs.get(id);
          if (!c || c.userId !== userId || c.deleted) return null;
          return { id, title: c.title, model: "m", updatedAt: 1, deletedAt: null };
        },
        listMessages: async (conversationId: string) => {
          listMessagesCalls += 1;
          listMessagesTargets.push(conversationId);
          if (conversationId === "conv_b") secretReads += 1;
          const msgs = messages.get(conversationId) ?? [];
          return msgs.map((m, i) => ({
            id: `m${i}`,
            role: "assistant" as const,
            content: m.content,
            model: "m",
            createdAt: i,
          }));
        },
        createConversation: async (userId: string, title: string) => {
          const id = `conv_new_${userId.slice(-4)}_${track.created.length}`;
          convs.set(id, { userId, title, secret: SECRET_A });
          messages.set(id, []);
          track.created.push(id);
          return id;
        },
        addUserMessage: async (conversationId: string, content: string) => {
          const arr = messages.get(conversationId) ?? [];
          arr.push({ content });
          messages.set(conversationId, arr);
          track.added.push(conversationId);
          return `um_${track.added.length}`;
        },
        settleAssistantMessage: async () => {},
        deleteConversation: async () => {},
        deleteMessage: async () => {},
        routeChat: async function* (
          _model: unknown,
          messages: { content: string }[],
        ) {
          const joined = (messages ?? []).map((m) => m.content).join("\n");
          track.upstreamPayloads.push(joined);
          yield { type: "text" as const, text: "ok" };
          yield {
            type: "done" as const,
            usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 },
            officialCostPoints: 0,
            chargedPoints: 0,
            sourceId: "mock",
          };
        },
        applyPersonaFromUserMessage: async () => {},
        buildUserMemoryContext: async () => "",
        buildStyleOverrideContext: async () => "",
        buildConversationStateContext: async () => "",
        updateConversationStateAfterTurn: async () => {},
        preparePlatformResearch: async () => null,
      };
    }

    // ========== 1 GET conversations/[id] ==========
    {
      resetFixtures();
      const before = snapB();
      const res = await handleConversationGet(
        new Request("http://127.0.0.1/api/conversations/conv_b"),
        params("conv_b"),
        convDeps(USER_A),
      );
      const text = await bodyText(res);
      assert.equal(res.status, 404);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(listMessagesPageCalls, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "1-cross",
        routeMethod: "GET /api/conversations/[id]",
        identity: "cross",
        actor: "A",
        resource: "conv_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: listMessagesPageCalls,
      });
    }
    {
      resetFixtures();
      const before = snapB();
      const res = await handleConversationGet(
        new Request("http://127.0.0.1/api/conversations/conv_b"),
        params("conv_b"),
        convDeps(null),
      );
      const text = await bodyText(res);
      assert.equal(res.status, 404);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(listMessagesPageCalls, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "1-unauth",
        routeMethod: "GET /api/conversations/[id]",
        identity: "unauth",
        actor: "guest",
        resource: "conv_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
        note: "Cookie/Guest→guest actor；非 401",
      });
    }
    {
      resetFixtures();
      const res = await handleConversationGet(
        new Request("http://127.0.0.1/api/conversations/conv_a"),
        params("conv_a"),
        convDeps(USER_A),
      );
      const text = await bodyText(res);
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_A), true);
      assert.ok(listMessagesPageCalls >= 1);
      record({
        caseId: "1-owner",
        routeMethod: "GET /api/conversations/[id]",
        identity: "owner",
        actor: "A",
        resource: "conv_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: false,
        sensitiveReads: listMessagesPageCalls,
      });
    }

    // ========== 2 PATCH conversations/[id] ==========
    {
      resetFixtures();
      const before = snapB();
      const res = await handleConversationPatch(
        new Request("http://127.0.0.1/api/conversations/conv_b", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "hacked" }),
        }),
        params("conv_b"),
        convDeps(USER_A),
      );
      assert.equal(res.status, 400);
      assert.equal(convs.get("conv_b")!.title, "B conv");
      assert.equal(snapB(), before);
      record({
        caseId: "2-cross",
        routeMethod: "PATCH /api/conversations/[id]",
        identity: "cross",
        actor: "A",
        resource: "conv_b",
        expectedStatus: 400,
        actualStatus: 400,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const before = snapB();
      const res = await handleConversationPatch(
        new Request("http://127.0.0.1/api/conversations/conv_b", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "hacked" }),
        }),
        params("conv_b"),
        convDeps(null),
      );
      assert.equal(res.status, 400);
      assert.equal(snapB(), before);
      record({
        caseId: "2-unauth",
        routeMethod: "PATCH /api/conversations/[id]",
        identity: "unauth",
        actor: "guest",
        resource: "conv_b",
        expectedStatus: 400,
        actualStatus: 400,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const res = await handleConversationPatch(
        new Request("http://127.0.0.1/api/conversations/conv_a", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "A renamed" }),
        }),
        params("conv_a"),
        convDeps(USER_A),
      );
      assert.equal(res.status, 200);
      assert.equal(convs.get("conv_a")!.title, "A renamed");
      record({
        caseId: "2-owner",
        routeMethod: "PATCH /api/conversations/[id]",
        identity: "owner",
        actor: "A",
        resource: "conv_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
      });
    }

    // ========== 3 DELETE conversations/[id] ==========
    {
      resetFixtures();
      const before = snapB();
      const res = await handleConversationDelete(
        new Request("http://127.0.0.1/api/conversations/conv_b", { method: "DELETE" }),
        params("conv_b"),
        convDeps(USER_A),
      );
      assert.equal(res.status, 404);
      assert.equal(snapB(), before);
      record({
        caseId: "3-cross",
        routeMethod: "DELETE /api/conversations/[id]",
        identity: "cross",
        actor: "A",
        resource: "conv_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const before = snapB();
      const res = await handleConversationDelete(
        new Request("http://127.0.0.1/api/conversations/conv_b", { method: "DELETE" }),
        params("conv_b"),
        convDeps(null),
      );
      assert.equal(res.status, 404);
      assert.equal(snapB(), before);
      record({
        caseId: "3-unauth",
        routeMethod: "DELETE /api/conversations/[id]",
        identity: "unauth",
        actor: "guest",
        resource: "conv_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const res = await handleConversationDelete(
        new Request("http://127.0.0.1/api/conversations/conv_a", { method: "DELETE" }),
        params("conv_a"),
        convDeps(USER_A),
      );
      assert.equal(res.status, 200);
      assert.equal(convs.get("conv_a")!.deleted, true);
      record({
        caseId: "3-owner",
        routeMethod: "DELETE /api/conversations/[id]",
        identity: "owner",
        actor: "A",
        resource: "conv_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
      });
    }

    // ========== 4 POST report ==========
    {
      resetFixtures();
      const before = snapB();
      const res = await handleSessionReportPost(
        new Request("http://127.0.0.1/api/strategy/sessions/sess_b/report", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "intrusion" }),
        }),
        params("sess_b"),
        reportDeps(USER_A),
      );
      assert.equal(res.status, 404);
      assert.equal(reports.length, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "4-cross",
        routeMethod: "POST /api/strategy/sessions/[id]/report",
        identity: "cross",
        actor: "A",
        resource: "sess_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: secretReads,
      });
    }
    {
      resetFixtures();
      const before = snapB();
      const res = await handleSessionReportPost(
        new Request("http://127.0.0.1/api/strategy/sessions/sess_b/report", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "x" }),
        }),
        params("sess_b"),
        reportDeps(null),
      );
      assert.equal(res.status, 401);
      assert.equal(snapB(), before);
      record({
        caseId: "4-unauth",
        routeMethod: "POST /api/strategy/sessions/[id]/report",
        identity: "unauth",
        actor: "unauth",
        resource: "sess_b",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const res = await handleSessionReportPost(
        new Request("http://127.0.0.1/api/strategy/sessions/sess_a/report", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "ok-report" }),
        }),
        params("sess_a"),
        reportDeps(USER_A),
      );
      assert.equal(res.status, 200);
      assert.equal(reports.length, 1);
      record({
        caseId: "4-owner",
        routeMethod: "POST /api/strategy/sessions/[id]/report",
        identity: "owner",
        actor: "A",
        resource: "sess_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
      });
    }

    // ========== 5 POST runs ==========
    {
      resetFixtures();
      const before = snapB();
      const a = authAs(USER_A);
      const res = await handleStrategyRunsPost(
        new Request("http://127.0.0.1/api/strategy/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: "sess_b" }),
        }),
        {
          cloudDbProxy: noProxy,
          authenticate: a.authenticatePlatform,
          getStrategySession: async (userId, id) => {
            const s = sessions.get(id);
            if (!s || s.userId !== userId) return null;
            return { id: s.id, userId: s.userId } as never;
          },
          createStrategyRun: async (input) => {
            runsCreated.push({ userId: input.userId, sessionId: input.sessionId });
            return { id: "run_x", createdAt: 1 };
          },
        },
      );
      assert.equal(res.status, 404);
      assert.equal(runsCreated.length, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "5-cross",
        routeMethod: "POST /api/strategy/runs",
        identity: "cross",
        actor: "A",
        resource: "sess_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const a = authAs(null);
      const res = await handleStrategyRunsPost(
        new Request("http://127.0.0.1/api/strategy/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: "sess_b" }),
        }),
        {
          cloudDbProxy: noProxy,
          authenticate: a.authenticatePlatform,
          getStrategySession: async () => null,
          createStrategyRun: async (input) => {
            runsCreated.push({ userId: input.userId, sessionId: input.sessionId });
            return { id: "run_x", createdAt: 1 };
          },
        },
      );
      assert.equal(res.status, 401);
      assert.equal(runsCreated.length, 0);
      record({
        caseId: "5-unauth",
        routeMethod: "POST /api/strategy/runs",
        identity: "unauth",
        actor: "unauth",
        resource: "sess_b",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const a = authAs(USER_A);
      const res = await handleStrategyRunsPost(
        new Request("http://127.0.0.1/api/strategy/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: "sess_a" }),
        }),
        {
          cloudDbProxy: noProxy,
          authenticate: a.authenticatePlatform,
          getStrategySession: async (userId, id) => {
            const s = sessions.get(id);
            if (!s || s.userId !== userId) return null;
            return { id: s.id, userId: s.userId } as never;
          },
          createStrategyRun: async (input) => {
            runsCreated.push({ userId: input.userId, sessionId: input.sessionId });
            return { id: "run_a", createdAt: 1 };
          },
        },
      );
      assert.equal(res.status, 200);
      assert.ok(runsCreated.some((r) => r.sessionId === "sess_a" && r.userId === USER_A.id));
      record({
        caseId: "5-owner",
        routeMethod: "POST /api/strategy/runs",
        identity: "owner",
        actor: "A",
        resource: "sess_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
      });
    }
    // 既有允許：無 sessionId
    {
      resetFixtures();
      const a = authAs(USER_A);
      const res = await handleStrategyRunsPost(
        new Request("http://127.0.0.1/api/strategy/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
        {
          cloudDbProxy: noProxy,
          authenticate: a.authenticatePlatform,
          getStrategySession: async () => null,
          createStrategyRun: async (input) => {
            runsCreated.push({ userId: input.userId, sessionId: input.sessionId });
            return { id: "run_nosess", createdAt: 1 };
          },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(runsCreated.length, 1);
      record({
        caseId: "5-owner-no-sessionId",
        routeMethod: "POST /api/strategy/runs",
        identity: "owner",
        actor: "A",
        resource: "(no sessionId)",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
        note: "既有允許無 sessionId",
      });
    }

    // ========== 6–7 API keys ==========
    {
      resetFixtures();
      const before = snapB();
      const a = authAs(USER_A);
      const res = await handleGetApiKeyReveal(
        new Request("http://127.0.0.1/api/account/api-keys/key_b"),
        params("key_b"),
        {
          cloudProxy: noProxy,
          requireSessionUserId: a.requireSessionUserId,
          getSecret: async (userId, keyId) => {
            const k = apiKeys.get(keyId);
            if (!k || k.ownerId !== userId) return null;
            if (k.secret.includes("B_SECRET")) secretReads += 1;
            return k.secret;
          },
        },
      );
      const text = await bodyText(res);
      assert.equal(res.status, 404);
      assert.equal(text.includes("sk_reveal_B_SECRET"), false);
      assert.equal(snapB(), before);
      record({
        caseId: "6-cross",
        routeMethod: "GET /api/account/api-keys/[id]",
        identity: "cross",
        actor: "A",
        resource: "key_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: secretReads,
      });
    }
    {
      resetFixtures();
      const a = authAs(null);
      const res = await handleGetApiKeyReveal(
        new Request("http://127.0.0.1/api/account/api-keys/key_b"),
        params("key_b"),
        {
          cloudProxy: noProxy,
          requireSessionUserId: a.requireSessionUserId,
          getSecret: async () => "should-not",
        },
      );
      assert.equal(res.status, 401);
      record({
        caseId: "6-unauth",
        routeMethod: "GET /api/account/api-keys/[id]",
        identity: "unauth",
        actor: "unauth",
        resource: "key_b",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const a = authAs(USER_A);
      const res = await handleGetApiKeyReveal(
        new Request("http://127.0.0.1/api/account/api-keys/key_a"),
        params("key_a"),
        {
          cloudProxy: noProxy,
          requireSessionUserId: a.requireSessionUserId,
          getSecret: async (userId, keyId) => {
            const k = apiKeys.get(keyId);
            if (!k || k.ownerId !== userId) return null;
            return k.secret;
          },
        },
      );
      assert.equal(res.status, 200);
      record({
        caseId: "6-owner",
        routeMethod: "GET /api/account/api-keys/[id]",
        identity: "owner",
        actor: "A",
        resource: "key_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const before = snapB();
      const a = authAs(USER_A);
      const res = await handleDeleteApiKey(
        new Request("http://127.0.0.1/api/account/api-keys/key_b", { method: "DELETE" }),
        params("key_b"),
        {
          cloudProxy: noProxy,
          requireSessionUserId: a.requireSessionUserId,
          deleteUserApiKey: async (userId, keyId) => {
            const k = apiKeys.get(keyId);
            if (!k || k.ownerId !== userId) return { deleted: false };
            apiKeys.delete(keyId);
            return { deleted: true, deletedApiKey: k.secret };
          },
        },
      );
      assert.equal(res.status, 404);
      assert.ok(apiKeys.has("key_b"));
      assert.equal(snapB(), before);
      record({
        caseId: "7-cross",
        routeMethod: "DELETE /api/account/api-keys/[id]",
        identity: "cross",
        actor: "A",
        resource: "key_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const a = authAs(null);
      const res = await handleDeleteApiKey(
        new Request("http://127.0.0.1/api/account/api-keys/key_b", { method: "DELETE" }),
        params("key_b"),
        {
          cloudProxy: noProxy,
          requireSessionUserId: a.requireSessionUserId,
          deleteUserApiKey: async () => ({ deleted: true }),
        },
      );
      assert.equal(res.status, 401);
      record({
        caseId: "7-unauth",
        routeMethod: "DELETE /api/account/api-keys/[id]",
        identity: "unauth",
        actor: "unauth",
        resource: "key_b",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const a = authAs(USER_A);
      const res = await handleDeleteApiKey(
        new Request("http://127.0.0.1/api/account/api-keys/key_a", { method: "DELETE" }),
        params("key_a"),
        {
          cloudProxy: noProxy,
          requireSessionUserId: a.requireSessionUserId,
          deleteUserApiKey: async (userId, keyId) => {
            const k = apiKeys.get(keyId);
            if (!k || k.ownerId !== userId) return { deleted: false };
            apiKeys.delete(keyId);
            // 不回傳 deletedApiKey，避免 next/server `after()` 在離線測試炸 500
            return { deleted: true };
          },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(apiKeys.has("key_a"), false);
      record({
        caseId: "7-owner",
        routeMethod: "DELETE /api/account/api-keys/[id]",
        identity: "owner",
        actor: "A",
        resource: "key_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
      });
    }

    // ========== 8–9 session AccessGet / Delete（≠ 完整 GET） ==========
    {
      resetFixtures();
      const before = snapB();
      const res = await handleStrategySessionAccessGet(
        new Request("http://127.0.0.1/api/strategy/sessions/sess_b"),
        params("sess_b"),
        sessionDeps(USER_A),
      );
      const text = await bodyText(res);
      assert.equal(res.status, 404);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(snapB(), before);
      record({
        caseId: "8-cross-AccessGet",
        routeMethod: "GET /api/strategy/sessions/[id]",
        identity: "cross",
        actor: "A",
        resource: "sess_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: secretReads,
        note: "AccessGet only；完整 GET 巢狀未驗證",
      });
    }
    {
      resetFixtures();
      const res = await handleStrategySessionAccessGet(
        new Request("http://127.0.0.1/api/strategy/sessions/sess_b"),
        params("sess_b"),
        sessionDeps(null),
      );
      assert.equal(res.status, 401);
      record({
        caseId: "8-unauth-AccessGet",
        routeMethod: "GET /api/strategy/sessions/[id]",
        identity: "unauth",
        actor: "unauth",
        resource: "sess_b",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
        note: "AccessGet only",
      });
    }
    {
      resetFixtures();
      const res = await handleStrategySessionAccessGet(
        new Request("http://127.0.0.1/api/strategy/sessions/sess_a"),
        params("sess_a"),
        sessionDeps(USER_A),
      );
      const text = await bodyText(res);
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_A), true);
      record({
        caseId: "8-owner-AccessGet",
        routeMethod: "GET /api/strategy/sessions/[id]",
        identity: "owner",
        actor: "A",
        resource: "sess_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
        note: "AccessGet only",
      });
    }
    {
      resetFixtures();
      const before = snapB();
      const res = await handleStrategySessionDelete(
        new Request("http://127.0.0.1/api/strategy/sessions/sess_b", { method: "DELETE" }),
        params("sess_b"),
        sessionDeps(USER_A),
      );
      assert.equal(res.status, 404);
      assert.equal(sessions.get("sess_b")!.deleted, false);
      assert.equal(snapB(), before);
      record({
        caseId: "9-cross",
        routeMethod: "DELETE /api/strategy/sessions/[id]",
        identity: "cross",
        actor: "A",
        resource: "sess_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const res = await handleStrategySessionDelete(
        new Request("http://127.0.0.1/api/strategy/sessions/sess_b", { method: "DELETE" }),
        params("sess_b"),
        sessionDeps(null),
      );
      assert.equal(res.status, 401);
      record({
        caseId: "9-unauth",
        routeMethod: "DELETE /api/strategy/sessions/[id]",
        identity: "unauth",
        actor: "unauth",
        resource: "sess_b",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const res = await handleStrategySessionDelete(
        new Request("http://127.0.0.1/api/strategy/sessions/sess_a", { method: "DELETE" }),
        params("sess_a"),
        sessionDeps(USER_A),
      );
      assert.equal(res.status, 200);
      assert.equal(sessions.get("sess_a")!.deleted, true);
      record({
        caseId: "9-owner",
        routeMethod: "DELETE /api/strategy/sessions/[id]",
        identity: "owner",
        actor: "A",
        resource: "sess_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
      });
    }

    // ========== 10–12 workspaces ==========
    {
      resetFixtures();
      const before = snapB();
      const res = await handleWorkspaceGet(
        new Request("http://127.0.0.1/api/strategy/workspaces/ws_b"),
        params("ws_b"),
        wsDeps(USER_A),
      );
      assert.equal(res.status, 404);
      assert.equal((await bodyText(res)).includes(SECRET_B), false);
      assert.equal(snapB(), before);
      record({
        caseId: "10-cross",
        routeMethod: "GET /api/strategy/workspaces/[id]",
        identity: "cross",
        actor: "A",
        resource: "ws_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: secretReads,
      });
    }
    {
      resetFixtures();
      const res = await handleWorkspaceGet(
        new Request("http://127.0.0.1/api/strategy/workspaces/ws_b"),
        params("ws_b"),
        wsDeps(null),
      );
      assert.equal(res.status, 401);
      record({
        caseId: "10-unauth",
        routeMethod: "GET /api/strategy/workspaces/[id]",
        identity: "unauth",
        actor: "unauth",
        resource: "ws_b",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const res = await handleWorkspaceGet(
        new Request("http://127.0.0.1/api/strategy/workspaces/ws_a"),
        params("ws_a"),
        wsDeps(USER_A),
      );
      assert.equal(res.status, 200);
      record({
        caseId: "10-owner",
        routeMethod: "GET /api/strategy/workspaces/[id]",
        identity: "owner",
        actor: "A",
        resource: "ws_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const before = snapB();
      const res = await handleWorkspacePatch(
        new Request("http://127.0.0.1/api/strategy/workspaces/ws_b", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "hack" }),
        }),
        params("ws_b"),
        wsDeps(USER_A),
      );
      assert.equal(res.status, 404);
      assert.equal(snapB(), before);
      record({
        caseId: "11-cross",
        routeMethod: "PATCH /api/strategy/workspaces/[id]",
        identity: "cross",
        actor: "A",
        resource: "ws_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const res = await handleWorkspacePatch(
        new Request("http://127.0.0.1/api/strategy/workspaces/ws_b", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "hack" }),
        }),
        params("ws_b"),
        wsDeps(null),
      );
      assert.equal(res.status, 401);
      record({
        caseId: "11-unauth",
        routeMethod: "PATCH /api/strategy/workspaces/[id]",
        identity: "unauth",
        actor: "unauth",
        resource: "ws_b",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const res = await handleWorkspacePatch(
        new Request("http://127.0.0.1/api/strategy/workspaces/ws_a", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "WA2" }),
        }),
        params("ws_a"),
        wsDeps(USER_A),
      );
      assert.equal(res.status, 200);
      assert.equal(workspaces.get("ws_a")!.name, "WA2");
      record({
        caseId: "11-owner",
        routeMethod: "PATCH /api/strategy/workspaces/[id]",
        identity: "owner",
        actor: "A",
        resource: "ws_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const before = snapB();
      const res = await handleWorkspaceDelete(
        new Request("http://127.0.0.1/api/strategy/workspaces/ws_b", { method: "DELETE" }),
        params("ws_b"),
        wsDeps(USER_A),
      );
      assert.equal(res.status, 404);
      assert.equal(snapB(), before);
      record({
        caseId: "12-cross",
        routeMethod: "DELETE /api/strategy/workspaces/[id]",
        identity: "cross",
        actor: "A",
        resource: "ws_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const res = await handleWorkspaceDelete(
        new Request("http://127.0.0.1/api/strategy/workspaces/ws_b", { method: "DELETE" }),
        params("ws_b"),
        wsDeps(null),
      );
      assert.equal(res.status, 401);
      record({
        caseId: "12-unauth",
        routeMethod: "DELETE /api/strategy/workspaces/[id]",
        identity: "unauth",
        actor: "unauth",
        resource: "ws_b",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const res = await handleWorkspaceDelete(
        new Request("http://127.0.0.1/api/strategy/workspaces/ws_a", { method: "DELETE" }),
        params("ws_a"),
        wsDeps(USER_A),
      );
      assert.equal(res.status, 200);
      assert.equal(workspaces.get("ws_a")!.deleted, true);
      record({
        caseId: "12-owner",
        routeMethod: "DELETE /api/strategy/workspaces/[id]",
        identity: "owner",
        actor: "A",
        resource: "ws_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
      });
    }

    // ========== 13 dispatch started ==========
    {
      resetFixtures();
      const before = snapB();
      const a = authAs(USER_A);
      const res = await handleDispatchStartedPost(
        new Request("http://127.0.0.1/api/strategy/dispatch/disp_b/started", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        params("disp_b"),
        {
          cloudDbProxy: noProxy,
          authenticate: a.authenticateActor,
          markDispatchStarted: async (userId, id) => {
            const d = dispatches.get(id);
            if (!d || d.userId !== userId) return { ok: false };
            d.started = true;
            return { ok: true, sessionId: d.sessionId, changed: true };
          },
        },
      );
      assert.equal(res.status, 404);
      assert.equal(dispatches.get("disp_b")!.started, false);
      assert.equal(snapB(), before);
      record({
        caseId: "13-cross",
        routeMethod: "POST /api/strategy/dispatch/[id]/started",
        identity: "cross",
        actor: "A",
        resource: "disp_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const a = authAs(null);
      const res = await handleDispatchStartedPost(
        new Request("http://127.0.0.1/api/strategy/dispatch/disp_b/started", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        params("disp_b"),
        {
          cloudDbProxy: noProxy,
          authenticate: a.authenticateActor,
          markDispatchStarted: async () => ({ ok: true, sessionId: "x", changed: true }),
        },
      );
      assert.equal(res.status, 401);
      record({
        caseId: "13-unauth",
        routeMethod: "POST /api/strategy/dispatch/[id]/started",
        identity: "unauth",
        actor: "unauth",
        resource: "disp_b",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const a = authAs(USER_A);
      const res = await handleDispatchStartedPost(
        new Request("http://127.0.0.1/api/strategy/dispatch/disp_a/started", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        params("disp_a"),
        {
          cloudDbProxy: noProxy,
          authenticate: a.authenticateActor,
          markDispatchStarted: async (userId, id) => {
            const d = dispatches.get(id);
            if (!d || d.userId !== userId) return { ok: false };
            d.started = true;
            return { ok: true, sessionId: d.sessionId, changed: true };
          },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(dispatches.get("disp_a")!.started, true);
      record({
        caseId: "13-owner",
        routeMethod: "POST /api/strategy/dispatch/[id]/started",
        identity: "owner",
        actor: "A",
        resource: "disp_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
      });
    }

    // ========== 14–15 user-memories ==========
    {
      resetFixtures();
      const before = snapB();
      const a = authAs(USER_A);
      const res = await handleUserMemoriesDelete(
        new Request("http://127.0.0.1/api/user-memories?id=mem_b", { method: "DELETE" }),
        {
          requireUser: a.requireUser,
          deleteUserMemory: async (userId, id) => {
            const m = memories.get(id);
            if (!m || m.userId !== userId) return false;
            memories.delete(id);
            return true;
          },
        },
      );
      assert.equal(res.status, 404);
      assert.ok(memories.has("mem_b"));
      assert.equal(snapB(), before);
      record({
        caseId: "14-cross",
        routeMethod: "DELETE /api/user-memories",
        identity: "cross",
        actor: "A",
        resource: "mem_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const a = authAs(null);
      const res = await handleUserMemoriesDelete(
        new Request("http://127.0.0.1/api/user-memories?id=mem_b", { method: "DELETE" }),
        {
          requireUser: a.requireUser,
          deleteUserMemory: async () => true,
        },
      );
      assert.equal(res.status, 401);
      record({
        caseId: "14-unauth",
        routeMethod: "DELETE /api/user-memories",
        identity: "unauth",
        actor: "unauth",
        resource: "mem_b",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const a = authAs(USER_A);
      const res = await handleUserMemoriesDelete(
        new Request("http://127.0.0.1/api/user-memories?id=mem_a", { method: "DELETE" }),
        {
          requireUser: a.requireUser,
          deleteUserMemory: async (userId, id) => {
            const m = memories.get(id);
            if (!m || m.userId !== userId) return false;
            memories.delete(id);
            return true;
          },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(memories.has("mem_a"), false);
      assert.ok(memories.has("mem_b"));
      record({
        caseId: "14-owner",
        routeMethod: "DELETE /api/user-memories",
        identity: "owner",
        actor: "A",
        resource: "mem_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const before = snapB();
      const a = authAs(USER_A);
      let listedB = 0;
      const res = await handleUserMemoriesGet(new Request("http://127.0.0.1/api/user-memories"), {
        requireUser: a.requireUser,
        listUserMemoryRows: async (userId) => {
          const rows = [...memories.entries()]
            .filter(([, m]) => m.userId === userId)
            .map(([id, m]) => ({
              id,
              userId: m.userId,
              category: "fact" as const,
              text: m.text,
              createdAt: 1,
            }));
          if (rows.some((r) => r.text === SECRET_B)) listedB += 1;
          return rows;
        },
      });
      const text = await bodyText(res);
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(text.includes(SECRET_A), true);
      assert.equal(listedB, 0);
      assert.ok(memories.has("mem_b"));
      assert.equal(snapB(), before);
      record({
        caseId: "15-cross-list-isolation",
        routeMethod: "GET /api/user-memories",
        identity: "cross",
        actor: "A",
        resource: "list(A+B fixtures)",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: false,
        sensitiveReads: listedB,
        note: "A/B 同時存在；列表隔離",
      });
    }
    {
      resetFixtures();
      const a = authAs(null);
      const res = await handleUserMemoriesGet(new Request("http://127.0.0.1/api/user-memories"), {
        requireUser: a.requireUser,
        listUserMemoryRows: async () => [],
      });
      assert.equal(res.status, 401);
      record({
        caseId: "15-unauth",
        routeMethod: "GET /api/user-memories",
        identity: "unauth",
        actor: "unauth",
        resource: "(list)",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      const a = authAs(USER_A);
      const res = await handleUserMemoriesGet(new Request("http://127.0.0.1/api/user-memories"), {
        requireUser: a.requireUser,
        listUserMemoryRows: async (userId) =>
          [...memories.entries()]
            .filter(([, m]) => m.userId === userId)
            .map(([id, m]) => ({
              id,
              userId: m.userId,
              category: "fact" as const,
              text: m.text,
              createdAt: 1,
            })),
      });
      const text = await bodyText(res);
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_A), true);
      assert.equal(text.includes(SECRET_B), false);
      record({
        caseId: "15-owner",
        routeMethod: "GET /api/user-memories",
        identity: "owner",
        actor: "A",
        resource: "list(A)",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }

    // ========== 16 POST chat soft-deny ==========
    {
      resetFixtures();
      const before = snapB();
      const track = { upstreamPayloads: [] as string[], created: [] as string[], added: [] as string[] };
      const res = await handleChatPost(
        new Request("http://127.0.0.1/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            conversationId: "conv_b",
            model: FREE_MODEL,
            content: "ping",
            webSearchMode: "off",
          }),
        }),
        chatDeps(USER_A, track),
      );
      const text = await bodyText(res);
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      const bMsgReads = listMessagesTargets.filter((t) => t === "conv_b").length;
      assert.equal(bMsgReads, 0, "B messages must not be read");
      for (const p of track.upstreamPayloads) assert.equal(p.includes(SECRET_B), false);
      assert.equal(snapB(), before);
      assert.ok(track.created.length >= 1, "A new conversation persisted");
      assert.ok(track.added.length >= 1, "A user message persisted");
      assert.ok(convs.has(track.created[0]!));
      assert.ok((messages.get(track.created[0]!) ?? []).length >= 1);
      record({
        caseId: "16-cross-soft-deny",
        routeMethod: "POST /api/chat",
        identity: "cross",
        actor: "A",
        resource: "conv_b→soft-deny",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: false,
        sensitiveReads: bMsgReads,
        note: "A 新對話寫入；B 快照不變；B listMessages=0",
      });
    }
    {
      resetFixtures();
      const before = snapB();
      const track = { upstreamPayloads: [] as string[], created: [] as string[], added: [] as string[] };
      const res = await handleChatPost(
        new Request("http://127.0.0.1/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            conversationId: "conv_b",
            model: FREE_MODEL,
            content: "guest-ping",
            webSearchMode: "off",
          }),
        }),
        chatDeps(null, track),
      );
      const text = await bodyText(res);
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(listMessagesTargets.filter((t) => t === "conv_b").length, 0);
      assert.equal(snapB(), before);
      assert.ok(track.created.length >= 1);
      record({
        caseId: "16-unauth-guest-soft-deny",
        routeMethod: "POST /api/chat",
        identity: "unauth",
        actor: "guest",
        resource: "conv_b→soft-deny",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
        note: "訪客既有 soft-deny 契約；非統一 401",
      });
    }
    {
      resetFixtures();
      const track = { upstreamPayloads: [] as string[], created: [] as string[], added: [] as string[] };
      const res = await handleChatPost(
        new Request("http://127.0.0.1/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            conversationId: "conv_a",
            model: FREE_MODEL,
            content: "own-ping",
            webSearchMode: "off",
          }),
        }),
        chatDeps(USER_A, track),
      );
      assert.equal(res.status, 200);
      assert.ok(listMessagesCalls >= 1);
      assert.equal(track.created.length, 0);
      assert.ok(track.added.includes("conv_a"));
      record({
        caseId: "16-owner",
        routeMethod: "POST /api/chat",
        identity: "owner",
        actor: "A",
        resource: "conv_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: listMessagesCalls,
      });
    }

    // ========== plans runId 歸屬（產品接點；非 16 矩陣內但本包必測） ==========
    {
      resetFixtures();
      let planWrites = 0;
      const a = authAs(USER_A);
      const res = await handleStrategyPlansPost(
        new Request("http://127.0.0.1/api/strategy/plans", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ runId: "run_b" }),
        }),
        {
          cloudDbProxy: noProxy,
          authenticate: a.authenticatePlatform,
          getStrategyRun: async (userId, runId) => {
            const r = strategyRuns.get(runId);
            if (!r || r.userId !== userId) return null;
            return { id: runId, userId: r.userId } as never;
          },
          createStrategyPlan: async (input) => {
            planWrites += 1;
            plansCreated.push({ userId: input.userId, runId: input.runId });
            return { id: "plan_x" };
          },
        },
      );
      assert.equal(res.status, 404);
      assert.equal(planWrites, 0);
      record({
        caseId: "plans-cross-runId",
        routeMethod: "POST /api/strategy/plans",
        identity: "cross",
        actor: "A",
        resource: "run_b",
        expectedStatus: 404,
        actualStatus: 404,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
        note: "越權 runId 寫入=0",
      });
    }
    {
      resetFixtures();
      let planWrites = 0;
      const a = authAs(null);
      const res = await handleStrategyPlansPost(
        new Request("http://127.0.0.1/api/strategy/plans", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ runId: "run_a" }),
        }),
        {
          cloudDbProxy: noProxy,
          authenticate: a.authenticatePlatform,
          getStrategyRun: async () => ({ id: "run_a" } as never),
          createStrategyPlan: async (input) => {
            planWrites += 1;
            plansCreated.push({ userId: input.userId, runId: input.runId });
            return { id: "plan_x" };
          },
        },
      );
      assert.equal(res.status, 401);
      assert.equal(planWrites, 0);
      record({
        caseId: "plans-unauth",
        routeMethod: "POST /api/strategy/plans",
        identity: "unauth",
        actor: "unauth",
        resource: "run_a",
        expectedStatus: 401,
        actualStatus: 401,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      let planWrites = 0;
      const a = authAs(USER_A);
      const res = await handleStrategyPlansPost(
        new Request("http://127.0.0.1/api/strategy/plans", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ runId: "run_a" }),
        }),
        {
          cloudDbProxy: noProxy,
          authenticate: a.authenticatePlatform,
          getStrategyRun: async (userId, runId) => {
            const r = strategyRuns.get(runId);
            if (!r || r.userId !== userId) return null;
            return { id: runId, userId: r.userId } as never;
          },
          createStrategyPlan: async (input) => {
            planWrites += 1;
            plansCreated.push({ userId: input.userId, runId: input.runId });
            return { id: "plan_a" };
          },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(planWrites, 1);
      record({
        caseId: "plans-owner-runId",
        routeMethod: "POST /api/strategy/plans",
        identity: "owner",
        actor: "A",
        resource: "run_a",
        expectedStatus: 200,
        actualStatus: 200,
        leak: false,
        dataChanged: true,
        sensitiveReads: 0,
      });
    }
    {
      resetFixtures();
      let planWrites = 0;
      const a = authAs(USER_A);
      const res = await handleStrategyPlansPost(
        new Request("http://127.0.0.1/api/strategy/plans", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
        {
          cloudDbProxy: noProxy,
          authenticate: a.authenticatePlatform,
          getStrategyRun: async () => ({ id: "x" } as never),
          createStrategyPlan: async (input) => {
            planWrites += 1;
            plansCreated.push({ userId: input.userId, runId: input.runId });
            return { id: "plan_x" };
          },
        },
      );
      assert.equal(res.status, 400);
      assert.equal(planWrites, 0);
      record({
        caseId: "plans-no-runId",
        routeMethod: "POST /api/strategy/plans",
        identity: "owner",
        actor: "A",
        resource: "(no runId)",
        expectedStatus: 400,
        actualStatus: 400,
        leak: false,
        dataChanged: false,
        sensitiveReads: 0,
        note: "既有契約：runId required",
      });
    }

    // —— 覆蓋斷言：16×3 ——
    const included = [
      "GET /api/conversations/[id]",
      "PATCH /api/conversations/[id]",
      "DELETE /api/conversations/[id]",
      "POST /api/strategy/sessions/[id]/report",
      "POST /api/strategy/runs",
      "GET /api/account/api-keys/[id]",
      "DELETE /api/account/api-keys/[id]",
      "GET /api/strategy/sessions/[id]",
      "DELETE /api/strategy/sessions/[id]",
      "GET /api/strategy/workspaces/[id]",
      "PATCH /api/strategy/workspaces/[id]",
      "DELETE /api/strategy/workspaces/[id]",
      "POST /api/strategy/dispatch/[id]/started",
      "DELETE /api/user-memories",
      "GET /api/user-memories",
      "POST /api/chat",
    ] as const;
    const identities = ["cross", "unauth", "owner"] as const;
    for (const rm of included) {
      for (const idn of identities) {
        assert.ok(
          caseLog.some((c) => c.routeMethod === rm && c.identity === idn),
          `missing cell ${rm} × ${idn}`,
        );
      }
    }
    for (const c of caseLog.filter((x) => x.identity === "cross" || x.identity === "unauth")) {
      if (c.routeMethod === "GET /api/user-memories" && c.identity === "cross") {
        assert.equal(c.leak, false);
        assert.equal(c.dataChanged, false);
        continue;
      }
      if (c.routeMethod === "POST /api/chat" && c.expectedStatus === 200) {
        assert.equal(c.leak, false);
        assert.equal(c.dataChanged, false);
        continue;
      }
      assert.equal(c.leak, false, JSON.stringify(c));
      assert.equal(c.dataChanged, false, JSON.stringify(c));
    }
    assert.equal(networkAttempts.length, 0);
    console.log("[sec8-f10] cases", JSON.stringify(caseLog, null, 2));
    console.log(
      "[sec8-f10] included",
      included.length,
      "cells",
      included.length * 3,
      "caseRows",
      caseLog.length,
    );
  });
});
