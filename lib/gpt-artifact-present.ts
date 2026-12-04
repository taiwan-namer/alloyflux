/**
 * GPT5｜GPT assistant 呈現分支決策（與 UI 共用；可離線測）。
 */

import {
  GPT_ARTIFACT_LANG,
  isGptArtifactLang,
  parseGptArtifactJson,
  type GptArtifact,
} from "./gpt-artifact-contract";

export type GptArtifactPresent =
  | { mode: "artifact"; artifact: GptArtifact }
  | { mode: "fallback"; reason: string; code: string; raw: string; open?: boolean }
  | { mode: "plain-code" };

/**
 * 僅當 enableGptArtifacts 時解析 gpt-artifact；
 * 未閉合／非法 JSON／版本錯誤 → fallback（保留原文）；
 * 非 gpt-artifact 語言 → plain-code（既有 Markdown 路徑）。
 */
export function presentGptArtifactCodeBlock(input: {
  lang: string;
  body: string;
  open?: boolean;
  enableGptArtifacts: boolean;
}): GptArtifactPresent {
  if (!input.enableGptArtifacts || !isGptArtifactLang(input.lang)) {
    return { mode: "plain-code" };
  }
  const raw = `\`\`\`${input.lang || GPT_ARTIFACT_LANG}\n${input.body}${input.open ? "" : "\n\`\`\`"}`;
  if (input.open) {
    return {
      mode: "fallback",
      reason: "串流尚未閉合",
      code: "UNCLOSED",
      raw,
      open: true,
    };
  }
  const parsed = parseGptArtifactJson(input.body);
  if (!parsed.ok) {
    return {
      mode: "fallback",
      reason: parsed.message,
      code: parsed.code,
      raw,
    };
  }
  return { mode: "artifact", artifact: parsed.artifact };
}

/** 檢測惡意標記是否被當成可執行 HTML（呈現層應只當文字） */
export function artifactRawContainsDangerousMarkup(raw: string): boolean {
  return /<script[\s>]|onerror\s*=|javascript:/i.test(raw);
}
