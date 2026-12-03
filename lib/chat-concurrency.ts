/**
 * 同身分聊天並行守門（P-08）。
 * 與免費日額度預留（free-tier）正交：不改 Q／402／授權／ADMIN。
 * 單程序記憶體；不宣稱跨實例。
 */

export const MAX_CHAT_INFLIGHT_PER_IDENTITY = 2;

export type ChatConcurrencyStore = {
  get(identityId: string): number;
  set(identityId: string, n: number): void;
};

export type ChatConcurrencyDeps = {
  store?: ChatConcurrencyStore;
  maxInflight?: number;
};

class MemoryChatConcurrencyStore implements ChatConcurrencyStore {
  private readonly map = new Map<string, number>();

  get(identityId: string): number {
    return this.map.get(identityId) ?? 0;
  }

  set(identityId: string, n: number): void {
    if (n <= 0) this.map.delete(identityId);
    else this.map.set(identityId, n);
  }

  clear(): void {
    this.map.clear();
  }
}

const defaultStore = new MemoryChatConcurrencyStore();

/** 測試用：清空預設並行桶 */
export function resetChatConcurrencyForTests(): void {
  defaultStore.clear();
}

export function tryAcquireChatSlot(
  identityId: string,
  deps: ChatConcurrencyDeps = {},
): { ok: true } | { ok: false; max: number; current: number } {
  const id = identityId.trim();
  if (!id) return { ok: false, max: 0, current: 0 };
  const store = deps.store ?? defaultStore;
  const max = deps.maxInflight ?? MAX_CHAT_INFLIGHT_PER_IDENTITY;
  const current = store.get(id);
  if (current >= max) return { ok: false, max, current };
  store.set(id, current + 1);
  return { ok: true };
}

export function releaseChatSlot(identityId: string, deps: ChatConcurrencyDeps = {}): void {
  const id = identityId.trim();
  if (!id) return;
  const store = deps.store ?? defaultStore;
  const current = store.get(id);
  store.set(id, Math.max(0, current - 1));
}

export function chatInflightCount(identityId: string, deps: ChatConcurrencyDeps = {}): number {
  const store = deps.store ?? defaultStore;
  return store.get(identityId.trim());
}
