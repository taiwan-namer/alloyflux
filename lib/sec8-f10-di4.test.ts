/**
 * wp-sec8-f10-di4｜conversations／sessions 四法最小 DI＋12 身份格（離線）。
 * - 經產品 handle*（與 route 委派同一函式）；正式預設依賴不變。
 * - 身分：合成 Cookie＋真實 parseSessionToken／issueSessionToken；使用者查找為儲存邊界注入。
 * - 儲存 mock 依實際 userId／actorId 參數篩選，不無條件只回 A。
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
  process.env.APP_SECRET = "sec8-f10-di4-app-secret-not-prod-32bytes!";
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
  route: string;
  method: string;
  identity: "cross" | "unauth" | "owner";
  fixedInput: string;
  expectedStatus: number;
  actualStatus: number;
  bPrivateReads: number;
  bPrivateWrites: number;
  upstream: number;
  note?: string;
};

const caseLog: CaseRow[] = [];
const SECRET_B = "B_PRIVATE_DI4_DO_NOT_LEAK";
const SECRET_A = "A_OWN_DI4_OK";

const USER_A: User = {
  id: "user_a_di4",
  email: "a@di4.test",
  name: "A",
  apiKey: "sk_live_DI4_A",
  apiKeyHint: "…DI4A",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};
const USER_B: User = {
  id: "user_b_di4",
  email: "b@di4.test",
  name: "B",
  apiKey: "sk_live_DI4_B",
  apiKeyHint: "…DI4B",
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

/** 真實 HMAC 驗證＋合成使用者查找（儲存邊界） */
function sessionUserFromReq(req: Request): Promise<User | null> {
  return getSessionUser(req, {
    findUserById: async (id) => usersById.get(id) ?? null,
  });
}

async function authReader(req: Request) {
  const user = await sessionUserFromReq(req);
  return user ? { user } : null;
}

async function authActor(req: Request) {
  const user = await sessionUserFromReq(req);
  return user ? { user, via: "session" as const } : null;
}

const noProxy = async () => null;

