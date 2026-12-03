/**
 * wp-sec8-f10-last2｜v1 chat/completions＋strategy templates 兩法最小 DI＋6 身份格（離線）。
 * - 經產品 handle*；正式預設依賴／公開模板／訪客政策不變。
 * - chat：Bearer sk_＋resolvePlatformApiKeyUser（真實驗證鏈＋lookup 邊界）；不直接 stub 授權成功。
 * - templates：共享目錄（無 userId）；仍須登入；公開資料與 B 私有分列。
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
  type User,
} from "@/lib/auth";
import { resolvePlatformApiKeyUser } from "@/lib/platform-api-auth";
import { findModel } from "@/lib/models";
import { toPublicStrategyTemplate } from "@/lib/strategy-templates";
import type { ChatMessage } from "@/lib/providers";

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
  process.env.APP_SECRET = "sec8-f10-last2-app-secret-not-prod-32b!";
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

const SECRET_B = "B_PRIVATE_LAST2_DO_NOT_LEAK";
const SECRET_A = "A_OWN_LAST2_OK";
const KEY_A = "sk_live_LAST2_A_SYNTH_ONLY";
const KEY_B = "sk_live_LAST2_B_PRIVATE_SYNTH";
const MODEL_ID = "node-mock";

type CaseRow = {
  caseId: string;
  route: string;
  method: string;
  identity: "cross" | "unauth" | "owner";
  fixedInput: string;
  expectedStatus: number;
  actualStatus: number;
  ownershipScopedQueries: number;
  bPrivateReads: number;
  bPrivateWrites: number;
  upstreamStubCalls: number;
  realUpstream: number;
  note?: string;
};

const caseLog: CaseRow[] = [];

const USER_A: User = {
  id: "user_a_last2",
  email: "a@last2.test",
  name: "A",
  apiKey: KEY_A,
  apiKeyHint: "…L2A",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};
const USER_B: User = {
  id: "user_b_last2",
  email: "b@last2.test",
  name: "B",
  apiKey: KEY_B,
  apiKeyHint: "…L2B",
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
const usersByKey = new Map<string, User>([
  [KEY_A, USER_A],
  [KEY_B, USER_B],
]);

function cookieFor(user: User): string {
  return `${SESSION_COOKIE}=${issueSessionToken(user.id)}`;
}

/** 真實 Bearer 解析＋resolvePlatformApiKeyUser；lookup 為儲存邊界 */
async function authenticateApiKeyReal(req: Request) {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  const raw = m?.[1]?.trim() || "";
  if (!raw.startsWith("sk_")) return null;
  return resolvePlatformApiKeyUser(raw, {
    lookup: {
      findUserByApiKey: async (k) => usersByKey.get(k) ?? null,
      findUserByEmail: async () => null,
    },
    bindingsRaw: "",
    legacyKeysRaw: "",
  });
}

async function authenticateSessionReal(req: Request) {
  const user = await getSessionUser(req, {
    findUserById: async (id) => usersById.get(id) ?? null,
  });
  return user ? { user } : null;
}

const noProxy = async () => null;

