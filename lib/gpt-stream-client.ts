/**
 * 一般聊天 GPT 串流的瀏覽器端接點（page.tsx 的 GPT 路徑與離線模擬共用）。
 * 排程策略與原 `createBrandTypewriter` 相同：零人為延遲＋單幀合併提交。
 */
import type { ClientGptLatency, LatencyTerminal } from "./gpt-latency";

export type FrameScheduler = {
  request(cb: () => void): number;
  cancel(id: number): void;
};

export const browserFrameScheduler: FrameScheduler = {
  request: (cb) => requestAnimationFrame(cb),
  cancel: (id) => cancelAnimationFrame(id),
};

export type GptTypewriter = {
  push: (text: string) => void;
  drain: () => Promise<void>;
  flush: () => void;
  stop: () => void;
};

export function createGptFrameTypewriter(
  onChunk: (chunk: string) => void,
  scheduler: FrameScheduler = browserFrameScheduler,
): GptTypewriter {
  let pending = "";
  let raf = 0;
  let stopped = false;
  let waiting: Promise<void> | null = null;
  let resolveWait: (() => void) | null = null;

  function armWait() {
    if (!waiting) {
      waiting = new Promise((r) => {
        resolveWait = r;
      });
    }
  }
  function clearWait() {
    resolveWait?.();
    resolveWait = null;
    waiting = null;
  }

  function flushFrame() {
    raf = 0;
    if (stopped) {
      clearWait();
      return;
    }
    if (!pending) {
      clearWait();
      return;
    }
    const slice = pending;
    pending = "";
    onChunk(slice);
    if (pending) schedule();
    else clearWait();
  }

  function schedule() {
    if (stopped || raf) return;
    armWait();
    raf = scheduler.request(flushFrame);
  }

  return {
    push(text) {
      if (stopped || !text) return;
      pending += text;
      schedule();
    },
    async drain() {
      if (stopped || (!pending && !raf)) return;
      armWait();
      await waiting;
    },
    flush() {
      if (raf) {
        scheduler.cancel(raf);
        raf = 0;
      }
      if (pending) {
        const rest = pending;
        pending = "";
        onChunk(rest);
      }
      clearWait();
    },
    stop() {
      stopped = true;
      if (raf) {
        scheduler.cancel(raf);
        raf = 0;
      }
      pending = "";
      clearWait();
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ChatStreamEvent = any;

/** 逐行解析 /api/chat NDJSON；跨 chunk／UTF-8 切片由串流解碼與行緩衝處理 */
export async function pumpChatNdjson(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onEvent: (ev: ChatStreamEvent) => void,
  onEnd: () => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      onEnd();
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      onEvent(JSON.parse(line));
    }
  }
}

export type GptStreamState = {
  hadAssistantText: boolean;
  streamOk: boolean;
  sawErrorEvent: boolean;
};

export function newGptStreamState(): GptStreamState {
  return { hadAssistantText: false, streamOk: false, sawErrorEvent: false };
}

/**
 * 讀完串流：text／thinking 交 typewriter，其餘事件交 onEvent。
 * 正常結束 drain；中止／例外 flush；最後一律 stop（之後的排程提交失效）。
 */
export async function consumeGptChatStream(io: {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  signal: AbortSignal;
  latency: ClientGptLatency;
  contentTw: GptTypewriter;
  thinkingTw: GptTypewriter;
  state: GptStreamState;
  onEvent: (ev: ChatStreamEvent) => void;
}): Promise<void> {
  const { reader, signal, latency, contentTw, thinkingTw, state, onEvent } = io;
  try {
    await pumpChatNdjson(
      reader,
      (ev) => {
        latency.observeStreamEvent(ev);
        if (ev.type === "thinking") thinkingTw.push(ev.text);
        if (ev.type === "text") {
          state.hadAssistantText = true;
          contentTw.push(ev.text);
        }
        if (ev.type === "error") state.sawErrorEvent = true;
        onEvent(ev);
      },
      () => latency.streamEnd(),
    );
    state.streamOk = !signal.aborted;
    if (state.streamOk) {
      await thinkingTw.drain();
      await contentTw.drain();
    } else {
      thinkingTw.flush();
      contentTw.flush();
    }
  } catch (e) {
    thinkingTw.flush();
    contentTw.flush();
    throw e;
  } finally {
    if (!state.streamOk) {
      thinkingTw.flush();
      contentTw.flush();
    }
    thinkingTw.stop();
    contentTw.stop();
  }
}

export function resolveGptStreamTerminal(input: {
  aborted: boolean;
  streamOk: boolean;
  error: boolean;
}): LatencyTerminal {
  return input.aborted ? "aborted" : input.streamOk && !input.error ? "completed" : "error";
}
