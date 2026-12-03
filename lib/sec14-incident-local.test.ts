/**
 * wp-sec14-incident-local｜事故處置本機演練（離線）。
 * 合成身分／金鑰／mock 上游；呼叫產品函式；不複製防護邏輯；不改產品／政策。
 * 案1：無「高成本功能緊急關閉」可隔離接點→具名 skip（不以額度耗盡冒充）。
 * 案2：撤銷舊鑰＋建立替代（不以復活撤銷鑰復原）— user-api-key-lifecycle。
 * 案3：共享限流後端故障 fail-closed→503；移除故障後恢復— handleChatPost＋SharedRateLimitBackend。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { after, before, describe, it } from "node:test";
import { issueGuestCookieValue, GUEST_COOKIE } from "@/lib/free-tier";
import {
  SyntheticSharedRateLimitBackend,
  type SharedRateLimiterDeps,
} from "@/lib/shared-rate-limiter";
import {
  createHashedUserApiKey,
  createMemoryUserApiKeyStore,
  revokeUserApiKey,
  verifyPresentedUserApiKey,
} from "@/lib/user-api-key-lifecycle";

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
    "USER_API_KEY_PLAINTEXT_COMPAT",
  ] as const;
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  const prevAppSecret = process.env.APP_SECRET;
  process.env.E2E_ISOLATION = "1";
  process.env.APP_SECRET = "sec14-incident-local-app-secret-not-prod-32b";
  process.env.LOGIN_TRUST_PROXY_SOURCE = "0";
  process.env.FREE_DAILY_MESSAGES = "20";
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
  result: "pass" | "fail" | "skip";
  expected: string;
  actual: string;
  upstreamDelta?: number;
  writesDelta?: number;
  ms: number;
  networkAttempts: number;
  skipReason?: string;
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

describe("sec14 incident local", { concurrency: false }, () => {
  let handleChatPost: typeof import("@/app/api/chat/route").handleChatPost;
  let freeTier: typeof import("@/lib/free-tier");
  let MemoryFreeTierLedger: typeof import("@/lib/free-tier").MemoryFreeTierLedger;

  before(async () => {
    freeTier = await import("@/lib/free-tier");
    ({ handleChatPost } = await import("@/app/api/chat/route"));
    MemoryFreeTierLedger = freeTier.MemoryFreeTierLedger;
  });

  after(async () => {
    restoreNetworkGuards();
    restoreEnv();
    freeTier.resetFreeDailyReservationsForTests();
    const { resetChatConcurrencyForTests } = await import("@/lib/chat-concurrency");
    resetChatConcurrencyForTests();
    console.log("[sec14] cases=", caseLog.length, "networkAttempts=", networkAttempts.length);
    for (const row of caseLog) console.log(JSON.stringify(row));
  });

  /**
   * 案1｜高成本功能緊急關閉
   * 盤點：倉庫無 maintenance／kill-switch／關訪客可隔離產品接點（sec10 標緊急關訪客未確認）。
   * sources.enabled／accepting_jobs／額度耗盡≠本包定義之「功能控制緊急關閉」。
   * → 具名 skip；不以 FREE_QUOTA_EXHAUSTED 冒充。
   */
  it(
    "I1 feature emergency off control",
    {
      skip: "no isolatable high-cost feature enable/disable product control (not quota exhaustion; not sources.enabled alone)",
    },
    () => {
      /* skip body unused */
    },
  );

  it("I1 skip recorded + I2 key revoke/replace + I3 shared fail-closed", async () => {
    // 記錄案1 skip（node:test skip 計數另列；此處寫入報告用 caseLog）
    caseLog.push({
      id: "I1_FEATURE_EMERGENCY_OFF",
      result: "skip",
      expected: "on_ok;off_reject_upstream0;restore_ok",
      actual: "skipped",
      ms: 0,
      networkAttempts: 0,
      skipReason:
        "no isolatable high-cost feature kill-switch; refuse to use FREE_QUOTA_EXHAUSTED as emergency off (sec10 緊急關訪客未確認)",
    });

    // ========== I2 fixture（執行前）==========
    // 契約：sec13／F7 createHashedUserApiKey／revokeUserApiKey／verifyPresentedUserApiKey
    // 輸入：建 key_inc_old → 驗證 ok → 撤銷 → old revoked → 建 key_inc_new → new ok、old 仍 revoked
    // 預期：不以復活舊鑰復原；writes：create+revoke+create
    {
      networkAttempts.length = 0;
      const t0 = performance.now();
      const store = createMemoryUserApiKeyStore();
      const w0 = store.writes;
      const old = await createHashedUserApiKey(store, {
        userId: "u_sec14",
        id: "key_inc_old",
        label: "incident-old",
        now: 1000,
      });
      const vBefore = await verifyPresentedUserApiKey(store, old.apiKeyOnce);
      assert.equal(vBefore.ok, true);

      const rev = await revokeUserApiKey(store, "u_sec14", "key_inc_old", { now: 2000 });
      assert.equal(rev.revoked, true);
      const vRevoked = await verifyPresentedUserApiKey(store, old.apiKeyOnce);
      assert.equal(vRevoked.ok, false);
      if (!vRevoked.ok) assert.equal(vRevoked.reason, "revoked");

      const neu = await createHashedUserApiKey(store, {
        userId: "u_sec14",
        id: "key_inc_new",
        label: "incident-new",
        now: 3000,
      });
      const vNew = await verifyPresentedUserApiKey(store, neu.apiKeyOnce);
      const vOldStill = await verifyPresentedUserApiKey(store, old.apiKeyOnce);
      assert.equal(vNew.ok, true);
      assert.equal(vOldStill.ok, false);
      if (!vOldStill.ok) assert.equal(vOldStill.reason, "revoked");
      // 明確：不呼叫任何「un-revoke／復活」路徑
      const ms = performance.now() - t0;
      assert.equal(networkAttempts.length, 0);
      caseLog.push({
        id: "I2_REVOKE_THEN_REPLACE_KEY",
        result: "pass",
        expected: "old_ok;after_rev_revoked;new_ok;old_still_revoked;no_unrevoke",
        actual: `before=${vBefore.ok};rev=${rev.revoked};afterOld=${!vRevoked.ok ? vRevoked.reason : "ok"};new=${vNew.ok};oldStill=${!vOldStill.ok ? vOldStill.reason : "ok"}`,
        writesDelta: store.writes - w0,
        ms: Math.round(ms * 1000) / 1000,
        networkAttempts: networkAttempts.length,
      });
    }

    // ========== I3 fixture（執行前）==========
    // 契約：sec8_shared_limiter／sec9_two_process 案4；handleChatPost＋shared mode
    // 故障：backend=null → 503 SHARED_RATE_LIMIT_UNAVAILABLE；upstreamΔ=0；不退回本地額度
    // 恢復：注入 SyntheticSharedRateLimitBackend → 同請求 200；upstream+1
    // 不新增 fallback 政策
    {
      networkAttempts.length = 0;
      freeTier.resetFreeDailyReservationsForTests();
      const t0 = performance.now();
      const ledger = new MemoryFreeTierLedger();
      const upstreamCalls = { n: 0 };
      const guestId = "guest_sec14_fault";
      const headers = { "x-test-trusted-source": "sec14-fault" };

      const convs = new Map<string, { userId: string }>();
      const messages = new Map<string, { role: string; content: string; model: string }[]>();
      let convSeq = 0;

      function buildDeps(sharedRateLimit: SharedRateLimiterDeps) {
        const routeChatMock: typeof import("@/lib/gateway").routeChat = async function* () {
          upstreamCalls.n += 1;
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
          resolveGuestSource: testTrustedGuestSource,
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
          sharedRateLimit,
          chatConcurrency: { maxInflight: 32 },
        } as const;
      }

      function chatReq(): Request {
        return new Request("http://127.0.0.1:3000/api/chat", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `${GUEST_COOKIE}=${issueGuestCookieValue(guestId)}`,
            ...headers,
          },
          body: JSON.stringify({
            model: FREE_MODEL,
            content: "sec14-incident-ping",
            webSearchMode: "off",
          }),
        });
      }

      async function drain(res: Response) {
        const body = await res.text();
        let json: unknown;
        try {
          json = JSON.parse(body);
        } catch {
          json = undefined;
        }
        return { status: res.status, json };
      }

      // 故障注入：shared＋backend null
      const n0 = upstreamCalls.n;
      const faultDeps = buildDeps({
        mode: "shared",
        backend: null,
        windowMs: 60_000,
      });
      const faultRes = await handleChatPost(chatReq(), faultDeps).then(drain);
      const upstreamFaultDelta = upstreamCalls.n - n0;
      assert.equal(faultRes.status, 503);
      assert.equal((faultRes.json as { code?: string })?.code, "SHARED_RATE_LIMIT_UNAVAILABLE");
      assert.equal(upstreamFaultDelta, 0);

      // 移除故障：合成後端
      const n1 = upstreamCalls.n;
      const okBackend = new SyntheticSharedRateLimitBackend();
      const okDeps = buildDeps({
        mode: "shared",
        backend: okBackend,
        windowMs: 60_000,
      });
      const okRes = await handleChatPost(chatReq(), okDeps).then(drain);
      const upstreamOkDelta = upstreamCalls.n - n1;
      assert.equal(okRes.status, 200);
      assert.equal(upstreamOkDelta, 1);
      assert.equal(networkAttempts.length, 0);

      const ms = performance.now() - t0;
      caseLog.push({
        id: "I3_SHARED_LIMITER_FAIL_CLOSED_THEN_RESTORE",
        result: "pass",
        expected: "fault_503_SHARED_RATE_LIMIT_UNAVAILABLE_up0;restore_200_up1",
        actual: `fault=${faultRes.status}/${(faultRes.json as { code?: string })?.code}/upΔ=${upstreamFaultDelta};restore=${okRes.status}/upΔ=${upstreamOkDelta}`,
        upstreamDelta: upstreamFaultDelta + upstreamOkDelta,
        ms: Math.round(ms * 1000) / 1000,
        networkAttempts: networkAttempts.length,
      });
    }

    assert.equal(networkAttempts.length, 0, JSON.stringify(networkAttempts));
  });
});
