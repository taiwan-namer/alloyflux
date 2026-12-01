/** T5：報告注入優先摘要；持久化正文不變。 */

export const REPORT_SUMMARY_BUDGET = 3000;

const PREFERRED_HEADING_RE = /^(#{1,3})\s*(摘要|結論|驗收|Summary)/m;

/** 在行邊界截斷到最多 budget 字（字元長度） */
export function truncateAtLineBoundary(text: string, budget: number): string {
  if (budget <= 0) return "";
  if (text.length <= budget) return text;
  const slice = text.slice(0, budget);
  const lastNl = slice.lastIndexOf("\n");
  if (lastNl > 0) return slice.slice(0, lastNl);
  return slice;
}

/** 抽出所有 markdown 標題行作為大綱 */
export function extractHeadingOutline(text: string): string {
  return text
    .split("\n")
    .filter((line) => /^#{1,6}\s+\S/.test(line))
    .join("\n");
}

/**
 * 取第一個「摘要／結論／驗收／Summary」段，直到下一個同級或更高級標題。
 * 找不到則回 null。
 */
export function extractPreferredSection(text: string): string | null {
  const m = PREFERRED_HEADING_RE.exec(text);
  if (!m || m.index == null) return null;
  const level = m[1]!.length;
  const start = m.index;
  const afterHeader = start + m[0].length;
  const tail = text.slice(afterHeader);
  const next = new RegExp(`^#{1,${level}}\\s+`, "m").exec(tail);
  const end = next && next.index != null ? afterHeader + next.index : text.length;
  return text.slice(start, end).replace(/\s+$/, "");
}

/**
 * 報告 ≤budget：原文。
 * ＞budget：優先摘要／結論段（否則開頭），行邊界截斷，附標題大綱與 reportFocus 尾註。
 */
export function summarizeReportForInject(
  id: string,
  text: string,
  budget = REPORT_SUMMARY_BUDGET,
): string {
  if (text.length <= budget) return text;

  const preferred = extractPreferredSection(text);
  const source = preferred ?? text;
  const excerpt = truncateAtLineBoundary(source, budget);
  const outline = extractHeadingOutline(text);
  const footer = `[摘要｜全文 ${text.length} 字｜需全文請填 reportFocus: ${id}]`;

  const parts = [excerpt];
  if (outline.trim()) parts.push(outline);
  parts.push(footer);
  return parts.join("\n\n");
}
