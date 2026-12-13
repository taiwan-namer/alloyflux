import type { ServiceTier } from "./auto-chat-policy";

/** 智慧聊天對話在 DB 的模型標記；開啟這類對話時不得改寫直選模型 */
export const AUTO_CHAT_CONVERSATION_TAG = "auto-chat";

export type ChatRoutingUiMode = "direct" | "auto";

export const SERVICE_TIER_LABELS: Record<ServiceTier, string> = { low: "服務檔位：低", medium: "服務檔位：中" };

/** 智慧模式送出內容：只帶模式、服務檔位與聊天必要欄位；不帶模型、effort、聯網模式或任何管理欄位 */
export function buildAutoChatRequestBody(o: {
  conversationId: string | null;
  content: string;
  images: readonly { mimeType: string; data: string }[];
  serviceTier: ServiceTier;
}) {
  return {
    conversationId: o.conversationId,
    routingMode: "auto" as const,
    serviceTier: o.serviceTier,
    content: o.content,
    images: o.images.map((i) => ({ mimeType: i.mimeType, data: i.data })),
  };
}
