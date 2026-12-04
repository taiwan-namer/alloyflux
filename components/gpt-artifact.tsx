"use client";

import { useMemo, useState, type ReactNode } from "react";
import {
  chartScale,
  type GptArtifact,
  type GptArtifactCalc,
  type GptArtifactLineBar,
  type GptArtifactTable,
} from "@/lib/gpt-artifact-contract";
import {
  applyCalcVariableChange,
  evalGptAst,
  buildVarMap,
  type GptCalcVariable,
} from "@/lib/gpt-artifact-calc";

function ChartSvg({
  kind,
  labels,
  values,
  title,
}: {
  kind: "line" | "bar";
  labels: string[];
  values: number[];
  title?: string;
}) {
  const width = 360;
  const height = 180;
  const padL = 36;
  const padR = 12;
  const padT = 16;
  const padB = 36;
  const scale = chartScale(values);
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const n = values.length;
  const xAt = (i: number) => padL + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const yAt = (v: number) => padT + plotH - ((v - scale.min) / scale.span) * plotH;

  const points = values.map((v, i) => ({ x: xAt(i), y: yAt(v), v, label: labels[i] ?? "" }));

  return (
    <div className="gpt-artifact gpt-artifact-chart" data-kind={kind}>
      {title ? <div className="gpt-artifact-title">{title}</div> : null}
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={title || kind}
      >
        <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="currentColor" strokeOpacity={0.35} />
        <line
          x1={padL}
          y1={padT + plotH}
          x2={padL + plotW}
          y2={padT + plotH}
          stroke="currentColor"
          strokeOpacity={0.35}
        />
        {kind === "line" ? (
          <polyline
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            points={points.map((p) => `${p.x},${p.y}`).join(" ")}
          />
        ) : (
          points.map((p, i) => {
            const barW = Math.max(8, plotW / Math.max(n, 1) / 2);
            const y0 = yAt(0);
            const top = Math.min(p.y, y0);
            const h = Math.abs(p.y - y0) || 1;
            return (
              <rect
                key={i}
                x={p.x - barW / 2}
                y={top}
                width={barW}
                height={h}
                fill="currentColor"
                fillOpacity={0.75}
              />
            );
          })
        )}
        {points.map((p, i) => (
          <g key={`l${i}`}>
            <text x={p.x} y={height - 8} textAnchor="middle" fontSize={10} fill="currentColor">
              {p.label}
            </text>
            <text x={p.x} y={Math.max(12, p.y - 6)} textAnchor="middle" fontSize={10} fill="currentColor">
              {String(p.v)}
            </text>
          </g>
        ))}
      </svg>
      <table className="gpt-artifact-table-fallback">
        <thead>
          <tr>
            <th>標籤</th>
            <th>數值</th>
          </tr>
        </thead>
        <tbody>
          {labels.map((lab, i) => (
            <tr key={i}>
              <td>{lab}</td>
              <td>{values[i]}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TableView({ artifact }: { artifact: GptArtifactTable }) {
  return (
    <div className="gpt-artifact gpt-artifact-table" data-kind="table">
      {artifact.title ? <div className="gpt-artifact-title">{artifact.title}</div> : null}
      <table>
        <thead>
          <tr>
            {artifact.columns.map((c, i) => (
              <th key={i}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {artifact.rows.map((row, ri) => (
            <tr key={ri}>
              {row.map((cell, ci) => (
                <td key={ci}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 試算 UI：onChange 走 applyCalcVariableChange（與測試同一鏈）。
 */
export function GptCalcArtifact({
  artifact,
  onValuesChange,
}: {
  artifact: GptArtifactCalc;
  onValuesChange?: (vars: GptCalcVariable[], result: number | null, error: string | null) => void;
}) {
  const [variables, setVariables] = useState(artifact.variables);
  const computed = useMemo(() => {
    const built = buildVarMap(variables);
    if (!built.ok) return { ok: false as const, message: built.message, value: null as number | null };
    const ev = evalGptAst(artifact.formula, built.map);
    if (!ev.ok) return { ok: false as const, message: ev.message, value: null };
    return { ok: true as const, message: null as string | null, value: ev.value };
  }, [variables, artifact.formula]);

  function handleChange(id: string, raw: string) {
    const nextValue = Number(raw);
    const out = applyCalcVariableChange({
      formula: artifact.formula,
      variables,
      variableId: id,
      nextValue,
    });
    setVariables(out.variables);
    onValuesChange?.(
      out.variables,
      out.ok ? out.value : null,
      out.ok ? null : out.message,
    );
  }

  return (
    <div className="gpt-artifact gpt-artifact-calc" data-kind="calc">
      {artifact.title ? <div className="gpt-artifact-title">{artifact.title}</div> : null}
      <div className="gpt-artifact-vars">
        {variables.map((v) => (
          <label key={v.id} className="gpt-artifact-var">
            <span>
              {v.label}
              {v.unit ? `（${v.unit}）` : ""}
            </span>
            <input
              type="number"
              value={Number.isFinite(v.value) ? v.value : ""}
              min={v.min}
              max={v.max}
              step={v.step ?? "any"}
              data-var-id={v.id}
              onChange={(e) => handleChange(v.id, e.target.value)}
            />
          </label>
        ))}
      </div>
      <div className="gpt-artifact-result" data-ok={computed.ok ? "1" : "0"}>
        {computed.ok
          ? `${artifact.resultLabel ?? "結果"}：${computed.value}`
          : `試算錯誤：${computed.message}`}
      </div>
      <pre className="gpt-artifact-formula-hint" aria-hidden>
        公式：宣告式 AST（add/sub/mul/div）
      </pre>
    </div>
  );
}

export function GptArtifactView({ artifact }: { artifact: GptArtifact }): ReactNode {
  if (artifact.type === "line" || artifact.type === "bar") {
    return (
      <ChartSvg
        kind={artifact.type}
        labels={artifact.labels}
        values={artifact.values}
        title={artifact.title}
      />
    );
  }
  if (artifact.type === "table") {
    return <TableView artifact={artifact} />;
  }
  if (artifact.type === "calc") {
    return <GptCalcArtifact artifact={artifact} />;
  }
  return null;
}

export function GptArtifactFallback({
  reason,
  raw,
  open,
}: {
  reason: string;
  raw: string;
  open?: boolean;
}): ReactNode {
  return (
    <div className={`gpt-artifact gpt-artifact-fallback${open ? " is-open" : ""}`} data-kind="fallback">
      <div className="gpt-artifact-error">無法呈現 artifact：{reason}</div>
      <pre>
        <code>{raw}</code>
      </pre>
    </div>
  );
}

/** 測試用：從 artifact 物件產出可靜態 render 的樹（不含互動 state 之外的邏輯） */
export function describeGptArtifactForTest(artifact: GptArtifact): {
  kind: string;
  labels?: string[];
  values?: number[];
  rows?: (string | number)[][];
  calcValue?: number | null;
  calcError?: string | null;
} {
  if (artifact.type === "line" || artifact.type === "bar") {
    return { kind: artifact.type, labels: artifact.labels, values: artifact.values };
  }
  if (artifact.type === "table") {
    return { kind: "table", rows: artifact.rows };
  }
  if (artifact.type !== "calc") {
    return { kind: "unknown", calcValue: null, calcError: "unsupported artifact" };
  }
  const built = buildVarMap(artifact.variables);
  if (!built.ok) return { kind: "calc", calcValue: null, calcError: built.message };
  const ev = evalGptAst(artifact.formula, built.map);
  return {
    kind: "calc",
    calcValue: ev.ok ? ev.value : null,
    calcError: ev.ok ? null : ev.message,
  };
}

export type { GptArtifactLineBar, GptArtifactTable, GptArtifactCalc };
