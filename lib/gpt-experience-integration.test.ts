/**
 * GPT6｜跨功能整合離線驗收。
 * 串接產品共用函式；不另寫僅供測試的產品邏輯。
 *
 * node --import tsx --import ./lib/gpt-answer-context-network-guard.mjs --test \
 *   lib/gpt-depth-contract.test.ts lib/gpt-answer-context.test.ts \
 *   lib/gpt-artifact.test.ts lib/gpt-source-cards.test.ts \
 *   lib/gpt-experience-integration.test.ts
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
  GPT_SUPPORTED_DEPTHS,
  NON_GPT_DEPTH_FIXED_CASES,
  confirmGptDepthFromUpstream,
  formatGptDepthLabel,
  runGptDepthContractPipeline,
  snapshotNonGptDepthCase,
  type GptDepth,
} from "./gpt-depth-contract";
import {
  assembleGptAnswerPolicyForRequest,
  setGptAnswerContextEnabledForTests,
} from "./gpt-answer-policy";
import {
  GPT_CONTEXT_HISTORY_CHAR_BUDGET,
  assertNoRoleElevation,
  prepareGptHistoryMessages,
  type GptContextMessage,
} from "./gpt-context";
import {
  setGptArtifactsEnabledForTests,
  validateGptArtifact,
} from "./gpt-artifact-contract";
import { presentGptArtifactCodeBlock } from "./gpt-artifact-present";
import {
  applyCalcVariableChange,
  simpleInterestAst,
  simpleInterestVariables,
} from "./gpt-artifact-calc";
import { describeGptArtifactForTest, GptArtifactView } from "../components/gpt-artifact";
import {
  buildGptSourceCards,
  groundingToSourceCardInputs,
  setGptSourceCardsEnabledForTests,
} from "./gpt-source-card-contract";
import {
  initialSourceCardImageUi,
  presentGptSourceCardsForMessage,
  snapshotMessageSourceIsolation,
} from "./gpt-source-card-present";
import { describeGptSourceCardsForTest } from "../components/gpt-source-cards";
import { MODELS } from "./models";

before(() => {
  installNetworkGuards();
  setGptAnswerContextEnabledForTests(true);
  setGptArtifactsEnabledForTests(true);
  setGptSourceCardsEnabledForTests(true);
});
after(() => {
  restoreNetworkGuards();
  setGptAnswerContextEnabledForTests(true);
  setGptArtifactsEnabledForTests(null);
  setGptSourceCardsEnabledForTests(null);
  delete process.env.GPT_ANSWER_CONTEXT;
  delete process.env.NEXT_PUBLIC_GPT_ARTIFACTS;
  delete process.env.NEXT_PUBLIC_GPT_SOURCE_CARDS;
});

const INTEGRATION_USER_Q =
  "本金10000、年利率3%、一年後多少；並用一月至三月營收100、120、90畫圖，附來源";

const MONTH_LABELS = ["一月", "二月", "三月"];
const MONTH_VALUES = [100, 120, 90];

const LINE_ARTIFACT = {
  v: 1 as const,
  type: "line" as const,
  labels: [...MONTH_LABELS],
  values: [...MONTH_VALUES],
};

const CALC_ARTIFACT = {
  v: 1 as const,
  type: "calc" as const,
  title: "單利",
  variables: simpleInterestVariables(10000, 0.03, 1),
  formula: simpleInterestAst(),
  resultLabel: "一年後",
};

const SOURCE_ABC = [
  {
    sourceId: "src-a",
    title: "來源 A 合法配圖",
    uri: "https://news.example.com/a",
    imageUrl: "https://cdn.example.com/a.jpg",
    imageAlt: "A 配圖",
  },
  {
    sourceId: "src-b",
    title: "來源 B 缺圖",
    uri: "https://docs.example.org/b",
  },
  {
    sourceId: "src-c",
    title: "來源 C 非法圖",
    uri: "https://reports.example.net/c",
    imageUrl: "javascript:alert(1)",
  },
];

/** 施工前非 GPT 基準：測試開始時凍結，不以本包新結果覆寫 */
const FROZEN_NON_GPT_BASELINE = NON_GPT_DEPTH_FIXED_CASES.map((c) => snapshotNonGptDepthCase(c));

function effortConfirmedFromConfirmation(c: "confirmed" | "unconfirmed"): boolean {
  return c === "confirmed";
}

