/**
 * wp-sec8-f9-local｜F9／P-08 ZIP／文件解析／聊天並行離線驗收。
 * - 經產品 ingest*／extractZip／handleChatPost 接點；不複製防護邏輯。
 * - 合成 fixtures；攔截外連；stub DB／上游；不讀憑證、不安裝、不外連 audit。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { zipSync, strToU8 } from "fflate";
import {
  ingestOfficeAttachment,
  ingestTextAttachment,
  ingestZipAttachment,
  MAX_OFFICE_FILE_BYTES,
  MAX_TEXT_ATTACHMENT_BYTES,
} from "@/lib/attachment-ingest";
import {
  assertUncompressedBudget,
  assertZipEntryCount,
  classifyZipPath,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_FILE_BYTES,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  ZIP_EXTRACT_USES_FILESYSTEM,
} from "@/lib/zip-attachments";
import {
  MAX_CHAT_INFLIGHT_PER_IDENTITY,
  resetChatConcurrencyForTests,
} from "@/lib/chat-concurrency";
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
  process.env.APP_SECRET = "sec8-f9-test-app-secret-not-production-32b";
  process.env.LOGIN_TRUST_PROXY_SOURCE = "0";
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

type CaseRow = {
  id: string;
  expected: string;
  actual: string;
  statusOrCode: string;
  parserOrUpstream: number;
  writes: number;
  outbound: number;
};

const caseLog: CaseRow[] = [];
const FREE_MODEL = "gemini-3.5-flash-lite";
const N = MAX_CHAT_INFLIGHT_PER_IDENTITY;

function outboundSnapshot(): number {
  return networkAttempts.length;
}

function zipFile(name: string, files: Record<string, string | Uint8Array>): File {
  const encoded: Record<string, Uint8Array> = {};
  for (const [path, body] of Object.entries(files)) {
    encoded[path] = typeof body === "string" ? strToU8(body) : body;
  }
  const bytes = zipSync(encoded);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy], name, { type: "application/zip" });
}

function makeEntryMap(count: number, body = "x"): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    out[`f${String(i).padStart(3, "0")}.txt`] = `${body}${i}`;
  }
  return out;
}

describe("sec8-f9-local F9/P-08", { concurrency: false }, () => {
  let handleChatPost: typeof import("@/app/api/chat/route").handleChatPost;
  let freeTier: typeof import("@/lib/free-tier");
  let MemoryFreeTierLedger: typeof import("@/lib/free-tier").MemoryFreeTierLedger;

  before(async () => {
    freeTier = await import("@/lib/free-tier");
    ({ handleChatPost } = await import("@/app/api/chat/route"));
    MemoryFreeTierLedger = freeTier.MemoryFreeTierLedger;
    resetChatConcurrencyForTests();
    freeTier.resetFreeDailyReservationsForTests();
  });

  after(() => {
    restoreNetworkGuards();
    restoreEnv();
    resetChatConcurrencyForTests();
    freeTier.resetFreeDailyReservationsForTests();
    // eslint-disable-next-line no-console
    console.log("[sec8-f9-local caseLog]", JSON.stringify(caseLog, null, 2));
  });

  it("lists product limit constants (report source)", () => {
    const before = outboundSnapshot();
    assert.equal(MAX_ZIP_FILE_BYTES, 100 * 1024 * 1024);
    assert.equal(MAX_ZIP_ENTRIES, 100);
    assert.equal(MAX_ZIP_UNCOMPRESSED_BYTES, 200 * 1024 * 1024);
    assert.equal(MAX_OFFICE_FILE_BYTES, 8 * 1024 * 1024);
    assert.equal(MAX_TEXT_ATTACHMENT_BYTES, 2 * 1024 * 1024);
    assert.equal(N, 2);
    assert.equal(ZIP_EXTRACT_USES_FILESYSTEM, false);
    assert.equal(outboundSnapshot() - before, 0);
    caseLog.push({
      id: "limits_source",
      expected: "constants listed",
      actual: `zipFile=${MAX_ZIP_FILE_BYTES};entries=${MAX_ZIP_ENTRIES};uncomp=${MAX_ZIP_UNCOMPRESSED_BYTES};office=${MAX_OFFICE_FILE_BYTES};text=${MAX_TEXT_ATTACHMENT_BYTES};chatN=${N}`,
      statusOrCode: "n/a",
      parserOrUpstream: 0,
      writes: 0,
      outbound: 0,
    });
  });

  it("ZIP: legal small succeeds; traversal/absolute reject; outside writes 0", async () => {
    const before = outboundSnapshot();

    const legal = await ingestZipAttachment(
      zipFile("ok.zip", { "readme.txt": "hello-f9" }),
      8_000,
    );
    assert.equal(legal.ok, true);
    assert.equal(legal.status, 200);
    if (legal.ok) {
      assert.match(legal.text, /hello-f9/);
      assert.equal(legal.zip?.outsideRootWrites, 0);
    }

    const trav = await ingestZipAttachment(
      zipFile("trav.zip", { "../escape.txt": "evil" }),
      8_000,
    );
    assert.equal(trav.ok, false);
    assert.equal(trav.status, 400);
    if (!trav.ok) assert.match(trav.error, /路徑穿越|拒絕/);

    const abs = await ingestZipAttachment(
      zipFile("abs.zip", { "/abs/escape.txt": "evil" }),
      8_000,
    );
    assert.equal(abs.ok, false);
    assert.equal(abs.status, 400);
    if (!abs.ok) assert.match(abs.error, /絕對路徑|拒絕/);

    assert.equal(classifyZipPath("../escape.txt").kind, "unsafe");
    assert.equal(classifyZipPath("/abs/x.txt").kind, "unsafe");
    assert.equal(ZIP_EXTRACT_USES_FILESYSTEM, false);

    const outbound = outboundSnapshot() - before;
    assert.equal(outbound, 0);
    caseLog.push({
      id: "zip_legal_and_path",
      expected: "200 + reject traversal/absolute; writes=0",
      actual: `legal=${legal.status};trav=${trav.status};abs=${abs.status};writes=0`,
      statusOrCode: `${legal.status}/${trav.status}/${abs.status}`,
      parserOrUpstream: legal.ok ? 1 : 0,
      writes: 0,
      outbound,
    });
  });

  it("ZIP: entry count at limit OK; limit+1 rejected", async () => {
    const before = outboundSnapshot();
    assertZipEntryCount(MAX_ZIP_ENTRIES, MAX_ZIP_ENTRIES);
    assert.throws(() => assertZipEntryCount(MAX_ZIP_ENTRIES + 1, MAX_ZIP_ENTRIES), /項目數超過/);

    const atLimit = await ingestZipAttachment(
      zipFile("e100.zip", makeEntryMap(MAX_ZIP_ENTRIES)),
      500_000,
    );
    assert.equal(atLimit.ok, true);
    assert.equal(atLimit.status, 200);

    const over = await ingestZipAttachment(
      zipFile("e101.zip", makeEntryMap(MAX_ZIP_ENTRIES + 1)),
      500_000,
    );
    assert.equal(over.ok, false);
    assert.equal(over.status, 413);
    if (!over.ok) assert.match(over.error, /項目數超過|上限/);

    const outbound = outboundSnapshot() - before;
    assert.equal(outbound, 0);
    caseLog.push({
      id: "zip_entries_boundary",
      expected: `limit=${MAX_ZIP_ENTRIES} ok; +1 reject`,
      actual: `at=${atLimit.status};over=${over.status}`,
      statusOrCode: `${atLimit.status}/${over.status}`,
      parserOrUpstream: 0,
      writes: 0,
      outbound,
    });
  });

  it("ZIP: uncompressed budget at limit OK; limit+1 rejected (no zip bomb; actual bytes)", async () => {
    const before = outboundSnapshot();
    // 產品常數數值邊界（不配置 200MB）
    assertUncompressedBudget(MAX_ZIP_UNCOMPRESSED_BYTES, MAX_ZIP_UNCOMPRESSED_BYTES);
    assert.throws(
      () => assertUncompressedBudget(MAX_ZIP_UNCOMPRESSED_BYTES + 1, MAX_ZIP_UNCOMPRESSED_BYTES),
      /解壓後總量超過/,
    );

    // 受控注入：小型 fixture + 注入上限；以實際 byteLength 計（非僅宣告）
    const tinyLimit = 64;
    const atBody = "a".repeat(tinyLimit);
    const overBody = "b".repeat(tinyLimit + 1);

    const at = await ingestZipAttachment(zipFile("u-at.zip", { "a.txt": "placeholder" }), 8_000, {
      limits: { maxUncompressedBytes: tinyLimit },
      unzipEntries: () => ({ "a.txt": new TextEncoder().encode(atBody) }),
    });
    assert.equal(at.ok, true);
    assert.equal(at.status, 200);
    if (at.ok) assert.equal(at.zip?.outsideRootWrites, 0);

    const over = await ingestZipAttachment(zipFile("u-over.zip", { "a.txt": "placeholder" }), 8_000, {
      limits: { maxUncompressedBytes: tinyLimit },
      unzipEntries: () => ({ "a.txt": new TextEncoder().encode(overBody) }),
    });
    assert.equal(over.ok, false);
    assert.equal(over.status, 413);

    const outbound = outboundSnapshot() - before;
    assert.equal(outbound, 0);
    caseLog.push({
      id: "zip_uncompressed_boundary",
      expected: `prodLimit=${MAX_ZIP_UNCOMPRESSED_BYTES}; injectLimit=${tinyLimit} at/ok over/413`,
      actual: `at=${at.status};over=${over.status};gate MAX/+1 asserted`,
      statusOrCode: `${at.status}/${over.status}`,
      parserOrUpstream: 0,
      writes: 0,
      outbound,
    });
  });

  it("document ingest: legal small OK; oversize +1 byte → 413 parserCalls=0", async () => {
    const before = outboundSnapshot();

    const textOk = await ingestTextAttachment(
      new File([new TextEncoder().encode("tiny-ok")], "note.txt", { type: "text/plain" }),
    );
    assert.equal(textOk.ok, true);
    assert.equal(textOk.status, 200);

    const textOver = await ingestTextAttachment(
      new File([new Uint8Array(MAX_TEXT_ATTACHMENT_BYTES + 1)], "big.txt", { type: "text/plain" }),
      {
        readText: async () => {
          throw new Error("parser must not run");
        },
      },
    );
    assert.equal(textOver.ok, false);
    assert.equal(textOver.status, 413);
    assert.equal(textOver.parserCalls, 0);

    let officeParser = 0;
    const officeOk = await ingestOfficeAttachment(
      new File([new TextEncoder().encode("pk-fake")], "tiny.docx", {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      4_000,
      {
        extractDocxText: async () => "office-ok-body",
        onParserCall: () => {
          officeParser += 1;
        },
      },
    );
    assert.equal(officeOk.ok, true);
    assert.equal(officeOk.status, 200);
    assert.equal(officeOk.parserCalls, 1);
    assert.equal(officeParser, 1);

    let overParser = 0;
    const officeOver = await ingestOfficeAttachment(
      new File([new Uint8Array(MAX_OFFICE_FILE_BYTES + 1)], "huge.docx", {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      4_000,
      {
        extractDocxText: async () => {
          overParser += 1;
          return "should-not";
        },
        onParserCall: () => {
          overParser += 1;
        },
      },
    );
    assert.equal(officeOver.ok, false);
    assert.equal(officeOver.status, 413);
    assert.equal(officeOver.parserCalls, 0);
    assert.equal(overParser, 0);

    const outbound = outboundSnapshot() - before;
    assert.equal(outbound, 0);
    caseLog.push({
      id: "doc_size_boundary",
      expected: "legal 200; +1byte 413 parser=0",
      actual: `text=${textOk.status}/${textOver.status}:${textOver.parserCalls};office=${officeOk.status}/${officeOver.status}:${officeOver.parserCalls}`,
      statusOrCode: `413/ATTACHMENT_TOO_LARGE`,
      parserOrUpstream: 0,
      writes: 0,
      outbound,
    });
  });

  it("P-08 chat concurrency: N hold, N+1 → 429; success/error reclaim", async () => {
    resetChatConcurrencyForTests();
    freeTier.resetFreeDailyReservationsForTests();
    const before = outboundSnapshot();

    const ledger = new MemoryFreeTierLedger();
    const storeMap = new Map<string, number>();
    const resStore: freeTier.FreeDailyReservationStore = {
      get: (id) => storeMap.get(id) ?? 0,
      set: (id, n) => {
        if (n <= 0) storeMap.delete(id);
        else storeMap.set(id, n);
      },
    };
    const concMap = new Map<string, number>();
    const concStore = {
      get: (id: string) => concMap.get(id) ?? 0,
      set: (id: string, n: number) => {
        if (n <= 0) concMap.delete(id);
        else concMap.set(id, n);
      },
    };

    const guestId = "guest_f9conc0001";
    const cookie = `${GUEST_COOKIE}=${issueGuestCookieValue(guestId)}`;

    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => {
      releaseBarrier = r;
    });
    let releaseAllEntered!: () => void;
    const allEntered = new Promise<void>((r) => {
      releaseAllEntered = r;
    });
    const upstreamCalls = { n: 0 };

    const convs = new Map<string, { userId: string }>();
    const messages = new Map<string, { role: string; content: string; model: string }[]>();
    let convSeq = 0;

    function buildDeps(mode: "barrier" | "ok" | "fail") {
      const routeChatMock: typeof import("@/lib/gateway").routeChat = async function* () {
        upstreamCalls.n += 1;
        if (mode === "barrier") {
          if (upstreamCalls.n >= N) releaseAllEntered();
          await barrier;
        }
        if (mode === "fail") throw new Error("mock upstream boom");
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
        resolveGuestSource: () => ({ sourceId: "source:trusted:f9", kind: "trusted" as const }),
        getFreeDailyStatus: async (input: {
          userId: string;
          isGuest: boolean;
          ipBucketId?: string;
        }) => ledger.status(input),
        freeReservation: { store: resStore },
        chatConcurrency: { store: concStore, maxInflight: N },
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
          conversationId: string;
          content: string;
          model: string;
          freeMode?: boolean;
          userId: string;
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

    function chatReq(content: string): Request {
      return new Request("http://127.0.0.1:3000/api/chat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          "x-test-trusted-source": "f9",
        },
        body: JSON.stringify({ model: FREE_MODEL, content, webSearchMode: "off" }),
      });
    }

    const depsHold = buildDeps("barrier");
    const held = Array.from({ length: N }, (_, i) =>
      handleChatPost(chatReq(`hold-${i}`), depsHold),
    );
    await Promise.race([
      allEntered,
      new Promise((_, rej) => setTimeout(() => rej(new Error("barrier enter timeout")), 5000)),
    ]);
    assert.equal(upstreamCalls.n, N);

    const blocked = await handleChatPost(chatReq("overflow"), depsHold);
    assert.equal(blocked.status, 429);
    const blockedBody = (await blocked.json()) as { code?: string };
    assert.equal(blockedBody.code, "CHAT_CONCURRENCY_LIMIT");
    assert.equal(upstreamCalls.n, N, "N+1 must not call upstream");

    releaseBarrier();
    const heldRes = await Promise.all(held);
    for (const res of heldRes) {
      assert.equal(res.status, 200);
      await res.text();
    }

    // 成功回收後可再送 1
    const afterOk = await handleChatPost(chatReq("after-ok"), buildDeps("ok"));
    assert.equal(afterOk.status, 200);
    await afterOk.text();
    const upstreamAfterSuccess = upstreamCalls.n;

    // 錯誤路徑亦回收
    const failRes = await handleChatPost(chatReq("boom"), buildDeps("fail"));
    assert.equal(failRes.status, 200); // ndjson stream with error event
    await failRes.text();

    const again = await handleChatPost(chatReq("after-fail"), buildDeps("ok"));
    assert.equal(again.status, 200);
    await again.text();
    assert.ok(upstreamCalls.n >= upstreamAfterSuccess + 1);

    const outbound = outboundSnapshot() - before;
    assert.equal(outbound, 0);
    caseLog.push({
      id: "chat_concurrency_p08",
      expected: `N=${N} hold; N+1 429; reclaim ok/err`,
      actual: `blocked=${blocked.status}:${blockedBody.code};upstreamAtBlock=${N};finalUpstream=${upstreamCalls.n}`,
      statusOrCode: `429/CHAT_CONCURRENCY_LIMIT`,
      parserOrUpstream: upstreamCalls.n,
      writes: 0,
      outbound,
    });
  });
});
