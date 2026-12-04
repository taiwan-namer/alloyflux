/**
 * GPT5｜gpt-artifact 版本化文字協定（本機 fenced JSON；非上游 json_schema）。
 */

import {
  GPT_ARTIFACT_MAX_AST_DEPTH,
  GPT_ARTIFACT_MAX_AST_NODES,
  parseGptAst,
  type GptAstNode,
  type GptCalcVariable,
} from "./gpt-artifact-calc";

export { GPT_ARTIFACT_MAX_AST_DEPTH, GPT_ARTIFACT_MAX_AST_NODES };

export const GPT_ARTIFACT_VERSION = 1;
export const GPT_ARTIFACT_LANG = "gpt-artifact";

export const GPT_ARTIFACT_MAX_PER_MESSAGE = 4;
export const GPT_ARTIFACT_MAX_BLOCK_CHARS = 32_768;
export const GPT_ARTIFACT_MAX_POINTS = 200;
export const GPT_ARTIFACT_MAX_TABLE_ROWS = 200;
export const GPT_ARTIFACT_MAX_TABLE_COLS = 12;
export const GPT_ARTIFACT_MAX_VARS = 12;

/** 測試可覆寫；未設定時預設開啟（仍僅 GPT 呈現分支使用） */
let artifactsTestOverride: boolean | null = null;

export function setGptArtifactsEnabledForTests(enabled: boolean | null): void {
  artifactsTestOverride = enabled;
}

/**
 * NEXT_PUBLIC_GPT_ARTIFACTS=0 → 關閉。
 * 未設定 → true（僅呼叫端在 GPT 分支啟用）。
 * Client bundle 需重新建置才吃到 NEXT_PUBLIC_* 變更。
 */
export function isGptArtifactsEnabled(): boolean {
  if (artifactsTestOverride !== null) return artifactsTestOverride;
  if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_GPT_ARTIFACTS === "0") {
    return false;
  }
  return true;
}

export type GptArtifactType = "line" | "bar" | "table" | "calc";

export type GptArtifactLineBar = {
  v: 1;
  type: "line" | "bar";
  title?: string;
  labels: string[];
  values: number[];
};

export type GptArtifactTable = {
  v: 1;
  type: "table";
  title?: string;
  columns: string[];
  rows: (string | number)[][];
};

export type GptArtifactCalc = {
  v: 1;
  type: "calc";
  title?: string;
  variables: GptCalcVariable[];
  formula: GptAstNode;
  resultLabel?: string;
};

export type GptArtifact = GptArtifactLineBar | GptArtifactTable | GptArtifactCalc;

export type GptArtifactParseOk = {
  ok: true;
  artifact: GptArtifact;
};

export type GptArtifactParseErr = {
  ok: false;
  code: string;
  message: string;
};

export type GptArtifactParseResult = GptArtifactParseOk | GptArtifactParseErr;

function isFiniteNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: Set<string>): GptArtifactParseErr | null {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      return { ok: false, code: "UNKNOWN_FIELD", message: `未知欄位：${k}` };
    }
  }
  return null;
}

