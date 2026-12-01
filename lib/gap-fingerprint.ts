/**
 * 缺口指紋：正規化退回理由、比對同缺口、合併同 itemId 指令並附驗收自查清單。
 * 純函式，不碰 DB。
 */

import { createHash } from "node:crypto";

export const ACCEPTANCE_CHECKLIST_TITLE = "【驗收自查清單｜回報時逐條標 ✅／❌＋證據】";

/** NFKC → 小寫 → 移除空白、標點與阿拉伯數字 */
export function normalizeGapText(reason: string): string {
  return reason
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s0-9\p{P}\p{S}]/gu, "");
}

/** SHA256 取前 16 碼（hex） */
export function gapFingerprint(reason: string): string {
  const normalized = normalizeGapText(reason);
  return createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
}

function charBigrams(s: string): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** 指紋相同，或正規化後字元 bigram Jaccard ≥ 0.8 */
export function isSameGap(a: string, b: string): boolean {
  if (gapFingerprint(a) === gapFingerprint(b)) return true;
  const na = normalizeGapText(a);
  const nb = normalizeGapText(b);
  if (!na || !nb) return false;
  return jaccard(charBigrams(na), charBigrams(nb)) >= 0.8;
}

function instructionText(x: unknown): string {
  if (typeof x === "string") return x.trim();
  if (x && typeof x === "object") {
    const o = x as Record<string, unknown>;
    const t = o.text ?? o.instruction ?? o.title ?? o.spec;
    if (typeof t === "string") return t.trim();
  }
  return "";
}

function instructionItemId(x: unknown): string | null {
  if (!x || typeof x !== "object") return null;
  const id = (x as Record<string, unknown>).itemId;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

/** 同一 itemId（含皆未標）合併為 1 筆，原文依序以【1】【2】…分段；僅一條時不加編號。 */
export function mergeInstructionsByItemId(instructions: unknown[]): unknown[] {
  const groups = new Map<string, { itemId: string | null; texts: string[] }>();
  const order: string[] = [];
  for (const ins of instructions) {
    const text = instructionText(ins);
    if (!text) continue;
    const itemId = instructionItemId(ins);
    const key = itemId ?? "";
    let g = groups.get(key);
    if (!g) {
      g = { itemId, texts: [] };
      groups.set(key, g);
      order.push(key);
    }
    g.texts.push(text);
  }
  return order.map((key) => {
    const g = groups.get(key)!;
    const merged =
      g.texts.length === 1 ? g.texts[0]! : g.texts.map((t, i) => `【${i + 1}】${t}`).join("\n");
    return g.itemId ? { itemId: g.itemId, text: merged } : merged;
  });
}

/** 有 acceptance 時在派送文字末尾附自查清單；否則一字不變。 */
export function appendAcceptanceChecklist(
  text: string,
  workPackage: { acceptance?: string[] } | null | undefined,
): string {
  const acceptance = (workPackage?.acceptance ?? [])
    .map((s) => String(s ?? "").trim())
    .filter(Boolean);
  if (!acceptance.length) return text;
  const body = acceptance.map((a, i) => `${i + 1}. ${a}`).join("\n");
  return `${text}\n\n${ACCEPTANCE_CHECKLIST_TITLE}\n${body}`;
}

/** 合併同 itemId 後，對每筆派送文字附上工作包 acceptance 自查清單。 */
export function assembleDispatchItems(
  instructions: unknown[],
  workPackage?: { acceptance?: string[] } | null,
): unknown[] {
  return mergeInstructionsByItemId(instructions).map((item) => {
    if (typeof item === "string") {
      return appendAcceptanceChecklist(item, workPackage);
    }
    if (item && typeof item === "object") {
      const o = item as { itemId?: string; text?: string };
      const text = appendAcceptanceChecklist(String(o.text ?? ""), workPackage);
      return o.itemId ? { itemId: o.itemId, text } : text;
    }
    return item;
  });
}
