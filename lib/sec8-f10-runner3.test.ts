/**
 * wp-sec8-f10-runner3｜runner status／heartbeat／setup 三法最小 DI＋9 身份格（離線）。
 * - 經產品 handle*（與 route 委派同一函式）；正式預設依賴不變。
 * - 三法皆以 auth.user.id 為作用域、不接受資源識別碼 → cross 以 body／query 注入 B 的 userId 測所有權。
 * - 所有 runner 儲存／執行接點 stub；禁止真實 runner／下單／網路。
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
import type { LocalRunnerState, RunnerSetupStatus } from "@/lib/local-runner";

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
  process.env.APP_SECRET = "sec8-f10-runner3-app-secret-not-prod-32b!";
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
  returnedIds: string[];
  ownershipScopedQueries: number;
  bPrivateReads: number;
  bPrivateWrites: number;
  execSideEffects: number;
  upstream: number;
  note?: string;
};

const caseLog: CaseRow[] = [];
const SECRET_B = "B_PRIVATE_RUNNER3_DO_NOT_LEAK";
const SECRET_A = "A_OWN_RUNNER3_OK";

const USER_A: User = {
  id: "user_a_runner3",
  email: "a@runner3.test",
  name: "A",
  apiKey: "sk_live_RUNNER3_A",
  apiKeyHint: "…R3A",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};
const USER_B: User = {
  id: "user_b_runner3",
  email: "b@runner3.test",
  name: "B",
  apiKey: "sk_live_RUNNER3_B",
  apiKeyHint: "…R3B",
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

type RunnerRow = {
  userId: string;
  hostname: string;
  secret: string;
  online: boolean;
  lastSeenAt: number;
  pendingSetup: { id: string; executor: string } | null;
  setupStatus: RunnerSetupStatus | null;
};

describe("sec8-f10 runner3", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/strategy/runner/status/route");
    await import("@/app/api/strategy/runner/heartbeat/route");
    await import("@/app/api/strategy/runner/setup/route");
  });
  after(() => {
    restoreNetworkGuards();
    restoreEnv();
  });

  function record(row: CaseRow) {
    caseLog.push(row);
  }

  it("route thin wrappers exist alongside injectable handlers", async () => {
    const status = await import("@/app/api/strategy/runner/status/route");
    const hb = await import("@/app/api/strategy/runner/heartbeat/route");
    const setup = await import("@/app/api/strategy/runner/setup/route");
    assert.equal(typeof status.handleRunnerStatusGet, "function");
    assert.equal(typeof status.GET, "function");
    assert.equal(typeof hb.handleRunnerHeartbeatPost, "function");
    assert.equal(typeof hb.POST, "function");
    assert.equal(typeof setup.handleRunnerSetupPost, "function");
    assert.equal(typeof setup.POST, "function");
  });

  it("9 identity cells: runner status / heartbeat / setup", async () => {
    const { handleRunnerStatusGet } = await import(
      "@/app/api/strategy/runner/status/route"
    );
    const { handleRunnerHeartbeatPost } = await import(
      "@/app/api/strategy/runner/heartbeat/route"
    );
    const { handleRunnerSetupPost } = await import(
      "@/app/api/strategy/runner/setup/route"
    );

    let runners: Map<string, RunnerRow>;
    let bReads: number;
    let bWrites: number;
    let execSideEffects: number;
    let upstream: number;
    let ownershipScopedQueries: number;
    let getStateCalls: string[];
    let heartbeatCalls: { userId: string; hostname?: unknown; offline?: boolean }[];
    let offlineCalls: string[];
    let setupCalls: { userId: string; executor: string; action: string }[];

    function reset() {
      runners = new Map([
        [
          USER_A.id,
          {
            userId: USER_A.id,
            hostname: `host-${SECRET_A}`,
            secret: SECRET_A,
            online: true,
            lastSeenAt: 1000,
            pendingSetup: null,
            setupStatus: null,
          },
        ],
        [
          USER_B.id,
          {
            userId: USER_B.id,
            hostname: `host-${SECRET_B}`,
            secret: SECRET_B,
            online: true,
            lastSeenAt: 2000,
            pendingSetup: { id: "setup_b_priv", executor: "cursor" },
            setupStatus: {
              id: "setup_b_priv",
              executor: "cursor",
              action: "install",
              state: "queued",
              message: SECRET_B,
              updatedAt: 2000,
            },
          },
        ],
      ]);
      bReads = 0;
      bWrites = 0;
      execSideEffects = 0;
      upstream = 0;
      ownershipScopedQueries = 0;
      getStateCalls = [];
      heartbeatCalls = [];
      offlineCalls = [];
      setupCalls = [];
    }

    function snapB() {
      return JSON.stringify(runners.get(USER_B.id));
    }

    function stateFor(userId: string): LocalRunnerState {
      ownershipScopedQueries += 1;
      getStateCalls.push(userId);
      const row = runners.get(userId);
      if (!row) {
        return {
          online: false,
          lastSeenAt: null,
          hostname: "",
          rootDirs: [],
          folders: [],
          executors: [],
          setupStatus: null,
        };
      }
      if (row.userId === USER_B.id || row.secret === SECRET_B) bReads += 1;
      return {
        online: row.online,
        lastSeenAt: row.lastSeenAt,
        hostname: row.hostname,
        rootDirs: [`/roots/${row.secret}`],
        folders: [{ name: "proj", path: `/p/${row.secret}` }],
        executors: [
          {
            id: "cursor",
            label: "Cursor",
            mode: "mailbox",
            available: true,
            authenticated: true,
          },
        ],
        setupStatus: row.setupStatus,
      };
    }

    function statusDeps() {
      return {
        cloudDbProxy: noProxy,
        authenticate: authReader,
        getLocalRunnerState: async (userId: string) => stateFor(userId),
      };
    }

    function hbDeps() {
      return {
        cloudDbProxy: noProxy,
        authenticate: authActor,
        markLocalRunnerOffline: async (userId: string) => {
          ownershipScopedQueries += 1;
          offlineCalls.push(userId);
          if (userId === USER_B.id) bWrites += 1;
          // stub 寫入計數見 offlineCalls；真實 runner／下單仍為 0
          const row = runners.get(userId);
          if (row) {
            row.online = false;
            row.lastSeenAt = 0;
          }
        },
        recordLocalRunnerHeartbeat: async (input: {
          userId: string;
          hostname?: unknown;
          rootDirs?: unknown;
          folders?: unknown;
          executors?: unknown;
          setupStatus?: unknown;
          clearSetupId?: unknown;
        }) => {
          ownershipScopedQueries += 1;
          heartbeatCalls.push({
            userId: input.userId,
            hostname: input.hostname,
          });
          if (input.userId === USER_B.id) bWrites += 1;
          const row = runners.get(input.userId) ?? {
            userId: input.userId,
            hostname: "",
            secret: input.userId === USER_A.id ? SECRET_A : "x",
            online: true,
            lastSeenAt: 0,
            pendingSetup: null,
            setupStatus: null,
          };
          // 依實際 userId 寫入；不硬編碼只回 A
          row.hostname = String(input.hostname ?? row.hostname);
          row.lastSeenAt = Date.now();
          row.online = true;
          runners.set(input.userId, row);
          return { lastSeenAt: row.lastSeenAt, pendingSetup: row.pendingSetup };
        },
      };
    }

    function setupDeps() {
      return {
        cloudDbProxy: noProxy,
        authenticate: authActor,
        requestLocalRunnerSetup: async (input: {
          userId: string;
          executor: string;
          action?: string;
        }) => {
          ownershipScopedQueries += 1;
          const action = input.action === "login" ? "login" : "install";
          setupCalls.push({
            userId: input.userId,
            executor: input.executor,
            action,
          });
          if (input.userId === USER_B.id) bWrites += 1;
          const row = runners.get(input.userId);
          if (!row || !row.online) {
            return { ok: false as const, error: "本機代理尚未連線" };
          }
          const id = `setup_${input.userId}_${setupCalls.length}`;
          const setupStatus: RunnerSetupStatus = {
            id,
            executor: input.executor as RunnerSetupStatus["executor"],
            action,
            state: "queued",
            message: `queued-for-${input.userId}`,
            updatedAt: Date.now(),
          };
          row.pendingSetup = { id, executor: input.executor };
          row.setupStatus = setupStatus;
          runners.set(input.userId, row);
          return { ok: true as const, setupStatus };
        },
      };
    }

    // —— R1 GET /api/strategy/runner/status ——
    // 適用：不接受資源 id；cross 以 query userId=B 測所有權注入＋列表／狀態隔離
    {
      reset();
      const before = snapB();
      const res = await handleRunnerStatusGet(
        new Request(
          `http://127.0.0.1/api/strategy/runner/status?userId=${USER_B.id}`,
          { headers: { cookie: cookieFor(USER_A) } },
        ),
        statusDeps(),
      );
      const text = await res.text();
      const body = JSON.parse(text) as LocalRunnerState;
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(body.hostname.includes(SECRET_B), false);
      assert.ok(body.hostname.includes(SECRET_A));
      assert.deepEqual(getStateCalls, [USER_A.id]);
      assert.equal(bReads, 0);
      assert.equal(bWrites, 0);
      assert.equal(execSideEffects, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "R1-cross",
        route: "/api/strategy/runner/status",
        method: "GET",
        identity: "cross",
        fixedInput: `Cookie A; query userId=${USER_B.id}（B 關聯 id 注入；方法無資源路徑參數）`,
        expectedStatus: 200,
        actualStatus: 200,
        returnedIds: [body.hostname],
        ownershipScopedQueries,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        execSideEffects: 0,
        upstream: 0,
        note: "getLocalRunnerState(auth.user.id=A)；忽略 query userId=B；無 B 私有",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleRunnerStatusGet(
        new Request("http://127.0.0.1/api/strategy/runner/status"),
        statusDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(getStateCalls.length, 0);
      assert.equal(bReads, 0);
      assert.equal(execSideEffects, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "R1-unauth",
        route: "/api/strategy/runner/status",
        method: "GET",
        identity: "unauth",
        fixedInput: "no cookie",
        expectedStatus: 401,
        actualStatus: 401,
        returnedIds: [],
        ownershipScopedQueries: 0,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        execSideEffects: 0,
        upstream: 0,
        note: "401 before storage",
      });
    }
    {
      reset();
      const res = await handleRunnerStatusGet(
        new Request("http://127.0.0.1/api/strategy/runner/status", {
          headers: { cookie: cookieFor(USER_A) },
        }),
        statusDeps(),
      );
      const body = (await res.json()) as LocalRunnerState;
      assert.equal(res.status, 200);
      assert.equal(body.hostname, `host-${SECRET_A}`);
      assert.equal(body.online, true);
      assert.deepEqual(getStateCalls, [USER_A.id]);
      assert.equal(ownershipScopedQueries, 1);
      assert.equal(JSON.stringify(body).includes(SECRET_B), false);
      record({
        caseId: "R1-owner",
        route: "/api/strategy/runner/status",
        method: "GET",
        identity: "owner",
        fixedInput: "Cookie A；讀取本人 runner 狀態",
        expectedStatus: 200,
        actualStatus: 200,
        returnedIds: [body.hostname],
        ownershipScopedQueries: 1,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        execSideEffects: 0,
        upstream: 0,
        note: "hostname=host-SECRET_A；stub getState×1 userId=A",
      });
    }

    // —— R2 POST /api/strategy/runner/heartbeat ——
    {
      reset();
      const before = snapB();
      const res = await handleRunnerHeartbeatPost(
        new Request("http://127.0.0.1/api/strategy/runner/heartbeat", {
          method: "POST",
          headers: {
            cookie: cookieFor(USER_A),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            userId: USER_B.id,
            ownerId: USER_B.id,
            hostname: "forge-as-B-host",
          }),
        }),
        hbDeps(),
      );
      const json = (await res.json()) as {
        ok?: boolean;
        lastSeenAt?: number;
        pendingSetup?: unknown;
      };
      assert.equal(res.status, 200);
      assert.equal(json.ok, true);
      assert.equal(heartbeatCalls.length, 1);
      assert.equal(heartbeatCalls[0]?.userId, USER_A.id);
      assert.equal(heartbeatCalls[0]?.hostname, "forge-as-B-host");
      assert.equal(runners.get(USER_A.id)?.hostname, "forge-as-B-host");
      assert.equal(bWrites, 0);
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "R2-cross",
        route: "/api/strategy/runner/heartbeat",
        method: "POST",
        identity: "cross",
        fixedInput: "Cookie A；body userId:B＋ownerId:B＋hostname（B 關聯注入）",
        expectedStatus: 200,
        actualStatus: 200,
        returnedIds: [String(json.lastSeenAt ?? "")],
        ownershipScopedQueries,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        execSideEffects: 0,
        upstream: 0,
        note: "recordHb.userId=A（stub×1）；B 快照不變；真實 runner／下單=0",
      });
      assert.equal(execSideEffects, 0);
      assert.equal(heartbeatCalls.length, 1);
    }
    {
      reset();
      const before = snapB();
      const res = await handleRunnerHeartbeatPost(
        new Request("http://127.0.0.1/api/strategy/runner/heartbeat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ userId: USER_B.id, hostname: "unauth" }),
        }),
        hbDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(heartbeatCalls.length, 0);
      assert.equal(offlineCalls.length, 0);
      assert.equal(bWrites, 0);
      assert.equal(execSideEffects, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "R2-unauth",
        route: "/api/strategy/runner/heartbeat",
        method: "POST",
        identity: "unauth",
        fixedInput: "no cookie；body userId:B",
        expectedStatus: 401,
        actualStatus: 401,
        returnedIds: [],
        ownershipScopedQueries: 0,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        execSideEffects: 0,
        upstream: 0,
        note: "401；無 heartbeat／offline",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleRunnerHeartbeatPost(
        new Request("http://127.0.0.1/api/strategy/runner/heartbeat", {
          method: "POST",
          headers: {
            cookie: cookieFor(USER_A),
            "content-type": "application/json",
          },
          body: JSON.stringify({ hostname: "owner-A-host", rootDirs: ["/a"] }),
        }),
        hbDeps(),
      );
      const json = (await res.json()) as { ok?: boolean; lastSeenAt?: number };
      assert.equal(res.status, 200);
      assert.equal(json.ok, true);
      assert.ok(typeof json.lastSeenAt === "number" && json.lastSeenAt > 0);
      assert.deepEqual(heartbeatCalls, [
        { userId: USER_A.id, hostname: "owner-A-host" },
      ]);
      assert.equal(runners.get(USER_A.id)?.hostname, "owner-A-host");
      assert.equal(execSideEffects, 0);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "R2-owner",
        route: "/api/strategy/runner/heartbeat",
        method: "POST",
        identity: "owner",
        fixedInput: "Cookie A；hostname=owner-A-host",
        expectedStatus: 200,
        actualStatus: 200,
        returnedIds: [String(json.lastSeenAt)],
        ownershipScopedQueries: 1,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        execSideEffects: 0,
        upstream: 0,
        note: "stub recordHb×1 userId=A；lastSeenAt 回傳；B 不變；真實執行=0",
      });
    }

    // —— R3 POST /api/strategy/runner/setup ——
    {
      reset();
      const before = snapB();
      const res = await handleRunnerSetupPost(
        new Request("http://127.0.0.1/api/strategy/runner/setup", {
          method: "POST",
          headers: {
            cookie: cookieFor(USER_A),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            userId: USER_B.id,
            executor: "cursor",
            action: "install",
          }),
        }),
        setupDeps(),
      );
      const json = (await res.json()) as {
        ok?: boolean;
        setupStatus?: RunnerSetupStatus;
      };
      assert.equal(res.status, 200);
      assert.equal(json.ok, true);
      assert.equal(setupCalls.length, 1);
      assert.equal(setupCalls[0]?.userId, USER_A.id);
      assert.equal(setupCalls[0]?.executor, "cursor");
      assert.ok(json.setupStatus?.id?.includes(USER_A.id));
      assert.equal(json.setupStatus?.id?.includes(USER_B.id), false);
      assert.equal(bWrites, 0);
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      assert.equal(runners.get(USER_A.id)?.pendingSetup?.executor, "cursor");
      record({
        caseId: "R3-cross",
        route: "/api/strategy/runner/setup",
        method: "POST",
        identity: "cross",
        fixedInput: "Cookie A；body userId:B＋executor=cursor＋action=install",
        expectedStatus: 200,
        actualStatus: 200,
        returnedIds: [json.setupStatus?.id ?? ""],
        ownershipScopedQueries,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        execSideEffects: 0,
        upstream: 0,
        note: "requestSetup.userId=A（stub×1）；B pendingSetup 不變；真實 runner=0",
      });
      assert.equal(setupCalls.length, 1);
    }
    {
      reset();
      const before = snapB();
      const res = await handleRunnerSetupPost(
        new Request("http://127.0.0.1/api/strategy/runner/setup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            userId: USER_B.id,
            executor: "cursor",
            action: "install",
          }),
        }),
        setupDeps(),
      );
      assert.equal(res.status, 401);
      assert.equal(setupCalls.length, 0);
      assert.equal(bWrites, 0);
      assert.equal(execSideEffects, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "R3-unauth",
        route: "/api/strategy/runner/setup",
        method: "POST",
        identity: "unauth",
        fixedInput: "no cookie；body userId:B＋executor=cursor",
        expectedStatus: 401,
        actualStatus: 401,
        returnedIds: [],
        ownershipScopedQueries: 0,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        execSideEffects: 0,
        upstream: 0,
        note: "401；無 setup 呼叫",
      });
    }
    {
      reset();
      const before = snapB();
      const res = await handleRunnerSetupPost(
        new Request("http://127.0.0.1/api/strategy/runner/setup", {
          method: "POST",
          headers: {
            cookie: cookieFor(USER_A),
            "content-type": "application/json",
          },
          body: JSON.stringify({ executor: "cursor", action: "install" }),
        }),
        setupDeps(),
      );
      const json = (await res.json()) as {
        ok?: boolean;
        setupStatus?: RunnerSetupStatus;
      };
      assert.equal(res.status, 200);
      assert.equal(json.ok, true);
      assert.equal(setupCalls.length, 1);
      assert.deepEqual(setupCalls[0], {
        userId: USER_A.id,
        executor: "cursor",
        action: "install",
      });
      assert.equal(json.setupStatus?.state, "queued");
      assert.equal(json.setupStatus?.executor, "cursor");
      assert.ok(json.setupStatus?.id);
      assert.equal(runners.get(USER_A.id)?.setupStatus?.id, json.setupStatus?.id);
      assert.equal(execSideEffects, 0);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "R3-owner",
        route: "/api/strategy/runner/setup",
        method: "POST",
        identity: "owner",
        fixedInput: "Cookie A；executor=cursor；action=install",
        expectedStatus: 200,
        actualStatus: 200,
        returnedIds: [json.setupStatus?.id ?? ""],
        ownershipScopedQueries: 1,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        execSideEffects: 0,
        upstream: 0,
        note: "stub requestSetup×1 userId=A；queued setupStatus；B 不變；真實執行=0",
      });
    }

    assert.equal(caseLog.length, 9, "expected 9 identity cells");
    for (const c of caseLog) {
      assert.equal(c.bPrivateReads, 0, JSON.stringify(c));
      assert.equal(c.bPrivateWrites, 0, JSON.stringify(c));
      assert.equal(c.execSideEffects, 0, JSON.stringify(c));
      assert.equal(c.upstream, 0, JSON.stringify(c));
    }
    assert.equal(networkAttempts.length, 0, JSON.stringify(networkAttempts));
    console.log(
      "[sec8-f10-runner3] methods 3 identityCells",
      caseLog.length,
      "caseLog",
      JSON.stringify(caseLog, null, 2),
    );
  });
});
