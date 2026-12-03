/**
 * wp-sec8-f4-local｜F4／P-02 訪客額度與來源防濫用離線驗收。
 * - 經產品 `handleChatPost`；合成 guest、記憶體記帳、mock 上游。
 * - 不載入真實 .env*；攔截網路與正式 DB；不改 Q／402／錯誤碼。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { issueGuestCookieValue, GUEST_COOKIE } from "@/lib/free-tier";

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
  ] as const;
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  const prevAppSecret = process.env.APP_SECRET;
  process.env.E2E_ISOLATION = "1";
  process.env.APP_SECRET = "sec8-f4-test-app-secret-not-production-32b";
  process.env.LOGIN_TRUST_PROXY_SOURCE = "0";
  // Q 不變：沿用產品預設 20（不設 FREE_DAILY_MESSAGES）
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
const LOCKED_MODEL = "gemini-3.1-pro";

type CaseRow = {
  id: string;
  status: number;
  code?: string;
  upstreamCalls: number;
  usedBefore: number;
  usedAfter: number;
  bucket?: string;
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

describe("sec8-f4 guest quota / source (P-02)", { concurrency: false }, () => {
  let handleChatPost: typeof import("@/app/api/chat/route").handleChatPost;
  let freeTier: typeof import("@/lib/free-tier");
  let MemoryFreeTierLedger: typeof import("@/lib/free-tier").MemoryFreeTierLedger;
  let Q: number;

  before(async () => {
    freeTier = await import("@/lib/free-tier");
    ({ handleChatPost } = await import("@/app/api/chat/route"));
    MemoryFreeTierLedger = freeTier.MemoryFreeTierLedger;
    Q = freeTier.freeDailyMessageLimit();
    assert.equal(Q, 20, "契約：預設 Q=20，本包不得更改");
  });

  after(() => {
    restoreNetworkGuards();
    restoreEnv();
    freeTier.resetFreeDailyReservationsForTests();
  });

  function guestCookie(guestId = "guest_f4test0001"): string {
    return `${GUEST_COOKIE}=${issueGuestCookieValue(guestId)}`;
  }

  function buildDeps(opts: {
    ledger: InstanceType<typeof MemoryFreeTierLedger>;
    upstreamCalls: { n: number };
    upstreamMode?: "ok" | "fail" | "slow-ok";
    resolveGuestSource?: typeof testTrustedGuestSource;
    reservationStore?: freeTier.FreeDailyReservationStore;
  }) {
    const ledger = opts.ledger;
    const convs = new Map<string, { userId: string }>();
    const messages = new Map<string, { role: string; content: string; model: string }[]>();
    let convSeq = 0;

    const upstreamMode = opts.upstreamMode ?? "ok";

    const routeChatMock: typeof import("@/lib/gateway").routeChat = async function* () {
      opts.upstreamCalls.n += 1;
      if (upstreamMode === "fail") {
        throw new Error("mock upstream failure");
      }
      if (upstreamMode === "slow-ok") {
        await new Promise((r) => setTimeout(r, 40));
      }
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
      resolveGuestSource: opts.resolveGuestSource ?? freeTier.defaultGuestSourceResolver,
      getFreeDailyStatus: async (input: {
        userId: string;
        isGuest: boolean;
        ipBucketId?: string;
      }) => ledger.status(input),
      freeReservation: opts.reservationStore ? { store: opts.reservationStore } : undefined,
      balance: async () => 0,
      getConversation: async (userId: string, id: string) => {
        const c = convs.get(id);
        if (!c || c.userId !== userId) return null;
        return { id, userId, title: "t", model: FREE_MODEL, createdAt: 1, updatedAt: 1 };
      },
      listMessages: async (conversationId: string) => {
        return (messages.get(conversationId) ?? []).map((m, i) => ({
          id: `m_${i}`,
          conversationId,
          role: m.role,
          content: m.content,
          model: m.model,
          createdAt: i,
        }));
      },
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
    model: string;
    content?: string;
    headers?: Record<string, string>;
    guestId?: string;
  }): Request {
    return new Request("http://127.0.0.1:3000/api/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: guestCookie(opts.guestId),
        ...(opts.headers ?? {}),
      },
      body: JSON.stringify({
        model: opts.model,
        content: opts.content ?? "ping",
        webSearchMode: "off",
      }),
    });
  }

  it("P-02/F4 fixed cases: quota, lock, concurrency, XFF, trusted, fail contract", async () => {
    freeTier.resetFreeDailyReservationsForTests();
    const ledger = new MemoryFreeTierLedger();
    const storeMap = new Map<string, number>();
    const resStore: freeTier.FreeDailyReservationStore = {
      get: (id) => storeMap.get(id) ?? 0,
      set: (id, n) => {
        if (n <= 0) storeMap.delete(id);
        else storeMap.set(id, n);
      },
    };

    // --- 1 額度內 mock 成功 ---
    {
      const upstreamCalls = { n: 0 };
      const deps = buildDeps({
        ledger,
        upstreamCalls,
        resolveGuestSource: testTrustedGuestSource,
        reservationStore: resStore,
      });
      const usedBefore = ledger.used({
        userId: "guest_f4test0001",
        isGuest: true,
        ipBucketId: freeTier.guestIpBucketId(
          chatReq({ model: FREE_MODEL, headers: { "x-test-trusted-source": "src-a" } }),
          testTrustedGuestSource,
        ),
      });
      const res = await handleChatPost(
        chatReq({
          model: FREE_MODEL,
          headers: { "x-test-trusted-source": "src-a" },
        }),
        deps,
      );
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") || "", /ndjson/);
      const text = await res.text();
      assert.match(text, /"type":"done"/);
      assert.equal(upstreamCalls.n, 1);
      const bucket = freeTier.guestIpBucketId(
        chatReq({ model: FREE_MODEL, headers: { "x-test-trusted-source": "src-a" } }),
        testTrustedGuestSource,
      );
      const usedAfter = ledger.used({
        userId: "guest_f4test0001",
        isGuest: true,
        ipBucketId: bucket,
      });
      assert.equal(usedAfter, usedBefore + 1);
      caseLog.push({
        id: "1_within_quota_ok",
        status: 200,
        upstreamCalls: upstreamCalls.n,
        usedBefore,
        usedAfter,
        bucket,
      });
    }

    // --- 2 額度用盡 → 402 FREE_QUOTA_EXHAUSTED、上游 0 ---
    {
      const guestId = "guest_f4exhaust01";
      const bucket = freeTier.guestIpBucketId(
        chatReq({
          model: FREE_MODEL,
          guestId,
          headers: { "x-test-trusted-source": "src-exhaust" },
        }),
        testTrustedGuestSource,
      );
      // 填滿 Q
      for (let i = 0; i < Q; i++) {
        ledger.recordFreeSettle({ userId: guestId, ipBucketId: bucket });
      }
      const usedBefore = ledger.used({ userId: guestId, isGuest: true, ipBucketId: bucket });
      assert.equal(usedBefore, Q);
      const upstreamCalls = { n: 0 };
      const deps = buildDeps({
        ledger,
        upstreamCalls,
        resolveGuestSource: testTrustedGuestSource,
        reservationStore: resStore,
      });
      const res = await handleChatPost(
        chatReq({
          model: FREE_MODEL,
          guestId,
          headers: { "x-test-trusted-source": "src-exhaust" },
        }),
        deps,
      );
      const drained = await drain(res);
      assert.equal(drained.status, 402);
      assert.equal((drained.json as { code?: string })?.code, "FREE_QUOTA_EXHAUSTED");
      assert.equal(upstreamCalls.n, 0);
      const usedAfter = ledger.used({ userId: guestId, isGuest: true, ipBucketId: bucket });
      assert.equal(usedAfter, Q);
      caseLog.push({
        id: "2_exhausted_402",
        status: 402,
        code: "FREE_QUOTA_EXHAUSTED",
        upstreamCalls: 0,
        usedBefore,
        usedAfter,
        bucket,
      });
    }

    // --- 3 受鎖模型 → 402 MODEL_LOCKED、上游 0 ---
    {
      const upstreamCalls = { n: 0 };
      const deps = buildDeps({
        ledger,
        upstreamCalls,
        resolveGuestSource: testTrustedGuestSource,
        reservationStore: resStore,
      });
      const usedBefore = ledger.status({
        userId: "guest_f4test0001",
        isGuest: true,
        ipBucketId: freeTier.guestIpBucketId(
          chatReq({ model: LOCKED_MODEL, headers: { "x-test-trusted-source": "src-a" } }),
          testTrustedGuestSource,
        ),
      }).used;
      const res = await handleChatPost(
        chatReq({
          model: LOCKED_MODEL,
          headers: { "x-test-trusted-source": "src-a" },
        }),
        deps,
      );
      const drained = await drain(res);
      assert.equal(drained.status, 402);
      assert.equal((drained.json as { code?: string })?.code, "MODEL_LOCKED");
      assert.equal(upstreamCalls.n, 0);
      caseLog.push({
        id: "3_model_locked",
        status: 402,
        code: "MODEL_LOCKED",
        upstreamCalls: 0,
        usedBefore,
        usedAfter: usedBefore,
      });
    }

    // --- 4 剩餘 1 則並發兩請求：上游最多 1、另一 402、記帳不超 Q ---
    {
      const guestId = "guest_f4race0001";
      const raceLedger = new MemoryFreeTierLedger();
      const raceStoreMap = new Map<string, number>();
      const raceResStore: freeTier.FreeDailyReservationStore = {
        get: (id) => raceStoreMap.get(id) ?? 0,
        set: (id, n) => {
          if (n <= 0) raceStoreMap.delete(id);
          else raceStoreMap.set(id, n);
        },
      };
      const bucket = freeTier.guestIpBucketId(
        chatReq({
          model: FREE_MODEL,
          guestId,
          headers: { "x-test-trusted-source": "src-race" },
        }),
        testTrustedGuestSource,
      );
      for (let i = 0; i < Q - 1; i++) {
        raceLedger.recordFreeSettle({ userId: guestId, ipBucketId: bucket });
      }
      const usedBefore = raceLedger.used({ userId: guestId, isGuest: true, ipBucketId: bucket });
      assert.equal(usedBefore, Q - 1);

      const upstreamCalls = { n: 0 };
      const deps = buildDeps({
        ledger: raceLedger,
        upstreamCalls,
        upstreamMode: "slow-ok",
        resolveGuestSource: testTrustedGuestSource,
        reservationStore: raceResStore,
      });

      const reqA = chatReq({
        model: FREE_MODEL,
        guestId,
        headers: { "x-test-trusted-source": "src-race" },
        content: "race-a",
      });
      const reqB = chatReq({
        model: FREE_MODEL,
        guestId,
        headers: { "x-test-trusted-source": "src-race" },
        content: "race-b",
      });

      const [resA, resB] = await Promise.all([handleChatPost(reqA, deps), handleChatPost(reqB, deps)]);
      const statuses = [resA.status, resB.status].sort();
      assert.ok(statuses.includes(200), `expected one 200, got ${statuses}`);
      assert.ok(statuses.includes(402), `expected one 402, got ${statuses}`);

      const loser = resA.status === 402 ? resA : resB;
      const loserBody = (await loser.json()) as { code?: string };
      assert.equal(loserBody.code, "FREE_QUOTA_EXHAUSTED");

      const winner = resA.status === 200 ? resA : resB;
      await winner.text(); // drain stream → settle

      assert.ok(upstreamCalls.n <= 1, `upstream must be ≤1, got ${upstreamCalls.n}`);
      assert.equal(upstreamCalls.n, 1);
      const usedAfter = raceLedger.used({ userId: guestId, isGuest: true, ipBucketId: bucket });
      assert.ok(usedAfter <= Q, `used ${usedAfter} must not exceed Q=${Q}`);
      assert.equal(usedAfter, Q);
      caseLog.push({
        id: "4_concurrent_last_slot",
        status: 200,
        code: "FREE_QUOTA_EXHAUSTED",
        upstreamCalls: upstreamCalls.n,
        usedBefore,
        usedAfter,
        bucket,
      });
    }

    // --- 5 相同不可信來源換偽造 XFF 不得重置額度 ---
    {
      const guestId = "guest_f4xff00001";
      const xffLedger = new MemoryFreeTierLedger();
      const xffStoreMap = new Map<string, number>();
      const xffResStore: freeTier.FreeDailyReservationStore = {
        get: (id) => xffStoreMap.get(id) ?? 0,
        set: (id, n) => {
          if (n <= 0) xffStoreMap.delete(id);
          else xffStoreMap.set(id, n);
        },
      };
      // 產品預設：不信任 XFF → 兩次偽造進同一 fallback bucket
      const b1 = freeTier.guestIpBucketId(
        chatReq({
          model: FREE_MODEL,
          guestId,
          headers: { "x-forwarded-for": "198.51.100.1" },
        }),
        freeTier.defaultGuestSourceResolver,
      );
      const b2 = freeTier.guestIpBucketId(
        chatReq({
          model: FREE_MODEL,
          guestId,
          headers: { "x-forwarded-for": "203.0.113.9" },
        }),
        freeTier.defaultGuestSourceResolver,
      );
      assert.equal(b1, b2, "forged XFF must not create distinct buckets");
      assert.equal(b1, freeTier.guestIpBucketId(chatReq({ model: FREE_MODEL, guestId }), freeTier.defaultGuestSourceResolver));

      for (let i = 0; i < Q; i++) {
        xffLedger.recordFreeSettle({ userId: guestId, ipBucketId: b1 });
      }
      const upstreamCalls = { n: 0 };
      const deps = buildDeps({
        ledger: xffLedger,
        upstreamCalls,
        resolveGuestSource: freeTier.defaultGuestSourceResolver,
        reservationStore: xffResStore,
      });
      const usedBefore = xffLedger.used({ userId: guestId, isGuest: true, ipBucketId: b1 });
      const res = await handleChatPost(
        chatReq({
          model: FREE_MODEL,
          guestId,
          headers: { "x-forwarded-for": "203.0.113.9" },
        }),
        deps,
      );
      const drained = await drain(res);
      assert.equal(drained.status, 402);
      assert.equal((drained.json as { code?: string })?.code, "FREE_QUOTA_EXHAUSTED");
      assert.equal(upstreamCalls.n, 0);
      assert.equal(xffLedger.used({ userId: guestId, isGuest: true, ipBucketId: b2 }), Q);
      caseLog.push({
        id: "5_forged_xff_no_reset",
        status: 402,
        code: "FREE_QUOTA_EXHAUSTED",
        upstreamCalls: 0,
        usedBefore,
        usedAfter: Q,
        bucket: `${b1}==${b2}`,
      });
    }

    // --- 6 兩個可驗證不同可信來源依契約分桶 ---
    {
      const g1 = "guest_f4trust_a1";
      const g2 = "guest_f4trust_b1";
      const trustLedger = new MemoryFreeTierLedger();
      const trustMap = new Map<string, number>();
      const trustRes: freeTier.FreeDailyReservationStore = {
        get: (id) => trustMap.get(id) ?? 0,
        set: (id, n) => {
          if (n <= 0) trustMap.delete(id);
          else trustMap.set(id, n);
        },
      };
      const bucketA = freeTier.guestIpBucketId(
        chatReq({ model: FREE_MODEL, guestId: g1, headers: { "x-test-trusted-source": "peer-a" } }),
        testTrustedGuestSource,
      );
      const bucketB = freeTier.guestIpBucketId(
        chatReq({ model: FREE_MODEL, guestId: g2, headers: { "x-test-trusted-source": "peer-b" } }),
        testTrustedGuestSource,
      );
      assert.notEqual(bucketA, bucketB);

      // A 用盡；B 仍可成功
      for (let i = 0; i < Q; i++) {
        trustLedger.recordFreeSettle({ userId: g1, ipBucketId: bucketA });
      }
      const upstreamCalls = { n: 0 };
      const deps = buildDeps({
        ledger: trustLedger,
        upstreamCalls,
        resolveGuestSource: testTrustedGuestSource,
        reservationStore: trustRes,
      });
      const resA = await handleChatPost(
        chatReq({
          model: FREE_MODEL,
          guestId: g1,
          headers: { "x-test-trusted-source": "peer-a" },
        }),
        deps,
      );
      const drainA = await drain(resA);
      assert.equal(drainA.status, 402);
      assert.equal((drainA.json as { code?: string })?.code, "FREE_QUOTA_EXHAUSTED");

      const resB = await handleChatPost(
        chatReq({
          model: FREE_MODEL,
          guestId: g2,
          headers: { "x-test-trusted-source": "peer-b" },
        }),
        deps,
      );
      assert.equal(resB.status, 200);
      await resB.text();
      assert.equal(upstreamCalls.n, 1);
      assert.equal(trustLedger.used({ userId: g2, isGuest: true, ipBucketId: bucketB }), 1);
      caseLog.push({
        id: "6_trusted_sources_split",
        status: 200,
        upstreamCalls: upstreamCalls.n,
        usedBefore: 0,
        usedAfter: 1,
        bucket: `A=${bucketA};B=${bucketB}`,
      });
    }

    // --- 7 mock 上游失敗：不記帳（既有契約＝成功 settle 才記） ---
    {
      const guestId = "guest_f4fail0001";
      const failLedger = new MemoryFreeTierLedger();
      const failMap = new Map<string, number>();
      const failRes: freeTier.FreeDailyReservationStore = {
        get: (id) => failMap.get(id) ?? 0,
        set: (id, n) => {
          if (n <= 0) failMap.delete(id);
          else failMap.set(id, n);
        },
      };
      const bucket = freeTier.guestIpBucketId(
        chatReq({
          model: FREE_MODEL,
          guestId,
          headers: { "x-test-trusted-source": "src-fail" },
        }),
        testTrustedGuestSource,
      );
      const usedBefore = 0;
      const upstreamCalls = { n: 0 };
      const deps = buildDeps({
        ledger: failLedger,
        upstreamCalls,
        upstreamMode: "fail",
        resolveGuestSource: testTrustedGuestSource,
        reservationStore: failRes,
      });
      const res = await handleChatPost(
        chatReq({
          model: FREE_MODEL,
          guestId,
          headers: { "x-test-trusted-source": "src-fail" },
        }),
        deps,
      );
      assert.equal(res.status, 200); // 串流建立後錯誤以 NDJSON error 事件回報
      const text = await res.text();
      assert.match(text, /"type":"error"/);
      assert.equal(upstreamCalls.n, 1);
      const usedAfter = failLedger.used({ userId: guestId, isGuest: true, ipBucketId: bucket });
      assert.equal(usedAfter, 0, "失敗未 settle → 不記帳（無須退款）");
      // 預留應已釋放：可再成功一則
      const upstream2 = { n: 0 };
      const deps2 = buildDeps({
        ledger: failLedger,
        upstreamCalls: upstream2,
        upstreamMode: "ok",
        resolveGuestSource: testTrustedGuestSource,
        reservationStore: failRes,
      });
      const res2 = await handleChatPost(
        chatReq({
          model: FREE_MODEL,
          guestId,
          headers: { "x-test-trusted-source": "src-fail" },
        }),
        deps2,
      );
      assert.equal(res2.status, 200);
      await res2.text();
      assert.equal(upstream2.n, 1);
      assert.equal(failLedger.used({ userId: guestId, isGuest: true, ipBucketId: bucket }), 1);
      caseLog.push({
        id: "7_upstream_fail_no_charge",
        status: 200,
        upstreamCalls: upstreamCalls.n,
        usedBefore,
        usedAfter: 0,
        bucket,
      });
    }

    // --- 8 共享 fallback 有界：多人無可信來源共用同一桶（誤限流風險） ---
    {
      const sharedLedger = new MemoryFreeTierLedger();
      const sharedBucket = freeTier.guestIpBucketId(
        chatReq({ model: FREE_MODEL, guestId: "guest_f4fb_aaaa" }),
        freeTier.defaultGuestSourceResolver,
      );
      for (let i = 0; i < Q; i++) {
        sharedLedger.recordFreeSettle({
          userId: `guest_f4fb_${i}`,
          ipBucketId: sharedBucket,
        });
      }
      const otherBucket = freeTier.guestIpBucketId(
        chatReq({
          model: FREE_MODEL,
          guestId: "guest_f4fb_zzzz",
          headers: { "x-forwarded-for": "8.8.8.8" },
        }),
        freeTier.defaultGuestSourceResolver,
      );
      assert.equal(sharedBucket, otherBucket);
      const upstreamCalls = { n: 0 };
      const deps = buildDeps({
        ledger: sharedLedger,
        upstreamCalls,
        resolveGuestSource: freeTier.defaultGuestSourceResolver,
      });
      const res = await handleChatPost(
        chatReq({
          model: FREE_MODEL,
          guestId: "guest_f4fb_zzzz",
          headers: { "x-forwarded-for": "1.2.3.4" },
        }),
        deps,
      );
      const drained = await drain(res);
      assert.equal(drained.status, 402);
      assert.equal(upstreamCalls.n, 0);
      caseLog.push({
        id: "8_shared_fallback_bounded",
        status: 402,
        code: "FREE_QUOTA_EXHAUSTED",
        upstreamCalls: 0,
        usedBefore: Q,
        usedAfter: Q,
        bucket: sharedBucket,
      });
    }

    assert.equal(caseLog.length, 8);
    // 證據輸出（報告引用）
    console.log("[sec8-f4] Q=", Q);
    console.log("[sec8-f4] cases", JSON.stringify(caseLog, null, 2));
    console.log("[sec8-f4] networkAttempts", networkAttempts.length);
  });
});
