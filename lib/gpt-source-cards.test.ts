/**
 * GPT7｜安全來源圖卡離線測試。
 * node --import tsx --import ./lib/gpt-answer-context-network-guard.mjs --test \
 *   lib/gpt-depth-contract.test.ts lib/gpt-answer-context.test.ts lib/gpt-artifact.test.ts lib/gpt-source-cards.test.ts
 */
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const networkAttempts: { channel: string; detail: string }[] = [];
const originalFetch = globalThis.fetch;
const originalLookup = dns.lookup;
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
const originalNetConnect = net.connect;

function installNetworkGuards(): void {
  process.env.E2E_ISOLATION = "1";
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const label =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    networkAttempts.push({ channel: "fetch", detail: label });
    throw new Error(`NETWORK_GUARD: blocked fetch → ${label}`);
  }) as typeof fetch;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (dns as any).lookup = (...args: unknown[]) => {
    networkAttempts.push({ channel: "dns.lookup", detail: String(args[0]) });
    throw new Error("NETWORK_GUARD: blocked dns");
  };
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
  dns.lookup = originalLookup;
  http.request = originalHttpRequest;
  https.request = originalHttpsRequest;
  net.connect = originalNetConnect;
}

installNetworkGuards();

import {
  buildCardsFromToolSourcesOnly,
  buildGptSourceCards,
  enableSourceCardImageSrc,
  groundingToSourceCardInputs,
  markSourceCardImageFailed,
  setGptSourceCardsEnabledForTests,
  validatePublicHttpsUrl,
  type GptSourceCardRaw,
} from "./gpt-source-card-contract";
import {
  applyEnableSourceCardImage,
  applySourceCardImageError,
  initialSourceCardImageUi,
  presentFromModelTextOnly,
  presentGptSourceCardsForMessage,
  snapshotMessageSourceIsolation,
} from "./gpt-source-card-present";
import {
  describeGptSourceCardsForTest,
  GptSourceCardView,
  GptSourceCardsPanel,
} from "../components/gpt-source-cards";
import { NON_GPT_DEPTH_FIXED_CASES, snapshotNonGptDepthCase } from "./gpt-depth-contract";
import { setGptArtifactsEnabledForTests } from "./gpt-artifact-contract";
import { setGptAnswerContextEnabledForTests } from "./gpt-answer-policy";

before(() => {
  installNetworkGuards();
  setGptSourceCardsEnabledForTests(true);
  setGptArtifactsEnabledForTests(true);
  setGptAnswerContextEnabledForTests(true);
});
after(() => {
  restoreNetworkGuards();
  setGptSourceCardsEnabledForTests(null);
  setGptArtifactsEnabledForTests(null);
  delete process.env.GPT_ANSWER_CONTEXT;
  delete process.env.NEXT_PUBLIC_GPT_SOURCE_CARDS;
});

/** 合成搜尋結果：A 有合法圖、B 無圖、C 非法圖但合法來源頁 */
const FIXTURE_ABC: GptSourceCardRaw[] = [
  {
    sourceId: "src-a",
    title: "來源 A 合法配圖",
    pageUrl: "https://news.example.com/a",
    imageUrl: "https://cdn.example.com/a.jpg",
    imageAlt: "A 配圖",
  },
  {
    sourceId: "src-b",
    title: "來源 B 缺圖",
    pageUrl: "https://docs.example.org/b",
  },
  {
    sourceId: "src-c",
    title: "來源 C 非法圖",
    pageUrl: "https://reports.example.net/c",
    imageUrl: "javascript:alert(1)",
    imageAlt: "應被拒",
  },
];

describe("GPT7 URL 驗證", () => {
  it("接受無帳密 HTTPS；拒絕危險／私有／協定相對", () => {
    assert.equal(validatePublicHttpsUrl("https://example.com/x").ok, true);
    assert.equal(validatePublicHttpsUrl("http://example.com/x").ok, false);
    assert.equal(validatePublicHttpsUrl("javascript:alert(1)").ok, false);
    assert.equal(validatePublicHttpsUrl("data:text/html,hi").ok, false);
    assert.equal(validatePublicHttpsUrl("file:///etc/passwd").ok, false);
    assert.equal(validatePublicHttpsUrl("//evil.example/x").ok, false);
    assert.equal(validatePublicHttpsUrl("https://localhost/x").ok, false);
    assert.equal(validatePublicHttpsUrl("https://127.0.0.1/x").ok, false);
    assert.equal(validatePublicHttpsUrl("https://192.168.1.1/x").ok, false);
    assert.equal(validatePublicHttpsUrl("https://10.0.0.2/x").ok, false);
    assert.equal(validatePublicHttpsUrl("https://169.254.1.1/x").ok, false);
    assert.equal(validatePublicHttpsUrl("https://user:pass@example.com/x").ok, false);
  });
});