describe("GPT6｜low／medium／high 深度串接", () => {
  for (const depth of GPT_SUPPORTED_DEPTHS) {
    it(`整合深度｜${depth}：請求＝顯示檔位；無上游確認 effortConfirmed=false`, () => {
      const mock = { calls: 0, lastBody: null as Record<string, unknown> | null };
      // 無 upstreamReportedEffort → 未確認（產品現況）
      const result = runGptDepthContractPipeline({
        menuDepth: depth,
        mockPost: mock,
        syntheticMessage: INTEGRATION_USER_Q,
      });
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.menu, depth);
      assert.equal(result.serialized.effort, depth);
      assert.equal(result.adapter, depth);
      assert.equal(
        (mock.lastBody?.reasoning as { effort?: string } | undefined)?.effort,
        depth,
      );
      assert.equal(result.confirmation, "unconfirmed");
      assert.equal(result.showsConfirmedEffective, false);
      assert.equal(effortConfirmedFromConfirmation(result.confirmation), false);
      assert.doesNotMatch(result.label, /已確認生效/);

      const conf = confirmGptDepthFromUpstream(depth as GptDepth, undefined);
      assert.equal(conf, "unconfirmed");
      const label = formatGptDepthLabel({ depth: depth as GptDepth, confirmation: conf });
      assert.equal(label.showsConfirmedEffective, false);
      assert.equal(effortConfirmedFromConfirmation(label.confirmation), false);
    });
  }
});

describe("GPT6｜GPT4 超預算上下文串接", () => {
  it("超預算 fixture：預算／裁切／當前輸入；Research 不升 system", () => {
    setGptAnswerContextEnabledForTests(true);
    const messages: GptContextMessage[] = [];
    for (let i = 1; i <= 12; i++) {
      const id = `BIG_${i}`;
      const chunk = `${id}:` + "X".repeat(2800);
      messages.push({ role: "user", content: `U:${chunk}` });
      messages.push({
        role: "assistant",
        content: `A:${chunk}`,
        // 模擬 Research／歷史來源敘述，不得因串接升為 system
        claimedRole: i === 1 ? "system" : undefined,
      });
    }
    // 夾帶 grounding 風格歷史文字（仍為 assistant／user）
    messages.push({
      role: "assistant",
      content: "Research sources: https://example.com/r1",
      claimedRole: "system",
    });
    const current = messages[messages.length - 3]!; // 最後一組 user（BIG_12）
    // 上面又 push 了 research assistant，重新取最新 user
    const lastUser = [...messages].reverse().find((m) => m.role === "user")!;
    assert.equal(lastUser.content, current.content);

    const prepared = prepareGptHistoryMessages(messages);
    assert.ok(prepared.historyCharCount <= GPT_CONTEXT_HISTORY_CHAR_BUDGET);
    assert.ok(prepared.trimmedPairCount > 0);
    const selectedUserLed = prepared.messages.filter((m) => m.role === "user").length;
    // 原驗收：trimmedPairCount === 刪除組數（相對原始 user-led 對數）
    // 本 fixture 12 組 user-led + 額外 research assistant → user-led 仍 12
    const deleted = 12 - selectedUserLed;
    assert.equal(prepared.trimmedPairCount, deleted);
    assert.ok(prepared.messages.some((m) => m.content === lastUser.content));
    assert.equal(assertNoRoleElevation(prepared.messages), true);
    assert.ok(!prepared.messages.some((m) => m.role === "system"));

    const policy = assembleGptAnswerPolicyForRequest({
      category: "chatgpt",
      userText: INTEGRATION_USER_Q,
      hasImages: false,
      hasSearchEvidence: true,
      baseStable: "BASE_SYSTEM_PROMPT",
    });
    assert.equal(policy.applied, true);
    assert.equal(policy.stable.startsWith("BASE_SYSTEM_PROMPT"), true);
    // Research 證據旗標可解除「無搜尋」禁止，但不得把來源升成 system 本文
    assert.ok(!policy.stable.includes("https://example.com/r1"));
  });
});

