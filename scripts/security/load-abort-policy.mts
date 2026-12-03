/**
 * SEC4／SEC8 中止門檻判定（與 load-runner 同源，不另造替代邏輯）。
 * 門檻：RSS>512 MiB；p95>2000ms 且 httpReqs≥10。
 */

export const RSS_LIMIT_MIB = 512;
export const P95_ABORT_MS = 2000;
export const MAX_LOAD_REQUESTS = 410;
/** p95 觸發案固定慢 stub 延遲（ms）；須使實測 p95 > P95_ABORT_MS */
export const ABORT_P95_STUB_DELAY_MS = 2100;
/** p95 觸發案固定迭代（≥10 才啟用 p95 門檻） */
export const ABORT_P95_ITERATIONS = 10;

export type P95AbortInput = {
  p95?: number;
  httpReqs: number;
};

export type AbortDecision = {
  abort: boolean;
  reason?: string;
};

/** 與 load-runner 階段後檢查相同字串格式 */
export function evaluateP95Abort(input: P95AbortInput): AbortDecision {
  if (input.p95 != null && input.httpReqs >= 10 && input.p95 > P95_ABORT_MS) {
    return {
      abort: true,
      reason: `p95 ${input.p95}ms > ${P95_ABORT_MS}ms after ${input.httpReqs} reqs`,
    };
  }
  return { abort: false };
}

/** 與 load-runner RSS 監看相同字串格式 */
export function evaluateRssAbort(mib: number, pid: number): AbortDecision {
  if (mib > RSS_LIMIT_MIB) {
    return {
      abort: true,
      reason: `RSS ${mib.toFixed(1)} MiB > ${RSS_LIMIT_MIB} MiB (pid=${pid})`,
    };
  }
  return { abort: false };
}

export type AbortGuardsMode = "control" | "trigger-p95" | "trigger-rss";

export function parseAbortGuardsMode(
  raw: string | undefined,
): AbortGuardsMode | null {
  if (raw === "control" || raw === "trigger-p95" || raw === "trigger-rss") return raw;
  return null;
}
