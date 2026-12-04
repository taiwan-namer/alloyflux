/**
 * GPT5｜宣告式 AST 試算（僅 add/sub/mul/div）。
 * 禁止 eval／Function／動態 import／任意屬性存取。
 */

export const GPT_ARTIFACT_MAX_AST_DEPTH = 16;
export const GPT_ARTIFACT_MAX_AST_NODES = 128;

export type GptAstOp = "const" | "var" | "add" | "sub" | "mul" | "div";

export type GptAstNode =
  | { op: "const"; value: number }
  | { op: "var"; id: string }
  | { op: "add" | "sub" | "mul" | "div"; args: [GptAstNode, GptAstNode] };

export type GptCalcVariable = {
  id: string;
  label: string;
  unit?: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
};

export type GptCalcOk = { ok: true; value: number; nodeCount: number; depth: number };
export type GptCalcErr = { ok: false; code: string; message: string };
export type GptCalcResult = GptCalcOk | GptCalcErr;

const BINARY = new Set(["add", "sub", "mul", "div"]);

function isFiniteNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

/** 嚴格解析 AST；未知欄位／運算／超深／超節點 → 具名拒絕 */
export function parseGptAst(
  raw: unknown,
  counters = { nodes: 0, depth: 0 },
): { ok: true; node: GptAstNode; nodeCount: number; depth: number } | GptCalcErr {
  counters.nodes += 1;
  if (counters.nodes > GPT_ARTIFACT_MAX_AST_NODES) {
    return { ok: false, code: "AST_NODE_LIMIT", message: `AST 節點超過上限 ${GPT_ARTIFACT_MAX_AST_NODES}` };
  }
  if (counters.depth > GPT_ARTIFACT_MAX_AST_DEPTH) {
    return { ok: false, code: "AST_DEPTH_LIMIT", message: `AST 深度超過上限 ${GPT_ARTIFACT_MAX_AST_DEPTH}` };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "AST_INVALID", message: "AST 必須為物件" };
  }
  const obj = raw as Record<string, unknown>;
  const op = obj.op;
  if (typeof op !== "string") {
    return { ok: false, code: "AST_UNKNOWN_OP", message: "缺少或非法 op" };
  }
  if (op === "const") {
    const keys = Object.keys(obj);
    for (const k of keys) {
      if (k !== "op" && k !== "value") {
        return { ok: false, code: "AST_UNKNOWN_FIELD", message: `const 未知欄位：${k}` };
      }
    }
    if (!isFiniteNumber(obj.value)) {
      return { ok: false, code: "AST_NON_FINITE", message: "const.value 必須為有限數值" };
    }
    return { ok: true, node: { op: "const", value: obj.value }, nodeCount: counters.nodes, depth: counters.depth };
  }
  if (op === "var") {
    const keys = Object.keys(obj);
    for (const k of keys) {
      if (k !== "op" && k !== "id") {
        return { ok: false, code: "AST_UNKNOWN_FIELD", message: `var 未知欄位：${k}` };
      }
    }
    if (typeof obj.id !== "string" || !obj.id.trim()) {
      return { ok: false, code: "AST_BAD_VAR", message: "var.id 必須為非空字串" };
    }
    return { ok: true, node: { op: "var", id: obj.id }, nodeCount: counters.nodes, depth: counters.depth };
  }
  if (!BINARY.has(op)) {
    return { ok: false, code: "AST_UNKNOWN_OP", message: `不支援的運算：${op}` };
  }
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (k !== "op" && k !== "args") {
      return { ok: false, code: "AST_UNKNOWN_FIELD", message: `${op} 未知欄位：${k}` };
    }
  }
  if (!Array.isArray(obj.args) || obj.args.length !== 2) {
    return { ok: false, code: "AST_BAD_ARGS", message: `${op} 需要恰好 2 個 args` };
  }
  const childDepth = counters.depth + 1;
  const left = parseGptAst(obj.args[0], { nodes: counters.nodes, depth: childDepth });
  if (!left.ok) return left;
  counters.nodes = left.nodeCount;
  const right = parseGptAst(obj.args[1], { nodes: counters.nodes, depth: childDepth });
  if (!right.ok) return right;
  counters.nodes = right.nodeCount;
  const depth = Math.max(left.depth, right.depth);
  return {
    ok: true,
    node: { op: op as "add" | "sub" | "mul" | "div", args: [left.node, right.node] },
    nodeCount: counters.nodes,
    depth,
  };
}

