/**
 * wp-sec8-f10-user9｜9 法 × 三身分（離線）。
 * - 經產品 handle*（與 route 委派同一函式）；ADMIN／商業額度政策不變。
 * - mock 資料層依實際查詢參數篩選並記錄；禁止硬編碼安全結果。
 * - verifyKey／OAuth／金流皆 stub；網路／正式 DB 守衛攔截。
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
import type { OAuthCredentials } from "@/lib/oauth";
import type { SourceStatus } from "@/lib/sources";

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
    "TEST_TOPUP_KEY",
    "TEST_AUTO_TOPUP",
    "TEST_TOPUP_POINTS",
  ] as const;
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  const prevSecret = process.env.APP_SECRET;
  process.env.E2E_ISOLATION = "1";
  process.env.APP_SECRET = "sec8-f10-user9-app-secret-not-prod-32b!!";
  process.env.TEST_TOPUP_KEY = "SYNTH_TOPUP_KEY_USER9";
  process.env.TEST_TOPUP_POINTS = "100";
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

const SECRET_A = "SECRET_A_USER9_PRIVATE";
const SECRET_B = "SECRET_B_USER9_PRIVATE_DO_NOT_LEAK";
const HINT_A = "…U9A";
const HINT_B = "…U9B_PRIV";
const SYNTH_TOPUP = "SYNTH_TOPUP_KEY_USER9";
const SYNTH_REDEEM = "VIP199-USER9A";

type Identity = "cross" | "unauth" | "owner";

type CaseRow = {
  caseId: string;
  route: string;
  method: string;
  identity: Identity;
  fixedInput: string;
  expectedStatus: number;
  actualStatus: number;
  queryParamsSummary: string[];
  bPrivateInBody: boolean;
  bPrivateReads: number;
  bPrivateWrites: number;
  upstreamStubCalls: number;
  realUpstream: number;
  note?: string;
};

const caseLog: CaseRow[] = [];

const USER_A: User = {
  id: "user_a_u9",
  email: "a@user9.test",
  name: "A",
  apiKey: "sk_live_U9_A",
  apiKeyHint: HINT_A,
  role: "supplier",
  createdAt: 1,
  isAdmin: false,
  isSupplier: true,
  isBuyer: true,
};
const USER_B: User = {
  id: "user_b_u9",
  email: "b@user9.test",
  name: "B",
  apiKey: "sk_live_U9_B",
  apiKeyHint: HINT_B,
  role: "supplier",
  createdAt: 1,
  isAdmin: false,
  isSupplier: true,
  isBuyer: true,
};

const usersById = new Map<string, User>([
  [USER_A.id, USER_A],
  [USER_B.id, USER_B],
]);

function cookieFor(user: User): string {
  return `${SESSION_COOKIE}=${issueSessionToken(user.id)}`;
}

async function sessionUserFromReq(req: Request): Promise<User | null> {
  return getSessionUser(req, {
    findUserById: async (id) => usersById.get(id) ?? null,
  });
}

async function requireUserInjected(req: Request): Promise<User> {
  const u = await sessionUserFromReq(req);
  if (!u) throw Object.assign(new Error("請先登入"), { status: 401 });
  return u;
}

async function requireSupplierInjected(req: Request): Promise<User> {
  const u = await requireUserInjected(req);
  if (!u.isSupplier) throw Object.assign(new Error("需要供給者權限"), { status: 403 });
  return u;
}

const noProxy = async () => null;

function mkSource(
  id: string,
  ownerUserId: string,
  label: string,
  authType: "api_key" | "oauth_sub" = "api_key",
  kind: "supplier" | "platform" = "supplier",
  enabled = true,
): SourceStatus {
  return {
    id,
    label,
    kind,
    provider: "openai",
    authType,
    keyHint: ownerUserId === USER_B.id ? HINT_B : HINT_A,
    priority: 200,
    monthlyCapPoints: null,
    shareLimitPct: 100,
    quota: null,
    quotaUpdatedAt: null,
    enabled,
    fromEnv: false,
    ownerUserId,
    removedAt: null,
    usedThisMonthPoints: 0,
    cooldownUntil: null,
    lastError: null,
  };
}

type EnabledCaseRow = {
  caseId: string;
  actor: "none" | "A" | "B";
  sourceId: string;
  sourceOwner: string;
  kind: "supplier" | "platform";
  body: Record<string, unknown>;
  branch: "enabled-only" | "ownership";
  expectedStatus: number | "observe";
  actualStatus: number;
  enabledBefore: boolean;
  enabledAfter: boolean;
  updateCount: number;
  queryParams: string[];
  bPrivateWrites: number;
  verdict: "contract-ok" | "isolation-gap-pending-policy" | "branch-contrast";
  note: string;
};

const enabledCaseLog: EnabledCaseRow[] = [];

describe("sec8-f10 user9", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/sources/route");
    await import("@/app/api/sources/[id]/route");
    await import("@/app/api/supplier-usage/route");
    await import("@/app/api/wallet/route");
    await import("@/app/api/wallet/redeem/route");
    await import("@/app/api/oauth/gemini/callback/route");
  });
  after(() => {
    restoreNetworkGuards();
    restoreEnv();
  });

  function record(row: CaseRow) {
    caseLog.push(row);
  }

  it("route thin wrappers exist alongside injectable handlers", async () => {
    const sources = await import("@/app/api/sources/route");
    const byId = await import("@/app/api/sources/[id]/route");
    const usage = await import("@/app/api/supplier-usage/route");
    const wallet = await import("@/app/api/wallet/route");
    const redeem = await import("@/app/api/wallet/redeem/route");
    const oauth = await import("@/app/api/oauth/gemini/callback/route");
    assert.equal(typeof sources.handleSourcesGet, "function");
    assert.equal(typeof sources.handleSourcesPost, "function");
    assert.equal(typeof sources.GET, "function");
    assert.equal(typeof sources.POST, "function");
    assert.equal(typeof byId.handleSourcePatch, "function");
    assert.equal(typeof byId.handleSourceDelete, "function");
    assert.equal(typeof usage.handleSupplierUsageGet, "function");
    assert.equal(typeof wallet.handleWalletGet, "function");
    assert.equal(typeof wallet.handleWalletPost, "function");
    assert.equal(typeof redeem.handleWalletRedeemPost, "function");
    assert.equal(typeof oauth.handleGeminiOAuthCallbackGet, "function");
    assert.equal(typeof oauth.GET, "function");
  });

  it("27 identity cells: 9 methods × cross/unauth/owner", async () => {
    const { handleSourcesGet, handleSourcesPost } = await import("@/app/api/sources/route");
    const { handleSourcePatch, handleSourceDelete } = await import(
      "@/app/api/sources/[id]/route"
    );
    const { handleSupplierUsageGet } = await import("@/app/api/supplier-usage/route");
    const { handleWalletGet, handleWalletPost } = await import("@/app/api/wallet/route");
    const { handleWalletRedeemPost } = await import("@/app/api/wallet/redeem/route");
    const { handleGeminiOAuthCallbackGet } = await import(
      "@/app/api/oauth/gemini/callback/route"
    );

    type SrcRow = SourceStatus & { secretNote: string };
    type WalletRow = { balance: number; secretNote: string };

    let sources: Map<string, SrcRow>;
    let wallets: Map<string, WalletRow>;
    let bReads: number;
    let bWrites: number;
    let upstreamStub: number;
    let queryLog: string[];
    let netBefore: number;

    function reset() {
      sources = new Map([
        [
          "src_a",
          {
            ...mkSource("src_a", USER_A.id, `A-src-${SECRET_A}`, "api_key"),
            secretNote: SECRET_A,
          },
        ],
        [
          "src_a_oauth",
          {
            ...mkSource("src_a_oauth", USER_A.id, `A-oauth-${SECRET_A}`, "oauth_sub"),
            secretNote: SECRET_A,
          },
        ],
        [
          "src_b",
          {
            ...mkSource("src_b", USER_B.id, `B-src-${SECRET_B}`, "api_key"),
            secretNote: SECRET_B,
          },
        ],
        [
          "src_b_oauth",
          {
            ...mkSource("src_b_oauth", USER_B.id, `B-oauth-${SECRET_B}`, "oauth_sub"),
            secretNote: SECRET_B,
          },
        ],
      ]);
      wallets = new Map([
        [USER_A.id, { balance: 50, secretNote: SECRET_A }],
        [USER_B.id, { balance: 9999, secretNote: SECRET_B }],
      ]);
      bReads = 0;
      bWrites = 0;
      upstreamStub = 0;
      queryLog = [];
      netBefore = networkAttempts.length;
    }

    function snapB(): string {
      const src = [...sources.values()]
        .filter((s) => s.ownerUserId === USER_B.id)
        .map((s) => `${s.id}:${s.enabled}:${s.priority}:${s.secretNote}`)
        .sort()
        .join("|");
      const w = wallets.get(USER_B.id)!;
      return `${src}#${w.balance}:${w.secretNote}`;
    }

    function trackBRead(userId: string) {
      if (userId === USER_B.id) bReads += 1;
    }
    function trackBWrite(userId: string) {
      if (userId === USER_B.id) bWrites += 1;
    }
    function trackBSourceRead(id: string) {
      const s = sources.get(id);
      if (s?.ownerUserId === USER_B.id) bReads += 1;
    }
    function trackBSourceWrite(id: string) {
      const s = sources.get(id);
      if (s?.ownerUserId === USER_B.id) bWrites += 1;
    }

    /** 依實際 user 參數篩選（產品 listSourcesForUser 口徑） */
    async function listSourcesForUserMock(
      user: { id: string; isAdmin: boolean },
      opts?: { includeRemoved?: boolean },
    ): Promise<SourceStatus[]> {
      queryLog.push(`listSourcesForUser(userId=${user.id},includeRemoved=${Boolean(opts?.includeRemoved)})`);
      trackBRead(user.id);
      const out: SourceStatus[] = [];
      for (const s of sources.values()) {
        if (user.isAdmin) {
          if (!opts?.includeRemoved && s.removedAt) continue;
          out.push(s);
          continue;
        }
        if (s.fromEnv) continue;
        if (s.ownerUserId !== user.id) continue;
        if (!opts?.includeRemoved && s.removedAt) continue;
        out.push(s);
      }
      return out;
    }

    async function assertSourceOwnedByMock(
      sourceId: string,
      user: { id: string; isAdmin: boolean },
    ): Promise<void> {
      queryLog.push(`assertSourceOwnedBy(id=${sourceId},userId=${user.id})`);
      trackBSourceRead(sourceId);
      const row = sources.get(sourceId);
      if (!row) throw Object.assign(new Error("找不到貨源"), { status: 404 });
      if (user.isAdmin) return;
      if (row.ownerUserId !== user.id) {
        throw Object.assign(new Error("無權操作此貨源"), { status: 403 });
      }
    }

    async function getSourceKindMock(sourceId: string) {
      queryLog.push(`getSourceKind(id=${sourceId})`);
      trackBSourceRead(sourceId);
      const row = sources.get(sourceId);
      if (!row || row.removedAt) return null;
      return row.kind;
    }

    async function updateSourceMock(
      id: string,
      patch: { enabled?: boolean; priority?: number },
    ) {
      queryLog.push(`updateSource(id=${id},keys=${Object.keys(patch).join(",")})`);
      trackBSourceWrite(id);
      const row = sources.get(id);
      if (!row) throw Object.assign(new Error("找不到貨源"), { status: 404 });
      if (typeof patch.enabled === "boolean") row.enabled = patch.enabled;
      if (typeof patch.priority === "number") row.priority = patch.priority;
    }

    async function deleteSourceMock(id: string) {
      queryLog.push(`deleteSource(id=${id})`);
      trackBSourceWrite(id);
      sources.delete(id);
    }

    async function addSourceMock(input: {
      label: string;
      kind: "supplier" | "platform";
      provider: string;
      apiKey: string;
      ownerUserId?: string | null;
      priority?: number;
    }): Promise<string> {
      queryLog.push(
        `addSource(ownerUserId=${input.ownerUserId ?? "null"},label=${input.label},provider=${input.provider})`,
      );
      trackBWrite(input.ownerUserId ?? "");
      const id = `src_new_${sources.size + 1}`;
      sources.set(id, {
        ...mkSource(id, input.ownerUserId ?? "", input.label || "new", "api_key"),
        provider: input.provider as SourceStatus["provider"],
        kind: input.kind,
        priority: input.priority ?? 200,
        secretNote: input.ownerUserId === USER_B.id ? SECRET_B : SECRET_A,
      });
      return id;
    }

    async function supplierUsageMock(sourceId: string, sinceMs: number) {
      queryLog.push(`supplierUsage(sourceId=${sourceId},sinceMs=${sinceMs})`);
      trackBSourceRead(sourceId);
      const s = sources.get(sourceId);
      if (!s) return { totalUsedPct: 0, messages: 0, chargedPoints: 0, rows: [] };
      return {
        totalUsedPct: s.ownerUserId === USER_B.id ? 77.7 : 1.1,
        messages: 1,
        chargedPoints: s.ownerUserId === USER_B.id ? 42 : 3,
        rows: [],
      };
    }

    async function balanceMock(userId: string) {
      queryLog.push(`balance(userId=${userId})`);
      trackBRead(userId);
      return wallets.get(userId)?.balance ?? 0;
    }

    async function quotaMock(userId: string) {
      queryLog.push(`quotaCapFromLedger(userId=${userId})`);
      trackBRead(userId);
      return (wallets.get(userId)?.balance ?? 0) + 100;
    }

    async function usageSummaryMock(userId: string) {
      queryLog.push(`usageSummary(userId=${userId})`);
      trackBRead(userId);
      return {
        messages: userId === USER_B.id ? 99 : 1,
        chargedPoints: userId === USER_B.id ? 888 : 2,
        officialPoints: 0,
      };
    }

    async function freeMock(input: { userId: string; isGuest: boolean }) {
      queryLog.push(`getFreeDailyStatus(userId=${input.userId})`);
      trackBRead(input.userId);
      return {
        remaining: input.userId === USER_B.id ? 0 : 10,
        limit: 10,
        used: 0,
        resetAtMs: 0,
      };
    }

    async function topUpMock(userId: string, points: number, note: string) {
      queryLog.push(`topUp(userId=${userId},points=${points},note=${note})`);
      trackBWrite(userId);
      const w = wallets.get(userId);
      if (!w) throw new Error("missing wallet");
      w.balance += points;
    }

    async function redeemMock(userId: string, rawCode: string) {
      queryLog.push(`redeemCode(userId=${userId},code=${rawCode.trim().toUpperCase()})`);
      trackBWrite(userId);
      const code = rawCode.trim().toUpperCase();
      if (code !== SYNTH_REDEEM) {
        throw Object.assign(new Error("兌換碼無效"), { status: 404 });
      }
      await topUpMock(userId, 25, `redeem:${code}`);
      return { points: 25, balanceNote: "合成兌換入帳 25" };
    }

    async function verifyKeyStub() {
      upstreamStub += 1;
      queryLog.push("verifyKey(stub)");
      return { ok: true, message: "ok" };
    }

    const oauthCredsA: OAuthCredentials = {
      provider: "gemini",
      accessToken: "synth_access_a",
      refreshToken: "synth_refresh_a",
      email: USER_A.email,
      expiresAt: Date.now() + 3600_000,
    };

    function bodyHasB(text: string): boolean {
      return text.includes(SECRET_B) || text.includes(HINT_B) || text.includes("src_b") || text.includes("9999");
    }

    // —— U1 GET /api/sources ——
    {
      for (const [identity, user, expect] of [
        ["cross", USER_A, 200],
        ["unauth", null, 401],
        ["owner", USER_A, 200],
      ] as const) {
        reset();
        const before = snapB();
        const headers: HeadersInit = user ? { cookie: cookieFor(user) } : {};
        const res = await handleSourcesGet(new Request("http://127.0.0.1/api/sources", { headers }), {
          cloudDbProxy: noProxy,
          requireSupplier: requireSupplierInjected,
          listSourcesForUser: listSourcesForUserMock,
        });
        const text = await res.text();
        assert.equal(res.status, expect);
        if (identity === "unauth") {
          assert.equal(queryLog.some((q) => q.startsWith("listSourcesForUser")), false);
          assert.equal(bReads, 0);
          assert.equal(bWrites, 0);
          assert.equal(bodyHasB(text), false);
        } else {
          assert.ok(queryLog.some((q) => q.includes(`userId=${USER_A.id}`)));
          assert.equal(text.includes("src_a"), true);
          assert.equal(text.includes("src_b"), false);
          assert.equal(text.includes(SECRET_B), false);
          assert.equal(bWrites, 0);
          // list 以 A 查詢 → 不計入 B 讀
          assert.equal(bReads, 0);
        }
        assert.equal(snapB(), before);
        record({
          caseId: `U1-${identity}`,
          route: "/api/sources",
          method: "GET",
          identity,
          fixedInput: user ? "Cookie A；fixtures A+B sources" : "no Cookie",
          expectedStatus: expect,
          actualStatus: res.status,
          queryParamsSummary: [...queryLog],
          bPrivateInBody: bodyHasB(text),
          bPrivateReads: bReads,
          bPrivateWrites: bWrites,
          upstreamStubCalls: upstreamStub,
          realUpstream: networkAttempts.length - netBefore,
        });
      }
    }

    // —— U2 POST /api/sources ——
    {
      for (const [identity, user, expect] of [
        ["cross", USER_A, 200],
        ["unauth", null, 401],
        ["owner", USER_A, 200],
      ] as const) {
        reset();
        const before = snapB();
        const headers: HeadersInit = {
          "content-type": "application/json",
          ...(user ? { cookie: cookieFor(user) } : {}),
        };
        const body =
          identity === "cross"
            ? {
                label: "cross-try-B",
                kind: "supplier",
                provider: "openai",
                apiKey: "sk-synth-cross",
                ownerUserId: USER_B.id,
                userId: USER_B.id,
              }
            : {
                label: "owner-A-src",
                kind: "supplier",
                provider: "openai",
                apiKey: "sk-synth-owner",
              };
        const res = await handleSourcesPost(
          new Request("http://127.0.0.1/api/sources", {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          }),
          {
            cloudDbProxy: noProxy,
            requireSupplier: requireSupplierInjected,
            addSource: addSourceMock,
            verifyKey: verifyKeyStub,
          },
        );
        const text = await res.text();
        assert.equal(res.status, expect);
        if (identity === "unauth") {
          assert.equal(upstreamStub, 0);
          assert.equal(queryLog.some((q) => q.startsWith("addSource")), false);
          assert.equal(bWrites, 0);
        } else {
          assert.equal(upstreamStub, 1);
          assert.ok(queryLog.some((q) => q.includes(`ownerUserId=${USER_A.id}`)));
          assert.equal(queryLog.some((q) => q.includes(`ownerUserId=${USER_B.id}`)), false);
          assert.equal(bWrites, 0);
          assert.equal([...sources.values()].some((s) => s.ownerUserId === USER_A.id && s.label.includes(identity === "cross" ? "cross" : "owner")), true);
        }
        assert.equal(text.includes(SECRET_B), false);
        assert.equal(snapB(), before);
        record({
          caseId: `U2-${identity}`,
          route: "/api/sources",
          method: "POST",
          identity,
          fixedInput:
            identity === "cross"
              ? "Cookie A；body 偽造 ownerUserId/userId=B；verifyKey stub"
              : user
                ? "Cookie A；建立 supplier source；verifyKey stub"
                : "no Cookie",
          expectedStatus: expect,
          actualStatus: res.status,
          queryParamsSummary: [...queryLog],
          bPrivateInBody: text.includes(SECRET_B),
          bPrivateReads: bReads,
          bPrivateWrites: bWrites,
          upstreamStubCalls: upstreamStub,
          realUpstream: networkAttempts.length - netBefore,
        });
      }
    }

    // —— U3 PATCH /api/sources/[id]（ownership 路徑：priority，非 enabled 捷徑）——
    {
      for (const [identity, user, id, expect] of [
        ["cross", USER_A, "src_b", 403],
        ["unauth", null, "src_b", 401],
        ["owner", USER_A, "src_a", 200],
      ] as const) {
        reset();
        const before = snapB();
        const headers: HeadersInit = {
          "content-type": "application/json",
          ...(user ? { cookie: cookieFor(user) } : {}),
        };
        const res = await handleSourcePatch(
          new Request(`http://127.0.0.1/api/sources/${id}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ priority: 321 }),
          }),
          { params: Promise.resolve({ id }) },
          {
            cloudDbProxy: noProxy,
            requireSupplier: requireSupplierInjected,
            assertSourceOwnedBy: assertSourceOwnedByMock,
            updateSource: updateSourceMock,
          },
        );
        const text = await res.text();
        assert.equal(res.status, expect);
        if (identity === "owner") {
          assert.equal(sources.get("src_a")!.priority, 321);
          assert.equal(sources.get("src_b")!.priority, 200);
        } else {
          assert.equal(sources.get("src_b")!.priority, 200);
          assert.equal(bWrites, 0);
        }
        if (identity === "cross") {
          // assert 讀取了 B 列以判定無權，但不回傳 B 私密、不寫入
          assert.ok(queryLog.some((q) => q.includes("assertSourceOwnedBy(id=src_b")));
          assert.equal(text.includes(SECRET_B), false);
        }
        if (identity === "unauth") {
          assert.equal(queryLog.some((q) => q.startsWith("updateSource")), false);
          assert.equal(bReads, 0);
        }
        // owner 不改 B；cross/unauth 的 B snap 不變
        assert.equal(
          [...sources.values()]
            .filter((s) => s.ownerUserId === USER_B.id)
            .every((s) => s.priority === 200 && s.secretNote === SECRET_B),
          true,
        );
        if (identity !== "owner") assert.equal(snapB(), before);
        record({
          caseId: `U3-${identity}`,
          route: "/api/sources/[id]",
          method: "PATCH",
          identity,
          fixedInput: `Cookie ${user ? "A" : "none"}；id=${id}；body priority=321（非 enabled-only）`,
          expectedStatus: expect,
          actualStatus: res.status,
          queryParamsSummary: [...queryLog],
          bPrivateInBody: text.includes(SECRET_B),
          bPrivateReads: bReads,
          bPrivateWrites: bWrites,
          upstreamStubCalls: 0,
          realUpstream: networkAttempts.length - netBefore,
          note: "F10 測 ownership 路徑；enabled-only 產品契約另列（登入即可啟停非 platform）",
        });
      }
    }

    // —— U4 DELETE /api/sources/[id] ——
    {
      for (const [identity, user, id, expect] of [
        ["cross", USER_A, "src_b", 403],
        ["unauth", null, "src_b", 401],
        ["owner", USER_A, "src_a", 200],
      ] as const) {
        reset();
        const headers: HeadersInit = user ? { cookie: cookieFor(user) } : {};
        const res = await handleSourceDelete(
          new Request(`http://127.0.0.1/api/sources/${id}`, {
            method: "DELETE",
            headers,
          }),
          { params: Promise.resolve({ id }) },
          {
            cloudDbProxy: noProxy,
            requireSupplier: requireSupplierInjected,
            assertSourceOwnedBy: assertSourceOwnedByMock,
            deleteSource: deleteSourceMock,
          },
        );
        const text = await res.text();
        assert.equal(res.status, expect);
        if (identity === "owner") {
          assert.equal(sources.has("src_a"), false);
          assert.ok(sources.has("src_b"));
        } else {
          assert.ok(sources.has("src_b"));
          assert.equal(bWrites, 0);
        }
        assert.equal(text.includes(SECRET_B), false);
        record({
          caseId: `U4-${identity}`,
          route: "/api/sources/[id]",
          method: "DELETE",
          identity,
          fixedInput: `Cookie ${user ? "A" : "none"}；id=${id}`,
          expectedStatus: expect,
          actualStatus: res.status,
          queryParamsSummary: [...queryLog],
          bPrivateInBody: text.includes(SECRET_B),
          bPrivateReads: bReads,
          bPrivateWrites: bWrites,
          upstreamStubCalls: 0,
          realUpstream: networkAttempts.length - netBefore,
        });
      }
    }

    // —— U5 GET /api/supplier-usage ——
    {
      for (const [identity, user, expect] of [
        ["cross", USER_A, 200],
        ["unauth", null, 401],
        ["owner", USER_A, 200],
      ] as const) {
        reset();
        const before = snapB();
        const headers: HeadersInit = user ? { cookie: cookieFor(user) } : {};
        const res = await handleSupplierUsageGet(
          new Request("http://127.0.0.1/api/supplier-usage", { headers }),
          {
            cloudDbProxy: noProxy,
            requireSupplier: requireSupplierInjected,
            listSourcesForUser: listSourcesForUserMock,
            supplierUsage: supplierUsageMock,
            nowMs: () => 1_700_000_000_000,
          },
        );
        const text = await res.text();
        assert.equal(res.status, expect);
        if (identity !== "unauth") {
          assert.ok(queryLog.some((q) => q.includes(`listSourcesForUser(userId=${USER_A.id}`)));
          assert.ok(queryLog.some((q) => q.includes("supplierUsage(sourceId=src_a_oauth")));
          assert.equal(queryLog.some((q) => q.includes("src_b_oauth")), false);
          assert.equal(text.includes("src_a_oauth"), true);
          assert.equal(text.includes("src_b_oauth"), false);
          assert.equal(text.includes("77.7"), false);
          assert.equal(bReads, 0);
        } else {
          assert.equal(queryLog.length, 0);
        }
        assert.equal(bWrites, 0);
        assert.equal(snapB(), before);
        record({
          caseId: `U5-${identity}`,
          route: "/api/supplier-usage",
          method: "GET",
          identity,
          fixedInput: user ? "Cookie A；A+B oauth_sub fixtures" : "no Cookie",
          expectedStatus: expect,
          actualStatus: res.status,
          queryParamsSummary: [...queryLog],
          bPrivateInBody: text.includes("src_b") || text.includes(SECRET_B),
          bPrivateReads: bReads,
          bPrivateWrites: bWrites,
          upstreamStubCalls: 0,
          realUpstream: networkAttempts.length - netBefore,
        });
      }
    }

    // —— U6 GET /api/wallet ——
    {
      for (const [identity, user, expect] of [
        ["cross", USER_A, 200],
        ["unauth", null, 401],
        ["owner", USER_A, 200],
      ] as const) {
        reset();
        const before = snapB();
        const headers: HeadersInit = user ? { cookie: cookieFor(user) } : {};
        const res = await handleWalletGet(new Request("http://127.0.0.1/api/wallet", { headers }), {
          cloudDbProxy: noProxy,
          requireUser: requireUserInjected,
          balance: balanceMock,
          quotaCapFromLedger: quotaMock,
          usageSummary: usageSummaryMock,
          getFreeDailyStatus: freeMock,
          testTopUpKey: () => SYNTH_TOPUP,
        });
        const text = await res.text();
        assert.equal(res.status, expect);
        if (identity !== "unauth") {
          const body = JSON.parse(text) as { balance: number; usage: { chargedPoints: number } };
          assert.equal(body.balance, 50);
          assert.equal(body.usage.chargedPoints, 2);
          assert.ok(queryLog.every((q) => !q.includes(USER_B.id) || q.includes(USER_A.id)));
          assert.ok(queryLog.some((q) => q.includes(`userId=${USER_A.id}`)));
          assert.equal(text.includes("9999"), false);
          assert.equal(bReads, 0);
        }
        assert.equal(bWrites, 0);
        assert.equal(snapB(), before);
        record({
          caseId: `U6-${identity}`,
          route: "/api/wallet",
          method: "GET",
          identity,
          fixedInput: user ? "Cookie A；wallets A=50 B=9999 混合 fixture" : "no Cookie",
          expectedStatus: expect,
          actualStatus: res.status,
          queryParamsSummary: [...queryLog],
          bPrivateInBody: text.includes("9999") || text.includes(SECRET_B),
          bPrivateReads: bReads,
          bPrivateWrites: bWrites,
          upstreamStubCalls: 0,
          realUpstream: networkAttempts.length - netBefore,
          note: "cross＝無他人資源參數；以混合 fixture 驗證查詢僅 A",
        });
      }
    }

    // —— U7 POST /api/wallet（合成儲值金鑰；無真實金流）——
    {
      for (const [identity, user, expect] of [
        ["cross", USER_A, 200],
        ["unauth", null, 401],
        ["owner", USER_A, 200],
      ] as const) {
        reset();
        const beforeB = wallets.get(USER_B.id)!.balance;
        const headers: HeadersInit = {
          "content-type": "application/json",
          ...(user ? { cookie: cookieFor(user) } : {}),
        };
        const res = await handleWalletPost(
          new Request("http://127.0.0.1/api/wallet", {
            method: "POST",
            headers,
            body: JSON.stringify({
              key: SYNTH_TOPUP,
              points: 10,
              userId: USER_B.id,
            }),
          }),
          {
            cloudDbProxy: noProxy,
            requireUser: requireUserInjected,
            balance: balanceMock,
            quotaCapFromLedger: quotaMock,
            topUp: topUpMock,
            testTopUpKey: () => SYNTH_TOPUP,
            testTopUpPoints: () => 100,
          },
        );
        const text = await res.text();
        assert.equal(res.status, expect);
        if (identity !== "unauth") {
          assert.ok(queryLog.some((q) => q.includes(`topUp(userId=${USER_A.id}`)));
          assert.equal(queryLog.some((q) => q.includes(`topUp(userId=${USER_B.id}`)), false);
          assert.equal(wallets.get(USER_A.id)!.balance, 60);
          assert.equal(wallets.get(USER_B.id)!.balance, beforeB);
          assert.equal(bWrites, 0);
        } else {
          assert.equal(queryLog.some((q) => q.startsWith("topUp")), false);
          assert.equal(wallets.get(USER_A.id)!.balance, 50);
        }
        assert.equal(text.includes(SECRET_B), false);
        record({
          caseId: `U7-${identity}`,
          route: "/api/wallet",
          method: "POST",
          identity,
          fixedInput: `合成 TEST_TOPUP_KEY；points=10；body 附 userId=B（產品忽略）`,
          expectedStatus: expect,
          actualStatus: res.status,
          queryParamsSummary: [...queryLog],
          bPrivateInBody: text.includes(SECRET_B),
          bPrivateReads: bReads,
          bPrivateWrites: bWrites,
          upstreamStubCalls: 0,
          realUpstream: networkAttempts.length - netBefore,
          note: "合成支付依賴；真實金流=0",
        });
      }
    }

    // —— U8 POST /api/wallet/redeem ——
    {
      for (const [identity, user, expect] of [
        ["cross", USER_A, 200],
        ["unauth", null, 401],
        ["owner", USER_A, 200],
      ] as const) {
        reset();
        const beforeB = wallets.get(USER_B.id)!.balance;
        const headers: HeadersInit = {
          "content-type": "application/json",
          ...(user ? { cookie: cookieFor(user) } : {}),
        };
        const res = await handleWalletRedeemPost(
          new Request("http://127.0.0.1/api/wallet/redeem", {
            method: "POST",
            headers,
            body: JSON.stringify({ code: SYNTH_REDEEM, userId: USER_B.id }),
          }),
          {
            cloudDbProxy: noProxy,
            requireUser: requireUserInjected,
            redeemCode: redeemMock,
            balance: balanceMock,
            quotaCapFromLedger: quotaMock,
            getFreeDailyStatus: freeMock,
          },
        );
        const text = await res.text();
        assert.equal(res.status, expect);
        if (identity !== "unauth") {
          assert.ok(queryLog.some((q) => q.includes(`redeemCode(userId=${USER_A.id}`)));
          assert.equal(wallets.get(USER_B.id)!.balance, beforeB);
          assert.equal(bWrites, 0);
          assert.equal(wallets.get(USER_A.id)!.balance, 75);
        } else {
          assert.equal(queryLog.some((q) => q.startsWith("redeemCode")), false);
        }
        assert.equal(text.includes(SECRET_B), false);
        record({
          caseId: `U8-${identity}`,
          route: "/api/wallet/redeem",
          method: "POST",
          identity,
          fixedInput: `合成兌換碼 ${SYNTH_REDEEM}；body 附 userId=B（產品忽略）`,
          expectedStatus: expect,
          actualStatus: res.status,
          queryParamsSummary: [...queryLog],
          bPrivateInBody: text.includes(SECRET_B),
          bPrivateReads: bReads,
          bPrivateWrites: bWrites,
          upstreamStubCalls: 0,
          realUpstream: networkAttempts.length - netBefore,
        });
      }
    }

    // —— U9 GET /api/oauth/gemini/callback ——
    {
      // unauth：無 session 且 OAuth stub 不回 email → 401 JSON
      {
        reset();
        const before = snapB();
        const res = await handleGeminiOAuthCallbackGet(
          new Request(
            "http://127.0.0.1/api/oauth/gemini/callback?code=synth_code&state=synth_state",
            { headers: { accept: "application/json" } },
          ),
          {
            publicAppUrl: () => "http://127.0.0.1",
            completeOAuthByCode: async () => {
              upstreamStub += 1;
              queryLog.push("completeOAuthByCode(stub,no-email)");
              return {
                creds: { ...oauthCredsA, email: undefined },
                label: "x",
                shareLimitPct: 100,
              };
            },
            resolveSupplierForOAuthBind: async () => {
              queryLog.push("resolveSupplierForOAuthBind");
              throw Object.assign(new Error("模組授權未回傳 email"), { status: 401 });
            },
            addOAuthSubscriptionSource: async () => {
              throw new Error("should-not-add");
            },
          },
        );
        const text = await res.text();
        assert.equal(res.status, 401);
        assert.equal(queryLog.some((q) => q.includes("addOAuth")), false);
        assert.equal(bWrites, 0);
        assert.equal(snapB(), before);
        assert.equal(text.includes(SECRET_B), false);
        record({
          caseId: "U9-unauth",
          route: "/api/oauth/gemini/callback",
          method: "GET",
          identity: "unauth",
          fixedInput: "code+state；無 Cookie；OAuth stub 無 email → resolve 401",
          expectedStatus: 401,
          actualStatus: res.status,
          queryParamsSummary: [...queryLog],
          bPrivateInBody: false,
          bPrivateReads: bReads,
          bPrivateWrites: bWrites,
          upstreamStubCalls: upstreamStub,
          realUpstream: networkAttempts.length - netBefore,
        });
      }
      // cross：Cookie A；OAuth 回 A email；建立 source owner=A；B 不變；不讀 B
      {
        reset();
        const before = snapB();
        let addedOwner: string | null = null;
        const res = await handleGeminiOAuthCallbackGet(
          new Request(
            "http://127.0.0.1/api/oauth/gemini/callback?code=synth_code_a&state=synth_state_a",
            { headers: { cookie: cookieFor(USER_A), accept: "application/json" } },
          ),
          {
            publicAppUrl: () => "http://127.0.0.1",
            completeOAuthByCode: async (input) => {
              upstreamStub += 1;
              queryLog.push(`completeOAuthByCode(state=${input.state})`);
              return { creds: oauthCredsA, label: "A-bind", shareLimitPct: 100 };
            },
            resolveSupplierForOAuthBind: async (req) => {
              const u = await requireSupplierInjected(req);
              queryLog.push(`resolveSupplierForOAuthBind(userId=${u.id})`);
              return { user: u };
            },
            addOAuthSubscriptionSource: async (input) => {
              queryLog.push(`addOAuthSubscriptionSource(ownerUserId=${input.ownerUserId})`);
              addedOwner = input.ownerUserId ?? null;
              trackBWrite(input.ownerUserId ?? "");
              const id = "src_oauth_new_a";
              sources.set(id, {
                ...mkSource(id, input.ownerUserId ?? "", input.label || "A-bind", "oauth_sub"),
                secretNote: SECRET_A,
              });
              return { id, quota: { planType: "synth", primaryRemainingPercent: 100 } as never };
            },
          },
        );
        assert.equal(res.status, 200);
        assert.equal(addedOwner, USER_A.id);
        assert.ok(sources.has("src_oauth_new_a"));
        assert.equal(snapB(), before);
        assert.equal(bWrites, 0);
        record({
          caseId: "U9-cross",
          route: "/api/oauth/gemini/callback",
          method: "GET",
          identity: "cross",
          fixedInput: "Cookie A；合成 code/state；OAuth stub email=A；fixtures 含 B sources",
          expectedStatus: 200,
          actualStatus: res.status,
          queryParamsSummary: [...queryLog],
          bPrivateInBody: false,
          bPrivateReads: bReads,
          bPrivateWrites: bWrites,
          upstreamStubCalls: upstreamStub,
          realUpstream: networkAttempts.length - netBefore,
          note: "無指定他人資源介面；混合 fixture 驗證 ownerUserId=A、B 不變",
        });
      }
      // owner：同上成功契約
      {
        reset();
        const res = await handleGeminiOAuthCallbackGet(
          new Request(
            "http://127.0.0.1/api/oauth/gemini/callback?code=synth_code_owner&state=synth_state_owner",
            { headers: { cookie: cookieFor(USER_A) } },
          ),
          {
            publicAppUrl: () => "http://127.0.0.1",
            completeOAuthByCode: async () => {
              upstreamStub += 1;
              queryLog.push("completeOAuthByCode(owner)");
              return { creds: oauthCredsA, label: "owner-bind", shareLimitPct: 100 };
            },
            resolveSupplierForOAuthBind: async (req) => {
              const u = await requireSupplierInjected(req);
              queryLog.push(`resolveSupplierForOAuthBind(userId=${u.id})`);
              return { user: u };
            },
            addOAuthSubscriptionSource: async (input) => {
              queryLog.push(`addOAuthSubscriptionSource(ownerUserId=${input.ownerUserId})`);
              trackBWrite(input.ownerUserId ?? "");
              sources.set("src_oauth_owner", {
                ...mkSource("src_oauth_owner", input.ownerUserId ?? "", "owner-bind", "oauth_sub"),
                secretNote: SECRET_A,
              });
              return { id: "src_oauth_owner", quota: { planType: "synth" } as never };
            },
          },
        );
        assert.equal(res.status, 200);
        assert.ok(sources.has("src_oauth_owner"));
        assert.equal(bWrites, 0);
        record({
          caseId: "U9-owner",
          route: "/api/oauth/gemini/callback",
          method: "GET",
          identity: "owner",
          fixedInput: "Cookie A；合成 code/state；OAuth stub→ownerUserId=A",
          expectedStatus: 200,
          actualStatus: res.status,
          queryParamsSummary: [...queryLog],
          bPrivateInBody: false,
          bPrivateReads: bReads,
          bPrivateWrites: bWrites,
          upstreamStubCalls: upstreamStub,
          realUpstream: networkAttempts.length - netBefore,
        });
      }
    }

    assert.equal(caseLog.length, 27, "expected 27 identity cells");
    for (const c of caseLog) {
      if (c.identity === "unauth" || c.identity === "cross") {
        assert.equal(c.bPrivateInBody, false, JSON.stringify(c));
        assert.equal(c.bPrivateWrites, 0, JSON.stringify(c));
      }
      assert.equal(c.realUpstream, 0, JSON.stringify(c));
    }
    // cross 對 PATCH/DELETE 可能讀 B 列做 403 判定（bPrivateReads 可>0），但不得回傳／寫入
    for (const c of caseLog.filter((x) => x.identity === "cross" && (x.method === "PATCH" || x.method === "DELETE"))) {
      assert.equal(c.bPrivateInBody, false, JSON.stringify(c));
      assert.equal(c.bPrivateWrites, 0, JSON.stringify(c));
    }
    assert.equal(networkAttempts.length, 0, JSON.stringify(networkAttempts));
    console.log(
      "[sec8-f10-user9] caseLog",
      caseLog.length,
      JSON.stringify(
        caseLog.map((c) => ({
          caseId: c.caseId,
          status: c.actualStatus,
          bIn: c.bPrivateInBody,
          bR: c.bPrivateReads,
          bW: c.bPrivateWrites,
          up: c.upstreamStubCalls,
          real: c.realUpstream,
          q: c.queryParamsSummary,
        })),
        null,
        2,
      ),
    );
  });

  it("PATCH enabled-only branch: fixed fixtures + branch contrast (no policy change)", async () => {
    const { handleSourcePatch } = await import("@/app/api/sources/[id]/route");

    type SrcRow = SourceStatus & { secretNote: string };
    let sources: Map<string, SrcRow>;
    let queryLog: string[];
    let updateCount: number;
    let bWrites: number;

    function resetFixtures() {
      // B 非 platform（初值 enabled=true）；B 的 platform（初值 enabled=true）；A 備援列
      sources = new Map([
        [
          "src_b_supplier",
          {
            ...mkSource("src_b_supplier", USER_B.id, `B-supplier-${SECRET_B}`, "api_key", "supplier", true),
            secretNote: SECRET_B,
          },
        ],
        [
          "src_b_platform",
          {
            ...mkSource("src_b_platform", USER_B.id, `B-platform-${SECRET_B}`, "api_key", "platform", true),
            secretNote: SECRET_B,
          },
        ],
        [
          "src_a_supplier",
          {
            ...mkSource("src_a_supplier", USER_A.id, `A-supplier-${SECRET_A}`, "api_key", "supplier", true),
            secretNote: SECRET_A,
          },
        ],
      ]);
      queryLog = [];
      updateCount = 0;
      bWrites = 0;
    }

    async function getSourceKindMock(sourceId: string) {
      queryLog.push(`getSourceKind(id=${sourceId})`);
      const row = sources.get(sourceId);
      if (!row || row.removedAt) return null;
      return row.kind;
    }

    async function assertSourceOwnedByMock(
      sourceId: string,
      user: { id: string; isAdmin: boolean },
    ): Promise<void> {
      queryLog.push(`assertSourceOwnedBy(id=${sourceId},userId=${user.id})`);
      const row = sources.get(sourceId);
      if (!row) throw Object.assign(new Error("找不到貨源"), { status: 404 });
      if (user.isAdmin) return;
      if (row.ownerUserId !== user.id) {
        throw Object.assign(new Error("無權操作此貨源"), { status: 403 });
      }
    }

    async function updateSourceMock(
      id: string,
      patch: { enabled?: boolean; priority?: number },
    ) {
      queryLog.push(`updateSource(id=${id},keys=${Object.keys(patch).sort().join(",")})`);
      updateCount += 1;
      const row = sources.get(id);
      if (!row) throw Object.assign(new Error("找不到貨源"), { status: 404 });
      if (row.ownerUserId === USER_B.id) bWrites += 1;
      if (typeof patch.enabled === "boolean") row.enabled = patch.enabled;
      if (typeof patch.priority === "number") row.priority = patch.priority;
    }

    async function runPatch(
      actor: "none" | "A" | "B",
      sourceId: string,
      body: Record<string, unknown>,
    ) {
      const headers: HeadersInit = {
        "content-type": "application/json",
        ...(actor === "A"
          ? { cookie: cookieFor(USER_A) }
          : actor === "B"
            ? { cookie: cookieFor(USER_B) }
            : {}),
      };
      return handleSourcePatch(
        new Request(`http://127.0.0.1/api/sources/${sourceId}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ id: sourceId }) },
        {
          cloudDbProxy: noProxy,
          requireUser: requireUserInjected,
          requireSupplier: requireSupplierInjected,
          getSourceKind: getSourceKindMock,
          assertSourceOwnedBy: assertSourceOwnedByMock,
          updateSource: updateSourceMock,
        },
      );
    }

    // E1：未登入啟停 B 非 platform
    {
      resetFixtures();
      const id = "src_b_supplier";
      const before = sources.get(id)!.enabled;
      const res = await runPatch("none", id, { enabled: false });
      const after = sources.get(id)!.enabled;
      assert.equal(res.status, 401);
      assert.equal(after, before);
      assert.equal(updateCount, 0);
      assert.equal(bWrites, 0);
      enabledCaseLog.push({
        caseId: "E1-unauth-enabled-B-supplier",
        actor: "none",
        sourceId: id,
        sourceOwner: USER_B.id,
        kind: "supplier",
        body: { enabled: false },
        branch: "enabled-only",
        expectedStatus: 401,
        actualStatus: res.status,
        enabledBefore: before,
        enabledAfter: after,
        updateCount,
        queryParams: [...queryLog],
        bPrivateWrites: bWrites,
        verdict: "contract-ok",
        note: "requireUser→401；無 getSourceKind／update",
      });
    }

    // E2：A 啟停 B 非 platform（產品註解允許；據實記錄隔離缺口）
    {
      resetFixtures();
      const id = "src_b_supplier";
      const before = sources.get(id)!.enabled;
      const res = await runPatch("A", id, { enabled: false });
      const after = sources.get(id)!.enabled;
      // 不把「應拒絕」寫進 assert：產品契約允許已登入非 owner 啟停
      assert.equal(res.status, 200);
      assert.equal(after, false);
      assert.equal(updateCount, 1);
      assert.ok(queryLog.some((q) => q.includes("getSourceKind(id=src_b_supplier)")));
      assert.ok(queryLog.some((q) => q.includes("updateSource(id=src_b_supplier,keys=enabled)")));
      assert.equal(queryLog.some((q) => q.startsWith("assertSourceOwnedBy")), false);
      enabledCaseLog.push({
        caseId: "E2-A-enabled-B-supplier",
        actor: "A",
        sourceId: id,
        sourceOwner: USER_B.id,
        kind: "supplier",
        body: { enabled: false },
        branch: "enabled-only",
        expectedStatus: "observe",
        actualStatus: res.status,
        enabledBefore: before,
        enabledAfter: after,
        updateCount,
        queryParams: [...queryLog],
        bPrivateWrites: bWrites,
        verdict: "isolation-gap-pending-policy",
        note:
          "產品 L39–51：enabled-only 僅 requireUser＋非 platform 即可 update；A 變更 B.enabled，bWrites=1。非 ADMIN 例外；待政策確認。不得標該法隔離通過。",
      });
    }

    // E3：B 啟停本人非 platform
    {
      resetFixtures();
      const id = "src_b_supplier";
      const before = sources.get(id)!.enabled;
      const res = await runPatch("B", id, { enabled: false });
      const after = sources.get(id)!.enabled;
      assert.equal(res.status, 200);
      assert.equal(before, true);
      assert.equal(after, false);
      assert.equal(updateCount, 1);
      enabledCaseLog.push({
        caseId: "E3-B-enabled-own-supplier",
        actor: "B",
        sourceId: id,
        sourceOwner: USER_B.id,
        kind: "supplier",
        body: { enabled: false },
        branch: "enabled-only",
        expectedStatus: 200,
        actualStatus: res.status,
        enabledBefore: before,
        enabledAfter: after,
        updateCount,
        queryParams: [...queryLog],
        bPrivateWrites: bWrites,
        verdict: "contract-ok",
        note: "本人啟停非 platform＝產品允許路徑",
      });
    }

    // E4：一般登入者（非 admin A）啟停 platform
    {
      resetFixtures();
      const id = "src_b_platform";
      const before = sources.get(id)!.enabled;
      const res = await runPatch("A", id, { enabled: false });
      const after = sources.get(id)!.enabled;
      assert.equal(res.status, 403);
      assert.equal(after, before);
      assert.equal(updateCount, 0);
      assert.ok(queryLog.some((q) => q.includes("getSourceKind(id=src_b_platform)")));
      assert.equal(queryLog.some((q) => q.startsWith("updateSource")), false);
      enabledCaseLog.push({
        caseId: "E4-A-enabled-platform",
        actor: "A",
        sourceId: id,
        sourceOwner: USER_B.id,
        kind: "platform",
        body: { enabled: false },
        branch: "enabled-only",
        expectedStatus: 403,
        actualStatus: res.status,
        enabledBefore: before,
        enabledAfter: after,
        updateCount,
        queryParams: [...queryLog],
        bPrivateWrites: bWrites,
        verdict: "contract-ok",
        note: "kind===platform && !isAdmin → 403；無 update",
      });
    }

    // E5 對照：A 以 priority 操作 B → ownership 分支
    {
      resetFixtures();
      const id = "src_b_supplier";
      const beforeEn = sources.get(id)!.enabled;
      const beforePri = sources.get(id)!.priority;
      const res = await runPatch("A", id, { priority: 321 });
      assert.equal(res.status, 403);
      assert.equal(sources.get(id)!.enabled, beforeEn);
      assert.equal(sources.get(id)!.priority, beforePri);
      assert.equal(updateCount, 0);
      assert.ok(queryLog.some((q) => q.includes("assertSourceOwnedBy")));
      assert.equal(queryLog.some((q) => q.includes("getSourceKind")), false);
      enabledCaseLog.push({
        caseId: "E5-A-priority-B-supplier",
        actor: "A",
        sourceId: id,
        sourceOwner: USER_B.id,
        kind: "supplier",
        body: { priority: 321 },
        branch: "ownership",
        expectedStatus: 403,
        actualStatus: res.status,
        enabledBefore: beforeEn,
        enabledAfter: sources.get(id)!.enabled,
        updateCount,
        queryParams: [...queryLog],
        bPrivateWrites: bWrites,
        verdict: "branch-contrast",
        note: "非 enabled-only → requireSupplier＋assertSourceOwnedBy → 403；與 E2 不同分支",
      });
    }

    // E6 對照：A 以 enabled+priority 操作 B → ownership 分支（非 enabled-only）
    {
      resetFixtures();
      const id = "src_b_supplier";
      const beforeEn = sources.get(id)!.enabled;
      const beforePri = sources.get(id)!.priority;
      const res = await runPatch("A", id, { enabled: false, priority: 321 });
      assert.equal(res.status, 403);
      assert.equal(sources.get(id)!.enabled, beforeEn);
      assert.equal(sources.get(id)!.priority, beforePri);
      assert.equal(updateCount, 0);
      assert.ok(queryLog.some((q) => q.includes("assertSourceOwnedBy")));
      assert.equal(queryLog.some((q) => q.includes("getSourceKind")), false);
      enabledCaseLog.push({
        caseId: "E6-A-enabled+priority-B-supplier",
        actor: "A",
        sourceId: id,
        sourceOwner: USER_B.id,
        kind: "supplier",
        body: { enabled: false, priority: 321 },
        branch: "ownership",
        expectedStatus: 403,
        actualStatus: res.status,
        enabledBefore: beforeEn,
        enabledAfter: sources.get(id)!.enabled,
        updateCount,
        queryParams: [...queryLog],
        bPrivateWrites: bWrites,
        verdict: "branch-contrast",
        note: "keys≠僅 enabled → ownership 分支拒絕；證明 enabled-only 捷徑條件為單一欄位",
      });
    }

    assert.equal(enabledCaseLog.length, 6);
    assert.equal(
      enabledCaseLog.filter((c) => c.verdict === "isolation-gap-pending-policy").length,
      1,
    );
    assert.equal(networkAttempts.length, 0, JSON.stringify(networkAttempts));
    console.log(
      "[sec8-f10-user9] enabledCaseLog",
      JSON.stringify(enabledCaseLog, null, 2),
    );
  });
});
