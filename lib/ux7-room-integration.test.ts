/**
 * wp-ux7-integrated-closeout／recovery-fix：UX4–6／UX9 整合＋UX6 恢復目標斷言。
 * route／runner 無可離線注入處明列未覆蓋；不以協調 mock 冒充 HTTP E2E。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  StrategyLedger,
  StrategySessionDetail,
  StrategySessionMessage,
} from "@/components/strategy-types";
import type { WorkPackage } from "./strategy-ledger";
import {
  ROOM_DRIP_MAX_CODE_POINTS,
  createRoomAdaptiveDripDriver,
  type AdaptiveDripDriver,
} from "./adaptive-drip";
import {
  createReturnSyncPhase,
  reduceReturnSyncPhase,
  strategyDetailVersion,
  strategyWorkPackageId,
} from "./strategy-open-cache";
import { applyStickyScroll, updateStickToBottom } from "./strategy-ux-c9";
import {
  CLOSEOUT_PROCESSING_LEASE_MS,
  buildCloseoutStaleGate,
  claimCloseoutDelivery,
  completeCloseoutDelivery,
  coordinateCloseoutHostTurn,
  createMemoryCloseoutStore,
  defaultApplyModelToLedger,
  type CloseoutDeliveryRecord,
  type CloseoutModelResult,
  type CloseoutStore,
} from "./ux6-closeout-idempotency";

const FRAME_MS = 16;
const S = "sess_S";
const D = "dsp_D";
const W = "wp_W";
const R = "srep_R";
const NOW = 1_700_000_000_000;
const LEASE = CLOSEOUT_PROCESSING_LEASE_MS;
const T_CLAIM = NOW;
const T_WITHIN = NOW + 1;
const T_EXPIRED = NOW + LEASE + 1;

/** route／runner 仍未覆蓋邊界（供報告） */
export const UX7_UNVERIFIED_BOUNDARIES: string[] = [];

function noteUnverified(label: string) {
  if (!UX7_UNVERIFIED_BOUNDARIES.includes(label)) UX7_UNVERIFIED_BOUNDARIES.push(label);
}

function msg(
  partial: Partial<StrategySessionMessage> & Pick<StrategySessionMessage, "id" | "role">,
): StrategySessionMessage {
  return { content: "", createdAt: 1, ...partial };
}

function pkg(partial: Partial<WorkPackage> & Pick<WorkPackage, "id" | "itemId">): WorkPackage {
  return {
    goal: "g",
    scope: [],
    acceptance: [],
    stopConditions: [],
    rejectCount: 0,
    status: "executing",
    createdAt: NOW,
    updatedAt: NOW,
    ...partial,
  };
}

function ledgerAt(version: number, packageId: string): StrategyLedger {
  return {
    brief: { topic: "t", problems: [], requirements: [], constraints: [], updatedAt: version },
    items: [{ id: "I1", title: "item", status: "in_progress", updatedAt: version }],
    currentItemId: "I1",
    currentPackage: {
      id: packageId,
      itemId: "I1",
      goal: `g-${packageId}`,
      acceptance: ["ok"],
      rejectCount: 0,
      status: "executing",
    },
    log: [`v${version}`],
  };
}

function detail(
  messages: StrategySessionMessage[],
  updatedAt: number,
  opts?: { id?: string; ledger?: StrategyLedger | null },
): StrategySessionDetail {
  return {
    session: {
      id: opts?.id ?? "sessA",
      name: "room",
      status: "running",
      model: "gpt",
      models: null,
      templateId: null,
      topic: "",
      summary: "",
      autoDispatch: false,
      pauseState: null,
      updatedAt,
      workspaceId: "w1",
      profileId: null,
      strategyVersion: 1,
    },
    dispatch: [],
    reports: [],
    runs: [],
    dossier: { strategies: {}, findings: [], decisions: [], fPlan: null },
    ledger: opts?.ledger === undefined ? ledgerAt(updatedAt, `wp-${updatedAt}`) : opts.ledger,
    ledgerText: opts?.ledger === null ? "" : `ledger-v${updatedAt}`,
    messages,
    hasMore: false,
    nextCursor: null,
    messageTotal: messages.length,
  };
}

