/**
 * wp-ux5-stream-scroll：會議室有界呈現／捲動產品接點八案。
 * 接點：createRoomAdaptiveDripDriver（StrategyRoomView）、applyStickyScroll／updateStickToBottom。
 * 一般聊天僅比較（adaptiveTakeCount 吃光）；不改 page.tsx。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ROOM_DRIP_MAX_CODE_POINTS,
  adaptiveTakeCount,
  createAdaptiveDripDriver,
  createRoomAdaptiveDripDriver,
  roomAdaptiveTakeCount,
  type AdaptiveDripDriver,
} from "./adaptive-drip";
import { applyStickyScroll, updateStickToBottom } from "./strategy-ux-c9";

const CHUNKS = ["甲", "乙丙", "丁", "\n", "戊"] as const;
const ARRIVAL_MS = [0, 10, 20, 100, 110] as const;
const EXPECTED = CHUNKS.join("");
/** 排程參數：可控 rAF 幀間隔（ms） */
const FRAME_MS = 16;

type PresentNode = { t: number; text: string; len: number; delta: number };

/** 可控時鐘 rAF：接收不阻塞；僅 advance 觸發到期幀；pending≤driver 單鏈 */
function createClockRaf(frameMs = FRAME_MS) {
  let now = 0;
  let seq = 0;
  let maxPending = 0;
  const q = new Map<number, { due: number; cb: FrameRequestCallback }>();
  const raf = (cb: FrameRequestCallback) => {
    const id = ++seq;
    q.set(id, { due: now + frameMs, cb });
    maxPending = Math.max(maxPending, q.size);
    return id;
  };
  const caf = (id: number) => {
    q.delete(id);
  };
  const advance = (ms: number) => {
    now += ms;
    for (;;) {
      const due = [...q.entries()].filter(([, v]) => v.due <= now);
      if (!due.length) break;
      due.sort((a, b) => a[1].due - b[1].due);
      for (const [id, v] of due) {
        q.delete(id);
        v.cb(now);
      }
    }
  };
  return {
    raf,
    caf,
    advance,
    flushAll: (maxSteps = 500) => {
      for (let i = 0; i < maxSteps && q.size; i++) advance(frameMs);
    },
    now: () => now,
    pending: () => q.size,
    maxPending: () => maxPending,
    resetMaxPending: () => {
      maxPending = q.size;
    },
  };
}

/** 聊天同位：吃光 pending（對照；非 page 改檔） */
function createChatLikePresenter(
  raf: (cb: FrameRequestCallback) => number,
  caf: (id: number) => void,
  nowFn: () => number,
) {
  let pending = "";
  let displayed = "";
  let rafId = 0;
  let stopped = false;
  const presentNodes: PresentNode[] = [];
  const receiveLog: { t: number; chunk: string }[] = [];

  function flushFrame() {
    rafId = 0;
    if (stopped || !pending) return;
    const slice = pending;
    pending = "";
    displayed += slice;
    presentNodes.push({
      t: nowFn(),
      text: displayed,
      len: displayed.length,
      delta: slice.length,
    });
  }

  return {
    receive(chunk: string, t: number) {
      receiveLog.push({ t, chunk });
      if (stopped || !chunk) return;
      pending += chunk;
      if (!rafId) rafId = raf(flushFrame);
    },
    flush() {
      if (rafId) {
        caf(rafId);
        rafId = 0;
      }
      if (pending) {
        const slice = pending;
        pending = "";
        displayed += slice;
        presentNodes.push({
          t: nowFn(),
          text: displayed,
          len: displayed.length,
          delta: slice.length,
        });
      }
    },
    get displayed() {
      return displayed;
    },
    presentNodes,
    receiveLog,
  };
}

/**
 * 會議室產品接點：等同 StrategyRoomView bubblesRef + createRoomAdaptiveDripDriver
 * 切房清理＝stopAndClear（invalidateStream）
 */