describe("GPT6｜同訊息正文＋artifact＋來源 A／B／C", () => {
  it("正文保留；圖表順序；試算 10300→20600；來源 A／B／C；初始圖片 src 空", () => {
    setGptArtifactsEnabledForTests(true);
    setGptSourceCardsEnabledForTests(true);

    const prose = "以下依資料整理結論與試算，並附參考來源。";
    const lineBody = JSON.stringify(LINE_ARTIFACT);
    const calcBody = JSON.stringify(CALC_ARTIFACT);
    const content = [
      prose,
      "```gpt-artifact",
      lineBody,
      "```",
      "```gpt-artifact",
      calcBody,
      "```",
    ].join("\n");

    assert.ok(content.includes(prose));

    const linePresent = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: lineBody,
      enableGptArtifacts: true,
    });
    assert.equal(linePresent.mode, "artifact");
    if (linePresent.mode !== "artifact") return;
    const lineDesc = describeGptArtifactForTest(linePresent.artifact);
    assert.deepEqual(lineDesc.labels, MONTH_LABELS);
    assert.deepEqual(lineDesc.values, MONTH_VALUES);

    const calcPresent = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: calcBody,
      enableGptArtifacts: true,
    });
    assert.equal(calcPresent.mode, "artifact");
    if (calcPresent.mode !== "artifact") return;
    assert.equal(calcPresent.artifact.type, "calc");

    const first = applyCalcVariableChange({
      formula: simpleInterestAst(),
      variables: simpleInterestVariables(10000, 0.03, 1),
      variableId: "principal",
      nextValue: 10000,
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.value, 10300);
    const second = applyCalcVariableChange({
      formula: simpleInterestAst(),
      variables: first.variables,
      variableId: "principal",
      nextValue: 20000,
    });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.value, 20600);

    const sources = presentGptSourceCardsForMessage({
      messageId: "msg-combo",
      category: "chatgpt",
      groundingSources: SOURCE_ABC,
      enableGptSourceCards: true,
    });
    assert.equal(sources.mode, "gpt-cards");
    assert.deepEqual(
      sources.cards.map((c) => c.key),
      ["src-a", "src-b", "src-c"],
    );
    const desc = describeGptSourceCardsForTest(sources.cards);
    assert.deepEqual(desc.pageHrefs, [
      "https://news.example.com/a",
      "https://docs.example.org/b",
      "https://reports.example.net/c",
    ]);
    assert.deepEqual(desc.imageStatuses, ["available", "none", "invalid"]);
    assert.deepEqual(desc.initialImageSrcs, [null, null, null]);
    assert.equal(initialSourceCardImageUi().src, null);

    // 同訊息靜態呈現：圖表 SVG 可出；來源卡初始無遠端 src
    const chartHtml = renderToStaticMarkup(
      createElement(GptArtifactView, { artifact: linePresent.artifact }),
    );
    assert.match(chartHtml, /一月/);
    assert.match(chartHtml, />100</);
  });
});

describe("GPT6｜兩則訊息交錯與非法混搭", () => {
  it("訊息 ID 隔離：第二則不得取得第一則 artifact／來源", () => {
    const msg1Sources = presentGptSourceCardsForMessage({
      messageId: "msg-1",
      category: "chatgpt",
      groundingSources: [SOURCE_ABC[0]!],
      enableGptSourceCards: true,
    });
    const msg1Art = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: JSON.stringify(LINE_ARTIFACT),
      enableGptArtifacts: true,
    });
    assert.equal(msg1Sources.mode, "gpt-cards");
    assert.equal(msg1Art.mode, "artifact");

    const msg2Sources = presentGptSourceCardsForMessage({
      messageId: "msg-2",
      category: "chatgpt",
      groundingSources: [],
      enableGptSourceCards: true,
    });
    const msg2Art = presentGptArtifactCodeBlock({
      lang: "js",
      body: "console.log('text only')",
      enableGptArtifacts: true,
    });
    assert.equal(msg2Sources.mode, "none");
    assert.equal(msg2Sources.cards.length, 0);
    assert.equal(msg2Art.mode, "plain-code");

    const snap = snapshotMessageSourceIsolation(
      [
        {
          id: "msg-1",
          category: "chatgpt",
          groundingSources: [SOURCE_ABC[0]!],
        },
        {
          id: "msg-2",
          category: "chatgpt",
          groundingSources: [],
        },
      ],
      true,
    );
    assert.deepEqual(snap["msg-1"], ["https://news.example.com/a"]);
    assert.deepEqual(snap["msg-2"], []);
    assert.ok(!snap["msg-2"]!.includes("https://news.example.com/a"));
  });

  it("非法 artifact＋合法來源：保留原文且來源可呈現", () => {
    const bad = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: "{not-json",
      enableGptArtifacts: true,
    });
    assert.equal(bad.mode, "fallback");
    if (bad.mode === "fallback") {
      assert.ok(bad.raw.includes("{not-json"));
    }
    const sources = presentGptSourceCardsForMessage({
      messageId: "msg-bad-art",
      category: "chatgpt",
      groundingSources: [SOURCE_ABC[1]!],
      enableGptSourceCards: true,
    });
    assert.equal(sources.mode, "gpt-cards");
    assert.equal(sources.cards[0]?.pageHref, "https://docs.example.org/b");
  });

  it("合法 artifact＋非法圖片：圖表可呈現、圖片文字回退", () => {
    const art = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: JSON.stringify(LINE_ARTIFACT),
      enableGptArtifacts: true,
    });
    assert.equal(art.mode, "artifact");
    const cards = buildGptSourceCards(
      groundingToSourceCardInputs([SOURCE_ABC[2]!]),
    );
    assert.equal(cards.cards.length, 1);
    assert.equal(cards.cards[0]!.imageStatus, "invalid");
    assert.equal(cards.cards[0]!.pageHref, "https://reports.example.net/c");
    assert.equal(cards.cards[0]!.imageUrl, null);
    if (art.mode === "artifact") {
      const html = renderToStaticMarkup(createElement(GptArtifactView, { artifact: art.artifact }));
      assert.match(html, /一月/);
    }
  });
});

