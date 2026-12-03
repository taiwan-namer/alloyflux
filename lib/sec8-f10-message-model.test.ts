/**
 * wp-sec8-f10-final-gaps-offline｜message 4 格（含正常模型回合；離線）。
 * 經產品 handleSessionMessagePost；不啟用 ownershipOnly；routeChat／balance／lock／settle 皆 stub。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import type { User } from "@/lib/auth";
import type { GatewayEvent } from "@/lib/gateway";
import type { ChatMessage } from "@/lib/providers";
import { STRATEGY_STATE_DELIMITER, BUILTIN_STRATEGY_TEMPLATES } from "@/lib/strategy-templates";
import type { StrategySession } from "@/lib/strategy-loop";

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
  const keys = ["DATABASE_URL", "POSTGRES_URL", "SUPABASE_DB_URL", "E2E_ISOLATION", "ADMIN_EMAILS"] as const;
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

const SECRET_B = "B_PRIVATE_MESSAGE_DO_NOT_LEAK";
const SECRET_A = "A_OWN_MESSAGE_OK";
const USER_A: User = {
  id: "user_a",
  email: "a@f10msg.test",
  name: "A",
  apiKey: "sk_live_A",
  apiKeyHint: "…A",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};
const USER_B: User = {
  id: "user_b",
  email: "b@f10msg.test",
  name: "B",
  apiKey: "sk_live_B",
  apiKeyHint: "…B",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};

type CaseRow = {
  caseId: string;
  status: number;
  routeChat: number;
  routeChatUserId?: string;
  buildUpstreamAuthUserId?: string;
  noted?: boolean;
  modelCalls?: number;
  userWrites: number;
  assistantWrites: number;
  bPrivateRead: number;
  bPrivateReturn: number;
  bPrivateWrite: number;
};

const caseLog: CaseRow[] = [];

function makeSession(id: string, userId: string, secret: string): StrategySession {
  return {
    id,
    userId,
    name: id === "session_a" ? "SA" : "SB",
    profileId: "p1",
    strategyVersion: "1",
    status: "reviewing",
    model: "gemini-4-neon-high",
    models: [{ modelId: "gemini-4-neon-high", role: "lead", label: "主導" }],
    templateId: "automax",
    pendingInstructions: [],
    meta: { secret },
    workspaceId: id === "session_a" ? "ws_a" : "ws_b",
    topic: "",
    summary: "",
    summaryUpdatedAt: 0,
    autoDispatch: false,
    pauseState: "none",
    createdAt: 1,
    updatedAt: 1,
  };
}

describe("sec8-f10 message model turn", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/strategy/sessions/[id]/message/route");
  });
  after(() => {
    restoreNetworkGuards();
    restoreEnv();
    console.log(
      "[sec8-f10-message-model] cases=",
      caseLog.length,
      "networkAttempts=",
      networkAttempts.length,
      JSON.stringify(caseLog),
    );
  });

  it("message 4 fixed cases via handleSessionMessagePost", async () => {
    const mod = await import("@/app/api/strategy/sessions/[id]/message/route");
    const { handleSessionMessagePost, POST } = mod;
    assert.equal(typeof handleSessionMessagePost, "function");
    assert.equal(typeof POST, "function");

    const sessions = new Map<string, StrategySession>([
      ["session_a", makeSession("session_a", USER_A.id, SECRET_A)],
      ["session_b", makeSession("session_b", USER_B.id, SECRET_B)],
    ]);

    type MsgWrite = {
      sessionId: string;
      userId: string;
      role: string;
      content: string;
      kind?: string;
    };

    let routeChatCalls = 0;
    let routeChatUserId: string | undefined;
    let buildUpstreamAuthUserId: string | undefined;
    let msgWrites: MsgWrite[] = [];
    let ownershipProjections = 0;
    let bPrivateContentReads = 0;
    let bPrivateWrites = 0;

    function reset() {
      routeChatCalls = 0;
      routeChatUserId = undefined;
      buildUpstreamAuthUserId = undefined;
      msgWrites = [];
      ownershipProjections = 0;
      bPrivateContentReads = 0;
      bPrivateWrites = 0;
      networkAttempts.length = 0;
      sessions.set("session_a", makeSession("session_a", USER_A.id, SECRET_A));
      sessions.set("session_b", makeSession("session_b", USER_B.id, SECRET_B));
    }

    function failUnstubbed(name: string): never {
      throw new Error(`UNSTUBBED_SIDE_EFFECT:${name}`);
    }

    function params(id: string) {
      return { params: Promise.resolve({ id }) };
    }

    function depsFor(user: User | null) {
      return {
        cloudDbProxy: async () => null,
        authenticate: async () => (user ? { user, via: "session" as const } : null),
        getStrategySession: async (uid: string, sid: string) => {
          ownershipProjections += 1;
          const s = sessions.get(sid);
          if (!s || s.userId !== uid) return null;
          return s;
        },
        ensureDefaultWorkspace: async () => ({ id: "ws_a" } as never),
        addSessionMessage: async (input: {
          sessionId: string;
          userId: string;
          role: "user" | "assistant" | "system";
          content: string;
          structured?: Record<string, unknown>;
        }) => {
          if (input.userId === USER_B.id || input.sessionId === "session_b") {
            bPrivateWrites += 1;
          }
          msgWrites.push({
            sessionId: input.sessionId,
            userId: input.userId,
            role: input.role,
            content: input.content,
            kind: typeof input.structured?.kind === "string" ? input.structured.kind : undefined,
          });
          return { id: `m_${msgWrites.length}` } as never;
        },
        assessRunnerMessageDispatchGate: async () => ({
          gate: false,
          reason: "web_user",
          triggers: 0,
          saveDiagnosticOnly: false,
        }),
        balance: async () => 100,
        acquireTurnLock: async () => true,
        refreshTurnLock: async () => true,
        releaseTurnLock: async () => true,
        listSessionMessages: async () => [],
        listSessionMessagesPage: async () => failUnstubbed("listSessionMessagesPage"),
        listSessionReports: async () => [],
        listRunsForSession: async () => [],
        buildWorkspaceBrief: async () => ({ text: "" }),
        listSessionDispatch: async () => [],
        createConversation: async () => "conv_offline",
        addUserMessage: async () => undefined as never,
        getStrategyTemplateById: async (id: string | null | undefined) => {
          const tid = (id || "automax").trim();
          return BUILTIN_STRATEGY_TEMPLATES.find((t) => t.id === tid) ?? BUILTIN_STRATEGY_TEMPLATES[0]!;
        },
        addDispatchItems: async () => [],
        updateStrategySession: async () => sessions.get("session_a")!,
        settleAssistantMessage: async () => undefined as never,
        after: () => undefined,
        buildUpstream: async (
          authUserId: string,
          _sessionId: string,
          contextBlock: string,
          content: string,
        ): Promise<ChatMessage[]> => {
          buildUpstreamAuthUserId = authUserId;
          return [
            {
              role: "user",
              content: `${contextBlock}\n\n---\n# 本回合訊息\n${content}`,
            },
          ];
        },
        routeChat: async function* (
          _model: unknown,
          _messages: ChatMessage[],
          userId: string,
        ): AsyncGenerator<GatewayEvent> {
          routeChatCalls += 1;
          routeChatUserId = userId;
          const payload = {
            reply: "model-ok-for-A",
            phase: "reviewing",
            instructions: [],
            reportRequests: [],
            openQuestions: [],
            summary: "offline-summary",
          };
          yield {
            type: "text",
            text: `可見回覆\n${STRATEGY_STATE_DELIMITER}\n${JSON.stringify(payload)}`,
          };
          yield {
            type: "done",
            usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 },
            officialCostPoints: 0,
            chargedPoints: 0,
            sourceId: "src_stub",
            jobId: "job_offline",
          };
        },
      };
    }

    // M-unauth
    {
      reset();
      const res = await handleSessionMessagePost(
        new Request("http://127.0.0.1/api/strategy/sessions/session_a/message", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "hi", noReply: false }),
        }),
        params("session_a"),
        depsFor(null),
      );
      const text = await res.text();
      assert.equal(res.status, 401);
      assert.equal(routeChatCalls, 0);
      assert.equal(msgWrites.length, 0);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(bPrivateContentReads, 0);
      assert.equal(bPrivateWrites, 0);
      caseLog.push({
        caseId: "M-unauth",
        status: res.status,
        routeChat: routeChatCalls,
        userWrites: 0,
        assistantWrites: 0,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
      });
    }

    // M-cross A→session_b
    {
      reset();
      const res = await handleSessionMessagePost(
        new Request("http://127.0.0.1/api/strategy/sessions/session_b/message", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "hi", noReply: false }),
        }),
        params("session_b"),
        depsFor(USER_A),
      );
      const text = await res.text();
      assert.equal(res.status, 404);
      assert.equal(routeChatCalls, 0);
      assert.equal(ownershipProjections >= 1, true);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(msgWrites.length, 0);
      assert.equal(bPrivateWrites, 0);
      caseLog.push({
        caseId: "M-cross-A→session_b",
        status: res.status,
        routeChat: routeChatCalls,
        userWrites: 0,
        assistantWrites: 0,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
      });
    }

    // M-owner-noReply
    {
      reset();
      const res = await handleSessionMessagePost(
        new Request("http://127.0.0.1/api/strategy/sessions/session_a/message", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "note", noReply: true }),
        }),
        params("session_a"),
        depsFor(USER_A),
      );
      const body = (await res.json()) as { noted?: boolean; modelCalls?: number };
      assert.equal(res.status, 200);
      assert.equal(body.noted, true);
      assert.equal(body.modelCalls, 0);
      assert.equal(routeChatCalls, 0);
      assert.equal(msgWrites.length, 1);
      assert.equal(msgWrites[0]!.kind, "note");
      assert.equal(msgWrites[0]!.userId, USER_A.id);
      assert.equal(msgWrites[0]!.sessionId, "session_a");
      caseLog.push({
        caseId: "M-owner-noReply",
        status: res.status,
        routeChat: routeChatCalls,
        noted: true,
        modelCalls: 0,
        userWrites: 1,
        assistantWrites: 0,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
      });
    }

    // M-owner-model
    {
      reset();
      const res = await handleSessionMessagePost(
        new Request("http://127.0.0.1/api/strategy/sessions/session_a/message", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "ping", noReply: false }),
        }),
        params("session_a"),
        depsFor(USER_A),
      );
      const text = await res.text();
      assert.equal(res.status, 200, text);
      const json = JSON.parse(text) as {
        noted?: boolean;
        modelCalls?: number;
        assistant?: { reply?: string };
      };
      assert.notEqual(json.noted, true);
      assert.equal(routeChatCalls, 1);
      assert.equal(routeChatUserId, USER_A.id);
      assert.equal(buildUpstreamAuthUserId, USER_A.id);
      const userRows = msgWrites.filter((m) => m.role === "user" && m.kind !== "note");
      const assistantRows = msgWrites.filter((m) => m.role === "assistant");
      assert.equal(userRows.length >= 1, true);
      assert.equal(assistantRows.length >= 1, true);
      for (const row of [...userRows, ...assistantRows]) {
        assert.equal(row.userId, USER_A.id);
        assert.equal(row.sessionId, "session_a");
      }
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(bPrivateWrites, 0);
      assert.ok(json.assistant?.reply || assistantRows.some((r) => r.content.includes("model-ok") || r.content.includes("可見")));
      caseLog.push({
        caseId: "M-owner-model",
        status: res.status,
        routeChat: routeChatCalls,
        routeChatUserId,
        buildUpstreamAuthUserId,
        userWrites: userRows.length,
        assistantWrites: assistantRows.length,
        bPrivateRead: 0,
        bPrivateReturn: 0,
        bPrivateWrite: 0,
      });
    }

    assert.equal(caseLog.length, 4);
    assert.equal(networkAttempts.length, 0);
  });
});