function createRoomPresenter(driver: AdaptiveDripDriver, nowFn: () => number) {
  let received = "";
  let displayed = "";
  let writes = 0;
  let aWritesAfterSwitch = 0;
  let switched = false;
  const presentNodes: PresentNode[] = [];
  const receiveLog: { t: number; chunk: string }[] = [];
  let generation = 0;

  function publish(snap: ReturnType<AdaptiveDripDriver["snapshot"]>) {
    writes += 1;
    if (switched && generation >= 1) {
      // 切房後若仍寫入含 A 內容則計入違規
      const text = snap.map((b) => b.displayed).join("");
      if (text.includes("AAA")) aWritesAfterSwitch += 1;
    }
    const next = snap.map((b) => b.displayed).join("");
    const delta = Math.max(0, next.length - displayed.length);
    displayed = next;
    presentNodes.push({ t: nowFn(), text: displayed, len: displayed.length, delta });
  }

  function sync() {
    driver.upsert({
      key: "lead",
      role: "lead",
      modelId: "m",
      label: "主導",
      received,
      done: false,
    });
    driver.schedule(publish);
  }

  return {
    receive(chunk: string, t: number) {
      receiveLog.push({ t, chunk });
      received += chunk;
      sync();
    },
    complete() {
      driver.upsert({
        key: "lead",
        role: "lead",
        modelId: "m",
        label: "主導",
        received,
        done: true,
      });
      const snap = driver.flushDisplay();
      publish(snap);
    },
    /** 產品清理接點：invalidateStream → stopAndClear */
    switchSession() {
      switched = true;
      generation += 1;
      driver.stopAndClear();
      received = "";
      displayed = "";
    },
    get displayed() {
      return displayed;
    },
    get received() {
      return received;
    },
    get writes() {
      return writes;
    },
    get aWritesAfterSwitch() {
      return aWritesAfterSwitch;
    },
    get generation() {
      return generation;
    },
    presentNodes,
    receiveLog,
    pendingDisplayedGap() {
      const snap = driver.snapshot()[0];
      if (!snap) return 0;
      return [...snap.received].length - [...snap.displayed].length;
    },
  };
}