export function validateGptArtifact(raw: unknown): GptArtifactParseResult {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "NOT_OBJECT", message: "artifact 必須為 JSON 物件" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.v !== GPT_ARTIFACT_VERSION) {
    return {
      ok: false,
      code: "UNSUPPORTED_VERSION",
      message: `不支援的版本：${String(obj.v)}（僅 v=${GPT_ARTIFACT_VERSION}）`,
    };
  }
  const type = obj.type;
  if (type !== "line" && type !== "bar" && type !== "table" && type !== "calc") {
    return { ok: false, code: "UNKNOWN_TYPE", message: `不支援的 type：${String(type)}` };
  }

  if (type === "line" || type === "bar") {
    const bad = rejectUnknownKeys(obj, new Set(["v", "type", "title", "labels", "values"]));
    if (bad) return bad;
    if (obj.title != null && typeof obj.title !== "string") {
      return { ok: false, code: "BAD_TITLE", message: "title 必須為字串" };
    }
    if (!Array.isArray(obj.labels) || !Array.isArray(obj.values)) {
      return { ok: false, code: "BAD_SERIES", message: "labels／values 必須為陣列" };
    }
    if (obj.labels.length !== obj.values.length) {
      return { ok: false, code: "SERIES_MISMATCH", message: "labels 與 values 長度須相等" };
    }
    if (obj.labels.length === 0) {
      return { ok: false, code: "EMPTY_SERIES", message: "資料點不可為空" };
    }
    if (obj.labels.length > GPT_ARTIFACT_MAX_POINTS) {
      return {
        ok: false,
        code: "POINTS_LIMIT",
        message: `資料點超過上限 ${GPT_ARTIFACT_MAX_POINTS}`,
      };
    }
    for (const lab of obj.labels) {
      if (typeof lab !== "string") {
        return { ok: false, code: "BAD_LABEL", message: "labels 項必須為字串" };
      }
    }
    const values: number[] = [];
    for (const val of obj.values) {
      if (!isFiniteNumber(val)) {
        return { ok: false, code: "NON_FINITE", message: "values 必須為有限數值" };
      }
      values.push(val);
    }
    return {
      ok: true,
      artifact: {
        v: 1,
        type,
        title: typeof obj.title === "string" ? obj.title : undefined,
        labels: obj.labels as string[],
        values,
      },
    };
  }

  if (type === "table") {
    const bad = rejectUnknownKeys(obj, new Set(["v", "type", "title", "columns", "rows"]));
    if (bad) return bad;
    if (!Array.isArray(obj.columns) || !Array.isArray(obj.rows)) {
      return { ok: false, code: "BAD_TABLE", message: "columns／rows 必須為陣列" };
    }
    if (obj.columns.length === 0 || obj.columns.length > GPT_ARTIFACT_MAX_TABLE_COLS) {
      return {
        ok: false,
        code: "COLS_LIMIT",
        message: `欄數須為 1..${GPT_ARTIFACT_MAX_TABLE_COLS}`,
      };
    }
    if (obj.rows.length === 0 || obj.rows.length > GPT_ARTIFACT_MAX_TABLE_ROWS) {
      return {
        ok: false,
        code: "ROWS_LIMIT",
        message: `列數須為 1..${GPT_ARTIFACT_MAX_TABLE_ROWS}`,
      };
    }
    for (const c of obj.columns) {
      if (typeof c !== "string") {
        return { ok: false, code: "BAD_COLUMN", message: "columns 項必須為字串" };
      }
    }
    const rows: (string | number)[][] = [];
    for (const row of obj.rows) {
      if (!Array.isArray(row) || row.length !== obj.columns.length) {
        return { ok: false, code: "ROW_WIDTH", message: "每列長度須等於欄數" };
      }
      const cells: (string | number)[] = [];
      for (const cell of row) {
        if (typeof cell === "string") cells.push(cell);
        else if (isFiniteNumber(cell)) cells.push(cell);
        else return { ok: false, code: "BAD_CELL", message: "儲存格僅允許字串或有限數值" };
      }
      rows.push(cells);
    }
    return {
      ok: true,
      artifact: {
        v: 1,
        type: "table",
        title: typeof obj.title === "string" ? obj.title : undefined,
        columns: obj.columns as string[],
        rows,
      },
    };
  }

  // calc
  const bad = rejectUnknownKeys(
    obj,
    new Set(["v", "type", "title", "variables", "formula", "resultLabel"]),
  );
  if (bad) return bad;
  if (!Array.isArray(obj.variables)) {
    return { ok: false, code: "BAD_VARS", message: "variables 必須為陣列" };
  }
  if (obj.variables.length === 0 || obj.variables.length > GPT_ARTIFACT_MAX_VARS) {
    return {
      ok: false,
      code: "VARS_LIMIT",
      message: `變數數須為 1..${GPT_ARTIFACT_MAX_VARS}`,
    };
  }
  const variables: GptCalcVariable[] = [];
  const seen = new Set<string>();
  for (const rawVar of obj.variables) {
    if (!rawVar || typeof rawVar !== "object" || Array.isArray(rawVar)) {
      return { ok: false, code: "BAD_VAR", message: "變數必須為物件" };
    }
    const v = rawVar as Record<string, unknown>;
    const vBad = rejectUnknownKeys(v, new Set(["id", "label", "unit", "value", "min", "max", "step"]));
    if (vBad) return vBad;
    if (typeof v.id !== "string" || !v.id.trim()) {
      return { ok: false, code: "BAD_VAR_ID", message: "變數 id 必須為非空字串" };
    }
    if (seen.has(v.id)) {
      return { ok: false, code: "DUP_VAR", message: `重複變數 id：${v.id}` };
    }
    seen.add(v.id);
    if (typeof v.label !== "string") {
      return { ok: false, code: "BAD_VAR_LABEL", message: "變數 label 必須為字串" };
    }
    if (!isFiniteNumber(v.value)) {
      return { ok: false, code: "VAR_NON_FINITE", message: `變數 ${v.id} value 非有限數值` };
    }
    const variable: GptCalcVariable = {
      id: v.id,
      label: v.label,
      value: v.value,
    };
    if (v.unit != null) {
      if (typeof v.unit !== "string") {
        return { ok: false, code: "BAD_VAR_UNIT", message: "unit 必須為字串" };
      }
      variable.unit = v.unit;
    }
    for (const key of ["min", "max", "step"] as const) {
      if (v[key] != null) {
        if (!isFiniteNumber(v[key])) {
          return { ok: false, code: "VAR_NON_FINITE", message: `變數 ${v.id}.${key} 非有限數值` };
        }
        variable[key] = v[key] as number;
      }
    }
    if (variable.min != null && variable.value < variable.min) {
      return { ok: false, code: "VAR_OUT_OF_RANGE", message: `變數 ${v.id} 低於 min` };
    }
    if (variable.max != null && variable.value > variable.max) {
      return { ok: false, code: "VAR_OUT_OF_RANGE", message: `變數 ${v.id} 高於 max` };
    }
    variables.push(variable);
  }
  const ast = parseGptAst(obj.formula);
  if (!ast.ok) return ast;
  if (ast.depth > GPT_ARTIFACT_MAX_AST_DEPTH || ast.nodeCount > GPT_ARTIFACT_MAX_AST_NODES) {
    return {
      ok: false,
      code: "AST_LIMIT",
      message: "AST 超過深度或節點上限",
    };
  }
  return {
    ok: true,
    artifact: {
      v: 1,
      type: "calc",
      title: typeof obj.title === "string" ? obj.title : undefined,
      variables,
      formula: ast.node,
      resultLabel: typeof obj.resultLabel === "string" ? obj.resultLabel : undefined,
    },
  };
}

