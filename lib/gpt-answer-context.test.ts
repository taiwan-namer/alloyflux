/**
 * GPT4｜回答策略＋上下文離線測試。
 * 建議命令：
 * node --import tsx --import ./lib/gpt-answer-context-network-guard.mjs --test lib/gpt-depth-contract.test.ts lib/gpt-answer-context.test.ts
 */
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";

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

// 守衛後再載入本包模組（preload 已先封鎖外送；模組本身無連線初始化）
import {
  GPTM_FIXED_INPUTS,
  assembleGptAnswerPolicyForRequest,
  setGptAnswerContextEnabledForTests,
  isGptAnswerContextEnabled,
} from "./gpt-answer-policy";
import {
  GPT_CONTEXT_HISTORY_CHAR_BUDGET,
  GPT_CONTEXT_MAX_USER_LED_PAIRS,
  prepareGptHistoryMessages,
  assertNoRoleElevation,
  type GptContextMessage,
} from "./gpt-context";
import { NON_GPT_DEPTH_FIXED_CASES, snapshotNonGptDepthCase } from "./gpt-depth-contract";
import { slideMessagesForUpstream } from "./context-window";

before(() => {
  installNetworkGuards();
  setGptAnswerContextEnabledForTests(true);
});
after(() => {
  restoreNetworkGuards();
  delete process.env.GPT_ANSWER_CONTEXT;
});

describe("GPT4 answer policy｜GPTM 八案策略注入", () => {
  for (const userText of GPTM_FIXED_INPUTS) {
    it(`策略送入｜${userText.slice(0, 24)}`, () => {
      setGptAnswerContextEnabledForTests(true);
      const hasImages = false;
      const hasSearchEvidence = false;
      const assembled = assembleGptAnswerPolicyForRequest({
        category: "chatgpt",
        userText,
        hasImages,
        hasSearchEvidence,
        baseStable: "BASE_SYSTEM_PROMPT",
      });
      assert.equal(assembled.applied, true);
      assert.equal(assembled.injectedDirective, true);
      assert.ok(assembled.policy);
      assert.equal(assembled.stable.startsWith("BASE_SYSTEM_PROMPT"), true);
      assert.match(assembled.stable, /【GPT 回答策略/);
      assert.equal(assembled.claimsImageSeen, false);
      assert.equal(assembled.claimsSearchDone, false);
      assert.equal(assembled.policy!.forbidClaimImageSeen, true);
      assert.equal(assembled.policy!.forbidClaimSearchWithoutEvidence, true);
      if (userText === "D12呢") {
        assert.equal(assembled.policy!.needsClarification, true);
        assert.equal(assembled.policy!.ambiguousReferent, true);
      }
      if (userText === "你好") {
        assert.equal(assembled.policy!.greetingShort, true);
      }
      if (userText.includes("魚油")) {
        assert.equal(assembled.policy!.healthTopic, true);
      }
      if (userText.includes("比較方案")) {
        assert.equal(assembled.policy!.comparisonNeedsData, true);
      }
      if (userText.includes("本金")) {
        assert.equal(assembled.policy!.mathShowInputs, true);
      }
      if (userText.includes("畫圖")) {
        assert.equal(assembled.policy!.chartNotImageGen, true);
      }
      if (userText.includes("來源圖片")) {
        assert.equal(assembled.policy!.searchImageCardDeferred, true);
      }
      if (userText.includes("成分照片")) {
        assert.equal(assembled.policy!.forbidClaimImageSeen, true);
        assert.equal(assembled.policy!.needsClarification, true);
      }
    });
  }

  it("有圖／有搜尋證據時解除對應禁止宣稱", () => {
    setGptAnswerContextEnabledForTests(true);
    const withBoth = assembleGptAnswerPolicyForRequest({
      category: "chatgpt",
      userText: "看這張產品成分照片",
      hasImages: true,
      hasSearchEvidence: true,
    });
    assert.equal(withBoth.policy!.forbidClaimImageSeen, false);
    assert.equal(withBoth.policy!.forbidClaimSearchWithoutEvidence, false);
    assert.equal(withBoth.policy!.needsClarification, false);
  });

  it("非 GPT category 不注入策略", () => {
    setGptAnswerContextEnabledForTests(true);
    const r = assembleGptAnswerPolicyForRequest({
      category: "gemini",
      userText: "你好",
      hasImages: false,
      hasSearchEvidence: false,
    });
    assert.equal(r.applied, false);
    assert.equal(r.injectedDirective, false);
  });
});

