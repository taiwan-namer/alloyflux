/**
 * wp-sec9-two-process-quota｜子程序 worker。
 * 經 handleChatPost＋LoopbackHttpSharedRateLimitBackend 存取同一 loopback 共享服務。
 * 控制面僅 127.0.0.1；非 loopback 出站計入 outboundNonLoopback。
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { issueGuestCookieValue, GUEST_COOKIE } from "../../lib/free-tier";
import { LoopbackHttpSharedRateLimitBackend } from "../../lib/sec9-loopback-shared-backend";
import type { SharedRateLimiterDeps } from "../../lib/shared-rate-limiter";

const FREE_MODEL = "gemini-3.5-flash-lite";

type ExecBody = {
  action: "exec";
  caseId: string;
  guestId: string;
  sourceId: string;
  requestCount: number;
  contentPrefix?: string;
  nowMs: number;
  windowMs: number;
  barrierId: string;
  useBarrier: boolean;
};

type WorkerResult = {
  ok: true;
  caseId: string;
  pid: number;
  workerId: string;
  statuses: number[];
  codes: string[];
  upstream: number;
  admit: number;
  reject: number;
  outboundNonLoopback: number;
};

function isLoopbackUrl(label: string): boolean {
  try {
    const u = new URL(label, "http://127.0.0.1");
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return /127\.0\.0\.1|localhost|::1/.test(label);
  }
}

async function main() {
  const workerId = process.env.SEC9_WORKER_ID || "worker";
  const serviceUrl = process.env.SEC9_SHARED_QUOTA_URL;
  if (!serviceUrl) {
    console.error("SEC9_SHARED_QUOTA_URL required");
    process.exit(2);
  }

  process.env.E2E_ISOLATION = "1";
  process.env.FREE_DAILY_MESSAGES = process.env.FREE_DAILY_MESSAGES || "2";
  process.env.APP_SECRET =
    process.env.APP_SECRET || "sec9-two-process-quota-test-secret-not-prod-32b";
  process.env.LOGIN_TRUST_PROXY_SOURCE = "0";
  process.env.SHARED_RATE_LIMIT_MODE = "shared";
  for (const k of [
    "DATABASE_URL",
    "POSTGRES_URL",
    "SUPABASE_DB_URL",
    "OAUTH_CLOUD_API_BASE",
    "NEXT_PUBLIC_APP_URL",
    "ALLOW_CLOUD_PROXY",
  ]) {
    delete process.env[k];
  }

  let outboundNonLoopback = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const label =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!isLoopbackUrl(label)) {
      outboundNonLoopback += 1;
      throw new Error(`NETWORK_GUARD: blocked non-loopback fetch → ${label}`);
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const freeTier = await import("../../lib/free-tier");
  const { handleChatPost } = await import("../../app/api/chat/route");
  const MemoryFreeTierLedger = freeTier.MemoryFreeTierLedger;

  let clockNow = Date.now();
  const clock = { now: () => clockNow };
  let ledger = new MemoryFreeTierLedger();

  function testTrustedGuestSource(req: Request): {
    sourceId: string;
    kind: "trusted" | "fallback";
  } {
    const sid = req.headers.get("x-test-trusted-source")?.trim();
    if (sid) return { sourceId: `source:trusted:${sid}`, kind: "trusted" };
    return { sourceId: "source:fallback:untrusted", kind: "fallback" };
  }

  function buildDeps(upstreamCalls: { n: number }, windowMs: number) {
    const convs = new Map<string, { userId: string }>();
    const messages = new Map<string, { role: string; content: string; model: string }[]>();
    let convSeq = 0;
    const backend = new LoopbackHttpSharedRateLimitBackend({ baseUrl: serviceUrl });
    const sharedRateLimit: SharedRateLimiterDeps = {
      mode: "shared",
      backend,
      clock,
      windowMs,
    };
    const routeChatMock: typeof import("../../lib/gateway").routeChat = async function* () {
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
        const id = `conv_${workerId}_${++convSeq}`;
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

  async function drain(res: Response): Promise<{ status: number; code?: string }> {
    const body = await res.text();
    try {
      const json = JSON.parse(body) as { code?: string };
      return { status: res.status, code: json.code };
    } catch {
      return { status: res.status };
    }
  }

  function chatReq(opts: {
    guestId: string;
    sourceId: string;
    content: string;
  }): Request {
    return new Request("http://127.0.0.1/api/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${GUEST_COOKIE}=${issueGuestCookieValue(opts.guestId)}`,
        "x-test-trusted-source": opts.sourceId,
      },
      body: JSON.stringify({
        model: FREE_MODEL,
        content: opts.content,
        webSearchMode: "off",
      }),
    });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const send = (status: number, body: unknown) => {
      const raw = JSON.stringify(body);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(raw),
      });
      res.end(raw);
    };

    void (async () => {
      try {
        if (req.method === "GET" && url.pathname === "/ready") {
          send(200, { ok: true, pid: process.pid, workerId });
          return;
        }
        if (req.method === "POST" && url.pathname === "/admin/reset-ledger") {
          ledger = new MemoryFreeTierLedger();
          freeTier.resetFreeDailyReservationsForTests();
          send(200, { ok: true });
          return;
        }
        if (req.method === "POST" && url.pathname === "/admin/set-now") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
            nowMs?: number;
          };
          clockNow = Number(body.nowMs);
          send(200, { ok: true, nowMs: clockNow });
          return;
        }
        if (req.method === "POST" && url.pathname === "/exec") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ExecBody;
          clockNow = body.nowMs;
          outboundNonLoopback = 0;
          freeTier.resetFreeDailyReservationsForTests();

          if (body.useBarrier) {
            const arrive = await fetch(`${serviceUrl}/barrier/arrive`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id: body.barrierId }),
            });
            if (!arrive.ok) {
              send(500, { error: `barrier arrive failed ${arrive.status}` });
              return;
            }
          }

          const upstreamCalls = { n: 0 };
          const deps = buildDeps(upstreamCalls, body.windowMs);
          const jobs = Array.from({ length: body.requestCount }, (_, i) =>
            handleChatPost(
              chatReq({
                guestId: body.guestId,
                sourceId: body.sourceId,
                content: `${body.contentPrefix ?? body.caseId}_${i}`,
              }),
              deps,
            ).then(drain),
          );
          const results = await Promise.all(jobs);
          const statuses = results.map((r) => r.status);
          const codes = results.map((r) => r.code || (r.status === 200 ? "OK" : "UNKNOWN"));
          const admit = statuses.filter((s) => s === 200).length;
          const reject = statuses.length - admit;
          const out: WorkerResult = {
            ok: true,
            caseId: body.caseId,
            pid: process.pid,
            workerId,
            statuses,
            codes,
            upstream: upstreamCalls.n,
            admit,
            reject,
            outboundNonLoopback,
          };
          send(200, out);
          return;
        }
        send(404, { error: "not found" });
      } catch (e) {
        send(500, { error: e instanceof Error ? e.message : String(e) });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  console.log(
    JSON.stringify({
      ok: true,
      ready: true,
      pid: process.pid,
      workerId,
      controlPort: addr.port,
      controlUrl: `http://127.0.0.1:${addr.port}`,
    }),
  );

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