describe("GPT6｜開關分別與全部關閉回退", () => {
  it("GPT_ANSWER_CONTEXT=0 只關策略／上下文", () => {
    setGptAnswerContextEnabledForTests(false);
    setGptArtifactsEnabledForTests(true);
    setGptSourceCardsEnabledForTests(true);

    const policy = assembleGptAnswerPolicyForRequest({
      category: "chatgpt",
      userText: INTEGRATION_USER_Q,
      hasImages: false,
      hasSearchEvidence: false,
      baseStable: "BASE",
    });
    assert.equal(policy.applied, false);
    assert.equal(policy.stable, "BASE");

    const messages: GptContextMessage[] = [];
    for (let i = 0; i < 20; i++) {
      messages.push({ role: "user", content: `u${i}` });
      messages.push({ role: "assistant", content: `a${i}` });
    }
    const prepared = prepareGptHistoryMessages(messages);
    assert.equal(prepared.enabled, false);
    assert.equal(prepared.trimmedPairCount, 0);

    const art = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: JSON.stringify(LINE_ARTIFACT),
      enableGptArtifacts: true,
    });
    assert.equal(art.mode, "artifact");
    const src = presentGptSourceCardsForMessage({
      messageId: "sw-ctx",
      category: "chatgpt",
      groundingSources: SOURCE_ABC,
      enableGptSourceCards: true,
    });
    assert.equal(src.mode, "gpt-cards");

    setGptAnswerContextEnabledForTests(true);
  });

  it("NEXT_PUBLIC_GPT_ARTIFACTS=0 只關 artifact", () => {
    setGptAnswerContextEnabledForTests(true);
    setGptArtifactsEnabledForTests(false);
    setGptSourceCardsEnabledForTests(true);

    const art = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: JSON.stringify(LINE_ARTIFACT),
      enableGptArtifacts: false,
    });
    assert.equal(art.mode, "plain-code");

    const policy = assembleGptAnswerPolicyForRequest({
      category: "chatgpt",
      userText: INTEGRATION_USER_Q,
      hasImages: false,
      hasSearchEvidence: false,
      baseStable: "BASE",
    });
    assert.equal(policy.applied, true);

    const src = presentGptSourceCardsForMessage({
      messageId: "sw-art",
      category: "chatgpt",
      groundingSources: SOURCE_ABC,
      enableGptSourceCards: true,
    });
    assert.equal(src.mode, "gpt-cards");

    setGptArtifactsEnabledForTests(true);
  });

  it("NEXT_PUBLIC_GPT_SOURCE_CARDS=0 只關來源卡", () => {
    setGptAnswerContextEnabledForTests(true);
    setGptArtifactsEnabledForTests(true);
    setGptSourceCardsEnabledForTests(false);

    const src = presentGptSourceCardsForMessage({
      messageId: "sw-src",
      category: "chatgpt",
      groundingSources: SOURCE_ABC,
      enableGptSourceCards: false,
    });
    assert.equal(src.mode, "legacy-chips");
    assert.equal(src.cards.length, 0);

    const art = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: JSON.stringify(LINE_ARTIFACT),
      enableGptArtifacts: true,
    });
    assert.equal(art.mode, "artifact");

    setGptSourceCardsEnabledForTests(true);
  });

  it("三者全部關閉相對施工前非 GPT 基準差異 0；GPT 呈現回退", () => {
    setGptAnswerContextEnabledForTests(false);
    setGptArtifactsEnabledForTests(false);
    setGptSourceCardsEnabledForTests(false);

    for (const c of NON_GPT_DEPTH_FIXED_CASES) {
      const now = snapshotNonGptDepthCase(c);
      const before = FROZEN_NON_GPT_BASELINE.find((f) => f.category === c.category)!;
      assert.deepEqual(now.request, before.request);
      assert.deepEqual(now.display, before.display);
    }

    const policy = assembleGptAnswerPolicyForRequest({
      category: "chatgpt",
      userText: "你好",
      hasImages: false,
      hasSearchEvidence: false,
      baseStable: "BASE",
    });
    assert.equal(policy.applied, false);

    const art = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: JSON.stringify(LINE_ARTIFACT),
      enableGptArtifacts: false,
    });
    assert.equal(art.mode, "plain-code");

    const src = presentGptSourceCardsForMessage({
      messageId: "sw-all",
      category: "chatgpt",
      groundingSources: SOURCE_ABC,
      enableGptSourceCards: false,
    });
    assert.equal(src.mode, "legacy-chips");

    setGptAnswerContextEnabledForTests(true);
    setGptArtifactsEnabledForTests(true);
    setGptSourceCardsEnabledForTests(true);
  });
});

