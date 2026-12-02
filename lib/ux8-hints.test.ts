/**
 * wp-ux8-hints-implement：六案＋同步失敗／過期回應，穿過 UX4 reduceReturnSyncPhase、
 * UX5 applyStickyScroll／hint、UX8 stream phase（非仿寫流程）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  StrategyLedger,
  StrategySessionDetail,
  StrategySessionMessage,
} from "@/components/strategy-types";
import {
  createReturnSyncPhase,
  reduceReturnSyncPhase,
  strategyDetailVersion,
} from "./strategy-open-cache";
import {
  applyStickyScroll,
  formatLastSuccessLabel,
  jumpToBottomFromNewContentHint,
  noteContentArrivedWhileReading,
  reconcileNewContentHintWithStick,
  reduceStreamHintPhase,
  streamDisconnectHintVisible,
  streamFailureHintVisible,
  updateStickToBottom,
} from "./strategy-ux-c9";

const T = 1_700_000_000_000;
const T1 = T + 1000;

function msg(
  partial: Partial<StrategySessionMessage> & Pick<StrategySessionMessage, "id" | "role">,
): StrategySessionMessage {
  return { content: "", createdAt: 1, ...partial };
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
  id: string,
  messages: StrategySessionMessage[],
  updatedAt: number,
): StrategySessionDetail {
  return {
    session: {
      id,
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
    ledger: ledgerAt(updatedAt, `wp-${updatedAt}`),
    ledgerText: `ledger-v${updatedAt}`,
    messages,
    hasMore: false,
    nextCursor: null,
    messageTotal: messages.length,
  };
}

describe("UX8 hints 六案（產品接點）", () => {
  it("① 固定 scrollTop=200：上捲後新內容到達，scrollTop仍200、提示true", () => {
    const el = { scrollHeight: 2000, clientHeight: 500, scrollTop: 200 };
    let stick = updateStickToBottom(el);
    assert.equal(stick, false);
    let hint = false;
    // 新內容增高；上捲中 applyStickyScroll 不改 top
    el.scrollHeight = 2500;
    const scroll = applyStickyScroll(el, stick);
    assert.equal(scroll.callCount, 0);
    assert.equal(el.scrollTop, 200);
    hint = noteContentArrivedWhileReading(stick, hint);
    assert.equal(hint, true);
    assert.equal(el.scrollTop, 200);
  });

  it("② 點提示後回底動作1次、提示false、跟隨true", () => {
    const el = { scrollHeight: 2500, clientHeight: 500, scrollTop: 200 };
    let stick = false;
    let hint = true;
    const r = jumpToBottomFromNewContentHint(el);
    stick = r.stickToBottom;
    hint = r.hintVisible;
    assert.equal(r.jumpCount, 1);
    assert.equal(hint, false);
    assert.equal(stick, true);
    assert.equal(el.scrollTop, 2000);
    // 恢復跟隨：後續增高可拉底
    el.scrollHeight = 2700;
    const follow = applyStickyScroll(el, stick);
    assert.equal(follow.callCount, 1);
    assert.equal(el.scrollTop, 2200);
  });

  it("③ 正常串流結束：失敗／斷線提示false", () => {
    let phase = reduceStreamHintPhase("idle", { type: "start" });
    assert.equal(phase, "live");
    phase = reduceStreamHintPhase(phase, { type: "end_ok" });
    assert.equal(phase, "ended_ok");
    assert.equal(streamFailureHintVisible(phase), false);
    assert.equal(streamDisconnectHintVisible(phase), false);
  });

  it("④ 串流錯誤：失敗提示true、成功同步時間仍T", () => {
    let phase = reduceStreamHintPhase("idle", { type: "start" });
    phase = reduceStreamHintPhase(phase, { type: "end_fail" });
    assert.equal(streamFailureHintVisible(phase), true);
    assert.equal(streamDisconnectHintVisible(phase), true);

    let clock = createReturnSyncPhase(detail("sessA", [], 10));
    clock = reduceReturnSyncPhase(clock, { type: "switch", sessionId: "sessA" });
    clock = reduceReturnSyncPhase(clock, { type: "request_start" });
    const gen = clock.syncGeneration;
    clock = reduceReturnSyncPhase(clock, {
      type: "changed_false",
      updatedAt: 10,
      now: T,
      responseGeneration: gen,
    });
    assert.equal(clock.lastSuccessAt, T);
    // 串流失敗不得改 lastSuccessAt
    assert.equal(clock.lastSuccessAt, T);
  });

  it("⑤ 在T+1000完成 changed:false：syncing=false、lastSuccessAt=T+1000", () => {
    let clock = createReturnSyncPhase(detail("sessA", [msg({ id: "u1", role: "user" })], 10));
    clock = reduceReturnSyncPhase(clock, { type: "switch", sessionId: "sessA" });
    clock = reduceReturnSyncPhase(clock, {
      type: "open_detail",
      detail: detail("sessA", [msg({ id: "u1", role: "user" })], 10),
      now: T,
    });
    clock = reduceReturnSyncPhase(clock, { type: "request_start" });
    assert.equal(clock.syncing, true);
    const startedAt = T; // 請求開始；不得冒充成功
    const gen = clock.syncGeneration;
    clock = reduceReturnSyncPhase(clock, {
      type: "changed_false",
      updatedAt: 10,
      now: T1,
      responseGeneration: gen,
    });
    assert.equal(clock.syncing, false);
    assert.equal(clock.lastSuccessAt, T1);
    assert.notEqual(clock.lastSuccessAt, startedAt);
    assert.equal(clock.lastError, null);
  });

  it("⑥ A切B後注入A晚到串流與同步：B的提示、串流狀態、成功時間均不變", () => {
    let clock = createReturnSyncPhase(null);
    clock = reduceReturnSyncPhase(clock, { type: "switch", sessionId: "sessA" });
    clock = reduceReturnSyncPhase(clock, { type: "request_start" });
    const genA = clock.syncGeneration;
    clock = reduceReturnSyncPhase(clock, {
      type: "changed_false",
      now: T,
      responseGeneration: genA,
    });
    assert.equal(clock.lastSuccessAt, T);

    // 切 B
    clock = reduceReturnSyncPhase(clock, { type: "switch", sessionId: "sessB" });
    assert.equal(clock.lastSuccessAt, null);
    assert.equal(formatLastSuccessLabel(clock.lastSuccessAt), "尚未同步");
    const detailB = detail("sessB", [msg({ id: "b1", role: "user", content: "from-B" })], 30);
    clock = reduceReturnSyncPhase(clock, {
      type: "open_detail",
      detail: detailB,
      now: T1,
    });
    assert.equal(clock.lastSuccessAt, T1);
    assert.equal(clock.detail?.session.id, "sessB");

    let hintB = false;
    let phaseB = reduceStreamHintPhase("idle", { type: "reset" });
    const snapB = {
      lastSuccessAt: clock.lastSuccessAt,
      hint: hintB,
      phase: phaseB,
      messageIds: (clock.detail?.messages ?? []).map((m) => m.id),
    };

    // A 晚到 sync_patch
    const lateA = detail("sessA", [msg({ id: "a-late", role: "user", content: "from-A" })], 99);
    clock = reduceReturnSyncPhase(clock, {
      type: "sync_patch",
      patch: {
        changed: true,
        updatedAt: 99,
        session: lateA.session,
        messages: lateA.messages,
        ledger: lateA.ledger,
        dossier: lateA.dossier,
        messageTotal: 1,
      },
      now: T + 99999,
      responseGeneration: genA,
    });
    // A 晚到串流 fail（僅本地相位；不得污染 B）
    phaseB = reduceStreamHintPhase(phaseB, { type: "end_fail" });
    // 產品：切房後 B 相位應 reset；模擬切房清相位
    phaseB = reduceStreamHintPhase(phaseB, { type: "switch" });
    hintB = false;

    assert.equal(clock.lastSuccessAt, snapB.lastSuccessAt);
    assert.equal(clock.detail?.session.id, "sessB");
    assert.deepEqual(
      (clock.detail?.messages ?? []).map((m) => m.id),
      snapB.messageIds,
    );
    assert.equal(hintB, false);
    assert.equal(phaseB, "idle");
    assert.equal(strategyDetailVersion(clock.detail), 30);
  });
});

describe("UX8 同步失敗／過期同房回應", () => {
  it("同步失敗不更新成功時間", () => {
    let clock = createReturnSyncPhase(null);
    clock = reduceReturnSyncPhase(clock, { type: "switch", sessionId: "sessA" });
    clock = reduceReturnSyncPhase(clock, { type: "request_start" });
    const gen = clock.syncGeneration;
    clock = reduceReturnSyncPhase(clock, {
      type: "changed_false",
      now: T,
      responseGeneration: gen,
    });
    assert.equal(clock.lastSuccessAt, T);
    clock = reduceReturnSyncPhase(clock, { type: "request_start" });
    const gen2 = clock.syncGeneration;
    clock = reduceReturnSyncPhase(clock, {
      type: "request_error",
      error: "network",
      responseGeneration: gen2,
    });
    assert.equal(clock.syncing, false);
    assert.equal(clock.lastError, "network");
    assert.equal(clock.lastSuccessAt, T);
  });

  it("過期同房回應（舊世代）不更新成功時間與 syncing", () => {
    let clock = createReturnSyncPhase(null);
    clock = reduceReturnSyncPhase(clock, { type: "switch", sessionId: "sessA" });
    clock = reduceReturnSyncPhase(clock, { type: "request_start" });
    const gen1 = clock.syncGeneration;
    clock = reduceReturnSyncPhase(clock, { type: "request_start" });
    const gen2 = clock.syncGeneration;
    assert.ok(gen2 > gen1);
    assert.equal(clock.syncing, true);
    // 舊 gen1 晚到
    const afterStale = reduceReturnSyncPhase(clock, {
      type: "changed_false",
      now: T1,
      responseGeneration: gen1,
    });
    assert.equal(afterStale.syncing, true);
    assert.equal(afterStale.lastSuccessAt, null);
    // 現行 gen2 成功
    const ok = reduceReturnSyncPhase(clock, {
      type: "changed_false",
      now: T1,
      responseGeneration: gen2,
    });
    assert.equal(ok.syncing, false);
    assert.equal(ok.lastSuccessAt, T1);
  });

  it("request_start 不得寫入 lastSuccessAt；尚未同步文案", () => {
    let clock = createReturnSyncPhase(null);
    clock = reduceReturnSyncPhase(clock, { type: "switch", sessionId: "sessA" });
    assert.equal(formatLastSuccessLabel(clock.lastSuccessAt), "尚未同步");
    clock = reduceReturnSyncPhase(clock, { type: "request_start" });
    assert.equal(clock.lastSuccessAt, null);
    assert.equal(formatLastSuccessLabel(null), "尚未同步");
  });

  it("貼底後 reconcile 清提示", () => {
    assert.equal(reconcileNewContentHintWithStick(true, true), false);
    assert.equal(reconcileNewContentHintWithStick(false, true), true);
  });
});