describe("UX5 stream-scroll 八案（有界會議室接點）", () => {
  it("① 一般聊天與會議室同 chunks：最終相等；列出各自呈現時間與長度", () => {
    const clock = createClockRaf(FRAME_MS);
    const chat = createChatLikePresenter(clock.raf, clock.caf, clock.now);
    // 會議室：產品工廠 createRoomAdaptiveDripDriver
    const roomDriver = createRoomAdaptiveDripDriver(clock.raf, clock.caf);
    const room = createRoomPresenter(roomDriver, clock.now);

    let cursor = 0;
    for (let i = 0; i < CHUNKS.length; i++) {
      const target = ARRIVAL_MS[i]!;
      clock.advance(target - cursor);
      cursor = target;
      chat.receive(CHUNKS[i]!, target);
      room.receive(CHUNKS[i]!, target);
    }
    clock.flushAll();
    chat.flush();
    room.complete();

    assert.equal(chat.displayed, EXPECTED);
    assert.equal(room.displayed, EXPECTED);

    // 不要求中間節點相同；僅記錄各自實際呈現時間與文字長度
    const chatSummary = chat.presentNodes.map((n) => ({ t: n.t, len: n.len }));
    const roomSummary = room.presentNodes.map((n) => ({ t: n.t, len: n.len }));
    assert.ok(chatSummary.length >= 1, `chat presents=${JSON.stringify(chatSummary)}`);
    assert.ok(roomSummary.length >= 1, `room presents=${JSON.stringify(roomSummary)}`);
    assert.equal(chat.presentNodes.at(-1)?.len, EXPECTED.length);
    assert.equal(room.presentNodes.at(-1)?.len, EXPECTED.length);
  });

  it("② 長分塊有界：present>1、每次Δ≤上限、pending排程≤1、最終精確相等", () => {
    // 選定：ROOM_DRIP_MAX_CODE_POINTS=120／幀；FRAME_MS=16（rAF 夾具）
    assert.equal(ROOM_DRIP_MAX_CODE_POINTS, 120);
    assert.equal(roomAdaptiveTakeCount(500), 120);
    assert.equal(roomAdaptiveTakeCount(50), 50);
    // 聊天預設仍吃光
    assert.equal(adaptiveTakeCount(500), 500);

    const long = "測試".repeat(1000);
    const clock = createClockRaf(FRAME_MS);
    const driver = createRoomAdaptiveDripDriver(clock.raf, clock.caf);
    const room = createRoomPresenter(driver, clock.now);

    clock.resetMaxPending();
    room.receive(long, 0);
    // complete 前推進排程至呈現完畢
    clock.flushAll();
    assert.equal(room.pendingDisplayedGap(), 0);
    assert.equal(room.displayed, long);

    const nodes = room.presentNodes;
    assert.ok(nodes.length > 1, `presentCount=${nodes.length}`);
    for (const n of nodes) {
      assert.ok(
        n.delta <= ROOM_DRIP_MAX_CODE_POINTS,
        `delta=${n.delta} > ${ROOM_DRIP_MAX_CODE_POINTS} at t=${n.t}`,
      );
    }
    assert.ok(clock.maxPending() <= 1, `maxPending=${clock.maxPending()}`);
    assert.equal(room.displayed, long);

    // 呈現節點摘要（時間／增量／長度）供報告
    const summary = nodes.map((n) => ({ t: n.t, delta: n.delta, len: n.len }));
    assert.ok(summary.length > 1);
  });

  it("③ backlog 未吐完時 complete：一次 flush gap=0，後續排程不重複寫入", () => {
    const clock = createClockRaf(FRAME_MS);
    const driver = createRoomAdaptiveDripDriver(clock.raf, clock.caf);
    const room = createRoomPresenter(driver, clock.now);
    const long = "測試".repeat(1000);
    room.receive(long, 0);
    // 只推進 1 幀：仍有 backlog
    clock.advance(FRAME_MS);
    assert.ok(room.pendingDisplayedGap() > 0, "expect backlog before complete");
    const writesBefore = room.writes;
    room.complete(); // flushDisplay 不受批次上限
    assert.equal(room.pendingDisplayedGap(), 0);
    assert.equal(room.displayed, long);
    const writesAfterFlush = room.writes;
    assert.ok(writesAfterFlush >= writesBefore);
    // 後續排程不得再寫入（flush 已 cancelSchedule）
    clock.flushAll();
    assert.equal(room.writes, writesAfterFlush);
    assert.equal(room.displayed, long);
  });

  it("④ 切房清理接點 stopAndClear：A 寫入 0，B 不含 A", () => {
    const clock = createClockRaf(FRAME_MS);
    const driver = createRoomAdaptiveDripDriver(clock.raf, clock.caf);
    const room = createRoomPresenter(driver, clock.now);
    room.receive("AAA-content", 0);
    // 產品：invalidateStream → stopAndClear
    room.switchSession();
    room.receive("BBB-only", 0);
    clock.flushAll();
    room.complete();
    assert.equal(room.aWritesAfterSwitch, 0, "切房後 A 寫入須為 0");
    assert.equal(room.displayed, "BBB-only");
    assert.ok(!room.displayed.includes("AAA"));
  });

  it("⑤ 上捲閱讀中追加：不拉底，捲動呼叫數 0", () => {
    const el = { scrollHeight: 2000, clientHeight: 500, scrollTop: 500 };
    const stick = updateStickToBottom(el);
    assert.equal(stick, false);
    el.scrollHeight = 2300;
    const r = applyStickyScroll(el, stick);
    assert.equal(r.callCount, 0);
    assert.equal(el.scrollTop, 500);
  });

  it("⑥ 貼底跟隨：scrollTop=1500→高2200 跟到 1700", () => {
    const el = { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 };
    assert.equal(updateStickToBottom(el), true);
    el.scrollHeight = 2200;
    const r = applyStickyScroll(el, true);
    assert.equal(r.callCount, 1);
    assert.equal(el.scrollTop, 1700);
  });

  it("⑦ 上捲關閉跟隨，再回底部恢復", () => {
    let stick = updateStickToBottom({
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1500,
    });
    assert.equal(stick, true);
    stick = updateStickToBottom({
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 500,
    });
    assert.equal(stick, false);
    assert.equal(
      applyStickyScroll({ scrollHeight: 2000, clientHeight: 500, scrollTop: 500 }, stick)
        .callCount,
      0,
    );
    stick = updateStickToBottom({
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1500,
    });
    assert.equal(stick, true);
    const back = { scrollHeight: 2100, clientHeight: 500, scrollTop: 1500 };
    const r = applyStickyScroll(back, stick);
    assert.equal(r.callCount, 1);
    assert.equal(r.scrollTop, 1600);
  });

  it("⑧ 卸載清理接點：寫入與 timerFires 均 0", () => {
    const clock = createClockRaf(FRAME_MS);
    const driver = createRoomAdaptiveDripDriver(clock.raf, clock.caf);
    const room = createRoomPresenter(driver, clock.now);
    room.receive("will-unmount", 0);

    // 產品：invalidateStream + clearReconcileTimers
    const timers: number[] = [];
    let timerFires = 0;
    const tid = clock.raf(() => {
      timerFires += 1;
      room.receive("LEAK", 999);
    });
    timers.push(tid);

    driver.stopAndClear();
    for (const id of timers) clock.caf(id);
    timers.length = 0;
    const writesAtClear = room.writes;

    clock.advance(5000);
    clock.flushAll();

    assert.equal(timerFires, 0, "卸載後 timerFires 須為 0");
    assert.equal(room.writes, writesAtClear, "卸載後寫入不得增加");
    assert.ok(!room.displayed.includes("LEAK"));
  });
});

describe("roomAdaptiveTakeCount 契約", () => {
  it("有界且不影響聊天 adaptiveTakeCount", () => {
    assert.equal(roomAdaptiveTakeCount(0), 0);
    assert.equal(roomAdaptiveTakeCount(120), 120);
    assert.equal(roomAdaptiveTakeCount(121), 120);
    assert.equal(adaptiveTakeCount(121), 121);
    const d = createAdaptiveDripDriver(
      (cb) => {
        cb(0);
        return 1;
      },
      () => {},
      adaptiveTakeCount,
    );
    d.upsert({ key: "k", role: "lead", modelId: "m", label: "L", received: "x".repeat(200) });
    d.schedule(() => {});
    assert.equal(d.snapshot()[0]?.displayed.length, 200);
  });
});
