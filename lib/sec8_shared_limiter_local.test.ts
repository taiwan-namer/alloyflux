/**
 * wp-sec8-shared-limiter-local｜共享限流產品接點離線契約。
 * - 經 handleChatPost；合成身分／可控時鐘／mock 上游；合成 SharedRateLimitBackend。
 * - 兩獨立 limiter（兩組 deps）共用同一合成後端；不宣稱真實 Redis／兩 OS 程序原子性。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { issueGuestCookieValue, GUEST_COOKIE } from "@/lib/free-tier";
import {
  SyntheticSharedRateLimitBackend,
  type SharedRateLimiterDeps,
} from "@/lib/shared-rate-limiter";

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
    "OAUTH_CLOUD_API_BASE",
    "NEXT_PUBLIC_APP_URL",
    "E2E_ISOLATION",
    "LOGIN_TRUST_PROXY_SOURCE",
    "FREE_DAILY_MESSAGES",
    "ALLOW_CLOUD_PROXY",
    "SHARED_RATE_LIMIT_MODE",
  ] as const;
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  const prevAppSecret = process.env.APP_SECRET;
  process.env.E2E_ISOLATION = "1";
  process.env.APP_SECRET = "sec8-shared-limiter-test-secret-not-prod-32b";
  process.env.LOGIN_TRUST_PROXY_SOURCE = "0";
  process.env.FREE_DAILY_MESSAGES = "2";
  return () => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    if (prevAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = prevAppSecret;
  };
}

installNetworkGuards();
const restoreEnv = applySyntheticEnv();

const FREE_MODEL = "gemini-3.5-flash-lite";

type CaseRow = {
  id: string;
  limit: number;
  requests: number;
  expectedOk: number;
  actualOk: number;
  expectedReject: number;
  actualReject: number;
  upstream: number;
  debitPeek?: number;
  statuses: number[];
  codes: string[];
  outbound: number;
};

const caseLog: CaseRow[] = [];

function testTrustedGuestSource(req: Request): {
  sourceId: string;
  kind: "trusted" | "fallback";
} {
  const sid = req.headers.get("x-test-trusted-source")?.trim();
  if (sid) return { sourceId: `source:trusted:${sid}`, kind: "trusted" };
  return { sourceId: "source:fallback:untrusted", kind: "fallback" };
}

describe("sec8 shared limiter local contract", { concurrency: false }, () => {
  let handleChatPost: typeof import("@/app/api/chat/route").handleChatPost;
  let freeTier: typeof import("@/lib/free-tier");
  let MemoryFreeTierLedger: typeof import("@/lib/free-tier").MemoryFreeTierLedger;
  let Q: number;

  before(async () => {
    freeTier = await import("@/lib/free-tier");
    ({ handleChatPost } = await import("@/app/api/chat/route"));
    MemoryFreeTierLedger = freeTier.MemoryFreeTierLedger;
    Q = freeTier.freeDailyMessageLimit();
    assert.equal(Q, 2, "本套固定額度 Q=2（FREE_DAILY_MESSAGES）");
  });

  after(async () => {
    restoreNetworkGuards();
    restoreEnv();
    freeTier.resetFreeDailyReservationsForTests();
    const { resetChatConcurrencyForTests } = await import("@/lib/chat-concurrency");
    resetChatConcurrencyForTests();
    console.log("\n[sec8_shared_limiter_local] case log");
    for (const row of caseLog) {
      console.log(JSON.stringify(row));
    }
  });

  function guestCookie(guestId: string): string {
    return `${GUEST_COOKIE}=${issueGuestCookieValue(guestId)}`;
  }

  function buildDeps(opts: {
    ledger: InstanceType<typeof MemoryFreeTierLedger>;
    upstreamCalls: { n: number };
    upstreamMode?: "ok" | "fail" | "slow-ok";
    sharedRateLimit?: SharedRateLimiterDeps;
    resolveGuestSource?: typeof testTrustedGuestSource;
    /** 並行額度案需抬高，避免與 P-08 並發守門耦合 */
    chatConcurrencyMax?: number;
  }) {
    const ledger = opts.ledger;
    const convs = new Map<string, { userId: string }>();
    const messages = new Map<string, { role: string; content: string; model: string }[]>();
    let convSeq = 0;
    const upstreamMode = opts.upstreamMode ?? "ok";

    const routeChatMock: typeof import("@/lib/gateway").routeChat = async function* () {
      opts.upstreamCalls.n += 1;
      if (upstreamMode === "fail") throw new Error("mock upstream failure");
      if (upstreamMode === "slow-ok") await new Promise((r) => setTimeout(r, 40));
      yield { type: "text" as const, text: "ok" };
      yield {
        type: "done" as const,
        usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 },
        officialCostPoints: 0,
        chargedPoints: 0,
        sourceId: "mock:upstream",
      };
    };

    return {
      cloudDbProxy: async () => null,
      getSessionUser: async () => null,
      resolveGuestSource: opts.resolveGuestSource ?? testTrustedGuestSource,
      getFreeDailyStatus: async (input: {
        userId: string;
        isGuest: boolean;
        ipBucketId?: string;
      }) => ledger.status(input),
      balance: async () => 0,
      getConversation: async (userId: string, id: string) => {
        const c = convs.get(id);
        if (!c || c.userId !== userId) return null;
        return { id, userId, title: "t", model: FREE_MODEL, createdAt: 1, updatedAt: 1 };
      },
      listMessages: async (conversationId: string) =>
        (messages.get(conversationId) ?? []).map((m, i) => ({
          id: `m_${i}`,
          conversationId,
          role: m.role,
          content: m.content,
          model: m.model,
          createdAt: i,
        })),
      createConversation: async (userId: string) => {
        const id = `conv_${++convSeq}`;
        convs.set(id, { userId });
        messages.set(id, []);
        return id;
      },
      addUserMessage: async (conversationId: string, content: string, model: string) => {
        const list = messages.get(conversationId) ?? [];
        list.push({ role: "user", content, model });
        messages.set(conversationId, list);
        return `um_${list.length}`;
      },
      settleAssistantMessage: async (input: {
        userId: string;
        conversationId: string;
        content: string;
        model: string;
        freeMode?: boolean;
        ipBucketId?: string;
      }) => {
        const list = messages.get(input.conversationId) ?? [];
        list.push({ role: "assistant", content: input.content, model: input.model });
        messages.set(input.conversationId, list);
        if (input.freeMode) {
          ledger.recordFreeSettle({ userId: input.userId, ipBucketId: input.ipBucketId });
        }
      },
      deleteConversation: async () => {},
      deleteMessage: async () => {},
      routeChat: routeChatMock,
      applyPersonaFromUserMessage: async () => {},
      buildUserMemoryContext: async () => "",
      buildStyleOverrideContext: async () => "",
      buildConversationStateContext: async () => "",
      updateConversationStateAfterTurn: async () => {},
      refineConversationStateWithFlash: async () => {},
      buildWorkspaceBrief: async () => ({ text: "" }),
      preparePlatformResearch: async () => null,
      sharedRateLimit: opts.sharedRateLimit,
      chatConcurrency: { maxInflight: opts.chatConcurrencyMax ?? 32 },
    } as const;
  }

  async function drain(res: Response): Promise<{ status: number; body: string; json?: unknown }> {
    const body = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      json = undefined;
    }
    return { status: res.status, body, json };
  }

  function chatReq(opts: {
    content?: string;
    headers?: Record<string, string>;
    guestId: string;
  }): Request {
    return new Request("http://127.0.0.1:3000/api/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: guestCookie(opts.guestId),
        ...(opts.headers ?? {}),
      },
      body: JSON.stringify({
        model: FREE_MODEL,
        content: opts.content ?? "ping",
        webSearchMode: "off",
      }),
    });
  }

  it("fixed cases: parallel shared, isolation, window, missing/error, 402", async () => {
    freeTier.resetFreeDailyReservationsForTests();
    const outboundBeforeAll = networkAttempts.length;

    // --- 1 兩獨立 limiter 共用合成後端；同身分並行超過額度 ---
    {
      const limit = 2;
      const requests = 5;
      const backend = new SyntheticSharedRateLimitBackend();
      let t = 1_700_000_000_000;
      const clock = { now: () => t };
      const ledger = new MemoryFreeTierLedger();
      const upstreamCalls = { n: 0 };
      const sharedBase: SharedRateLimiterDeps = {
        mode: "shared",
        backend,
        clock,
        windowMs: 60_000,
      };
      // 兩組獨立 deps → handleChatPost 內各 createSharedRateLimiter 一次
      const depsA = buildDeps({
        ledger,
        upstreamCalls,
        upstreamMode: "slow-ok",
        sharedRateLimit: { ...sharedBase },
        resolveGuestSource: testTrustedGuestSource,
        chatConcurrencyMax: 32,
      });
      const depsB = buildDeps({
        ledger,
        upstreamCalls,
        upstreamMode: "slow-ok",
        sharedRateLimit: { ...sharedBase },
        resolveGuestSource: testTrustedGuestSource,
        chatConcurrencyMax: 32,
      });

      const guestId = "guest_shared_parallel_01";
      const headers = { "x-test-trusted-source": "shared-para-a" };
      const outboundBefore = networkAttempts.length;
      const results = await Promise.all(
        Array.from({ length: requests }, (_, i) =>
          handleChatPost(
            chatReq({ guestId, headers, content: `p${i}` }),
            i % 2 === 0 ? depsA : depsB,
          ).then(drain),
        ),
      );
      const ok = results.filter((r) => r.status === 200);
      const rejected = results.filter((r) => r.status !== 200);
      assert.equal(ok.length, limit, "成功數＝設定額度");
      assert.equal(rejected.length, requests - limit);
      for (const r of rejected) {
        assert.equal(r.status, 402);
        assert.equal((r.json as { code?: string })?.code, "FREE_QUOTA_EXHAUSTED");
      }
      assert.equal(upstreamCalls.n, limit, "拒絕請求上游呼叫 0 → 上游總數＝成功數");
      assert.equal(networkAttempts.length, outboundBefore, "本案外部出站 0");
      const guest = freeTier.getOrCreateGuestIdentity(chatReq({ guestId, headers }), {
        resolveSource: testTrustedGuestSource,
      });
      const usedAfter = ledger.used({
        userId: guest.guestUserId,
        isGuest: true,
        ipBucketId: guest.ipBucketId,
      });
      assert.equal(usedAfter, limit, `扣用次數／記帳＝${limit}`);
      caseLog.push({
        id: "1_parallel_shared_same_identity",
        limit,
        requests,
        expectedOk: limit,
        actualOk: ok.length,
        expectedReject: requests - limit,
        actualReject: rejected.length,
        upstream: upstreamCalls.n,
        debitPeek: usedAfter,
        statuses: results.map((r) => r.status),
        codes: results.map((r) =>
          String((r.json as { code?: string })?.code ?? (r.status === 200 ? "OK" : "?")),
        ),
        outbound: networkAttempts.length - outboundBefore,
      });
    }

    // --- 2 不同身分額度互不影響 ---
    {
      const limit = 2;
      const backend = new SyntheticSharedRateLimitBackend();
      const clock = { now: () => 1_700_000_000_100 };
      const ledger = new MemoryFreeTierLedger();
      const upstreamA = { n: 0 };
      const upstreamB = { n: 0 };
      const shared: SharedRateLimiterDeps = {
        mode: "shared",
        backend,
        clock,
        windowMs: 60_000,
      };
      const depsA = buildDeps({
        ledger,
        upstreamCalls: upstreamA,
        sharedRateLimit: { ...shared },
      });
      const depsB = buildDeps({
        ledger,
        upstreamCalls: upstreamB,
        sharedRateLimit: { ...shared },
      });
      const outboundBefore = networkAttempts.length;
      const [ra, rb] = await Promise.all([
        handleChatPost(
          chatReq({
            guestId: "guest_iso_a",
            headers: { "x-test-trusted-source": "iso-a" },
          }),
          depsA,
        ).then(drain),
        handleChatPost(
          chatReq({
            guestId: "guest_iso_b",
            headers: { "x-test-trusted-source": "iso-b" },
          }),
          depsB,
        ).then(drain),
      ]);
      assert.equal(ra.status, 200);
      assert.equal(rb.status, 200);
      assert.equal(upstreamA.n, 1);
      assert.equal(upstreamB.n, 1);
      assert.equal(networkAttempts.length, outboundBefore);
      caseLog.push({
        id: "2_identity_isolation",
        limit,
        requests: 2,
        expectedOk: 2,
        actualOk: 2,
        expectedReject: 0,
        actualReject: 0,
        upstream: upstreamA.n + upstreamB.n,
        statuses: [ra.status, rb.status],
        codes: ["OK", "OK"],
        outbound: 0,
      });
    }

    // --- 3 跨時間窗後恢復（成功扣用保留；視窗到期＋帳本日切後恢復） ---
    {
      const limit = 2;
      const backend = new SyntheticSharedRateLimitBackend();
      let t = 1_700_000_001_000;
      const clock = { now: () => t };
      const windowMs = 1_000;
      const ledger = new MemoryFreeTierLedger();
      const upstreamCalls = { n: 0 };
      const shared: SharedRateLimiterDeps = {
        mode: "shared",
        backend,
        clock,
        windowMs,
      };
      const headers = { "x-test-trusted-source": "window-restore" };
      const guestId = "guest_window_01";
      const outboundBefore = networkAttempts.length;
      const depsOk = buildDeps({
        ledger,
        upstreamCalls,
        upstreamMode: "ok",
        sharedRateLimit: { ...shared },
      });
      for (let i = 0; i < limit; i++) {
        const r = await handleChatPost(
          chatReq({ guestId, headers, content: `fill${i}` }),
          depsOk,
        ).then(drain);
        assert.equal(r.status, 200);
      }
      const blocked = await handleChatPost(
        chatReq({ guestId, headers, content: "blocked" }),
        depsOk,
      ).then(drain);
      assert.equal(blocked.status, 402);
      assert.equal((blocked.json as { code?: string })?.code, "FREE_QUOTA_EXHAUSTED");

      // 模擬日切：帳本清零；共享後端依可控時鐘逾窗重置
      ledger.reset();
      t += windowMs + 1;
      const restored = await handleChatPost(
        chatReq({ guestId, headers, content: "restored" }),
        depsOk,
      ).then(drain);
      assert.equal(restored.status, 200, "視窗到期後恢復");
      assert.equal(networkAttempts.length, outboundBefore);
      assert.equal(upstreamCalls.n, limit + 1);
      caseLog.push({
        id: "3_window_expire_restore",
        limit,
        requests: limit + 2,
        expectedOk: limit + 1,
        actualOk: limit + 1,
        expectedReject: 1,
        actualReject: 1,
        upstream: upstreamCalls.n,
        statuses: [200, 200, 402, 200],
        codes: ["OK", "OK", "FREE_QUOTA_EXHAUSTED", "OK"],
        outbound: 0,
        debitPeek: limit,
      });
    }

    // --- 4 共享後端缺失 → 拒絕、上游 0 ---
    {
      const ledger = new MemoryFreeTierLedger();
      const upstreamCalls = { n: 0 };
      const outboundBefore = networkAttempts.length;
      const deps = buildDeps({
        ledger,
        upstreamCalls,
        sharedRateLimit: { mode: "shared", backend: null, windowMs: 60_000 },
      });
      const r = await handleChatPost(
        chatReq({
          guestId: "guest_missing_be",
          headers: { "x-test-trusted-source": "missing" },
        }),
        deps,
      ).then(drain);
      assert.equal(r.status, 503);
      assert.equal((r.json as { code?: string })?.code, "SHARED_RATE_LIMIT_UNAVAILABLE");
      assert.equal(upstreamCalls.n, 0);
      assert.equal(networkAttempts.length, outboundBefore);
      caseLog.push({
        id: "4_backend_missing",
        limit: 2,
        requests: 1,
        expectedOk: 0,
        actualOk: 0,
        expectedReject: 1,
        actualReject: 1,
        upstream: 0,
        statuses: [503],
        codes: ["SHARED_RATE_LIMIT_UNAVAILABLE"],
        outbound: 0,
      });
    }

    // --- 5 共享後端拋錯 → 拒絕、上游 0 ---
    {
      const ledger = new MemoryFreeTierLedger();
      const upstreamCalls = { n: 0 };
      const outboundBefore = networkAttempts.length;
      const throwingBackend = {
        tryConsume() {
          throw new Error("synth backend boom");
        },
      };
      const deps = buildDeps({
        ledger,
        upstreamCalls,
        sharedRateLimit: {
          mode: "shared",
          backend: throwingBackend,
          windowMs: 60_000,
        },
      });
      const r = await handleChatPost(
        chatReq({
          guestId: "guest_err_be",
          headers: { "x-test-trusted-source": "err" },
        }),
        deps,
      ).then(drain);
      assert.equal(r.status, 503);
      assert.equal((r.json as { code?: string })?.code, "SHARED_RATE_LIMIT_UNAVAILABLE");
      assert.equal(upstreamCalls.n, 0);
      assert.equal(networkAttempts.length, outboundBefore);
      caseLog.push({
        id: "5_backend_error",
        limit: 2,
        requests: 1,
        expectedOk: 0,
        actualOk: 0,
        expectedReject: 1,
        actualReject: 1,
        upstream: 0,
        statuses: [503],
        codes: ["SHARED_RATE_LIMIT_UNAVAILABLE"],
        outbound: 0,
      });
    }

    // --- 6 既有免費額度耗盡 → 402 FREE_QUOTA_EXHAUSTED（local 模式） ---
    {
      const ledger = new MemoryFreeTierLedger();
      const guestId = "guest_exhausted_local";
      const headers = { "x-test-trusted-source": "exhausted-local" };
      const guest = freeTier.getOrCreateGuestIdentity(chatReq({ guestId, headers }), {
        resolveSource: testTrustedGuestSource,
      });
      // 預填 used=Q
      for (let i = 0; i < Q; i++) {
        ledger.recordFreeSettle({ userId: guest.guestUserId, ipBucketId: guest.ipBucketId });
      }
      const upstreamCalls = { n: 0 };
      const outboundBefore = networkAttempts.length;
      const deps = buildDeps({
        ledger,
        upstreamCalls,
        // 明示 local：不注入 shared
        sharedRateLimit: { mode: "local" },
      });
      const r = await handleChatPost(chatReq({ guestId, headers }), deps).then(drain);
      assert.equal(r.status, 402);
      assert.equal((r.json as { code?: string })?.code, "FREE_QUOTA_EXHAUSTED");
      assert.equal(upstreamCalls.n, 0);
      assert.equal(networkAttempts.length, outboundBefore);
      caseLog.push({
        id: "6_local_free_quota_exhausted_402",
        limit: Q,
        requests: 1,
        expectedOk: 0,
        actualOk: 0,
        expectedReject: 1,
        actualReject: 1,
        upstream: 0,
        statuses: [402],
        codes: ["FREE_QUOTA_EXHAUSTED"],
        outbound: 0,
      });
    }

    // --- 6b shared 模式帳本已滿仍 402（不因 shared 改碼） ---
    {
      const ledger = new MemoryFreeTierLedger();
      const backend = new SyntheticSharedRateLimitBackend();
      const guestId = "guest_exhausted_shared";
      const headers = { "x-test-trusted-source": "exhausted-shared" };
      const guest = freeTier.getOrCreateGuestIdentity(chatReq({ guestId, headers }), {
        resolveSource: testTrustedGuestSource,
      });
      for (let i = 0; i < Q; i++) {
        ledger.recordFreeSettle({ userId: guest.guestUserId, ipBucketId: guest.ipBucketId });
      }
      const upstreamCalls = { n: 0 };
      const outboundBefore = networkAttempts.length;
      const deps = buildDeps({
        ledger,
        upstreamCalls,
        sharedRateLimit: {
          mode: "shared",
          backend,
          windowMs: 60_000,
        },
      });
      const r = await handleChatPost(chatReq({ guestId, headers }), deps).then(drain);
      assert.equal(r.status, 402);
      assert.equal((r.json as { code?: string })?.code, "FREE_QUOTA_EXHAUSTED");
      assert.equal(upstreamCalls.n, 0);
      assert.equal(backend.peekCount(guest.ipBucketId), 0, "未進入 shared 扣用");
      assert.equal(networkAttempts.length, outboundBefore);
      caseLog.push({
        id: "6b_shared_ledger_exhausted_402",
        limit: Q,
        requests: 1,
        expectedOk: 0,
        actualOk: 0,
        expectedReject: 1,
        actualReject: 1,
        upstream: 0,
        statuses: [402],
        codes: ["FREE_QUOTA_EXHAUSTED"],
        outbound: 0,
        debitPeek: 0,
      });
    }

    assert.equal(networkAttempts.length, outboundBeforeAll, "整檔外部出站 0");
  });
});