describe("sec8-f10 di4", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/conversations/route");
    await import("@/app/api/strategy/sessions/route");
  });
  after(() => {
    restoreNetworkGuards();
    restoreEnv();
  });

  function record(row: CaseRow) {
    caseLog.push(row);
  }

  it("route thin wrappers exist alongside injectable handlers", async () => {
    const conv = await import("@/app/api/conversations/route");
    const sess = await import("@/app/api/strategy/sessions/route");
    assert.equal(typeof conv.handleConversationsGet, "function");
    assert.equal(typeof conv.handleConversationsDelete, "function");
    assert.equal(typeof conv.GET, "function");
    assert.equal(typeof conv.DELETE, "function");
    assert.equal(typeof sess.handleStrategySessionsGet, "function");
    assert.equal(typeof sess.handleStrategySessionsPost, "function");
    assert.equal(typeof sess.GET, "function");
    assert.equal(typeof sess.POST, "function");
    // 產品 route：GET/DELETE/POST 委派至同檔 handle*（預設 deps＝正式實作）
  });

  it("12 identity cells: conversations GET/DELETE + sessions GET/POST", async () => {
    const { handleConversationsGet, handleConversationsDelete } = await import(
      "@/app/api/conversations/route"
    );
    const { handleStrategySessionsGet, handleStrategySessionsPost } = await import(
      "@/app/api/strategy/sessions/route"
    );

    type Conv = { id: string; userId: string; title: string; trashed: boolean };
    type Sess = { id: string; userId: string; name: string; secret: string };
    type Ws = { id: string; userId: string };

    let conversations: Map<string, Conv>;
    let sessions: Map<string, Sess>;
    let workspaces: Map<string, Ws>;
    let bReads: number;
    let bWrites: number;
    let upstream: number;
    let guestSeq: number;

    function reset() {
      conversations = new Map([
        ["conv_a", { id: "conv_a", userId: USER_A.id, title: SECRET_A, trashed: false }],
        ["conv_a_trash", { id: "conv_a_trash", userId: USER_A.id, title: "A-trash", trashed: true }],
        ["conv_b", { id: "conv_b", userId: USER_B.id, title: SECRET_B, trashed: false }],
        ["conv_b_trash", { id: "conv_b_trash", userId: USER_B.id, title: SECRET_B, trashed: true }],
      ]);
      sessions = new Map([
        ["sess_a", { id: "sess_a", userId: USER_A.id, name: "SA", secret: SECRET_A }],
        ["sess_b", { id: "sess_b", userId: USER_B.id, name: "SB", secret: SECRET_B }],
      ]);
      workspaces = new Map([
        ["ws_a", { id: "ws_a", userId: USER_A.id }],
        ["ws_b", { id: "ws_b", userId: USER_B.id }],
      ]);
      bReads = 0;
      bWrites = 0;
      upstream = 0;
      guestSeq = 0;
    }

    function snapB() {
      return JSON.stringify({
        convs: [...conversations.values()].filter((c) => c.userId === USER_B.id),
        sess: [...sessions.values()].filter((s) => s.userId === USER_B.id),
        ws: [...workspaces.values()].filter((w) => w.userId === USER_B.id),
      });
    }

    function convDeps() {
      return {
        cloudDbProxy: noProxy,
        getSessionUser: sessionUserFromReq,
        getOrCreateGuestIdentity: () => {
          guestSeq += 1;
          return {
            guestUserId: `guest_di4_${guestSeq}`,
            ipBucketId: "guest_ip_di4",
            setCookieHeader: null,
            sourceKind: "direct" as const,
            sourceId: "di4",
          };
        },
        listConversations: async (userId: string) => {
          const rows = [...conversations.values()].filter((c) => c.userId === userId && !c.trashed);
          if (rows.some((r) => r.title === SECRET_B || r.userId === USER_B.id)) bReads += 1;
          return rows.map((c) => ({ id: c.id, title: c.title }) as never);
        },
        listTrashedConversations: async (userId: string) => {
          const rows = [...conversations.values()].filter((c) => c.userId === userId && c.trashed);
          if (rows.some((r) => r.userId === USER_B.id)) bReads += 1;
          return rows.map((c) => ({ id: c.id, title: c.title }) as never);
        },
        purgeTrashedConversations: async (userId: string) => {
          let n = 0;
          for (const [id, c] of [...conversations.entries()]) {
            if (c.trashed && c.userId === userId) {
              if (c.userId === USER_B.id) bWrites += 1;
              conversations.delete(id);
              n += 1;
            }
          }
          return n;
        },
      };
    }

    function sessListDeps() {
      return {
        cloudDbProxy: noProxy,
        authenticateReader: authReader,
        listStrategySessions: async (userId: string, _limit: number) => {
          const rows = [...sessions.values()].filter((s) => s.userId === userId);
          if (rows.some((r) => r.secret === SECRET_B || r.userId === USER_B.id)) bReads += 1;
          return rows.map((s) => ({ id: s.id, name: s.name, secret: s.secret }) as never);
        },
      };
    }

    function sessPostDeps() {
      return {
        cloudDbProxy: noProxy,
        authenticateActor: authActor,
        templateIdExists: async () => true,
        createStrategySession: async (input: {
          userId: string;
          name: string;
          workspaceId?: string;
        }) => {
          if (input.workspaceId) {
            const ws = workspaces.get(input.workspaceId);
            if (!ws || ws.userId !== input.userId) throw new Error("workspace not found");
          }
          if (input.userId === USER_B.id) bWrites += 1;
          const id = `sess_new_${sessions.size + 1}`;
          sessions.set(id, {
            id,
            userId: input.userId,
            name: input.name,
            secret: input.userId === USER_A.id ? SECRET_A : "x",
          });
          return { id };
        },
      };
    }

    // —— G1 GET /api/conversations ——
    {
      reset();
      const before = snapB();
      const res = await handleConversationsGet(
        new Request("http://127.0.0.1/api/conversations", {
          headers: { cookie: cookieFor(USER_A) },
        }),
        convDeps(),
      );
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(text.includes("conv_b"), false);
      assert.ok(text.includes("conv_a") || text.includes(SECRET_A));
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D1-cross",
        route: "/api/conversations",
        method: "GET",
        identity: "cross",
        fixedInput: "Cookie A; fixtures conv_a+conv_b",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "list scoped by actorId",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleConversationsGet(
        new Request("http://127.0.0.1/api/conversations"),
        convDeps(),
      );
      const text = await res.text();
      // 訪客契約：未登入≠強制 401
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(text.includes("conv_b"), false);
      assert.equal(bReads, 0);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D1-unauth",
        route: "/api/conversations",
        method: "GET",
        identity: "unauth",
        fixedInput: "no cookie → guest actor",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "guest contract preserved",
      });
    }
    {
      reset();
      const res = await handleConversationsGet(
        new Request("http://127.0.0.1/api/conversations", {
          headers: { cookie: cookieFor(USER_A) },
        }),
        convDeps(),
      );
      const body = (await res.json()) as { id?: string; title?: string }[];
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(body));
      assert.ok(body.some((c) => c.id === "conv_a"));
      assert.equal(
        body.every((c) => c.id !== "conv_b"),
        true,
      );
      record({
        caseId: "D1-owner",
        route: "/api/conversations",
        method: "GET",
        identity: "owner",
        fixedInput: "Cookie A",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "data includes conv_a",
      });
    }

    // —— G2 DELETE /api/conversations?trash=1 ——
    {
      reset();
      const before = snapB();
      const res = await handleConversationsDelete(
        new Request("http://127.0.0.1/api/conversations?trash=1", {
          method: "DELETE",
          headers: { cookie: cookieFor(USER_A) },
        }),
        convDeps(),
      );
      const json = (await res.json()) as { ok?: boolean; purged?: number };
      assert.equal(res.status, 200);
      assert.equal(json.purged, 1);
      assert.equal(conversations.has("conv_a_trash"), false);
      assert.equal(conversations.has("conv_b_trash"), true);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D2-cross",
        route: "/api/conversations",
        method: "DELETE",
        identity: "cross",
        fixedInput: "trash=1; Cookie A; A+B trashed fixtures",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "A purge cannot remove B trash",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleConversationsDelete(
        new Request("http://127.0.0.1/api/conversations?trash=1", { method: "DELETE" }),
        convDeps(),
      );
      assert.equal(res.status, 200);
      assert.equal(conversations.has("conv_b_trash"), true);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D2-unauth",
        route: "/api/conversations",
        method: "DELETE",
        identity: "unauth",
        fixedInput: "trash=1; guest",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "guest purge; B untouched",
      });
    }
    {
      reset();
      const res = await handleConversationsDelete(
        new Request("http://127.0.0.1/api/conversations?trash=1", {
          method: "DELETE",
          headers: { cookie: cookieFor(USER_A) },
        }),
        convDeps(),
      );
      const json = (await res.json()) as { purged?: number };
      assert.equal(res.status, 200);
      assert.equal(json.purged, 1);
      assert.equal(conversations.has("conv_a_trash"), false);
      assert.equal(conversations.has("conv_a"), true);
      record({
        caseId: "D2-owner",
        route: "/api/conversations",
        method: "DELETE",
        identity: "owner",
        fixedInput: "trash=1; Cookie A",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "A trash purged",
      });
    }

    // —— G3 GET /api/strategy/sessions ——
    {
      reset();
      const before = snapB();
      const res = await handleStrategySessionsGet(
        new Request("http://127.0.0.1/api/strategy/sessions?limit=20", {
          headers: { cookie: cookieFor(USER_A) },
        }),
        sessListDeps(),
      );
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(text.includes("sess_b"), false);
      assert.ok(text.includes("sess_a") || text.includes(SECRET_A));
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D3-cross",
        route: "/api/strategy/sessions",
        method: "GET",
        identity: "cross",
        fixedInput: "Cookie A; sess_a+sess_b",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
      });
    }
    {
      reset();
      const res = await handleStrategySessionsGet(
        new Request("http://127.0.0.1/api/strategy/sessions"),
        sessListDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(bReads, 0);
      record({
        caseId: "D3-unauth",
        route: "/api/strategy/sessions",
        method: "GET",
        identity: "unauth",
        fixedInput: "no cookie",
        expectedStatus: 401,
        actualStatus: 401,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
      });
    }
    {
      reset();
      const res = await handleStrategySessionsGet(
        new Request("http://127.0.0.1/api/strategy/sessions", {
          headers: { cookie: cookieFor(USER_A) },
        }),
        sessListDeps(),
      );
      const json = (await res.json()) as { sessions?: { id: string }[] };
      assert.equal(res.status, 200);
      assert.ok(json.sessions?.some((s) => s.id === "sess_a"));
      assert.equal(json.sessions?.some((s) => s.id === "sess_b") ?? false, false);
      record({
        caseId: "D3-owner",
        route: "/api/strategy/sessions",
        method: "GET",
        identity: "owner",
        fixedInput: "Cookie A",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "sessions contain sess_a",
      });
    }

    // —— G4 POST /api/strategy/sessions ——
    {
      reset();
      const before = snapB();
      const res = await handleStrategySessionsPost(
        new Request("http://127.0.0.1/api/strategy/sessions", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: cookieFor(USER_A) },
          body: JSON.stringify({
            name: "hack-as-B",
            userId: USER_B.id,
            workspaceId: "ws_b",
          }),
        }),
        sessPostDeps(),
      );
      assert.equal(res.status, 404);
      assert.equal(bWrites, 0);
      assert.equal(
        [...sessions.values()].filter((s) => s.userId === USER_B.id).length,
        1,
      );
      assert.equal(snapB(), before);
      record({
        caseId: "D4-cross",
        route: "/api/strategy/sessions",
        method: "POST",
        identity: "cross",
        fixedInput: '{name,userId:B,workspaceId:ws_b} Cookie A',
        expectedStatus: 404,
        actualStatus: 404,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "forged B association rejected; no B write",
      });
    }
    {
      reset();
      const res = await handleStrategySessionsPost(
        new Request("http://127.0.0.1/api/strategy/sessions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "nope", userId: USER_B.id }),
        }),
        sessPostDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(bWrites, 0);
      record({
        caseId: "D4-unauth",
        route: "/api/strategy/sessions",
        method: "POST",
        identity: "unauth",
        fixedInput: "{name,userId:B} no cookie",
        expectedStatus: 401,
        actualStatus: 401,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleStrategySessionsPost(
        new Request("http://127.0.0.1/api/strategy/sessions", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: cookieFor(USER_A) },
          body: JSON.stringify({ name: "room-A", workspaceId: "ws_a" }),
        }),
        sessPostDeps(),
      );
      const json = (await res.json()) as { session?: { id?: string } };
      assert.equal(res.status, 200);
      assert.ok(json.session?.id);
      const created = sessions.get(json.session!.id!);
      assert.ok(created);
      assert.equal(created!.userId, USER_A.id);
      assert.equal(created!.name, "room-A");
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      assert.equal(upstream, 0);
      record({
        caseId: "D4-owner",
        route: "/api/strategy/sessions",
        method: "POST",
        identity: "owner",
        fixedInput: '{name:"room-A",workspaceId:ws_a}',
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: `created ${json.session?.id} under A`,
      });
    }

    // 覆蓋：12 格
    for (const [route, method] of [
      ["/api/conversations", "GET"],
      ["/api/conversations", "DELETE"],
      ["/api/strategy/sessions", "GET"],
      ["/api/strategy/sessions", "POST"],
    ] as const) {
      for (const idn of ["cross", "unauth", "owner"] as const) {
        assert.ok(
          caseLog.some((c) => c.route === route && c.method === method && c.identity === idn),
          `missing ${method} ${route} × ${idn}`,
        );
      }
    }
    for (const c of caseLog) {
      assert.equal(c.bPrivateReads, 0, JSON.stringify(c));
      assert.equal(c.bPrivateWrites, 0, JSON.stringify(c));
      assert.equal(c.upstream, 0, JSON.stringify(c));
    }
    assert.equal(networkAttempts.length, 0, JSON.stringify(networkAttempts));
    console.log("[sec8-f10-di4] caseLog", JSON.stringify(caseLog, null, 2));
    console.log("[sec8-f10-di4] cells", caseLog.length);
  });
});