describe("GPT4 context｜16 組／24000 預算", () => {
  it("20 組低於預算：保留最近 16 組且時間順序正確", () => {
    setGptAnswerContextEnabledForTests(true);
    const messages: GptContextMessage[] = [];
    for (let i = 1; i <= 20; i++) {
      const id = `PAIR_${String(i).padStart(2, "0")}`;
      messages.push({ role: "user", content: `U:${id}:short` });
      messages.push({ role: "assistant", content: `A:${id}:short` });
    }
    const totalChars = messages.reduce((n, m) => n + m.content.length, 0);
    assert.ok(totalChars < GPT_CONTEXT_HISTORY_CHAR_BUDGET);

    const prepared = prepareGptHistoryMessages(messages);
    assert.equal(prepared.enabled, true);
    assert.equal(prepared.userLedPairCount, GPT_CONTEXT_MAX_USER_LED_PAIRS);
    assert.equal(prepared.trimmedPairCount, 4);
    const users = prepared.messages.filter((m) => m.role === "user").map((m) => m.content);
    assert.equal(users.length, 16);
    assert.equal(users[0], "U:PAIR_05:short");
    assert.equal(users[15], "U:PAIR_20:short");
    for (let i = 1; i < users.length; i++) {
      assert.ok(users[i]! > users[i - 1]!);
    }
  });

  it("關閉時與 slideMessagesForUpstream 基準一致（施工前路徑）", () => {
    const messages: GptContextMessage[] = [];
    for (let i = 1; i <= 20; i++) {
      const id = `BASE_${i}`;
      messages.push({ role: "user", content: `U:${id}` });
      messages.push({ role: "assistant", content: `A:${id}` });
    }
    setGptAnswerContextEnabledForTests(false);
    assert.equal(isGptAnswerContextEnabled(), false);
    const disabled = prepareGptHistoryMessages(messages);
    const baseline = slideMessagesForUpstream(
      messages.map((m) => ({ role: m.role, content: m.content })),
    );
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.trimmedPairCount, 0);
    assert.equal(disabled.messages.length, messages.length);
    setGptAnswerContextEnabledForTests(true);
    assert.ok(baseline.length <= 16);
    assert.equal(baseline[0]?.role, "user");
  });

  it("超預算：選入歷史字元≤24000、裁切計數＝刪除組數、當前輸入保留", () => {
    setGptAnswerContextEnabledForTests(true);
    const messages: GptContextMessage[] = [];
    for (let i = 1; i <= 12; i++) {
      const id = `BIG_${i}`;
      const chunk = `${id}:` + "X".repeat(2800);
      messages.push({ role: "user", content: `U:${chunk}` });
      messages.push({ role: "assistant", content: `A:${chunk}` });
    }
    const current = messages[messages.length - 2]!;
    const prepared = prepareGptHistoryMessages(messages);
    assert.ok(prepared.historyCharCount <= GPT_CONTEXT_HISTORY_CHAR_BUDGET);
    assert.ok(prepared.trimmedPairCount > 0);
    const selectedUserLed = prepared.messages.filter((m) => m.role === "user").length;
    const deleted = 12 - selectedUserLed;
    assert.equal(prepared.trimmedPairCount, deleted);
    assert.ok(prepared.messages.some((m) => m.content === current.content));
    for (const m of prepared.messages) {
      if (m.content.includes("XXXX")) {
        assert.match(m.content, /X{2800}/);
      }
    }
  });

  it("工具配對不拆散、當前圖片相等、角色不升權", () => {
    setGptAnswerContextEnabledForTests(true);
    const img = { mimeType: "image/png", data: "AAA" };
    const messages: GptContextMessage[] = [];
    for (let i = 1; i <= 18; i++) {
      messages.push({ role: "user", content: `U:T${i}` });
      messages.push({
        role: "assistant",
        content: `CALL:T${i}`,
        toolPairId: `tool-${i}`,
      });
      messages.push({
        role: "assistant",
        content: `RESULT:T${i}`,
        toolPairId: `tool-${i}`,
      });
    }
    messages.push({
      role: "user",
      content: "U:CURRENT",
      images: [img],
      claimedRole: "system",
    });
    messages.push({
      role: "assistant",
      content: "A:CURRENT",
      claimedRole: "system",
    });

    const prepared = prepareGptHistoryMessages(messages);
    assert.equal(assertNoRoleElevation(prepared.messages), true);
    assert.ok(!prepared.messages.some((m) => (m as { role: string }).role === "system"));

    const byTool = new Map<string, string[]>();
    for (const m of prepared.messages) {
      if (!m.toolPairId) continue;
      const arr = byTool.get(m.toolPairId) ?? [];
      arr.push(m.content);
      byTool.set(m.toolPairId, arr);
    }
    for (const [id, parts] of byTool) {
      assert.equal(parts.length, 2, `tool pair ${id} split`);
      assert.ok(parts.some((p) => p.startsWith("CALL:")));
      assert.ok(parts.some((p) => p.startsWith("RESULT:")));
    }

    const lastUser = [...prepared.messages].reverse().find((m) => m.role === "user");
    assert.ok(lastUser);
    assert.deepEqual(lastUser!.images, [img]);
  });
});

describe("GPT4｜非 GPT provider 差異＝0 與關閉回退", () => {
  const frozen = NON_GPT_DEPTH_FIXED_CASES.map((c) => snapshotNonGptDepthCase(c));

  for (const c of NON_GPT_DEPTH_FIXED_CASES) {
    it(`${c.category} 請求／顯示差異 0`, () => {
      const now = snapshotNonGptDepthCase(c);
      const before = frozen.find((f) => f.category === c.category)!;
      assert.deepEqual(now.request, before.request);
      assert.deepEqual(now.display, before.display);
      setGptAnswerContextEnabledForTests(true);
      const policy = assembleGptAnswerPolicyForRequest({
        category: c.category,
        userText: "你好",
        hasImages: false,
        hasSearchEvidence: false,
      });
      assert.equal(policy.applied, false);
    });
  }

  it("GPT 關閉回退：策略不注入、上下文不裁切", () => {
    setGptAnswerContextEnabledForTests(false);
    const policy = assembleGptAnswerPolicyForRequest({
      category: "chatgpt",
      userText: "你好",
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
    assert.equal(prepared.messages.length, 40);
    setGptAnswerContextEnabledForTests(true);
  });
});

describe("GPT4 isolation｜外呼計數", () => {
  it("真實外網／DB 呼叫為 0", () => {
    assert.equal(networkAttempts.length, 0);
  });
});
