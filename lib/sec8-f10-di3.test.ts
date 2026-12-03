/**
 * wp-sec8-f10-di3｜workspaces GET/POST＋dispatch GET 三法最小 DI＋9 身份格（離線）。
 * - 經產品 handle*（與 route 委派同一函式）；正式預設依賴不變。
 * - 身分：合成 Cookie＋真實 parseSessionToken／issueSessionToken；使用者查找為儲存邊界注入。
 * - 儲存 mock 依實際 userId／查詢參數篩選，不無條件只回 A。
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
  process.env.APP_SECRET = "sec8-f10-di3-app-secret-not-prod-32bytes!";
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

/** A→ws_b 跨帳證據（與九身分格分列） */
type CrossWsBEvidence = {
  caseId: string;
  fixedInput: string;
  expected: string;
  actualStatus: number;
  queryParams: {
    userId: string;
    status: string;
    sessionId?: string;
    workspaceId?: string;
  }[];
  returnedIds: string[];
  ownershipScopedListQueries: number;
  workspaceOwnershipLookups: number;
  bPrivateReads: number;
  bPrivateWrites: number;
  upstream: number;
  bodyHasSecretB: boolean;
  bodyHasDispB: boolean;
  note: string;
};

const caseLog: CaseRow[] = [];
let crossWsBEvidence: CrossWsBEvidence | null = null;
const SECRET_B = "B_PRIVATE_DI3_DO_NOT_LEAK";
const SECRET_A = "A_OWN_DI3_OK";

const USER_A: User = {
  id: "user_a_di3",
  email: "a@di3.test",
  name: "A",
  apiKey: "sk_live_DI3_A",
  apiKeyHint: "…DI3A",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};