describe("GPT7 A／B／C 產品轉接鏈", () => {
  it("順序 A／B／C；A 保留頁／圖 URL；B／C 具名文字回退且來源頁保留", () => {
    const inputs = groundingToSourceCardInputs(
      FIXTURE_ABC.map((s) => ({
        title: s.title,
        uri: s.pageUrl,
        sourceId: s.sourceId,
        imageUrl: s.imageUrl,
        imageAlt: s.imageAlt,
      })),
    );
    const built = buildGptSourceCards(inputs);
    assert.equal(built.cards.length, 3);
    const [a, b, c] = built.cards;
    assert.equal(a.pageHref, "https://news.example.com/a");
    assert.equal(a.imageUrl, "https://cdn.example.com/a.jpg");
    assert.equal(a.imageStatus, "available");
    assert.equal(b.pageHref, "https://docs.example.org/b");
    assert.equal(b.imageUrl, null);
    assert.equal(b.imageStatus, "none");
    assert.match(b.imageFallbackReason || "", /未提供圖片/);
    assert.equal(c.pageHref, "https://reports.example.net/c");
    assert.equal(c.imageUrl, null);
    assert.equal(c.imageStatus, "invalid");
    assert.match(c.imageFallbackReason || "", /圖片 URL/);

    const present = presentGptSourceCardsForMessage({
      messageId: "msg-abc",
      category: "chatgpt",
      groundingSources: FIXTURE_ABC.map((s) => ({
        title: s.title,
        uri: s.pageUrl,
        sourceId: s.sourceId,
        imageUrl: s.imageUrl,
        imageAlt: s.imageAlt,
      })),
      enableGptSourceCards: true,
    });
    assert.equal(present.mode, "gpt-cards");
    assert.deepEqual(
      present.cards.map((x) => x.key),
      ["src-a", "src-b", "src-c"],
    );
    // 供應端限制：真實搜尋多數僅 title／uri；本包以 fixture 驗證可選欄位傳遞，不宣稱實搜已提供圖片
    const desc = describeGptSourceCardsForTest(present.cards);
    assert.deepEqual(desc.pageHrefs, [
      "https://news.example.com/a",
      "https://docs.example.org/b",
      "https://reports.example.net/c",
    ]);
    assert.deepEqual(desc.imageStatuses, ["available", "none", "invalid"]);
  });
});

describe("GPT7 空結果與模型文字不偽造", () => {
  it("空工具結果不產生來源卡", () => {
    const empty = buildCardsFromToolSourcesOnly([]);
    assert.equal(empty.cards.length, 0);
    const none = presentGptSourceCardsForMessage({
      messageId: "m0",
      category: "chatgpt",
      groundingSources: [],
      enableGptSourceCards: true,
    });
    assert.equal(none.mode, "none");
  });

  it("僅模型文字中的圖片網址不產生來源卡", () => {
    const md = "見圖 ![x](https://cdn.example.com/forge.jpg) 與 https://cdn.example.com/forge.jpg";
    const forged = presentFromModelTextOnly(md);
    assert.equal(forged.cards.length, 0);
  });

  it("兩則訊息來源不交叉", () => {
    const snap = snapshotMessageSourceIsolation(
      [
        {
          id: "msg-A",
          category: "chatgpt",
          groundingSources: [
            { title: "A1", uri: "https://a.example/1", imageUrl: "https://cdn.example.com/a1.png" },
          ],
        },
        {
          id: "msg-B",
          category: "chatgpt",
          groundingSources: [{ title: "B1", uri: "https://b.example/1" }],
        },
      ],
      true,
    );
    assert.deepEqual(snap["msg-A"], ["https://a.example/1"]);
    assert.deepEqual(snap["msg-B"], ["https://b.example/1"]);
    assert.ok(!snap["msg-A"].includes("https://b.example/1"));
    assert.ok(!snap["msg-B"].includes("https://a.example/1"));
  });
});

