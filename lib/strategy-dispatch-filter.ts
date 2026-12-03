/**
 * 會議室派工過濾：擋下「不做事／平台自己讀報告」這類幽靈指令，
 * 避免留下 dispatched 卻無人收尾、自動驗收鏈斷掉。
 */

export function dispatchInstructionText(item: unknown): string {
  if (typeof item === "string") return item.trim();
  if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
    return String((item as { text: string }).text).trim();
  }
  return "";
}

/** 從指令文字抽出 srep_…（最多 3 個） */
export function extractReportFocusIdsFromText(text: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/\b(srep_[a-z0-9]+)\b/gi)) {
    const id = m[1]!.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= 3) break;
  }
  return ids;
}

/**
 * 「平台自己調閱報告／本回合不派 Cursor」——不應進入派工佇列。
 * 必須在長度檢查之前判定：這類指令常夾帶長驗收清單。
 */
export function isPlatformSelfReadInstruction(item: unknown): boolean {
  const raw = dispatchInstructionText(item);
  if (!raw) return false;
  if (/平台\s*(?:直接)?\s*調閱|由\s*平台\s*調閱|平台\s*讀取\s*(?:報告|正文)|reportFocus/i.test(raw)) {
    return true;
  }
  if (/不新增\s*Cursor(?:\s*本機)?\s*工作|不新增\s*本機\s*工作|不派\s*Cursor|無需\s*Cursor/i.test(raw)) {
    return true;
  }
  if (/不新增\s*(?:任何)?(?:Cursor|本機)?(?:自動)?(?:派工|派送|工作包|執行命令|指令|任務)/i.test(raw) && /平台|報告|srep_/i.test(raw)) {
    return true;
  }
  return false;
}

/** 過濾主導在「僅彙總／達上限不派工／平台自讀」時誤填入 instructions 的無效說明句 */
export function isNoOpDispatchInstruction(item: unknown): boolean {
  if (isPlatformSelfReadInstruction(item)) return true;
  const raw = dispatchInstructionText(item);
  if (!raw) return true;
  // 短句才用舊規則；長文若不是平台自讀則視為真派工
  if (raw.length > 140) return false;
  if (/(?:^|\s)(?:npm|pnpm|yarn|node|npx|vitest|git|mkdir|cd|powershell|python)\b/i.test(raw)) return false;
  return /(?:無新增|不新增|沒有新增|無需新增|暫無新增|暫不新增|不再新增|不再自動)(?:任何)?(?:自動)?(?:派工|派送|工作包|執行命令|指令|任務)|僅(?:向發起人)?(?:彙總|總結)[^。]*[，,、]?(?:不|無)(?:再)?(?:自動)?(?:派工|新增)|^(?:無|無指令|無需派工|none|n\/a)[。.\s]*$/i.test(
    raw,
  );
}

export function mergeReportFocusIds(...groups: (string[] | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    if (!group) continue;
    for (const raw of group) {
      const id = String(raw || "").trim().toLowerCase();
      if (!id.startsWith("srep_") || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= 3) return out;
    }
  }
  return out;
}