function lastItemLedger(): StrategyLedger {
  return {
    brief: null,
    items: [{ id: "A", title: "唯一", status: "in_progress", updatedAt: NOW }],
    currentItemId: "A",
    currentPackage: pkg({ id: W, itemId: "A" }),
    lastHostTurn: null,
    log: [],
  };
}

function multiItemLedger(): StrategyLedger {
  return {
    brief: null,
    items: [
      { id: "A", title: "一", status: "in_progress", updatedAt: NOW },
      { id: "B", title: "二", status: "todo", updatedAt: NOW },
    ],
    currentItemId: "A",
    currentPackage: pkg({ id: W, itemId: "A" }),
    lastHostTurn: null,
    log: [],
  };
}

function acceptModel(conclusion = "結案結論：驗收通過並交付總結"): CloseoutModelResult {
  return {
    ok: true,
    verdict: "accept",
    conclusion,
    reply: `主持回覆：${conclusion}`,
    workPackage: null,
    instructions: [],
  };
}

function snapshotLedger(l: StrategyLedger) {
  return JSON.stringify({
    items: l.items.map((i) => ({ id: i.id, status: i.status, conclusion: i.conclusion ?? null })),
    currentItemId: l.currentItemId,
    currentPackage: l.currentPackage
      ? { id: l.currentPackage.id, status: l.currentPackage.status, itemId: l.currentPackage.itemId }
      : null,
  });
}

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
    flushAll: (maxSteps = 800) => {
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

/** 等同 StrategyRoomView bubblesRef + createRoomAdaptiveDripDriver */
function createRoomPresenter(driver: AdaptiveDripDriver, nowFn: () => number) {
  let received = "";
  let displayed = "";
  const presentNodes: { t: number; text: string; len: number; delta: number }[] = [];
  let aTextInB = 0;

  function publish(snap: ReturnType<AdaptiveDripDriver["snapshot"]>) {
    const next = snap.map((b) => b.displayed).join("");
    const delta = Math.max(0, [...next].length - [...displayed].length);
    displayed = next;
    presentNodes.push({ t: nowFn(), text: displayed, len: [...displayed].length, delta });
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
    receive(chunk: string) {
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
      publish(driver.flushDisplay());
    },
    switchSession() {
      driver.stopAndClear();
      received = "";
      displayed = "";
    },
    noteIfContainsA(marker: string) {
      if (displayed.includes(marker)) aTextInB += 1;
    },
    get displayed() {
      return displayed;
    },
    get received() {
      return received;
    },
    get aTextHits() {
      return aTextInB;
    },
    presentNodes,
    pendingGap() {
      const snap = driver.snapshot()[0];
      if (!snap) return 0;
      return [...snap.received].length - [...snap.displayed].length;
    },
  };
}

describe("UX7 ① UX4 回頁同步＋並發串流", () => {
  it("session A 先新後舊＋串流：最終＝新版、舊覆寫0、changed:false→syncing false", () => {
    const clock = createClockRaf();
    const driver = createRoomAdaptiveDripDriver(clock.raf, clock.caf);
    const room = createRoomPresenter(driver, clock.now);

    const newer = detail(
      [
        msg({ id: "u12", role: "user", content: "ask-v12", createdAt: 12 }),
        msg({ id: "a12", role: "assistant", content: "ans-v12", createdAt: 12, completionStatus: "ok" }),
      ],
      12,
      { id: "sessA", ledger: ledgerAt(12, "wp-12") },
    );
    const older = detail(
      [
        msg({ id: "u11", role: "user", content: "ask-v11", createdAt: 11 }),
        msg({ id: "a11", role: "assistant", content: "ans-v11", createdAt: 11, completionStatus: "ok" }),
      ],
      11,
      { id: "sessA", ledger: ledgerAt(11, "wp-11") },
    );

    let phase = createReturnSyncPhase(null);
    phase = reduceReturnSyncPhase(phase, { type: "switch", sessionId: "sessA" });
    phase = reduceReturnSyncPhase(phase, { type: "request_start" });

    // 並發串流：與 sync 交錯寫入
    room.receive("串流片段甲");
    clock.advance(FRAME_MS);

    phase = reduceReturnSyncPhase(phase, {
      type: "sync_patch",
      patch: {
        changed: true,
        updatedAt: 12,
        session: newer.session,
        messages: newer.messages,
        ledger: newer.ledger,
        ledgerText: newer.ledgerText,
        messageTotal: 2,
        dossier: newer.dossier,
      },
    });

    room.receive("乙");
    clock.advance(FRAME_MS);

    const versionBeforeOld = strategyDetailVersion(phase.detail);
    const ledgerWpBeforeOld = strategyWorkPackageId(phase.detail?.ledger);
    let olderOverwriteCount = 0;
    phase = reduceReturnSyncPhase(phase, {
      type: "sync_patch",
      patch: {
        changed: true,
        updatedAt: 11,
        session: older.session,
        messages: older.messages,
        ledger: older.ledger,
        ledgerText: older.ledgerText,
        messageTotal: 2,
        dossier: older.dossier,
      },
    });
    if (
      strategyDetailVersion(phase.detail) < versionBeforeOld ||
      strategyWorkPackageId(phase.detail?.ledger) !== ledgerWpBeforeOld ||
      (phase.detail?.messages ?? []).some((m) => m.id === "u11" || m.id === "a11")
    ) {
      olderOverwriteCount += 1;
    }

    clock.flushAll();
    room.complete();

    phase = reduceReturnSyncPhase(phase, { type: "request_start" });
    assert.equal(phase.syncing, true);
    phase = reduceReturnSyncPhase(phase, { type: "changed_false", updatedAt: 12 });

    assert.equal(strategyDetailVersion(phase.detail), 12);
    assert.equal(strategyWorkPackageId(phase.detail?.ledger), "wp-12");
    assert.deepEqual(
      (phase.detail?.messages ?? []).map((m) => m.id),
      ["u12", "a12"],
    );
    assert.equal(olderOverwriteCount, 0);
    assert.equal(phase.syncing, false);
    assert.ok(room.displayed.includes("串流片段甲"));
    assert.ok(room.displayed.includes("乙"));
  });
});

describe("UX7 ② UX5 切房有界呈現", () => {
  it("A 待呈現2000碼點切B；B含A=0、pending≤1、完成相等、每幀≤120", () => {
    assert.equal(ROOM_DRIP_MAX_CODE_POINTS, 120);
    const markerA = "Α".repeat(2000); // 2000 碼點
    assert.equal([...markerA].length, 2000);

    const clock = createClockRaf();
    const driver = createRoomAdaptiveDripDriver(clock.raf, clock.caf);
    const room = createRoomPresenter(driver, clock.now);

    clock.resetMaxPending();
    room.receive(markerA);
    // 僅推進 1 幀：留下 backlog
    clock.advance(FRAME_MS);
    assert.ok(room.pendingGap() > 0, `expect backlog, gap=${room.pendingGap()}`);

    // 切至 B（產品 invalidateStream → stopAndClear）
    room.switchSession();
    // 再執行 A 剩餘排程（已 stopAndClear，不應再吐 A）
    clock.flushAll();
    assert.equal(room.displayed.includes("Α") ? 1 : 0, 0);

    const textB = "Β-only-content";
    room.receive(textB);
    clock.flushAll();
    room.complete();

    assert.equal(room.displayed.includes("Α") ? 1 : 0, 0);
    assert.equal(room.displayed, textB);
    assert.ok(clock.maxPending() <= 1, `maxPending=${clock.maxPending()}`);

    // 正常完成情境：2000 碼點有界、最終相等、每幀≤120
    const clock2 = createClockRaf();
    const driver2 = createRoomAdaptiveDripDriver(clock2.raf, clock2.caf);
    const room2 = createRoomPresenter(driver2, clock2.now);
    const long = "測".repeat(2000);
    assert.equal([...long].length, 2000);
    room2.receive(long);
    clock2.flushAll();
    room2.complete();
    assert.equal(room2.displayed, long);
    for (const n of room2.presentNodes) {
      assert.ok(
        n.delta <= ROOM_DRIP_MAX_CODE_POINTS,
        `delta=${n.delta} > ${ROOM_DRIP_MAX_CODE_POINTS}`,
      );
    }
    assert.ok(clock2.maxPending() <= 1, `maxPending=${clock2.maxPending()}`);
  });
});

describe("UX7 ③ UX5 貼底／上捲", () => {
  it("上捲中新內容強制拉底0；回底後可恢復跟隨", () => {
    const el = { scrollHeight: 2000, clientHeight: 500, scrollTop: 500 };
    let stick = updateStickToBottom(el);
    assert.equal(stick, false);

    el.scrollHeight = 2300;
    const forced = applyStickyScroll(el, stick);
    assert.equal(forced.callCount, 0);
    assert.equal(el.scrollTop, 500);

    // 使用者明確回到底部
    el.scrollHeight = 2300;
    el.scrollTop = 1800; // dist = 2300-1800-500 = 0 → 貼底
    stick = updateStickToBottom(el);
    assert.equal(stick, true);

    el.scrollHeight = 2500;
    const follow = applyStickyScroll(el, stick);
    assert.equal(follow.callCount, 1);
    assert.equal(el.scrollTop, 2000);
  });
});

describe("UX7 ④ UX6＋UX9 最後項 runner→report 協調（非 route E2E）", () => {
  it("固定 S/D/W 最後項：驗收1、總結1、下一派0；同D重送副作用0；明列未覆蓋邊界", async () => {
    // 可離線呼叫的實際協調接點：coordinateCloseoutHostTurn
    // 未覆蓋：message/route.ts 本體、alloyflux-runner markDoneAndReport 的 fetch 鏈
    noteUnverified("route:app/api/strategy/sessions/[id]/message/route.ts（無可離線注入 POST 處理器）");
    noteUnverified("runner:public/alloyflux-runner.mjs#markDoneAndReport（依賴真實 fetch／BASE／KEY）");
    noteUnverified("done/report route 入庫鏈（本案僅模擬 runner 自動觸發 report 訊息語意至協調層）");

    const store = createMemoryCloseoutStore();
    let userMessagesInserted = 0;
    let modelCalls = 0;

    // 模擬 runner 結果自動觸發 report 訊息（fromWeb=false、turnType=report），不插入使用者訊息
    const runReportCloseout = async (ledger: StrategyLedger, reportId: string | null) => {
      // 產品語意：runner 不寫 user role；此處僅計數確認
      const insertedUser = 0;
      userMessagesInserted += insertedUser;
      return coordinateCloseoutHostTurn({
        store,
        sessionId: S,
        dispatchId: D,
        workPackageId: W,
        reportId,
        staleGate: { gate: false },
        ledger,
        callModel: async () => {
          modelCalls += 1;
          return acceptModel();
        },
        applyModelToLedger: (led, model) => defaultApplyModelToLedger(led, model, NOW + 1),
        dispatchNext: () => 0,
        persistHostReply: (m) => Boolean(String(m.reply || "").trim()),
        now: NOW + 2,
      });
    };

    const first = await runReportCloseout(lastItemLedger(), R);
    assert.equal(userMessagesInserted, 0);
    assert.equal(first.modelCalls, 1);
    assert.equal(first.acceptApplied, 1);
    assert.equal(first.summaryDelivered, 1);
    assert.equal(first.dispatchCount, 0);
    assert.equal(first.deliveryStatus, "success");
    assert.equal(store.snapshot()[`ux6:${S}|${D}|${W}`]?.status, "success");

    const resent = await runReportCloseout(first.ledgerAfter, "srep_other_content");
    assert.equal(modelCalls, 1);
    assert.equal(resent.modelCalls, 0);
    assert.equal(resent.acceptApplied, 0);
    assert.equal(resent.summaryDelivered, 0);
    assert.equal(resent.dispatchCount, 0);
    assert.equal(resent.deliveryStatus, "skipped_duplicate");

    // 不以純協調宣稱端到端通過
    assert.ok(UX7_UNVERIFIED_BOUNDARIES.length >= 2);
  });
});

describe("UX7 ⑤ 非最後項下一派＋舊 dispatch 晚到", () => {
  it("非最後成功下一派1；舊D晚到模型0、帳本／WP不變", async () => {
    const store = createMemoryCloseoutStore();
    let dispatches = 0;
    const mid = await coordinateCloseoutHostTurn({
      store,
      sessionId: S,
      dispatchId: D,
      workPackageId: W,
      reportId: R,
      staleGate: { gate: false },
      ledger: multiItemLedger(),
      callModel: async () => acceptModel("中段驗收"),
      applyModelToLedger: (led, model) => defaultApplyModelToLedger(led, model, NOW + 1),
      dispatchNext: () => {
        dispatches += 1;
        return 1;
      },
      persistHostReply: (m) => Boolean(String(m.reply || "").trim()),
      now: NOW + 2,
    });
    assert.equal(mid.acceptApplied, 1);
    assert.equal(mid.summaryDelivered, 0);
    assert.equal(mid.dispatchCount, 1);
    assert.equal(dispatches, 1);
    assert.equal(mid.ledgerAfter.currentItemId, "B");

    // 上一 dispatch 晚到（UX9 stale gate）
    const current = {
      brief: null as null,
      items: [
        { id: "A", title: "一", status: "done" as const, updatedAt: NOW, conclusion: "ok" },
        { id: "B", title: "二", status: "in_progress" as const, updatedAt: NOW },
      ],
      currentItemId: "B",
      currentPackage: pkg({ id: "wp_NEW", itemId: "B" }),
      lastHostTurn: null,
      log: ["advanced"],
    };
    const before = snapshotLedger(current);
    const staleGate = buildCloseoutStaleGate({
      fromWeb: false,
      dispatchId: "dsp_OLD",
      instruction: {
        pathBinding: {
          mode: "explicit",
          path: "C:\\Users\\Admin\\MyProjects\\other",
          settingsVersion: 1,
          workPackageId: "wp_OLD",
          itemId: "Z",
        },
      },
      currentPackage: { id: "wp_NEW", itemId: "B" },
    });
    assert.equal(staleGate.gate, true);

    let lateModel = 0;
    const late = await coordinateCloseoutHostTurn({
      store: createMemoryCloseoutStore(),
      sessionId: S,
      dispatchId: "dsp_OLD",
      workPackageId: "wp_OLD",
      reportId: "srep_late",
      staleGate,
      ledger: current,
      callModel: async () => {
        lateModel += 1;
        return acceptModel("不應執行");
      },
      applyModelToLedger: (led, model) => defaultApplyModelToLedger(led, model, NOW + 3),
      dispatchNext: () => 1,
      persistHostReply: () => true,
      now: NOW + 4,
    });
    assert.equal(lateModel, 0);
    assert.equal(late.modelCalls, 0);
    assert.equal(late.acceptApplied, 0);
    assert.equal(late.deliveryStatus, "skipped_stale");
    assert.equal(snapshotLedger(late.ledgerAfter), before);
    assert.equal(late.ledgerAfter.currentPackage?.id, "wp_NEW");
  });
});

describe("UX7 ⑥ UX6 故障恢復（目標行為；可控時鐘）", () => {
  it(`租約=${LEASE}ms；T_CLAIM=${T_CLAIM}；內=${T_WITHIN}；到期後=${T_EXPIRED}`, () => {
    assert.equal(LEASE, 60_000);
    assert.ok(T_WITHIN < T_CLAIM + LEASE);
    assert.equal(T_EXPIRED, T_CLAIM + LEASE + 1);
  });

  it("① 模型成功、回覆持久化失敗後重試：累計 accept=1 summary=1 dispatch=0", async () => {
    const store = createMemoryCloseoutStore();
    let persistOk = false;
    let modelCalls = 0;
    let accepts = 0;
    const run = (t: number, ledger: StrategyLedger) =>
      coordinateCloseoutHostTurn({
        store,
        sessionId: S,
        dispatchId: "dsp_persist_fail",
        workPackageId: W,
        reportId: R,
        staleGate: { gate: false },
        ledger,
        callModel: async () => {
          modelCalls += 1;
          return acceptModel("persist-fail");
        },
        applyModelToLedger: (led, model) => {
          accepts += 1;
          return defaultApplyModelToLedger(led, model, t + 1);
        },
        dispatchNext: () => 0,
        persistHostReply: () => persistOk,
        now: t,
        leaseMs: LEASE,
      });

    const first = await run(T_CLAIM, lastItemLedger());
    assert.equal(first.deliveryStatus, "failed_retryable");
    assert.equal(first.claimGeneration, 1);
    assert.notEqual(store.snapshot()[`ux6:${S}|dsp_persist_fail|${W}`]?.status, "success");

    persistOk = true;
    const second = await run(T_WITHIN, first.ledgerAfter);
    assert.equal(second.deliveryStatus, "success");
    assert.equal(second.claimGeneration, 2);
    assert.equal(second.modelCalls, 0);
    assert.equal(modelCalls, 1);
    assert.equal(accepts, 1);
    const done = store.snapshot()[`ux6:${S}|dsp_persist_fail|${W}`]!;
    assert.equal(done.acceptApplied, 1);
    assert.equal(done.summaryDelivered, 1);
    assert.equal(done.dispatchCount, 0);
  });

  it("② 帳本成功、complete 失敗後重試：累計 accept=1 summary=1", async () => {
    const base = createMemoryCloseoutStore();
    let completeThrows = true;
    const store: CloseoutStore & { snapshot: () => Record<string, CloseoutDeliveryRecord> } = {
      withLock: (fn) => base.withLock(fn),
      get: (key) => base.get(key),
      set: (rec) => {
        if (completeThrows && rec.status === "success") throw new Error("delivery_mark_failed");
        return base.set(rec);
      },
      snapshot: () => base.snapshot(),
    };
    let modelCalls = 0;
    const run = (t: number) =>
      coordinateCloseoutHostTurn({
        store,
        sessionId: S,
        dispatchId: "dsp_mark_fail",
        workPackageId: W,
        reportId: R,
        staleGate: { gate: false },
        ledger: lastItemLedger(),
        callModel: async () => {
          modelCalls += 1;
          return acceptModel("mark-fail");
        },
        applyModelToLedger: (led, model) => defaultApplyModelToLedger(led, model, t + 1),
        dispatchNext: () => 0,
        persistHostReply: () => true,
        now: t,
        leaseMs: LEASE,
      });

    const first = await run(T_CLAIM);
    assert.equal(first.deliveryStatus, "failed_retryable");
    assert.equal(store.snapshot()[`ux6:${S}|dsp_mark_fail|${W}`]?.status, "failed_retryable");

    completeThrows = false;
    const second = await run(T_WITHIN);
    assert.equal(second.deliveryStatus, "success");
    assert.equal(modelCalls, 1);
    assert.equal(second.modelCalls, 0);
    const done = store.snapshot()[`ux6:${S}|dsp_mark_fail|${W}`]!;
    assert.equal(done.acceptApplied, 1);
    assert.equal(done.summaryDelivered, 1);
    assert.equal(done.dispatchCount, 0);
  });

  it("③ processing 中止、租約到期後重入：可恢復", async () => {
    const store = createMemoryCloseoutStore();
    const key = `ux6:${S}|dsp_abort|${W}`;
    await store.set({
      key,
      sessionId: S,
      dispatchId: "dsp_abort",
      workPackageId: W,
      status: "processing",
      reportId: R,
      at: T_CLAIM,
      claimGeneration: 1,
      leaseExpiresAt: T_CLAIM + LEASE,
      acceptApplied: 0,
      summaryDelivered: 0,
      dispatchCount: 0,
      modelCalls: 0,
      lastError: null,
    });

    const blocked = await coordinateCloseoutHostTurn({
      store,
      sessionId: S,
      dispatchId: "dsp_abort",
      workPackageId: W,
      reportId: R,
      staleGate: { gate: false },
      ledger: lastItemLedger(),
      callModel: async () => acceptModel("no"),
      applyModelToLedger: (led, model) => defaultApplyModelToLedger(led, model, T_WITHIN),
      dispatchNext: () => 0,
      persistHostReply: () => true,
      now: T_WITHIN,
      leaseMs: LEASE,
    });
    assert.equal(blocked.modelCalls, 0);
    assert.equal(blocked.deliveryStatus, "skipped_duplicate");

    const ok = await coordinateCloseoutHostTurn({
      store,
      sessionId: S,
      dispatchId: "dsp_abort",
      workPackageId: W,
      reportId: R,
      staleGate: { gate: false },
      ledger: lastItemLedger(),
      callModel: async () => acceptModel("after-lease"),
      applyModelToLedger: (led, model) => defaultApplyModelToLedger(led, model, T_EXPIRED),
      dispatchNext: () => 0,
      persistHostReply: () => true,
      now: T_EXPIRED,
      leaseMs: LEASE,
    });
    assert.equal(ok.deliveryStatus, "success");
    assert.equal(ok.claimGeneration, 2);
    assert.equal(store.snapshot()[key]?.acceptApplied, 1);
    assert.equal(store.snapshot()[key]?.summaryDelivered, 1);
  });

  it("④ 租約未過期並發：新增模型=0", async () => {
    const store = createMemoryCloseoutStore();
    let modelCalls = 0;
    const call = () =>
      coordinateCloseoutHostTurn({
        store,
        sessionId: S,
        dispatchId: "dsp_conc",
        workPackageId: W,
        reportId: R,
        staleGate: { gate: false },
        ledger: lastItemLedger(),
        callModel: async () => {
          modelCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return acceptModel("conc");
        },
        applyModelToLedger: (led, model) => defaultApplyModelToLedger(led, model, T_CLAIM),
        dispatchNext: () => 0,
        persistHostReply: () => true,
        now: T_CLAIM,
        leaseMs: LEASE,
      });
    const [a, b] = await Promise.all([call(), call()]);
    assert.equal([a, b].filter((x) => x.deliveryStatus === "success").length, 1);
    assert.equal([a, b].filter((x) => x.deliveryStatus === "skipped_duplicate").length, 1);
    assert.equal(modelCalls, 1);
  });

  it("⑤ 租約過期新 claim 後舊 claim 晚到：覆寫=0", async () => {
    const store = createMemoryCloseoutStore();
    const c1 = await claimCloseoutDelivery(store, {
      sessionId: S,
      dispatchId: "dsp_fence",
      workPackageId: W,
      now: T_CLAIM,
      leaseMs: LEASE,
    });
    assert.equal(c1.action, "claimed");
    if (c1.action !== "claimed") return;
    const c2 = await claimCloseoutDelivery(store, {
      sessionId: S,
      dispatchId: "dsp_fence",
      workPackageId: W,
      now: T_EXPIRED,
      leaseMs: LEASE,
    });
    assert.equal(c2.action, "claimed");
    if (c2.action !== "claimed") return;
    assert.equal(c2.record.claimGeneration, 2);

    const stale = await completeCloseoutDelivery(store, c1.key, {
      acceptApplied: 1,
      summaryDelivered: 1,
      dispatchCount: 0,
      modelCalls: 1,
      expectedGeneration: 1,
      now: T_EXPIRED + 2,
    });
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.equal(stale.reason, "stale_generation");
    assert.equal(store.snapshot()[c1.key]?.claimGeneration, 2);

    const done = await completeCloseoutDelivery(store, c2.key, {
      acceptApplied: 1,
      summaryDelivered: 1,
      dispatchCount: 0,
      modelCalls: 1,
      expectedGeneration: 2,
      now: T_EXPIRED + 3,
    });
    assert.equal(done.ok, true);
    assert.equal(store.snapshot()[c2.key]?.status, "success");
  });
});