export function parseGptArtifactJson(text: string): GptArtifactParseResult {
  if (text.length > GPT_ARTIFACT_MAX_BLOCK_CHARS) {
    return {
      ok: false,
      code: "BLOCK_CHAR_LIMIT",
      message: `區塊超過 ${GPT_ARTIFACT_MAX_BLOCK_CHARS} 字串單位`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: "INVALID_JSON", message: "非法 JSON" };
  }
  return validateGptArtifact(parsed);
}

export function isGptArtifactLang(lang: string): boolean {
  const t = lang.trim().toLowerCase();
  return t === GPT_ARTIFACT_LANG || t.startsWith(`${GPT_ARTIFACT_LANG}`);
}

export type GptArtifactBlock =
  | { kind: "artifact"; artifact: GptArtifact; raw: string }
  | { kind: "fallback"; reason: string; code: string; raw: string; open?: boolean };

/**
 * 解析訊息中的 gpt-artifact fenced blocks（最多 MAX_PER_MESSAGE 個成功項；
 * 其餘／失敗保留 raw + 原因）。
 */
export function extractGptArtifactBlocks(
  content: string,
  opts?: { streaming?: boolean },
): { blocks: GptArtifactBlock[]; artifactCount: number } {
  const blocks: GptArtifactBlock[] = [];
  let artifactCount = 0;
  let i = 0;
  while (i < content.length) {
    const fence = content.indexOf("```", i);
    if (fence < 0) break;
    const after = fence + 3;
    const nl = content.indexOf("\n", after);
    const lang = content.slice(after, nl < 0 ? content.length : nl).trim();
    const bodyStart = nl < 0 ? content.length : nl + 1;
    if (!isGptArtifactLang(lang)) {
      i = after;
      continue;
    }
    const close = content.indexOf("```", bodyStart);
    if (close < 0) {
      blocks.push({
        kind: "fallback",
        reason: "串流尚未閉合",
        code: "UNCLOSED",
        raw: content.slice(fence),
        open: true,
      });
      break;
    }
    const rawBody = content.slice(bodyStart, close).replace(/\n$/, "");
    const rawFence = content.slice(fence, close + 3);
    if (artifactCount >= GPT_ARTIFACT_MAX_PER_MESSAGE) {
      blocks.push({
        kind: "fallback",
        reason: `每訊息最多 ${GPT_ARTIFACT_MAX_PER_MESSAGE} 個 artifact`,
        code: "ARTIFACT_COUNT_LIMIT",
        raw: rawFence,
      });
    } else {
      const parsed = parseGptArtifactJson(rawBody);
      if (parsed.ok) {
        blocks.push({ kind: "artifact", artifact: parsed.artifact, raw: rawFence });
        artifactCount += 1;
      } else {
        blocks.push({
          kind: "fallback",
          reason: parsed.message,
          code: parsed.code,
          raw: rawFence,
        });
      }
    }
    i = close + 3;
  }
  if (opts?.streaming) {
    // no-op；未閉合已在上面處理
  }
  return { blocks, artifactCount };
}

