"use client";

import type { ServiceTier } from "@/lib/auto-chat-policy";
import { SERVICE_TIER_LABELS, type ChatRoutingUiMode } from "@/lib/auto-chat-entry-client";

/**
 * 一般聊天「智慧聊天／模型直選」切換與服務檔位（低／中）。
 * `available` 只來自可信功能開關；關閉時不渲染任何可操作元素。服務檔位是平台服務等級，不是模型推理強度。
 */
export function AutoChatModeControl(props: {
  available: boolean;
  mode: ChatRoutingUiMode;
  tier: ServiceTier;
  disabled: boolean;
  onModeChange: (mode: ChatRoutingUiMode) => void;
  onTierChange: (tier: ServiceTier) => void;
}) {
  if (!props.available) return null;
  return (
    <>
      <select
        className="composer-model-select"
        data-auto-chat="mode"
        aria-label="聊天模式"
        title="智慧聊天：依服務檔位由平台挑選模型；模型直選：自行選擇模型"
        value={props.mode}
        disabled={props.disabled}
        onChange={(e) => props.onModeChange(e.target.value === "auto" ? "auto" : "direct")}
      >
        <option value="direct">模型直選</option>
        <option value="auto">智慧聊天</option>
      </select>
      {props.mode === "auto" && (
        <select
          className="composer-model-select"
          data-auto-chat="tier"
          aria-label="智慧聊天服務檔位"
          title="服務檔位是平台服務等級，不是模型推理強度"
          value={props.tier}
          disabled={props.disabled}
          onChange={(e) => props.onTierChange(e.target.value === "medium" ? "medium" : "low")}
        >
          <option value="low">{SERVICE_TIER_LABELS.low}</option>
          <option value="medium">{SERVICE_TIER_LABELS.medium}</option>
        </select>
      )}
    </>
  );
}
