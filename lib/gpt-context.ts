/**
 * GPT4｜ChatGPT 專屬上下文選取（送往 adapter 前）。
 * 設計常數為本機工程上限，不宣稱模型 token 容量。
 * 關閉（GPT_ANSWER_CONTEXT=0）時呼叫端應改走 slideMessagesForUpstream。
 */

import type { ChatImage } from "./providers";
import { isGptDepthCategory } from "./gpt-depth-contract";
import { isGptAnswerContextEnabled } from "./gpt-answer-policy";

/** 最多保留最近 N 個 user-led 對話組 */
export const GPT_CONTEXT_MAX_USER_LED_PAIRS = 16;

/** 歷史文字預算（JavaScript 字串單位＝content.length 加總） */
export const GPT_CONTEXT_HISTORY_CHAR_BUDGET = 24_000;

export type GptContextMessage = {
  role: "user" | "assistant";
  content: string;
  images?: ChatImage[];
  /** 同鍵工具呼叫／結果必須同進同出 */
  toolPairId?: string;
  /** 測試用偽造角色；輸出時不得升權為 system */
  claimedRole?: string;
};

export type GptContextPrepareResult = {
  messages: GptContextMessage[];
  /** 因組數或字數上限而丟棄的 user-led 組數 */
  trimmedPairCount: number;
  /** 選入歷史的 content 字元加總 */
  historyCharCount: number;
  userLedPairCount: number;
  enabled: boolean;
};

type MessageGroup = {
  messages: GptContextMessage[];
  userLed: boolean;
  charCount: number;
};

function contentLen(m: GptContextMessage): number {
  return m.content?.length ?? 0;
}

function stripElevation(m: GptContextMessage): GptContextMessage {
  const { claimedRole: _ignored, ...rest } = m;
  const role: "user" | "assistant" = m.role === "assistant" ? "assistant" : "user";
  return { ...rest, role };
}

/**
 * 切成完整對話組：以 user 起頭至下一 user 之前為一組（含其間 assistant／工具配對）。
 * 若組內出現 toolPairId，後續同鍵訊息併入，避免拆散工具呼叫與結果。
 */
export function groupGptHistoryMessages(messages: GptContextMessage[]): MessageGroup[] {
  const groups: MessageGroup[] = [];
  let i = 0;
  while (i < messages.length) {
    // 開頭若非 user，先收成一組直到遇到 user
    if (messages[i]!.role !== "user") {
      const start = i;
      const toolIds = new Set<string>();
      while (i < messages.length && messages[i]!.role !== "user") {
        const id = messages[i]!.toolPairId;
        if (id) toolIds.add(id);
        i += 1;
      }
      while (i < messages.length && messages[i]!.toolPairId && toolIds.has(messages[i]!.toolPairId!)) {
        i += 1;
      }
      const slice = messages.slice(start, i).map(stripElevation);
      groups.push({
        messages: slice,
        userLed: false,
        charCount: slice.reduce((n, m) => n + contentLen(m), 0),
      });
      continue;
    }

    const start = i;
    const toolIds = new Set<string>();
    if (messages[i]!.toolPairId) toolIds.add(messages[i]!.toolPairId!);
    i += 1;
    while (i < messages.length) {
      const m = messages[i]!;
      if (m.role === "user" && !(m.toolPairId && toolIds.has(m.toolPairId))) break;
      if (m.toolPairId) toolIds.add(m.toolPairId);
      i += 1;
    }
    // 吸收緊隨其後、同 toolPairId 的訊息
    while (i < messages.length && messages[i]!.toolPairId && toolIds.has(messages[i]!.toolPairId!)) {
      i += 1;
    }
    const slice = messages.slice(start, i).map(stripElevation);
    groups.push({
      messages: slice,
      userLed: true,
      charCount: slice.reduce((n, m) => n + contentLen(m), 0),
    });
  }
  return groups;
}

/**
 * 由新到舊選取完整組，再恢復時間順序。
 * 不截斷單則；超限移除最舊組並累計 trimmedPairCount（僅計 user-led）。
 */
export function prepareGptHistoryMessages(
  messages: GptContextMessage[],
  opts?: {
    maxUserLedPairs?: number;
    historyCharBudget?: number;
  },
): GptContextPrepareResult {
  const maxPairs = opts?.maxUserLedPairs ?? GPT_CONTEXT_MAX_USER_LED_PAIRS;
  const budget = opts?.historyCharBudget ?? GPT_CONTEXT_HISTORY_CHAR_BUDGET;
  const enabled = isGptAnswerContextEnabled();

  if (!enabled) {
    const mapped = messages.map(stripElevation);
    return {
      messages: mapped,
      trimmedPairCount: 0,
      historyCharCount: mapped.reduce((n, m) => n + contentLen(m), 0),
      userLedPairCount: groupGptHistoryMessages(mapped).filter((g) => g.userLed).length,
      enabled: false,
    };
  }

  const groups = groupGptHistoryMessages(messages);
  const pickedRev: MessageGroup[] = [];
  let chars = 0;
  let userLedSelected = 0;
  let trimmedPairCount = 0;

  for (let gi = groups.length - 1; gi >= 0; gi--) {
    const g = groups[gi]!;
    if (g.userLed) {
      const wouldExceedPairs = userLedSelected >= maxPairs;
      const wouldExceedBudget = pickedRev.length > 0 && chars + g.charCount > budget;
      if (wouldExceedPairs || wouldExceedBudget) {
        trimmedPairCount += 1;
        continue;
      }
      pickedRev.push(g);
      chars += g.charCount;
      userLedSelected += 1;
      continue;
    }
    // 非 user-led：僅當已選更新訊息時一併保留（工具尾簇），受預算限制
    if (pickedRev.length === 0) {
      pickedRev.push(g);
      chars += g.charCount;
      continue;
    }
    if (chars + g.charCount > budget) {
      continue;
    }
    pickedRev.push(g);
    chars += g.charCount;
  }

  const selected = pickedRev.reverse();
  const out = selected.flatMap((g) => g.messages);
  return {
    messages: out,
    trimmedPairCount,
    historyCharCount: out.reduce((n, m) => n + contentLen(m), 0),
    userLedPairCount: userLedSelected,
    enabled: true,
  };
}

export function gptContextApplies(category: string | null | undefined): boolean {
  return isGptDepthCategory(category) && isGptAnswerContextEnabled();
}

export function toChatMessages(
  messages: GptContextMessage[],
): { role: "user" | "assistant"; content: string; images?: ChatImage[] }[] {
  return messages.map((m) => {
    const out: { role: "user" | "assistant"; content: string; images?: ChatImage[] } = {
      role: m.role,
      content: m.content,
    };
    if (m.images?.length) out.images = m.images;
    return out;
  });
}

export function selectUpstreamMessagesForModel(
  category: string | null | undefined,
  messages: GptContextMessage[],
): GptContextPrepareResult | null {
  if (!gptContextApplies(category)) return null;
  return prepareGptHistoryMessages(messages);
}

export function assertNoRoleElevation(messages: GptContextMessage[]): boolean {
  return messages.every((m) => m.role === "user" || m.role === "assistant");
}