export function evalGptAst(
  node: GptAstNode,
  vars: Record<string, number>,
): GptCalcResult {
  const walk = (n: GptAstNode, depth: number, count: { n: number }): GptCalcResult => {
    count.n += 1;
    if (count.n > GPT_ARTIFACT_MAX_AST_NODES) {
      return { ok: false, code: "AST_NODE_LIMIT", message: `AST 節點超過上限 ${GPT_ARTIFACT_MAX_AST_NODES}` };
    }
    if (depth > GPT_ARTIFACT_MAX_AST_DEPTH) {
      return { ok: false, code: "AST_DEPTH_LIMIT", message: `AST 深度超過上限 ${GPT_ARTIFACT_MAX_AST_DEPTH}` };
    }
    if (n.op === "const") {
      if (!isFiniteNumber(n.value)) {
        return { ok: false, code: "AST_NON_FINITE", message: "常數非有限數值" };
      }
      return { ok: true, value: n.value, nodeCount: count.n, depth };
    }
    if (n.op === "var") {
      if (!(n.id in vars)) {
        return { ok: false, code: "AST_UNKNOWN_VAR", message: `未知變數：${n.id}` };
      }
      const v = vars[n.id]!;
      if (!isFiniteNumber(v)) {
        return { ok: false, code: "AST_NON_FINITE", message: `變數 ${n.id} 非有限數值` };
      }
      return { ok: true, value: v, nodeCount: count.n, depth };
    }
    const a = walk(n.args[0], depth + 1, count);
    if (!a.ok) return a;
    const b = walk(n.args[1], depth + 1, count);
    if (!b.ok) return b;
    let value: number;
    if (n.op === "add") value = a.value + b.value;
    else if (n.op === "sub") value = a.value - b.value;
    else if (n.op === "mul") value = a.value * b.value;
    else {
      if (b.value === 0) {
        return { ok: false, code: "AST_DIV_ZERO", message: "除以零" };
      }
      value = a.value / b.value;
    }
    if (!Number.isFinite(value)) {
      return { ok: false, code: "AST_OVERFLOW", message: "計算結果非有限數值（溢位）" };
    }
    return { ok: true, value, nodeCount: count.n, depth: Math.max(a.depth, b.depth) };
  };
  return walk(node, 0, { n: 0 });
}

/** 驗證變數表並組出求值字典 */
export function buildVarMap(
  variables: GptCalcVariable[],
  overrides?: Record<string, number>,
): { ok: true; map: Record<string, number> } | GptCalcErr {
  const map: Record<string, number> = {};
  for (const v of variables) {
    let value = overrides && v.id in overrides ? overrides[v.id]! : v.value;
    if (!isFiniteNumber(value)) {
      return { ok: false, code: "VAR_NON_FINITE", message: `變數 ${v.id} 非有限數值` };
    }
    if (v.min != null && isFiniteNumber(v.min) && value < v.min) {
      return { ok: false, code: "VAR_OUT_OF_RANGE", message: `變數 ${v.id} 低於最小值 ${v.min}` };
    }
    if (v.max != null && isFiniteNumber(v.max) && value > v.max) {
      return { ok: false, code: "VAR_OUT_OF_RANGE", message: `變數 ${v.id} 高於最大值 ${v.max}` };
    }
    map[v.id] = value;
  }
  return { ok: true, map };
}

/**
 * UI 與測試共用：變更單一變數後重算（同一純函式鏈）。
 */
export function applyCalcVariableChange(input: {
  formula: GptAstNode;
  variables: GptCalcVariable[];
  variableId: string;
  nextValue: number;
}): GptCalcResult & { variables: GptCalcVariable[] } {
  if (!isFiniteNumber(input.nextValue)) {
    return {
      ok: false,
      code: "VAR_NON_FINITE",
      message: "輸入非有限數值",
      variables: input.variables,
    };
  }
  const variables = input.variables.map((v) =>
    v.id === input.variableId ? { ...v, value: input.nextValue } : v,
  );
  const built = buildVarMap(variables);
  if (!built.ok) return { ...built, variables };
  const evaluated = evalGptAst(input.formula, built.map);
  return { ...evaluated, variables };
}

/** 單利 AST：本金×(1+年利率×年數) */
export function simpleInterestAst(): GptAstNode {
  return {
    op: "mul",
    args: [
      { op: "var", id: "principal" },
      {
        op: "add",
        args: [
          { op: "const", value: 1 },
          {
            op: "mul",
            args: [
              { op: "var", id: "rate" },
              { op: "var", id: "years" },
            ],
          },
        ],
      },
    ],
  };
}

export function simpleInterestVariables(
  principal = 10000,
  rate = 0.03,
  years = 1,
): GptCalcVariable[] {
  return [
    { id: "principal", label: "本金", unit: "元", value: principal, min: 0, max: 1e12, step: 100 },
    { id: "rate", label: "年利率", unit: "", value: rate, min: 0, max: 1, step: 0.001 },
    { id: "years", label: "年數", unit: "年", value: years, min: 0, max: 100, step: 1 },
  ];
}
