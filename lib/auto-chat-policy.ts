/**
 * 智慧聊天服務檔位／路由模式政策（純函式；尚未接入任何產品入口）。
 *
 * - 服務檔位（ServiceTier）是平台服務等級，與模型思考強度（ModelEffort）是不同軸：
 *   `low` 檔位不代表模型 low effort，本模組也不輸出 effort／模型 ID。
 * - 本次只接受 `low`／`medium` 檔位；`high` 不屬本次服務檔位。
 */

export const ROUTING_MODES = ["direct", "auto"] as const;
export type RoutingMode = (typeof ROUTING_MODES)[number];

export const SERVICE_TIERS = ["low", "medium"] as const;
export type ServiceTier = (typeof SERVICE_TIERS)[number];

/** 智慧路由正式預設：關閉。不依憑證或貨源掃描推斷可用性。 */
export const AUTO_CHAT_ROUTING_DEFAULT_ENABLED = false as const;

export function isAutoChatRoutingEnabled(adminConfig?: { autoRoutingEnabled?: boolean }): boolean {
  return adminConfig?.autoRoutingEnabled === true;
}

export type AutoChatPolicy = { mode: "direct" } | { mode: "auto"; serviceTier: ServiceTier };

export type AutoChatPolicyErrorCode =
  | "invalid_input"
  | "invalid_routing_mode"
  | "missing_service_tier"
  | "invalid_service_tier"
  | "service_tier_requires_auto";

export interface AutoChatPolicyError {
  code: AutoChatPolicyErrorCode;
  field: "input" | "routingMode" | "serviceTier";
  message: string;
}

export type AutoChatPolicyResult = { ok: true; policy: AutoChatPolicy } | { ok: false; error: AutoChatPolicyError };

export function isRoutingMode(v: unknown): v is RoutingMode {
  return typeof v === "string" && (ROUTING_MODES as readonly string[]).includes(v);
}

export function isServiceTier(v: unknown): v is ServiceTier {
  return typeof v === "string" && (SERVICE_TIERS as readonly string[]).includes(v);
}

const fail = (code: AutoChatPolicyErrorCode, field: AutoChatPolicyError["field"], message: string): AutoChatPolicyResult => ({
  ok: false,
  error: { code, field, message },
});

/**
 * 解析請求中的 `routingMode`／`serviceTier`；其餘欄位（含 model、effort）一律不讀、不改寫。
 * 缺少 `routingMode` → direct。
 */
export function resolveAutoChatPolicy(input: unknown): AutoChatPolicyResult {
  if (input === undefined || input === null) return { ok: true, policy: { mode: "direct" } };
  if (typeof input !== "object" || Array.isArray(input)) return fail("invalid_input", "input", "政策輸入必須為物件");
  const { routingMode, serviceTier } = input as { routingMode?: unknown; serviceTier?: unknown };

  if (routingMode === undefined) {
    if (serviceTier !== undefined) return fail("service_tier_requires_auto", "serviceTier", "服務檔位僅適用於 auto 模式");
    return { ok: true, policy: { mode: "direct" } };
  }
  if (!isRoutingMode(routingMode)) return fail("invalid_routing_mode", "routingMode", "未知路由模式");
  if (routingMode === "direct") {
    if (serviceTier !== undefined) return fail("service_tier_requires_auto", "serviceTier", "服務檔位僅適用於 auto 模式");
    return { ok: true, policy: { mode: "direct" } };
  }
  if (serviceTier === undefined) return fail("missing_service_tier", "serviceTier", "auto 模式必須指定服務檔位");
  if (!isServiceTier(serviceTier)) return fail("invalid_service_tier", "serviceTier", "服務檔位僅接受 low／medium");
  return { ok: true, policy: { mode: "auto", serviceTier } };
}