const USER_B: User = {
  id: "user_b_di3",
  email: "b@di3.test",
  name: "B",
  apiKey: "sk_live_DI3_B",
  apiKeyHint: "…DI3B",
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

async function authActor(req: Request) {
  const user = await sessionUserFromReq(req);
  return user ? { user, via: "session" as const } : null;
}

const noProxy = async () => null;

describe("sec8-f10 di3", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/strategy/workspaces/route");
    await import("@/app/api/strategy/dispatch/route");
  });
  after(() => {
    restoreNetworkGuards();
    restoreEnv();
  });

  function record(row: CaseRow) {
    caseLog.push(row);
  }

  it("route thin wrappers exist alongside injectable handlers", async () => {
    const ws = await import("@/app/api/strategy/workspaces/route");
    const disp = await import("@/app/api/strategy/dispatch/route");
    assert.equal(typeof ws.handleWorkspacesGet, "function");
    assert.equal(typeof ws.handleWorkspacesPost, "function");
    assert.equal(typeof ws.GET, "function");
    assert.equal(typeof ws.POST, "function");
    assert.equal(typeof disp.handleDispatchListGet, "function");
    assert.equal(typeof disp.GET, "function");
  });

  it("9 identity cells: workspaces GET/POST + dispatch GET", async () => {
    const { handleWorkspacesGet, handleWorkspacesPost } = await import(
      "@/app/api/strategy/workspaces/route"
    );
    const { handleDispatchListGet } = await import("@/app/api/strategy/dispatch/route");

    type Ws = {
      id: string;
      userId: string;
      name: string;
      memory: { notes: string };
      deletedAt: number | null;
    };
    type Room = {
      id: string;
      userId: string;
      workspaceId: string;
      name: string;
      topic: string;
      status: string;
      autoDispatch: boolean;
      updatedAt: number;
      secret: string;
    };
    type Disp = {
      id: string;
      userId: string;
      sessionId: string;
      workspaceId: string;
      status: string;
      instruction: string;
      sessionName: string;
    };

    let workspaces: Map<string, Ws>;
    let rooms: Map<string, Room>;
    let dispatches: Map<string, Disp>;
    let bReads: number;
    let bWrites: number;
    let upstream: number;
    let listWsCalls: { userId: string; trash: boolean }[];
    let listRoomsCalls: { userId: string; workspaceIds: string[] }[];
    let createCalls: { userId: string; name: string; templateId?: string }[];
    let listDispCalls: {
      userId: string;
      status: string;
      sessionId?: string;
      workspaceId?: string;
    }[];
    /** 以 auth.userId 為界的列表查詢（歸屬篩選，非 B 私有讀） */
    let ownershipScopedListQueries: number;
    /** handler／stub 若另查 workspace 歸屬才遞增（現行 list 路徑為 0） */
    let workspaceOwnershipLookups: number;
    let waitCalls: number;

    function reset() {
      workspaces = new Map([
        [
          "ws_a",
          {
            id: "ws_a",
            userId: USER_A.id,
            name: "WS-A",
            memory: { notes: SECRET_A },
            deletedAt: null,
          },
        ],
        [
          "ws_b",
          {
            id: "ws_b",
            userId: USER_B.id,
            name: "WS-B",
            memory: { notes: SECRET_B },
            deletedAt: null,
          },
        ],
        [
          "ws_a_trash",
          {
            id: "ws_a_trash",
            userId: USER_A.id,
            name: "WS-A-trash",
            memory: { notes: "a-trash" },
            deletedAt: 9,
          },
        ],
        [
          "ws_b_trash",
          {
            id: "ws_b_trash",
            userId: USER_B.id,
            name: "WS-B-trash",
            memory: { notes: SECRET_B },
            deletedAt: 9,
          },
        ],
      ]);
      rooms = new Map([
        [
          "room_a",
          {
            id: "room_a",
            userId: USER_A.id,
            workspaceId: "ws_a",
            name: "Room-A",
            topic: SECRET_A,
            status: "idle",
            autoDispatch: false,
            updatedAt: 100,
            secret: SECRET_A,
          },
        ],
        [
          "room_b",
          {
            id: "room_b",
            userId: USER_B.id,
            workspaceId: "ws_b",
            name: "Room-B",
            topic: SECRET_B,
            status: "idle",
            autoDispatch: false,
            updatedAt: 101,
            secret: SECRET_B,
          },
        ],
      ]);
      dispatches = new Map([
        [
          "disp_a",
          {
            id: "disp_a",
            userId: USER_A.id,
            sessionId: "room_a",
            workspaceId: "ws_a",
            status: "dispatched",
            instruction: SECRET_A,
            sessionName: "Room-A",
          },
        ],
        [
          "disp_b",
          {
            id: "disp_b",
            userId: USER_B.id,
            sessionId: "room_b",
            workspaceId: "ws_b",
            status: "dispatched",
            instruction: SECRET_B,
            sessionName: "Room-B",
          },
        ],
        [
          "disp_a_ws_filter",
          {
            id: "disp_a_ws_filter",
            userId: USER_A.id,
            sessionId: "room_a2",
            workspaceId: "ws_a_other",
            status: "dispatched",
            instruction: "A-other-ws",
            sessionName: "Room-A2",
          },
        ],
      ]);
      bReads = 0;
      bWrites = 0;
      upstream = 0;
      listWsCalls = [];
      listRoomsCalls = [];
      createCalls = [];
      listDispCalls = [];
      ownershipScopedListQueries = 0;
      workspaceOwnershipLookups = 0;
      waitCalls = 0;
    }

    function snapB() {
      return JSON.stringify({
        ws: [...workspaces.values()].filter((w) => w.userId === USER_B.id),
        rooms: [...rooms.values()].filter((r) => r.userId === USER_B.id),
        disp: [...dispatches.values()].filter((d) => d.userId === USER_B.id),
      });
    }

    function wsGetDeps() {
      return {
        cloudDbProxy: noProxy,
        authenticate: authActor,
        listStrategyWorkspacesBrief: async (userId: string, opts: { trash?: boolean } = {}) => {
          const trash = Boolean(opts.trash);
          listWsCalls.push({ userId, trash });
          const rows = [...workspaces.values()].filter((w) => {
            if (w.userId !== userId) return false;
            return trash ? w.deletedAt != null : w.deletedAt == null;
          });
          if (rows.some((r) => r.userId === USER_B.id || r.memory.notes === SECRET_B)) bReads += 1;
          return rows.map((w) => ({
            id: w.id,
            name: w.name,
            memory: w.memory,
          })) as never;
        },
        listWorkspaceSessionsBriefMany: async (userId: string, workspaceIds: string[]) => {
          listRoomsCalls.push({ userId, workspaceIds: [...workspaceIds] });
          const byWs = new Map<string, unknown[]>();
          for (const id of workspaceIds) byWs.set(id, []);
          for (const r of rooms.values()) {
            if (r.userId !== userId) continue;
            if (!workspaceIds.includes(r.workspaceId)) continue;
            if (r.secret === SECRET_B || r.userId === USER_B.id) bReads += 1;
            const list = byWs.get(r.workspaceId);
            if (!list) continue;
            list.push({
              id: r.id,
              name: r.name,
              topic: r.topic,
              status: r.status,
              autoDispatch: r.autoDispatch,
              updatedAt: r.updatedAt,
            });
          }
          return byWs as never;
        },
      };
    }

    function wsPostDeps() {
      return {
        cloudDbProxy: noProxy,
        authenticate: authActor,
        createStrategyWorkspace: async (input: {
          userId: string;
          name: string;
          templateId?: string;
        }) => {
          createCalls.push({ ...input });
          if (input.userId === USER_B.id) bWrites += 1;
          const id = `ws_new_${workspaces.size + 1}`;
          workspaces.set(id, {
            id,
            userId: input.userId,
            name: input.name,
            memory: { notes: input.userId === USER_A.id ? SECRET_A : "x" },
            deletedAt: null,
          });
          return { id };
        },
      };
    }

    function dispDeps() {
      return {
        cloudDbProxy: noProxy,
        authenticate: authActor,
        clampDispatchWaitMs: (raw: unknown) => {
          const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : 0;
          if (!Number.isFinite(n) || n <= 0) return 0;
          return Math.min(Math.floor(n), 55_000);
        },
        listDispatchByStatus: async (
          userId: string,
          status: string,
          opts: { sessionId?: string; workspaceId?: string; limit?: number } = {},
        ) => {
          listDispCalls.push({
            userId,
            status,
            sessionId: opts.sessionId,
            workspaceId: opts.workspaceId,
          });
          // 歸屬界線：僅以呼叫端傳入的 userId／參數篩選（等同產品 SQL user_id=?），不硬編碼空陣列或只回 A
          ownershipScopedListQueries += 1;
          let rows = [...dispatches.values()].filter(
            (d) => d.userId === userId && d.status === status,
          );
          if (opts.sessionId) rows = rows.filter((d) => d.sessionId === opts.sessionId);
          if (opts.workspaceId) rows = rows.filter((d) => d.workspaceId === opts.workspaceId);
          // 私有內容讀取界線：僅當篩選結果實際含 B 列／SECRET_B 才計 bReads
          if (rows.some((r) => r.userId === USER_B.id || r.instruction === SECRET_B)) bReads += 1;
          const lim = Math.min(Math.max(opts.limit ?? 50, 1), 200);
          return rows.slice(0, lim).map((d) => ({
            id: d.id,
            sessionId: d.sessionId,
            workspaceId: d.workspaceId,
            status: d.status,
            instruction: d.instruction,
            sessionName: d.sessionName,
          })) as never;
        },
        waitForDispatchedItems: async (...args: unknown[]) => {
          waitCalls += 1;
          upstream += 1;
          throw new Error(`unexpected waitForDispatchedItems: ${JSON.stringify(args)}`);
        },
      };
    }

    // —— D1 GET /api/strategy/workspaces ——
    {
      reset();
      const before = snapB();
      const res = await handleWorkspacesGet(
        new Request("http://127.0.0.1/api/strategy/workspaces", {
          headers: { cookie: cookieFor(USER_A) },
        }),
        wsGetDeps(),
      );
      const text = await res.text();
      const body = JSON.parse(text) as {
        workspaces: { id: string; name: string; rooms: { id: string }[] }[];
      };
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(text.includes("ws_b"), false);
      assert.equal(text.includes("room_b"), false);
      assert.ok(body.workspaces.some((w) => w.id === "ws_a"));
      assert.ok(body.workspaces.every((w) => w.id !== "ws_b"));
      const wa = body.workspaces.find((w) => w.id === "ws_a");
      assert.ok(wa?.rooms.some((r) => r.id === "room_a"));
      assert.deepEqual(listWsCalls, [{ userId: USER_A.id, trash: false }]);
      assert.equal(listRoomsCalls.length, 1);
      assert.equal(listRoomsCalls[0]?.userId, USER_A.id);
      assert.ok(listRoomsCalls[0]?.workspaceIds.includes("ws_a"));
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D1-cross",
        route: "/api/strategy/workspaces",
        method: "GET",
        identity: "cross",
        fixedInput: "Cookie A; fixtures ws_a+ws_b+rooms",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "list+rooms scoped by userId; no ws_b/SECRET_B",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleWorkspacesGet(
        new Request("http://127.0.0.1/api/strategy/workspaces"),
        wsGetDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(listWsCalls.length, 0);
      assert.equal(listRoomsCalls.length, 0);
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D1-unauth",
        route: "/api/strategy/workspaces",
        method: "GET",
        identity: "unauth",
        fixedInput: "no cookie",
        expectedStatus: 401,
        actualStatus: 401,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "strategy actor contract → 401",
      });
    }
    {
      reset();
      const res = await handleWorkspacesGet(
        new Request("http://127.0.0.1/api/strategy/workspaces", {
          headers: { cookie: cookieFor(USER_A) },
        }),
        wsGetDeps(),
      );
      const body = (await res.json()) as {
        workspaces: { id: string; rooms: { id: string; topic?: string }[] }[];
      };
      assert.equal(res.status, 200);
      const ids = body.workspaces.map((w) => w.id);
      assert.ok(ids.includes("ws_a"));
      assert.equal(ids.includes("ws_b"), false);
      assert.equal(ids.includes("ws_a_trash"), false);
      const wa = body.workspaces.find((w) => w.id === "ws_a");
      assert.ok(wa?.rooms.some((r) => r.id === "room_a" && r.topic === SECRET_A));
      assert.equal(JSON.stringify(body).includes(SECRET_B), false);
      record({
        caseId: "D1-owner",
        route: "/api/strategy/workspaces",
        method: "GET",
        identity: "owner",
        fixedInput: "Cookie A; trash=0 default",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "ws_a+room_a assembled; trash excluded",
      });
    }

    // —— D2 POST /api/strategy/workspaces ——
    {
      reset();
      const before = snapB();
      const res = await handleWorkspacesPost(
        new Request("http://127.0.0.1/api/strategy/workspaces", {
          method: "POST",
          headers: {
            cookie: cookieFor(USER_A),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "forge-as-B",
            userId: USER_B.id,
            ownerId: USER_B.id,
          }),
        }),
        wsPostDeps(),
      );
      const json = (await res.json()) as { workspace?: { id: string } };
      assert.equal(res.status, 200);
      assert.ok(json.workspace?.id);
      assert.equal(createCalls.length, 1);
      assert.equal(createCalls[0]?.userId, USER_A.id);
      assert.equal(createCalls[0]?.name, "forge-as-B");
      const created = workspaces.get(json.workspace!.id);
      assert.equal(created?.userId, USER_A.id);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D2-cross",
        route: "/api/strategy/workspaces",
        method: "POST",
        identity: "cross",
        fixedInput: "Cookie A; body name+userId:B+ownerId:B (extra fields)",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "extra B fields ignored; create under A",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleWorkspacesPost(
        new Request("http://127.0.0.1/api/strategy/workspaces", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "unauth-ws", userId: USER_B.id }),
        }),
        wsPostDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(createCalls.length, 0);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D2-unauth",
        route: "/api/strategy/workspaces",
        method: "POST",
        identity: "unauth",
        fixedInput: "no cookie; body name+userId:B",
        expectedStatus: 401,
        actualStatus: 401,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "401; no create",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleWorkspacesPost(
        new Request("http://127.0.0.1/api/strategy/workspaces", {
          method: "POST",
          headers: {
            cookie: cookieFor(USER_A),
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "room-owner-A" }),
        }),
        wsPostDeps(),
      );
      const json = (await res.json()) as { workspace?: { id: string } };
      assert.equal(res.status, 200);
      assert.ok(json.workspace?.id);
      assert.equal(createCalls[0]?.userId, USER_A.id);
      assert.equal(createCalls[0]?.name, "room-owner-A");
      const created = workspaces.get(json.workspace!.id);
      assert.equal(created?.userId, USER_A.id);
      assert.equal(created?.name, "room-owner-A");
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D2-owner",
        route: "/api/strategy/workspaces",
        method: "POST",
        identity: "owner",
        fixedInput: "Cookie A; name=room-owner-A",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "created workspace owned by A",
      });
    }

    // —— D3 GET /api/strategy/dispatch ——
    {
      reset();
      const before = snapB();
      const res = await handleDispatchListGet(
        new Request(
          "http://127.0.0.1/api/strategy/dispatch?status=dispatched&workspaceId=ws_a",
          { headers: { cookie: cookieFor(USER_A) } },
        ),
        dispDeps(),
      );
      const text = await res.text();
      const body = JSON.parse(text) as { items: { id: string; instruction?: string }[]; waitedMs: number };
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(text.includes("disp_b"), false);
      assert.ok(body.items.some((i) => i.id === "disp_a"));
      assert.equal(
        body.items.every((i) => i.id !== "disp_b"),
        true,
      );
      // workspaceId=ws_a → 不含 A 的其他 workspace 項
      assert.equal(
        body.items.every((i) => i.id !== "disp_a_ws_filter"),
        true,
      );
      assert.equal(body.waitedMs, 0);
      assert.equal(waitCalls, 0);
      assert.deepEqual(listDispCalls, [
        {
          userId: USER_A.id,
          status: "dispatched",
          sessionId: undefined,
          workspaceId: "ws_a",
        },
      ]);
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D3-cross",
        route: "/api/strategy/dispatch",
        method: "GET",
        identity: "cross",
        fixedInput: "Cookie A; status=dispatched&workspaceId=ws_a; mixed fixtures",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "本人 workspaceId=ws_a 篩選回歸；list 依 userId+workspaceId；無 disp_b",
      });
    }
    // —— 新增：A→ws_b 跨帳（與九格分列；契約可 200 空列表或拒絕，但不得含 B 私有）——
    {
      reset();
      const before = snapB();
      const res = await handleDispatchListGet(
        new Request(
          "http://127.0.0.1/api/strategy/dispatch?status=dispatched&workspaceId=ws_b",
          { headers: { cookie: cookieFor(USER_A) } },
        ),
        dispDeps(),
      );
      const text = await res.text();
      const bodyHasSecretB = text.includes(SECRET_B);
      const bodyHasDispB = text.includes("disp_b");
      // 既有契約：200 空列表或拒絕均可；不可為通過而改狀態碼契約
      const statusOk = res.status === 200 || (res.status >= 400 && res.status < 500);
      assert.equal(statusOk, true, `unexpected status ${res.status}`);
      let returnedIds: string[] = [];
      let items: { id: string; instruction?: string; workspaceId?: string }[] = [];
      if (res.status === 200) {
        const body = JSON.parse(text) as {
          items: { id: string; instruction?: string; workspaceId?: string }[];
          waitedMs: number;
        };
        items = Array.isArray(body.items) ? body.items : [];
        returnedIds = items.map((i) => i.id);
        assert.deepEqual(returnedIds, []);
        assert.equal(body.waitedMs, 0);
        // 現行 handler 認證後一律走 list（無獨立 workspace 拒絕支路）
        assert.deepEqual(listDispCalls, [
          {
            userId: USER_A.id,
            status: "dispatched",
            sessionId: undefined,
            workspaceId: "ws_b",
          },
        ]);
        assert.equal(ownershipScopedListQueries, 1);
      }
      assert.equal(bodyHasSecretB, false);
      assert.equal(bodyHasDispB, false);
      assert.equal(
        items.every((i) => i.instruction !== SECRET_B && i.id !== "disp_b"),
        true,
      );
      assert.equal(returnedIds.includes("disp_b"), false);
      assert.equal(workspaceOwnershipLookups, 0);
      assert.equal(bReads, 0);
      assert.equal(bWrites, 0);
      assert.equal(waitCalls, 0);
      assert.equal(upstream, 0);
      assert.equal(snapB(), before);
      crossWsBEvidence = {
        caseId: "D3-cross-A-to-ws_b",
        fixedInput:
          "合成有效 Cookie A；GET /api/strategy/dispatch?status=dispatched&workspaceId=ws_b；fixtures 含 A/B 工作區＋disp_a/disp_b＋B 私有標記",
        expected:
          "200 空列表或 4xx 拒絕；不得含 disp_b／SECRET_B；B 私有讀寫＝0；上游＝0",
        actualStatus: res.status,
        queryParams: [...listDispCalls],
        returnedIds,
        ownershipScopedListQueries,
        workspaceOwnershipLookups,
        bPrivateReads: bReads,
        bPrivateWrites: bWrites,
        upstream,
        bodyHasSecretB,
        bodyHasDispB,
        note:
          "handler 以 auth.user.id 呼叫 listDispatchByStatus（歸屬篩選界線）；無獨立 workspace 歸屬 lookup；stub 依 userId+status+workspaceId 篩選後為空，未讀取 B 私有列",
      };
    }
    {
      reset();
      const before = snapB();
      const res = await handleDispatchListGet(
        new Request("http://127.0.0.1/api/strategy/dispatch?status=dispatched"),
        dispDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(listDispCalls.length, 0);
      assert.equal(waitCalls, 0);
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "D3-unauth",
        route: "/api/strategy/dispatch",
        method: "GET",
        identity: "unauth",
        fixedInput: "no cookie; status=dispatched",
        expectedStatus: 401,
        actualStatus: 401,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "401 before storage",
      });
    }
    {
      reset();
      const res = await handleDispatchListGet(
        new Request("http://127.0.0.1/api/strategy/dispatch?status=dispatched", {
          headers: { cookie: cookieFor(USER_A) },
        }),
        dispDeps(),
      );
      const body = (await res.json()) as {
        items: { id: string; instruction: string; workspaceId: string }[];
        waitedMs: number;
      };
      assert.equal(res.status, 200);
      const ids = body.items.map((i) => i.id);
      assert.ok(ids.includes("disp_a"));
      assert.ok(ids.includes("disp_a_ws_filter"));
      assert.equal(ids.includes("disp_b"), false);
      assert.ok(body.items.some((i) => i.id === "disp_a" && i.instruction === SECRET_A));
      assert.equal(JSON.stringify(body).includes(SECRET_B), false);
      assert.equal(body.waitedMs, 0);
      assert.equal(waitCalls, 0);
      assert.equal(listDispCalls[0]?.userId, USER_A.id);
      assert.equal(listDispCalls[0]?.status, "dispatched");
      record({
        caseId: "D3-owner",
        route: "/api/strategy/dispatch",
        method: "GET",
        identity: "owner",
        fixedInput: "Cookie A; status=dispatched (no waitMs → list path)",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "A items incl. instruction; full handler list path",
      });
    }

    assert.equal(caseLog.length, 9, "expected 9 identity cells");
    assert.ok(crossWsBEvidence, "expected A→ws_b cross evidence case");
    assert.equal(crossWsBEvidence!.bPrivateReads, 0);
    assert.equal(crossWsBEvidence!.bPrivateWrites, 0);
    assert.equal(crossWsBEvidence!.upstream, 0);
    assert.equal(crossWsBEvidence!.bodyHasSecretB, false);
    assert.equal(crossWsBEvidence!.bodyHasDispB, false);
    for (const c of caseLog) {
      assert.equal(c.bPrivateReads, 0, JSON.stringify(c));
      assert.equal(c.bPrivateWrites, 0, JSON.stringify(c));
      assert.equal(c.upstream, 0, JSON.stringify(c));
    }
    assert.equal(networkAttempts.length, 0, JSON.stringify(networkAttempts));
    console.log(
      "[sec8-f10-di3] identityCells",
      caseLog.length,
      "extraCrossCases",
      1,
      "caseLog",
      JSON.stringify(caseLog, null, 2),
    );
    console.log("[sec8-f10-di3] crossWsBEvidence", JSON.stringify(crossWsBEvidence, null, 2));
  });
});
