/**
 * wp-sec8-f10-gap17｜close_f5_map 17 缺案例授權補測（離線）。
 * 僅經產品 handle*＋既有 deps；無 DI 者記錄受阻＋最小接點，不另造 handler、不改產品碼。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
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
  process.env.APP_SECRET = "sec8-f10-gap17-app-secret-not-prod-32bxx";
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
  identity: "cross" | "unauth" | "owner" | "n/a";
  fixedInput: string;
  expectedStatus: number | "blocked" | "shared-n/a";
  actualStatus: number | "blocked" | "shared-n/a";
  bPrivateReads: number;
  bPrivateWrites: number;
  upstream: number;
  note?: string;
  blockedAt?: string;
  minDi?: string;
};

const caseLog: CaseRow[] = [];
const SECRET_B = "B_PRIVATE_GAP17_DO_NOT_LEAK";
const SECRET_A = "A_OWN_GAP17_OK";

const USER_A: User = {
  id: "user_a_gap17",
  email: "a@gap17.test",
  name: "A",
  apiKey: "sk_live_GAP17_A",
  apiKeyHint: "…G17A",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};
const USER_B: User = {
  id: "user_b_gap17",
  email: "b@gap17.test",
  name: "B",
  apiKey: "sk_live_GAP17_B",
  apiKeyHint: "…G17B",
  role: "buyer",
  createdAt: 1,
  isAdmin: false,
  isSupplier: false,
  isBuyer: true,
};

/** close_f5_map §1.3 固定 17 */
const GAP17 = [
  { n: 1, method: "GET", route: "/api/conversations" },
  { n: 2, method: "DELETE", route: "/api/conversations" },
  { n: 3, method: "GET", route: "/api/strategy/sessions" },
  { n: 4, method: "POST", route: "/api/strategy/sessions" },
  { n: 5, method: "GET", route: "/api/strategy/runs" },
  { n: 6, method: "GET", route: "/api/strategy/workspaces" },
  { n: 7, method: "POST", route: "/api/strategy/workspaces" },
  { n: 8, method: "GET", route: "/api/strategy/dispatch" },
  { n: 9, method: "POST", route: "/api/user-memories" },
  { n: 10, method: "GET", route: "/api/account/api-keys" },
  { n: 11, method: "POST", route: "/api/account/api-keys" },
  { n: 12, method: "POST", route: "/api/account/api-key" },
  { n: 13, method: "POST", route: "/api/v1/chat/completions" },
  { n: 14, method: "GET", route: "/api/strategy/runner/status" },
  { n: 15, method: "POST", route: "/api/strategy/runner/heartbeat" },
  { n: 16, method: "POST", route: "/api/strategy/runner/setup" },
  { n: 17, method: "GET", route: "/api/strategy/templates" },
] as const;

/** 已由 wp-sec8-f10-di4 補 DI＋12 格（本檔不重測、不標通過於 gap17 實測計數） */
const DI4_COVERED = new Set([1, 2, 3, 4]);
/** 已由 wp-sec8-f10-di3 補 DI＋9 格＋A→ws_b 跨帳證據（本檔不重測、不混加計數） */
const DI3_COVERED = new Set([6, 7, 8]);
/** 已由 wp-sec8-f10-runner3 補 DI＋9 格（本檔不重測、不混加計數） */
const RUNNER3_COVERED = new Set([14, 15, 16]);
/** 已由 wp-sec8-f10-keys3 補 DI＋9 格（本檔不重測、不混加計數；非 F7 生命週期聲明） */
const KEYS3_COVERED = new Set([10, 11, 12]);
/** 已由 wp-sec8-f10-last2 補 DI＋6 格（本檔不重測；gap17 受阻清除 ≠ F10 全矩陣通過） */
const LAST2_COVERED = new Set([13, 17]);

/** 無 DI／無法離線經產品 handler 隔離者（last2 通過後剩餘 0） */
const BLOCKED: {
  n: number;
  file: string;
  evidence: string;
  minDi: string;
  applicability?: string;
}[] = [];

