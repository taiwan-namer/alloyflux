/**
 * wp-sec9-two-process-quota｜測試用 SharedRateLimitBackend → loopback 共享服務。
 * 僅允許 127.0.0.1；實作產品 SharedRateLimitBackend 契約，不複製准入邏輯。
 */
import type {
  SharedConsumeInput,
  SharedConsumeResult,
  SharedRateLimitBackend,
} from "@/lib/shared-rate-limiter";

export type LoopbackHttpSharedBackendOpts = {
  baseUrl: string;
  /** 可注入 fetch（測試計數）；預設 globalThis.fetch */
  fetchImpl?: typeof fetch;
};

function assertLoopbackBase(baseUrl: string): string {
  const u = new URL(baseUrl);
  if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") {
    throw new Error(`sec9 loopback backend requires 127.0.0.1, got ${u.hostname}`);
  }
  return u.origin.replace(/\/$/, "");
}

export class LoopbackHttpSharedRateLimitBackend implements SharedRateLimitBackend {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: LoopbackHttpSharedBackendOpts) {
    this.base = assertLoopbackBase(opts.baseUrl);
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async tryConsume(
    input: SharedConsumeInput & { nowMs: number },
  ): Promise<SharedConsumeResult> {
    const res = await this.fetchImpl(`${this.base}/v1/tryConsume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      throw new Error(`shared backend HTTP ${res.status}`);
    }
    return (await res.json()) as SharedConsumeResult;
  }

  async release(input: {
    key: string;
    cost?: number;
    nowMs: number;
    windowMs: number;
  }): Promise<void> {
    const res = await this.fetchImpl(`${this.base}/v1/release`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      throw new Error(`shared backend release HTTP ${res.status}`);
    }
  }
}