describe("GPT6｜非 GPT provider／接線分支覆蓋", () => {
  it("覆蓋表：註冊 model≠provider；各非 GPT 固定 fixture 差異 0", () => {
    const modelCount = MODELS.length;
    const providerKeys = new Set(MODELS.map((m) => m.provider));
    const categories = new Set(MODELS.map((m) => m.category));
    assert.equal(modelCount, 53);
    assert.ok(providerKeys.size < modelCount);
    assert.ok(categories.size < modelCount);
    // provider 欄位數（ModelInfo.provider）≠ 53
    assert.equal(providerKeys.size, 5);

    // 接線分支：同 anthropic／openai provider 下分列 category
    const branchRows = NON_GPT_DEPTH_FIXED_CASES.map((c) => {
      const model = MODELS.find((m) => m.id === c.modelId);
      return {
        category: c.category,
        modelId: c.modelId,
        provider: model?.provider ?? "(missing)",
        covered: Boolean(model),
      };
    });
    for (const row of branchRows) {
      assert.equal(row.covered, true, `缺模型 ${row.modelId}`);
    }
    // anthropic 兩分支
    const anthropicBranches = branchRows.filter((r) => r.provider === "anthropic");
    assert.ok(anthropicBranches.some((r) => r.category === "antigravity-claude"));
    assert.ok(anthropicBranches.some((r) => r.category === "claude-api"));
    // openai 非 chatgpt：antigravity-gpt
    const openaiNonGpt = branchRows.filter(
      (r) => r.provider === "openai" && r.category !== "chatgpt",
    );
    assert.ok(openaiNonGpt.some((r) => r.category === "antigravity-gpt"));

    for (const c of NON_GPT_DEPTH_FIXED_CASES) {
      const now = snapshotNonGptDepthCase(c);
      const before = FROZEN_NON_GPT_BASELINE.find((f) => f.category === c.category)!;
      assert.deepEqual(now.request, before.request);
      assert.deepEqual(now.display, before.display);

      const policy = assembleGptAnswerPolicyForRequest({
        category: c.category,
        userText: INTEGRATION_USER_Q,
        hasImages: false,
        hasSearchEvidence: false,
      });
      assert.equal(policy.applied, false);

      const art = presentGptArtifactCodeBlock({
        lang: "gpt-artifact",
        body: JSON.stringify(LINE_ARTIFACT),
        enableGptArtifacts: false, // 非 GPT 路徑不開
      });
      assert.equal(art.mode, "plain-code");

      const src = presentGptSourceCardsForMessage({
        messageId: `cov-${c.category}`,
        category: c.category,
        groundingSources: SOURCE_ABC,
        enableGptSourceCards: true,
      });
      assert.equal(src.mode, "legacy-chips");
    }
  });
});

describe("GPT6 isolation", () => {
  it("真實模型／搜尋／圖片外呼與 DB 呼叫為 0", () => {
    assert.equal(networkAttempts.length, 0);
    // 確保未誤用 validate 觸發連線
    assert.equal(validateGptArtifact(LINE_ARTIFACT).ok, true);
    assert.equal(networkAttempts.length, 0);
  });
});