/** 注入 GPT 策略的協定說明（不強制出圖） */
export function gptArtifactProtocolDirective(): string {
  return [
    "【GPT 安全 artifact 協定｜可選｜非強制】",
    "- 若適合成圖表／資料表／可調試算，可輸出 fenced block，語言標記為 gpt-artifact，內容為單一 JSON 物件。",
    "- 僅支援 v:1；type 為 line｜bar｜table｜calc。低／中／高深度不強制產生 artifact。",
    "- 禁止輸出 HTML／SVG 原文／JavaScript／事件處理器／遠端資源 URL；圖表由客戶端安全元件繪製。",
    "- calc.formula 僅允許宣告式 AST：const／var／add／sub／mul／div；禁止程式碼字串。",
    "- 範例（折線）：{\"v\":1,\"type\":\"line\",\"labels\":[\"一月\",\"二月\",\"三月\"],\"values\":[100,120,90]}",
  ].join("\n");
}

/** 圖表座標域：含負值／全零 → 皆有限 */
export function chartScale(values: number[]): {
  min: number;
  max: number;
  span: number;
  allFinite: boolean;
} {
  const allFinite = values.every((v) => Number.isFinite(v));
  if (!allFinite || values.length === 0) {
    return { min: 0, max: 1, span: 1, allFinite: false };
  }
  let min = Math.min(...values, 0);
  let max = Math.max(...values, 0);
  if (min === max) {
    // 全零或常數：給對稱／單位區間
    if (min === 0) {
      min = 0;
      max = 1;
    } else {
      const pad = Math.abs(min) * 0.1 || 1;
      min = min - pad;
      max = max + pad;
    }
  }
  const span = max - min;
  return {
    min,
    max,
    span: Number.isFinite(span) && span !== 0 ? span : 1,
    allFinite: true,
  };
}