describe("GPT7 去重／上限／惡意文字與禁止 URL", () => {
  it("重複頁面 URL 只留首筆", () => {
    const built = buildGptSourceCards([
      { title: "首", pageUrl: "https://dup.example/x" },
      { title: "次", pageUrl: "https://dup.example/x" },
      { title: "另", pageUrl: "https://dup.example/y" },
    ]);
    assert.equal(built.cards.length, 2);
    assert.equal(built.cards[0].title, "首");
    assert.equal(built.cards[1].title, "另");
  });

  it("8 筆呈現 8；9 筆呈現 8 並有省略提示", () => {
    const eight = Array.from({ length: 8 }, (_, i) => ({
      title: `T${i}`,
      pageUrl: `https://n.example/${i}`,
    }));
    const b8 = buildGptSourceCards(eight);
    assert.equal(b8.cards.length, 8);
    assert.equal(b8.omitHint, null);

    const nine = [
      ...eight,
      { title: "T8", pageUrl: "https://n.example/8" },
    ];
    const b9 = buildGptSourceCards(nine);
    assert.equal(b9.cards.length, 8);
    assert.equal(b9.omitted, 1);
    assert.match(b9.omitHint || "", /尚有 1 筆/);
  });

  it("惡意標題不成可執行標記；禁止 URL 無可點擊／可載入目標", () => {
    const built = buildGptSourceCards([
      {
        title: `<script>alert(1)</script>`,
        pageUrl: "javascript:alert(1)",
        imageUrl: "data:image/png;base64,xx",
      },
      {
        title: "ok",
        pageUrl: "https://safe.example/ok",
        imageUrl: "file:///tmp/x.png",
      },
    ]);
    const html = renderToStaticMarkup(
      createElement(GptSourceCardsPanel, {
        messageId: "evil",
        cards: built.cards,
      }),
    );
    assert.ok(!html.includes("<script>alert(1)</script>"));
    assert.ok(html.includes("&lt;script&gt;") || html.includes("script"));
    // 禁止頁面／圖片不得成為可點／可載目標
    assert.ok(!html.includes('href="javascript:'));
    assert.ok(!html.includes('src="data:'));
    assert.ok(!html.includes('src="file:'));
    assert.ok(!html.includes('src="https://')); // 初始不設遠端 src
    for (const c of built.cards) {
      if (c.pageUrl.startsWith("javascript:")) assert.equal(c.pageHref, null);
      assert.ok(c.imageStatus === "invalid" || c.imageStatus === "none" || c.imageUrl === null);
    }
    // 合法頁仍可保留連結
    const ok = built.cards.find((c) => c.pageHref === "https://safe.example/ok");
    assert.ok(ok);
    assert.equal(ok!.imageUrl, null);
  });
});

describe("GPT7 圖片須經 UI 啟用鏈；mock 失敗回退；遠端請求 0", () => {
  it("初始 src 不含遠端；啟用後才設合法 URL；失敗回退保留來源頁", () => {
    const [a] = buildGptSourceCards([FIXTURE_ABC[0]]).cards;
    assert.equal(a.imageStatus, "available");
    let ui = initialSourceCardImageUi();
    assert.equal(ui.src, null);
    assert.equal(ui.phase, "idle");

    ui = applyEnableSourceCardImage(a, ui);
    assert.equal(ui.phase, "enabled");
    assert.equal(ui.src, "https://cdn.example.com/a.jpg");
    assert.equal(enableSourceCardImageSrc(a).src, "https://cdn.example.com/a.jpg");

    ui = applySourceCardImageError(a, ui);
    assert.equal(ui.phase, "failed");
    assert.equal(ui.src, null);

    const failedCard = markSourceCardImageFailed(a);
    assert.equal(failedCard.imageStatus, "load_failed");
    assert.equal(failedCard.pageHref, "https://news.example.com/a");

    const html = renderToStaticMarkup(createElement(GptSourceCardView, { card: a }));
    // 初始 render：佔位＋按鈕，無遠端 src
    assert.ok(html.includes("載入來源圖片"));
    assert.ok(!html.includes('src="https://cdn.example.com/a.jpg"'));
    assert.ok(html.includes("noopener noreferrer") || html.includes("noreferrer"));
    assert.ok(html.includes("https://news.example.com/a"));

    const htmlFail = renderToStaticMarkup(
      createElement(GptSourceCardView, { card: failedCard }),
    );
    assert.ok(htmlFail.includes("來源圖片載入失敗") || htmlFail.includes("載入失敗"));
    assert.ok(htmlFail.includes("https://news.example.com/a"));
  });
});

describe("GPT7 非 GPT／關閉呈現差異 0", () => {
  it("GPT 關閉與各實際非 GPT provider 固定 fixture 差異 0", () => {
    setGptSourceCardsEnabledForTests(false);
    const off = presentGptSourceCardsForMessage({
      messageId: "gpt-off",
      category: "chatgpt",
      groundingSources: FIXTURE_ABC.map((s) => ({
        title: s.title,
        uri: s.pageUrl,
        imageUrl: s.imageUrl,
      })),
      enableGptSourceCards: false,
    });
    assert.equal(off.mode, "legacy-chips");
    assert.equal(off.cards.length, 0);
    setGptSourceCardsEnabledForTests(true);

    const frozen = NON_GPT_DEPTH_FIXED_CASES.map((c) => snapshotNonGptDepthCase(c));
    for (const c of NON_GPT_DEPTH_FIXED_CASES) {
      const now = snapshotNonGptDepthCase(c);
      const before = frozen.find((f) => f.category === c.category)!;
      assert.deepEqual(now.request, before.request);
      assert.deepEqual(now.display, before.display);
      const branch = presentGptSourceCardsForMessage({
        messageId: `non-gpt-${c.category}`,
        category: c.category,
        groundingSources: FIXTURE_ABC.map((s) => ({
          title: s.title,
          uri: s.pageUrl,
          imageUrl: s.imageUrl,
        })),
        enableGptSourceCards: true,
      });
      assert.equal(branch.mode, "legacy-chips");
      assert.equal(branch.cards.length, 0);
    }
  });
});

describe("GPT7 isolation", () => {
  it("真實模型／搜尋／圖片外呼與 DB 呼叫為 0", () => {
    assert.equal(networkAttempts.length, 0);
  });
});
