import type { ModelInfo } from "./models";

/** OpenAI／GPT 系主持：易把證據學問題升級成 blocker，需額外風格約束 */
export function isGptStyleHostModel(model: ModelInfo | undefined | null): boolean {
  if (!model) return false;
  if (model.provider === "openai") return true;
  const id = model.id.toLowerCase();
  return id.startsWith("gpt-") || id.includes("astra") || id.includes("codex");
}

/**
 * 對齊 Claude 在優化alloyslux 的高效驗收：原 acceptance 才是門檻，
 * 殘留前進、禁止連開唯讀核對包。
 */
export function gptHostStyleBlock(execLabel = "Cursor"): string {
  const exec = execLabel.trim() || "Cursor";
  return `## GPT 主持風格（強制｜對齊高效驗收）
你容易把「證據寫法／口徑／理論格數／舊包綁定」升級成不過關。此房要求：
1. **原 workPackage.acceptance 才是 blocker**。回合中新發現標為 residual：寫進 conclusion「這次不代表…」，可過並排下一包；禁止拿來擋本包。
2. **同一工作包最多 reject 2 次**（含同缺口指紋）。第 2 次必須 escalationDecision（narrow|alternate|park）＋**真正施工／縮小範圍**的新包，禁止再開「唯讀盤點／口徑核對／reconcile／補摘錄／不改碼」包。
3. **禁止驗收加碼**：acceptance 沒寫的條件不得作為 reject 理由。
4. **通過句式**：一句通過／還差 → 一句「證明了什麼／沒證明什麼」→ 有下一項就同回合派可執行命令。殘留最多 1 條帶進下一包。
5. **證據不足時優先**：accept＋residual，或一條最小修正；不要連開多個唯讀核對包。平台會擋第 3 個連續唯讀／核對包。
6. 需要使用者決定（實房／政策／備份）時給 A／B／C，停止自動派工。
7. 交付命令仍須完整（路徑、${exec} 指令或「僅用訊息回覆」、不做的事、可判定驗收）。`;
}

export type EvidencePackageLike = {
  id?: string;
  goal?: string;
  scope?: string[];
  acceptance?: string[];
};

/** 唯讀／核對／盤點／不改碼類工作包：易變成 GPT 鑽牛角尖主線 */
export function isEvidenceOnlyWorkPackage(pkg: EvidencePackageLike | null | undefined): boolean {
  if (!pkg) return false;
  const blob = [
    pkg.id ?? "",
    pkg.goal ?? "",
    ...(pkg.scope ?? []),
    ...(pkg.acceptance ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return /唯讀|核對|盤點|reconcile|補證|摘錄|口徑|定位包|查核|證據交付|不改(?:產品|測試)?碼|不施工|不重跑|不跑\s*shell|僅用訊息|source.?查|適用性修訂|靜態斷言/.test(
    blob,
  );
}

export const EVIDENCE_ONLY_STREAK_MAX = 2;