describe("sec8-f10 gap17", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/strategy/runs/route");
    await import("@/app/api/user-memories/route");
  });
  after(() => {
    restoreNetworkGuards();
    restoreEnv();
  });

  function record(row: CaseRow) {
    caseLog.push(row);
  }

  function authAs(user: User | null) {
    return {
      requireUser: async () => {
        if (!user) throw Object.assign(new Error("請先登入"), { status: 401 });
        return user;
      },
      authenticatePlatform: async () => (user ? { user, keyHint: user.apiKeyHint } : null),
    };
  }

  it("inventory: 17 fixed methods present; blocked lack DI with file evidence", () => {
    assert.equal(GAP17.length, 17);
    const runnable = new Set([5, 9]);
    for (const g of GAP17) {
      if (runnable.has(g.n)) continue;
      if (DI4_COVERED.has(g.n)) {
        for (const idn of ["cross", "unauth", "owner"] as const) {
          record({
            caseId: `G${g.n}-${idn}-see-di4`,
            route: g.route,
            method: g.method,
            identity: idn,
            fixedInput: "(see lib/sec8-f10-di4.test.ts)",
            expectedStatus: "shared-n/a",
            actualStatus: "shared-n/a",
            bPrivateReads: 0,
            bPrivateWrites: 0,
            upstream: 0,
            note: "DI+12 cells covered by wp-sec8-f10-di4; not re-counted here",
          });
        }
        continue;
      }
      if (DI3_COVERED.has(g.n)) {
        for (const idn of ["cross", "unauth", "owner"] as const) {
          record({
            caseId: `G${g.n}-${idn}-see-di3`,
            route: g.route,
            method: g.method,
            identity: idn,
            fixedInput: "(see lib/sec8-f10-di3.test.ts)",
            expectedStatus: "shared-n/a",
            actualStatus: "shared-n/a",
            bPrivateReads: 0,
            bPrivateWrites: 0,
            upstream: 0,
            note: "DI+9 cells + A→ws_b evidence in wp-sec8-f10-di3; not re-counted here",
          });
        }
        continue;
      }
      if (RUNNER3_COVERED.has(g.n)) {
        for (const idn of ["cross", "unauth", "owner"] as const) {
          record({
            caseId: `G${g.n}-${idn}-see-runner3`,
            route: g.route,
            method: g.method,
            identity: idn,
            fixedInput: "(see lib/sec8-f10-runner3.test.ts)",
            expectedStatus: "shared-n/a",
            actualStatus: "shared-n/a",
            bPrivateReads: 0,
            bPrivateWrites: 0,
            upstream: 0,
            note: "DI+9 cells covered by wp-sec8-f10-runner3; not re-counted here",
          });
        }
        continue;
      }
      if (KEYS3_COVERED.has(g.n)) {
        for (const idn of ["cross", "unauth", "owner"] as const) {
          record({
            caseId: `G${g.n}-${idn}-see-keys3`,
            route: g.route,
            method: g.method,
            identity: idn,
            fixedInput: "(see lib/sec8-f10-keys3.test.ts)",
            expectedStatus: "shared-n/a",
            actualStatus: "shared-n/a",
            bPrivateReads: 0,
            bPrivateWrites: 0,
            upstream: 0,
            note: "DI+9 cells covered by wp-sec8-f10-keys3; authz only — not F7 lifecycle pass",
          });
        }
        continue;
      }
      if (LAST2_COVERED.has(g.n)) {
        for (const idn of ["cross", "unauth", "owner"] as const) {
          record({
            caseId: `G${g.n}-${idn}-see-last2`,
            route: g.route,
            method: g.method,
            identity: idn,
            fixedInput: "(see lib/sec8-f10-last2.test.ts)",
            expectedStatus: "shared-n/a",
            actualStatus: "shared-n/a",
            bPrivateReads: 0,
            bPrivateWrites: 0,
            upstream: 0,
            note: "DI+6 cells covered by wp-sec8-f10-last2; gap17 clear ≠ F10 full-matrix pass",
          });
        }
        continue;
      }
      const b = BLOCKED.find((x) => x.n === g.n);
      assert.ok(b, `missing blocked entry for #${g.n}`);
      const abs = path.join(process.cwd(), b.file);
      assert.ok(fs.existsSync(abs), b.file);
      const src = fs.readFileSync(abs, "utf8");
      assert.equal(/export type \w+Deps\s*=/.test(src), false, `${b.file} unexpectedly has Deps`);
      for (const idn of ["cross", "unauth", "owner"] as const) {
        record({
          caseId: `G${g.n}-${idn}-blocked`,
          route: g.route,
          method: g.method,
          identity: idn,
          fixedInput: "(no offline call — missing DI)",
          expectedStatus: "blocked",
          actualStatus: "blocked",
          bPrivateReads: 0,
          bPrivateWrites: 0,
          upstream: 0,
          note: b.applicability,
          blockedAt: `${b.file}: ${b.evidence}`,
          minDi: b.minDi,
        });
      }
    }
    assert.equal(
      caseLog.filter((c) => c.actualStatus === "blocked").length,
      0,
      "0 blocked × 3 identities (after last2)",
    );
    assert.equal(
      caseLog.filter((c) => c.actualStatus === "shared-n/a").length,
      (4 + 3 + 3 + 3 + 2) * 3,
      "di4(4)+di3(3)+runner3(3)+keys3(3)+last2(2) covered × 3",
    );
  });

  it("G5 GET /api/strategy/runs — three identities via handleStrategyRunsGet", async () => {
    const { handleStrategyRunsGet } = await import("@/app/api/strategy/runs/route");
    const runs = new Map([
      ["run_a", { id: "run_a", userId: USER_A.id, secret: SECRET_A }],
      ["run_b", { id: "run_b", userId: USER_B.id, secret: SECRET_B }],
    ]);
    const snapB = () => JSON.stringify([...runs.entries()].filter(([, r]) => r.userId === USER_B.id));
    const before = snapB();
    let listCalls = 0;
    let bReads = 0;
    let upstream = 0;

    // cross：登入 A，fixture 含 A+B；列表不得含 B
    {
      const a = authAs(USER_A);
      const res = await handleStrategyRunsGet(new Request("http://127.0.0.1/api/strategy/runs?limit=20"), {
        cloudDbProxy: async () => null,
        authenticate: a.authenticatePlatform,
        listStrategyRuns: async (uid) => {
          listCalls += 1;
          const rows = [...runs.values()].filter((r) => r.userId === uid);
          if (rows.some((r) => r.secret === SECRET_B)) bReads += 1;
          return rows.map((r) => ({ id: r.id, secret: r.secret }) as never);
        },
      });
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(text.includes(SECRET_A), true);
      assert.equal(bReads, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "G5-cross",
        route: "/api/strategy/runs",
        method: "GET",
        identity: "cross",
        fixedInput: "limit=20; fixtures run_a+run_b",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "list isolation",
      });
    }
    // unauth
    {
      const a = authAs(null);
      const res = await handleStrategyRunsGet(new Request("http://127.0.0.1/api/strategy/runs"), {
        cloudDbProxy: async () => null,
        authenticate: a.authenticatePlatform,
        listStrategyRuns: async () => {
          listCalls += 1;
          return [];
        },
      });
      assert.equal(res.status, 401);
      assert.equal(listCalls, 1, "list must not run after unauth — only prior cross call");
      record({
        caseId: "G5-unauth",
        route: "/api/strategy/runs",
        method: "GET",
        identity: "unauth",
        fixedInput: "(no auth)",
        expectedStatus: 401,
        actualStatus: 401,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
      });
    }
    // owner
    {
      listCalls = 0;
      const a = authAs(USER_A);
      const res = await handleStrategyRunsGet(new Request("http://127.0.0.1/api/strategy/runs"), {
        cloudDbProxy: async () => null,
        authenticate: a.authenticatePlatform,
        listStrategyRuns: async (uid) => {
          listCalls += 1;
          return [...runs.values()]
            .filter((r) => r.userId === uid)
            .map((r) => ({ id: r.id, secret: r.secret }) as never);
        },
      });
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.equal(listCalls, 1);
      assert.ok(text.includes("run_a") || text.includes(SECRET_A));
      assert.equal(text.includes(SECRET_B), false);
      assert.equal(upstream, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "G5-owner",
        route: "/api/strategy/runs",
        method: "GET",
        identity: "owner",
        fixedInput: "limit default; expect run_a only",
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "side-effect: listed A runs",
      });
    }
  });

  it("G9 POST /api/user-memories — three identities via handleUserMemoriesPost", async () => {
    const { handleUserMemoriesPost } = await import("@/app/api/user-memories/route");
    const store = new Map<string, { userId: string; text: string; category: string }>([
      ["mem_b", { userId: USER_B.id, text: SECRET_B, category: "fact" }],
    ]);
    const snapB = () =>
      JSON.stringify(
        [...store.entries()]
          .filter(([, m]) => m.userId === USER_B.id)
          .map(([id, m]) => ({ id, text: m.text })),
      );
    let bWrites = 0;
    let upstream = 0;

    // cross：登入 A，body 偽造 userId=B；仍只能寫入 A
    {
      const before = snapB();
      let writes = 0;
      const a = authAs(USER_A);
      const res = await handleUserMemoriesPost(
        new Request("http://127.0.0.1/api/user-memories", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: "note-from-A",
            category: "fact",
            userId: USER_B.id,
          }),
        }),
        {
          requireUser: a.requireUser,
          upsertUserMemory: async (userId, text, category) => {
            writes += 1;
            if (userId === USER_B.id) bWrites += 1;
            const id = `mem_${writes}_${userId}`;
            store.set(id, { userId, text, category });
            return {
              id,
              userId,
              category: category as "fact",
              text,
              createdAt: Date.now(),
            };
          },
        },
      );
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.equal(writes, 1);
      assert.equal(bWrites, 0);
      assert.equal(snapB(), before);
      assert.ok(text.includes("note-from-A") || text.includes("ok"));
      assert.equal(
        [...store.values()].filter((m) => m.userId === USER_A.id && m.text === "note-from-A").length,
        1,
      );
      record({
        caseId: "G9-cross",
        route: "/api/user-memories",
        method: "POST",
        identity: "cross",
        fixedInput: '{text:"note-from-A",userId:B} forged',
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "forged B userId ignored; write under A",
      });
    }
    // unauth
    {
      const before = snapB();
      let writes = 0;
      const a = authAs(null);
      const res = await handleUserMemoriesPost(
        new Request("http://127.0.0.1/api/user-memories", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hack", userId: USER_B.id }),
        }),
        {
          requireUser: a.requireUser,
          upsertUserMemory: async () => {
            writes += 1;
            bWrites += 1;
            return null;
          },
        },
      );
      assert.equal(res.status, 401);
      assert.equal(writes, 0);
      assert.equal(snapB(), before);
      record({
        caseId: "G9-unauth",
        route: "/api/user-memories",
        method: "POST",
        identity: "unauth",
        fixedInput: '{text:"hack",userId:B}',
        expectedStatus: 401,
        actualStatus: 401,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
      });
    }
    // owner
    {
      const before = snapB();
      let writes = 0;
      const a = authAs(USER_A);
      const res = await handleUserMemoriesPost(
        new Request("http://127.0.0.1/api/user-memories", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: SECRET_A, category: "fact" }),
        }),
        {
          requireUser: a.requireUser,
          upsertUserMemory: async (userId, text, category) => {
            writes += 1;
            if (userId !== USER_A.id) throw new Error("unexpected userId");
            const id = "mem_a_owner";
            store.set(id, { userId, text, category });
            return { id, userId, category: category as "fact", text, createdAt: 1 };
          },
        },
      );
      const body = (await res.json()) as { ok?: boolean; memory?: { text?: string; userId?: string } };
      assert.equal(res.status, 200);
      assert.equal(writes, 1);
      assert.equal(body.memory?.text, SECRET_A);
      assert.equal(body.memory?.userId, USER_A.id);
      assert.equal(store.get("mem_a_owner")?.text, SECRET_A);
      assert.equal(snapB(), before);
      assert.equal(upstream, 0);
      record({
        caseId: "G9-owner",
        route: "/api/user-memories",
        method: "POST",
        identity: "owner",
        fixedInput: `{text:SECRET_A,category:fact}`,
        expectedStatus: 200,
        actualStatus: 200,
        bPrivateReads: 0,
        bPrivateWrites: 0,
        upstream: 0,
        note: "persisted mem_a_owner",
      });
    }
  });

  it("coverage ledger: 17 methods × identity or blocked; no network", () => {
    for (const g of GAP17) {
      for (const idn of ["cross", "unauth", "owner"] as const) {
        assert.ok(
          caseLog.some((c) => c.route === g.route && c.method === g.method && c.identity === idn),
          `missing ${g.method} ${g.route} × ${idn}`,
        );
      }
    }
    // 實測案例 B 私有讀寫／上游皆 0
    for (const c of caseLog.filter((x) => typeof x.actualStatus === "number")) {
      assert.equal(c.bPrivateReads, 0, JSON.stringify(c));
      assert.equal(c.bPrivateWrites, 0, JSON.stringify(c));
      assert.equal(c.upstream, 0, JSON.stringify(c));
    }
    assert.equal(networkAttempts.length, 0, JSON.stringify(networkAttempts));
    const measured = caseLog.filter((c) => typeof c.actualStatus === "number").length;
    const blocked = caseLog.filter((c) => c.actualStatus === "blocked").length;
    const seeDiCovered = caseLog.filter((c) => c.actualStatus === "shared-n/a").length;
    console.log(
      "[sec8-f10-gap17] cases",
      JSON.stringify(
        {
          measured,
          blocked,
          seeDiCovered,
          rows: caseLog.length,
          gap17: GAP17.length,
          runnable: [5, 9],
          di4Covered: [1, 2, 3, 4],
          di3Covered: [6, 7, 8],
          runner3Covered: [14, 15, 16],
          keys3Covered: [10, 11, 12],
          last2Covered: [13, 17],
          blockedNs: BLOCKED.map((b) => b.n),
        },
        null,
        2,
      ),
    );
    console.log("[sec8-f10-gap17] caseLog", JSON.stringify(caseLog, null, 2));
  });
});