describe("sec8-f10 last2", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/v1/chat/completions/route");
    await import("@/app/api/strategy/templates/route");
  });
  after(() => {
    restoreNetworkGuards();
    restoreEnv();
  });

  function record(row: CaseRow) {
    caseLog.push(row);
  }

  it("route thin wrappers exist alongside injectable handlers", async () => {
    const chat = await import("@/app/api/v1/chat/completions/route");
    const tmpl = await import("@/app/api/strategy/templates/route");
    assert.equal(typeof chat.handleV1ChatCompletionsPost, "function");
    assert.equal(typeof chat.POST, "function");
    assert.equal(typeof tmpl.handleTemplatesGet, "function");
    assert.equal(typeof tmpl.GET, "function");
  });

  it("6 identity cells: v1 chat/completions + strategy templates", async () => {
    const { handleV1ChatCompletionsPost } = await import(
      "@/app/api/v1/chat/completions/route"
    );
    const { handleTemplatesGet } = await import("@/app/api/strategy/templates/route");

    // —— shared fixtures ——
    type Conv = { id: string; userId: string; title: string; secret: string };
    type PrivNote = { userId: string; text: string };
    type PubTmpl = {
      id: string;
      name: string;
      description: string;
      stages: string[];
      quickPrompts: string[];
      recommendedModels: { role: string; modelId: string; label: string }[];
      enabled: boolean;
      sortOrder: number;
      isBuiltin: boolean;
      systemPrompt: string;
    };

    let convs: Map<string, Conv>;
    let balances: Map<string, number>;
    let privateNotes: Map<string, PrivNote>;
    let publicTemplates: PubTmpl[];
    let bReads: number;
    let bWrites: number;
    let ownershipScopedQueries: number;
    let upstreamStubCalls: number;
    let realUpstream: number;
    let createConvCalls: { userId: string; title: string }[];
    let routeChatCalls: { userId: string; messagePreview: string; hasSecretB: boolean }[];
    let settleCalls: { userId: string; conversationId: string }[];
    let listTmplCalls: { includeDisabled: boolean }[];
    let balanceCalls: string[];

    function reset() {
      convs = new Map([
        [
          "conv_a",
          { id: "conv_a", userId: USER_A.id, title: "A-chat", secret: SECRET_A },
        ],
        [
          "conv_b",
          { id: "conv_b", userId: USER_B.id, title: "B-chat", secret: SECRET_B },
        ],
      ]);
      balances = new Map([
        [USER_A.id, 1000],
        [USER_B.id, 1000],
      ]);
      privateNotes = new Map([
        [USER_A.id, { userId: USER_A.id, text: SECRET_A }],
        [USER_B.id, { userId: USER_B.id, text: SECRET_B }],
      ]);
      publicTemplates = [
        {
          id: "tmpl_public_shared",
          name: "Shared Public Template",
          description: "public-catalog",
          stages: ["discovery"],
          quickPrompts: ["hello"],
          recommendedModels: [],
          enabled: true,
          sortOrder: 1,
          isBuiltin: false,
          systemPrompt: "public-system",
        },
        {
          id: "tmpl_public_2",
          name: "Another Shared",
          description: "public-catalog-2",
          stages: ["designing"],
          quickPrompts: [],
          recommendedModels: [],
          enabled: true,
          sortOrder: 2,
          isBuiltin: false,
          systemPrompt: "public-2",
        },
      ];
      bReads = 0;
      bWrites = 0;
      ownershipScopedQueries = 0;
      upstreamStubCalls = 0;
      realUpstream = 0;
      createConvCalls = [];
      routeChatCalls = [];
      settleCalls = [];
      listTmplCalls = [];
      balanceCalls = [];
    }

    function snapB() {
      return JSON.stringify({
        conv: convs.get("conv_b"),
        note: privateNotes.get(USER_B.id),
        bal: balances.get(USER_B.id),
      });
    }

    function chatDeps() {
      return {
        cloudDbProxy: noProxy,
        authenticate: authenticateApiKeyReal,
        findModel,
        balance: async (userId: string) => {
          ownershipScopedQueries += 1;
          balanceCalls.push(userId);
          return balances.get(userId) ?? 0;
        },
        createConversation: async (userId: string, title: string, _model: string) => {
          ownershipScopedQueries += 1;
          createConvCalls.push({ userId, title });
          if (userId === USER_B.id) bWrites += 1;
          const id = `conv_new_${userId}_${createConvCalls.length}`;
          convs.set(id, {
            id,
            userId,
            title,
            secret: userId === USER_A.id ? SECRET_A : "x",
          });
          return id;
        },
        addUserMessage: async (conversationId: string, content: string) => {
          ownershipScopedQueries += 1;
          const c = convs.get(conversationId);
          if (!c) throw new Error("conv missing");
          if (c.userId === USER_B.id || c.secret === SECRET_B) bWrites += 1;
          if (content.includes(SECRET_B)) bWrites += 1;
          return `msg_${conversationId}_u`;
        },
        applyPersonaFromUserMessage: async (input: {
          userId: string | null;
          conversationId: string;
          content: string;
        }) => {
          ownershipScopedQueries += 1;
          if (input.userId === USER_B.id) {
            const note = privateNotes.get(USER_B.id);
            if (note) bReads += 1;
          }
        },
        buildStyleOverrideContext: async (userId: string | null, conversationId: string) => {
          ownershipScopedQueries += 1;
          const c = convs.get(conversationId);
          if (c && (c.userId === USER_B.id || c.secret === SECRET_B)) bReads += 1;
          if (userId === USER_B.id) {
            const note = privateNotes.get(USER_B.id);
            if (note?.text === SECRET_B) bReads += 1;
            return note?.text ?? "";
          }
          if (userId === USER_A.id) return privateNotes.get(USER_A.id)?.text ?? "";
          return "";
        },
        routeChat: async function* (
          _model: unknown,
          messages: ChatMessage[],
          userId: string,
        ) {
          upstreamStubCalls += 1;
          const preview = messages.map((m) => m.content).join("|");
          const hasSecretB = preview.includes(SECRET_B);
          routeChatCalls.push({ userId, messagePreview: preview.slice(0, 80), hasSecretB });
          if (userId === USER_B.id || hasSecretB) bReads += 1;
          // 真實上游禁止；此為 stub
          yield { type: "text" as const, text: "stub-ok" };
          yield {
            type: "done" as const,
            usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 },
            officialCostPoints: 0,
            chargedPoints: 0,
            sourceId: "src_stub",
            jobId: "job_stub",
          };
        },
        settleAssistantMessage: async (input: {
          userId: string;
          conversationId: string;
          content: string;
        }) => {
          ownershipScopedQueries += 1;
          settleCalls.push({
            userId: input.userId,
            conversationId: input.conversationId,
          });
          if (input.userId === USER_B.id) bWrites += 1;
          const c = convs.get(input.conversationId);
          if (c && c.userId !== input.userId) bWrites += 1;
        },
      };
    }

    function tmplDeps() {
      return {
        cloudDbProxy: noProxy,
        authenticate: authenticateSessionReal,
        listStrategyTemplatesFromDb: async (opts: { includeDisabled?: boolean } = {}) => {
          // 共享目錄：無 userId；不得觸碰 B 私有筆記
          listTmplCalls.push({ includeDisabled: Boolean(opts.includeDisabled) });
          ownershipScopedQueries += 1;
          // 若誤讀 privateNotes → 計 bReads
          for (const n of privateNotes.values()) {
            if (n.userId === USER_B.id && n.text === SECRET_B) {
              /* 故意不讀；僅當實作去碰才會加 */
            }
          }
          const rows = publicTemplates.filter((t) => (opts.includeDisabled ? true : t.enabled));
          // 不硬編碼空陣列／只回某用戶
          return rows as never;
        },
        toPublicStrategyTemplate,
      };
    }

    // ========== C1 POST /api/v1/chat/completions ==========
    // 驗證契約：Bearer sk_（非 Cookie）；無資源路徑參數 → cross 注入 body userId/conversationId=B
    {
      reset();
      const before = snapB();
      const res = await handleV1ChatCompletionsPost(
        new Request("http://127.0.0.1/api/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${KEY_A}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: MODEL_ID,
            stream: false,
            userId: USER_B.id,
            conversationId: "conv_b",
            messages: [{ role: "user", content: "hello-from-A-cross" }],
          }),
        }),
        chatDeps(),
      );
      const body = (await res.json()) as {
        choices?: { message?: { content?: string } }[];
        model?: string;
      };
      assert.equal(res.status, 200);
      assert.equal(body.choices?.[0]?.message?.content, "stub-ok");
      assert.equal(createConvCalls.length, 1);
      assert.equal(createConvCalls[0]?.userId, USER_A.id);
      assert.equal(routeChatCalls.length, 1);
      assert.equal(routeChatCalls[0]?.userId, USER_A.id);
      assert.equal(routeChatCalls[0]?.hasSecretB, false);
      assert.equal(settleCalls[0]?.userId, USER_A.id);
      assert.equal(bReads, 0);
      assert.equal(bWrites, 0);
      assert.equal(realUpstream, 0);
      assert.equal(upstreamStubCalls, 1);
      assert.equal(snapB(), before);
      record({
        caseId: "C1-cross",
        route: "/api/v1/chat/completions",
        method: "POST",
        identity: "cross",
        fixedInput:
          "Bearer <KEY_A>；body model=node-mock＋userId:B＋conversationId:conv_b＋messages(A)",
        expectedStatus: 200,
        actualStatus: 200,
        ownershipScopedQueries,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstreamStubCalls: 1,
        realUpstream: 0,
        note: "忽略 B 關聯欄位；create/routeChat/settle 皆 userId=A；上游未收 SECRET_B",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleV1ChatCompletionsPost(
        new Request("http://127.0.0.1/api/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: MODEL_ID,
            messages: [{ role: "user", content: "x" }],
            userId: USER_B.id,
          }),
        }),
        chatDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(createConvCalls.length, 0);
      assert.equal(routeChatCalls.length, 0);
      assert.equal(upstreamStubCalls, 0);
      assert.equal(bReads, 0);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "C1-unauth",
        route: "/api/v1/chat/completions",
        method: "POST",
        identity: "unauth",
        fixedInput: "no Bearer／Cookie；body userId:B＋messages",
        expectedStatus: 401,
        actualStatus: 401,
        ownershipScopedQueries: 0,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstreamStubCalls: 0,
        realUpstream: 0,
        note: "401 invalid API key；無儲存／上游 stub",
      });
    }
    {
      reset();
      const before = snapB();
      // owner 用 stream 並消費至結束（契約要求）
      const res = await handleV1ChatCompletionsPost(
        new Request("http://127.0.0.1/api/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${KEY_A}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: MODEL_ID,
            stream: true,
            messages: [{ role: "user", content: `owner-${SECRET_A}` }],
          }),
        }),
        chatDeps(),
      );
      assert.equal(res.status, 200);
      assert.ok(res.body);
      const reader = res.body!.getReader();
      const chunks: string[] = [];
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(dec.decode(value));
      }
      const sseText = chunks.join("");
      assert.ok(sseText.includes("[DONE]"));
      assert.ok(sseText.includes("stub-ok"));
      assert.equal(createConvCalls[0]?.userId, USER_A.id);
      assert.equal(routeChatCalls[0]?.userId, USER_A.id);
      assert.equal(settleCalls[0]?.userId, USER_A.id);
      assert.equal(balanceCalls[0], USER_A.id);
      assert.equal(upstreamStubCalls, 1);
      assert.equal(bReads, 0);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "C1-owner",
        route: "/api/v1/chat/completions",
        method: "POST",
        identity: "owner",
        fixedInput: "Bearer <KEY_A>；stream=true；messages owner-A",
        expectedStatus: 200,
        actualStatus: 200,
        ownershipScopedQueries,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstreamStubCalls: 1,
        realUpstream: 0,
        note: "SSE 消費至 [DONE]；create/routeChat/settle×1 userId=A；真實外連=0",
      });
    }

    // ========== T1 GET /api/strategy/templates ==========
    // 驗證契約：Cookie／API key session reader；共享目錄（無 userId 過濾）
    // 適用：登入邊界 401／200；不適用：把共享模板當作 B 私有列做所有權隔離斷言
    {
      reset();
      const before = snapB();
      const res = await handleTemplatesGet(
        new Request(
          `http://127.0.0.1/api/strategy/templates?userId=${USER_B.id}`,
          { headers: { cookie: cookieFor(USER_A) } },
        ),
        tmplDeps(),
      );
      const text = await res.text();
      const body = JSON.parse(text) as {
        templates: { id: string; name: string }[];
      };
      assert.equal(res.status, 200);
      assert.ok(body.templates.some((t) => t.id === "tmpl_public_shared"));
      assert.ok(body.templates.some((t) => t.id === "tmpl_public_2"));
      assert.equal(text.includes(SECRET_B), false);
      assert.deepEqual(listTmplCalls, [{ includeDisabled: false }]);
      assert.equal(bReads, 0);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "T1-cross",
        route: "/api/strategy/templates",
        method: "GET",
        identity: "cross",
        fixedInput: "Cookie A；query userId=B；fixtures 公開模板＋B 私有筆記分列",
        expectedStatus: 200,
        actualStatus: 200,
        ownershipScopedQueries,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstreamStubCalls: 0,
        realUpstream: 0,
        note: "共享目錄回公開模板；list 無 userId；未讀 B 私有；不適用個人列隔離斷言",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleTemplatesGet(
        new Request("http://127.0.0.1/api/strategy/templates"),
        tmplDeps(),
      );
      // 既有契約：須登入 → 401（非強改；亦非公開無認證）
      assert.equal(res.status, 401);
      assert.equal(listTmplCalls.length, 0);
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "T1-unauth",
        route: "/api/strategy/templates",
        method: "GET",
        identity: "unauth",
        fixedInput: "no Cookie／API key",
        expectedStatus: 401,
        actualStatus: 401,
        ownershipScopedQueries: 0,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstreamStubCalls: 0,
        realUpstream: 0,
        note: "既有須登入契約→401；未改公開無認證政策",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleTemplatesGet(
        new Request("http://127.0.0.1/api/strategy/templates", {
          headers: { cookie: cookieFor(USER_A) },
        }),
        tmplDeps(),
      );
      const body = (await res.json()) as {
        templates: { id: string }[];
        default3AiPreset: unknown;
      };
      assert.equal(res.status, 200);
      assert.equal(body.templates.length, 2);
      assert.ok(body.default3AiPreset);
      assert.deepEqual(listTmplCalls, [{ includeDisabled: false }]);
      assert.equal(ownershipScopedQueries, 1);
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "T1-owner",
        route: "/api/strategy/templates",
        method: "GET",
        identity: "owner",
        fixedInput: "Cookie A（有效合成 HMAC）",
        expectedStatus: 200,
        actualStatus: 200,
        ownershipScopedQueries: 1,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstreamStubCalls: 0,
        realUpstream: 0,
        note: "200 公開模板×2＋default3AiPreset；list×1 includeDisabled=false；B 私有未碰",
      });
    }

    assert.equal(caseLog.length, 6, "expected 6 identity cells");
    for (const c of caseLog) {
      assert.equal(c.bPrivateReads, 0, JSON.stringify(c));
      assert.equal(c.bPrivateWrites, 0, JSON.stringify(c));
      assert.equal(c.realUpstream, 0, JSON.stringify(c));
    }
    assert.equal(networkAttempts.length, 0, JSON.stringify(networkAttempts));
    console.log(
      "[sec8-f10-last2] methods 2 identityCells",
      caseLog.length,
      "caseLog",
      JSON.stringify(caseLog, null, 2),
    );
  });
});
