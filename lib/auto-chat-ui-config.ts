import { AUTO_CHAT_ROUTING_DEFAULT_ENABLED, isAutoChatRoutingEnabled } from "./auto-chat-policy";

/** 前端智慧入口是否可操作：跟隨正式智慧開關（預設關閉）；不讀客戶端設定，使用者無法切換 */
export const AUTO_CHAT_UI_AVAILABLE: boolean = isAutoChatRoutingEnabled({ autoRoutingEnabled: AUTO_CHAT_ROUTING_DEFAULT_ENABLED });
