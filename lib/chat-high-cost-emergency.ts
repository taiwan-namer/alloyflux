/**
 * 聊天高成本（非 freeTier）模型呼叫之程序內緊急關閉（SEC19）。
 * - 預設開啟（不阻擋）＝維持既有行為；正式路徑未注入時等同未關閉。
 * - 僅供測試／程序內控制；不提供公開管理 API／真實外送。
 * - 不涵蓋已在途（已進入上游 stream）請求之強制取消。
 */

export const HIGH_COST_TEMPORARILY_DISABLED = "HIGH_COST_TEMPORARILY_DISABLED" as const;

export type HighCostEmergencyControl = {
  /** true＝阻擋後續高成本聊天模型呼叫 */
  isHighCostChatDisabled(): boolean;
  /** 程序內關閉（可重複呼叫，仍為關閉） */
  disableHighCostChat(): void;
  /** 程序內恢復（可重複呼叫，仍為開啟） */
  enableHighCostChat(): void;
};

/**
 * 建立可注入之記憶體控制。initialDisabled 預設 false。
 */
export function createHighCostEmergencyControl(
  initialDisabled = false,
): HighCostEmergencyControl {
  let disabled = initialDisabled;
  return {
    isHighCostChatDisabled: () => disabled,
    disableHighCostChat: () => {
      disabled = true;
    },
    enableHighCostChat: () => {
      disabled = false;
    },
  };
}

/** 未注入控制時視為未關閉（產品預設） */
export function isHighCostChatEmergencyActive(
  control: HighCostEmergencyControl | null | undefined,
): boolean {
  return control?.isHighCostChatDisabled() === true;
}
