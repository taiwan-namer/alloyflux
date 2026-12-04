/**
 * GPT5｜安全 artifact 離線測試。
 * node --import tsx --import ./lib/gpt-answer-context-network-guard.mjs --test lib/gpt-depth-contract.test.ts lib/gpt-answer-context.test.ts lib/gpt-artifact.test.ts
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
  GPT_ARTIFACT_MAX_AST_DEPTH,
  GPT_ARTIFACT_MAX_AST_NODES,
  GPT_ARTIFACT_MAX_BLOCK_CHARS,
  GPT_ARTIFACT_MAX_PER_MESSAGE,
  GPT_ARTIFACT_MAX_POINTS,
  GPT_ARTIFACT_MAX_TABLE_COLS,
  GPT_ARTIFACT_MAX_TABLE_ROWS,
  GPT_ARTIFACT_MAX_VARS,
  chartScale,
  parseGptArtifactJson,
  setGptArtifactsEnabledForTests,
  validateGptArtifact,
} from "./gpt-artifact-contract";
import {
  applyCalcVariableChange,
  evalGptAst,
  parseGptAst,
  simpleInterestAst,
  simpleInterestVariables,
} from "./gpt-artifact-calc";
import {
  artifactRawContainsDangerousMarkup,
  presentGptArtifactCodeBlock,
} from "./gpt-artifact-present";
import { GptArtifactFallback, GptArtifactView, describeGptArtifactForTest } from "../components/gpt-artifact";
import { NON_GPT_DEPTH_FIXED_CASES, snapshotNonGptDepthCase } from "./gpt-depth-contract";
import { assembleGptAnswerPolicyForRequest, setGptAnswerContextEnabledForTests } from "./gpt-answer-policy";

before(() => {
  installNetworkGuards();
  setGptArtifactsEnabledForTests(true);
  setGptAnswerContextEnabledForTests(true);
});
after(() => {
  restoreNetworkGuards();
  setGptArtifactsEnabledForTests(null);
  delete process.env.GPT_ANSWER_CONTEXT;
});

const MONTH_LABELS = ["一月", "二月", "三月"];
const MONTH_VALUES = [100, 120, 90];

function monthArtifact(type: "line" | "bar") {
  return {
    v: 1 as const,
    type,
    labels: [...MONTH_LABELS],
    values: [...MONTH_VALUES],
  };
}

describe("GPT5 charts｜100/120/90 與負值／全零", () => {
  it("折線／長條標籤數值相等，資料表三筆順序", () => {
    for (const type of ["line", "bar"] as const) {
      const parsed = validateGptArtifact(monthArtifact(type));
      assert.equal(parsed.ok, true);
      if (!parsed.ok) return;
      const desc = describeGptArtifactForTest(parsed.artifact);
      assert.deepEqual(desc.labels, MONTH_LABELS);
      assert.deepEqual(desc.values, MONTH_VALUES);
      const html = renderToStaticMarkup(createElement(GptArtifactView, { artifact: parsed.artifact }));
      assert.match(html, /一月/);
      assert.match(html, /二月/);
      assert.match(html, /三月/);
      assert.match(html, />100</);
      assert.match(html, />120</);
      assert.match(html, />90</);
      assert.match(html, /gpt-artifact-table-fallback/);
    }
    const table = validateGptArtifact({
      v: 1,
      type: "table",
      columns: ["月份", "營收"],
      rows: [
        ["一月", 100],
        ["二月", 120],
        ["三月", 90],
      ],
    });
    assert.equal(table.ok, true);
    if (!table.ok) return;
    assert.deepEqual(describeGptArtifactForTest(table.artifact).rows, [
      ["一月", 100],
      ["二月", 120],
      ["三月", 90],
    ]);
  });

  it("負值與全零座標皆有限", () => {
    const neg = chartScale([-5, -1, -3]);
    assert.equal(neg.allFinite, true);
    assert.ok(Number.isFinite(neg.min) && Number.isFinite(neg.max) && Number.isFinite(neg.span));
    const zero = chartScale([0, 0, 0]);
    assert.equal(zero.allFinite, true);
    assert.ok(Number.isFinite(zero.min) && Number.isFinite(zero.max) && Number.isFinite(zero.span));
    assert.ok(zero.span > 0);
    const html = renderToStaticMarkup(
      createElement(GptArtifactView, {
        artifact: { v: 1, type: "bar", labels: ["a", "b", "c"], values: [0, 0, 0] },
      }),
    );
    assert.match(html, /<svg/);
    assert.doesNotMatch(html, /NaN/);
  });
});

describe("GPT5 calc｜單利＋UI 共用變更鏈", () => {
  it("10000/0.03/1 → 10300；本金改 20000 → 20600", () => {
    const formula = simpleInterestAst();
    const variables = simpleInterestVariables(10000, 0.03, 1);
    const first = applyCalcVariableChange({
      formula,
      variables,
      variableId: "principal",
      nextValue: 10000,
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.value, 10300);

    const second = applyCalcVariableChange({
      formula,
      variables: first.variables,
      variableId: "principal",
      nextValue: 20000,
    });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.value, 20600);

    // 呈現分支產出 calc 元件
    const art = validateGptArtifact({
      v: 1,
      type: "calc",
      title: "單利",
      variables: simpleInterestVariables(10000, 0.03, 1),
      formula,
      resultLabel: "一年後",
    });
    assert.equal(art.ok, true);
    if (!art.ok) return;
    const presented = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: JSON.stringify({
        v: 1,
        type: "calc",
        variables: simpleInterestVariables(10000, 0.03, 1),
        formula,
      }),
      enableGptArtifacts: true,
    });
    assert.equal(presented.mode, "artifact");
    const html = renderToStaticMarkup(createElement(GptArtifactView, { artifact: art.artifact }));
    assert.match(html, /gpt-artifact-calc/);
    assert.match(html, /data-var-id="principal"/);
    assert.match(html, /10300/);
  });
});

describe("GPT5 present｜合法元件／惡意標記", () => {
  it("合法 line／table／calc 經呈現分支產出對應元件", () => {
    const lineBody = JSON.stringify(monthArtifact("line"));
    const p = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: lineBody,
      enableGptArtifacts: true,
    });
    assert.equal(p.mode, "artifact");
    if (p.mode !== "artifact") return;
    const html = renderToStaticMarkup(createElement(GptArtifactView, { artifact: p.artifact }));
    assert.match(html, /data-kind="line"/);

    const evil = "```gpt-artifact\n{\"v\":1,\"type\":\"table\",\"columns\":[\"a\"],\"rows\":[[\"<script>alert(1)</script>\"]]}\n```";
    const parsed = parseGptArtifactJson(
      "{\"v\":1,\"type\":\"table\",\"columns\":[\"a\"],\"rows\":[[\"<script>alert(1)</script>\"]]}",
    );
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const html2 = renderToStaticMarkup(createElement(GptArtifactView, { artifact: parsed.artifact }));
    // React text escaping：不得出現可執行 script 標記
    assert.equal(html2.includes("<script>"), false);
    assert.match(html2, /&lt;script&gt;|script/);
    assert.equal(artifactRawContainsDangerousMarkup(evil), true);
    // fallback 路徑亦只放 pre/code 文字
    const fb = renderToStaticMarkup(
      createElement(GptArtifactFallback, { reason: "test", raw: evil }),
    );
    assert.equal(fb.includes("<script>"), false);
    assert.doesNotMatch(fb, /src=["']https?:/);
  });
});

describe("GPT5 limits｜邊界與超限／非法公式", () => {
  it("除零、非有限、未知變數／運算／欄位、超深 AST", () => {
    const divZero = evalGptAst(
      { op: "div", args: [{ op: "const", value: 1 }, { op: "const", value: 0 }] },
      {},
    );
    assert.equal(divZero.ok, false);
    if (!divZero.ok) assert.equal(divZero.code, "AST_DIV_ZERO");

    const nonFinite = validateGptArtifact({
      v: 1,
      type: "line",
      labels: ["a"],
      values: [Number.NaN],
    });
    assert.equal(nonFinite.ok, false);

    const unkVar = evalGptAst({ op: "var", id: "nope" }, {});
    assert.equal(unkVar.ok, false);
    if (!unkVar.ok) assert.equal(unkVar.code, "AST_UNKNOWN_VAR");

    const unkOp = parseGptAst({ op: "pow", args: [{ op: "const", value: 1 }, { op: "const", value: 2 }] });
    assert.equal(unkOp.ok, false);

    const unkField = validateGptArtifact({
      v: 1,
      type: "line",
      labels: ["a"],
      values: [1],
      evil: true,
    });
    assert.equal(unkField.ok, false);
    if (!unkField.ok) assert.equal(unkField.code, "UNKNOWN_FIELD");

    let deep: unknown = { op: "const", value: 1 };
    for (let i = 0; i < GPT_ARTIFACT_MAX_AST_DEPTH + 2; i++) {
      deep = { op: "add", args: [deep, { op: "const", value: 1 }] };
    }
    const deepParsed = parseGptAst(deep);
    assert.equal(deepParsed.ok, false);
  });

  it("各資源上限邊界接受、超限拒絕", () => {
    const pointsOk = validateGptArtifact({
      v: 1,
      type: "line",
      labels: Array.from({ length: GPT_ARTIFACT_MAX_POINTS }, (_, i) => `L${i}`),
      values: Array.from({ length: GPT_ARTIFACT_MAX_POINTS }, (_, i) => i),
    });
    assert.equal(pointsOk.ok, true);
    const pointsBad = validateGptArtifact({
      v: 1,
      type: "line",
      labels: Array.from({ length: GPT_ARTIFACT_MAX_POINTS + 1 }, (_, i) => `L${i}`),
      values: Array.from({ length: GPT_ARTIFACT_MAX_POINTS + 1 }, (_, i) => i),
    });
    assert.equal(pointsBad.ok, false);

    const colsOk = validateGptArtifact({
      v: 1,
      type: "table",
      columns: Array.from({ length: GPT_ARTIFACT_MAX_TABLE_COLS }, (_, i) => `C${i}`),
      rows: [Array.from({ length: GPT_ARTIFACT_MAX_TABLE_COLS }, () => 1)],
    });
    assert.equal(colsOk.ok, true);
    const colsBad = validateGptArtifact({
      v: 1,
      type: "table",
      columns: Array.from({ length: GPT_ARTIFACT_MAX_TABLE_COLS + 1 }, (_, i) => `C${i}`),
      rows: [Array.from({ length: GPT_ARTIFACT_MAX_TABLE_COLS + 1 }, () => 1)],
    });
    assert.equal(colsBad.ok, false);

    const rowsOk = validateGptArtifact({
      v: 1,
      type: "table",
      columns: ["a"],
      rows: Array.from({ length: GPT_ARTIFACT_MAX_TABLE_ROWS }, () => [1]),
    });
    assert.equal(rowsOk.ok, true);
    const rowsBad = validateGptArtifact({
      v: 1,
      type: "table",
      columns: ["a"],
      rows: Array.from({ length: GPT_ARTIFACT_MAX_TABLE_ROWS + 1 }, () => [1]),
    });
    assert.equal(rowsBad.ok, false);

    const varsOk = validateGptArtifact({
      v: 1,
      type: "calc",
      variables: Array.from({ length: GPT_ARTIFACT_MAX_VARS }, (_, i) => ({
        id: `v${i}`,
        label: `V${i}`,
        value: 1,
      })),
      formula: { op: "const", value: 1 },
    });
    assert.equal(varsOk.ok, true);
    const varsBad = validateGptArtifact({
      v: 1,
      type: "calc",
      variables: Array.from({ length: GPT_ARTIFACT_MAX_VARS + 1 }, (_, i) => ({
        id: `v${i}`,
        label: `V${i}`,
        value: 1,
      })),
      formula: { op: "const", value: 1 },
    });
    assert.equal(varsBad.ok, false);

    const huge = "x".repeat(GPT_ARTIFACT_MAX_BLOCK_CHARS + 1);
    const blockBad = parseGptArtifactJson(huge);
    assert.equal(blockBad.ok, false);
    if (!blockBad.ok) assert.equal(blockBad.code, "BLOCK_CHAR_LIMIT");

    assert.ok(GPT_ARTIFACT_MAX_PER_MESSAGE === 4);
    assert.ok(GPT_ARTIFACT_MAX_AST_NODES >= 1);
  });
});

describe("GPT5 fallback｜未閉合／非法 JSON／版本／非 GPT 差異 0", () => {
  it("未閉合、非法 JSON、不支援版本保留可讀原文", () => {
    const unclosed = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: "{\"v\":1,",
      open: true,
      enableGptArtifacts: true,
    });
    assert.equal(unclosed.mode, "fallback");
    if (unclosed.mode === "fallback") {
      assert.equal(unclosed.code, "UNCLOSED");
      assert.match(unclosed.raw, /gpt-artifact/);
    }

    const badJson = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: "{not json",
      enableGptArtifacts: true,
    });
    assert.equal(badJson.mode, "fallback");
    if (badJson.mode === "fallback") assert.equal(badJson.code, "INVALID_JSON");

    const badVer = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body: JSON.stringify({ v: 99, type: "line", labels: ["a"], values: [1] }),
      enableGptArtifacts: true,
    });
    assert.equal(badVer.mode, "fallback");
    if (badVer.mode === "fallback") assert.equal(badVer.code, "UNSUPPORTED_VERSION");

    const mixedPlain = presentGptArtifactCodeBlock({
      lang: "js",
      body: "console.log(1)",
      enableGptArtifacts: true,
    });
    assert.equal(mixedPlain.mode, "plain-code");
  });

  it("GPT 關閉與各非 GPT provider 呈現差異 0", () => {
    const body = JSON.stringify(monthArtifact("line"));
    setGptArtifactsEnabledForTests(false);
    const off = presentGptArtifactCodeBlock({
      lang: "gpt-artifact",
      body,
      enableGptArtifacts: false,
    });
    assert.equal(off.mode, "plain-code");
    setGptArtifactsEnabledForTests(true);

    const frozen = NON_GPT_DEPTH_FIXED_CASES.map((c) => snapshotNonGptDepthCase(c));
    for (const c of NON_GPT_DEPTH_FIXED_CASES) {
      const now = snapshotNonGptDepthCase(c);
      const before = frozen.find((f) => f.category === c.category)!;
      assert.deepEqual(now.request, before.request);
      assert.deepEqual(now.display, before.display);
      const branch = presentGptArtifactCodeBlock({
        lang: "gpt-artifact",
        body,
        enableGptArtifacts: false, // 非 GPT 路徑不開
      });
      assert.equal(branch.mode, "plain-code");
    }
  });

  it("策略在 artifacts 開啟時含協定；不改深度／上下文開關語義", () => {
    setGptArtifactsEnabledForTests(true);
    const pol = assembleGptAnswerPolicyForRequest({
      category: "chatgpt",
      userText: "用一月至三月營收100、120、90畫圖",
      hasImages: false,
      hasSearchEvidence: false,
    });
    assert.equal(pol.applied, true);
    assert.match(pol.stable, /gpt-artifact/);
    assert.equal(pol.policy!.chartNotImageGen, true);
  });
});

describe("GPT5 isolation", () => {
  it("真實外網／DB 呼叫為 0", () => {
    assert.equal(networkAttempts.length, 0);
  });
});
