/**
 * wp-ux6-closeout-idempotency：離線案穿過產品 coordinateCloseoutHostTurn
 * （注入 mock store／model／ledger／dispatch），含租約／fencing 恢復。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { StrategyLedger, WorkPackage } from "./strategy-ledger";
import {
  CLOSEOUT_PROCESSING_LEASE_MS,
  buildCloseoutDeliveryKey,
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

const S = "sess_S";
const D = "dsp_D";
const D0 = "dsp_D0";
const W = "wp_W";
const R = "srep_R";
const NOW = 1_700_000_000_000;
/** 租約時長（固定）：60_000ms；到期前＝NOW+1；到期後＝NOW+LEASE+1 */
const LEASE = CLOSEOUT_PROCESSING_LEASE_MS;
const T_CLAIM = NOW;
const T_WITHIN_LEASE = NOW + 1;
const T_AFTER_LEASE = NOW + LEASE + 1;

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

/** 最後一項 + 現行工作包 W */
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

/** 兩項：現行 A／W，下一項 B */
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

type Counts = {
  modelCalls: number;
  acceptApplied: number;
  summaryDelivered: number;
  dispatchCount: number;
  deliveryStatus: string;
};

async function runCloseout(opts: {
  store: ReturnType<typeof createMemoryCloseoutStore>;
  ledger: StrategyLedger;
  dispatchId?: string;
  workPackageId?: string;
  reportId?: string | null;
  staleGate?: { gate: boolean; reason?: string };
  callModel: () => Promise<CloseoutModelResult>;
  dispatchNext?: () => number;
  persistHostReply?: (m: CloseoutModelResult) => boolean;
}): Promise<Counts & { ledgerAfter: StrategyLedger; ledgerBefore: StrategyLedger }> {
  const r = await coordinateCloseoutHostTurn({
    store: opts.store,
    sessionId: S,
    dispatchId: opts.dispatchId ?? D,
    workPackageId: opts.workPackageId ?? W,
    reportId: opts.reportId === undefined ? R : opts.reportId,
    staleGate: opts.staleGate ?? { gate: false },
    ledger: opts.ledger,
    callModel: opts.callModel,
    applyModelToLedger: (ledger, model) => defaultApplyModelToLedger(ledger, model, NOW + 1),
    dispatchNext: () => (opts.dispatchNext ? opts.dispatchNext() : 0),
    persistHostReply: (m) =>
      opts.persistHostReply ? opts.persistHostReply(m) : Boolean(String(m.reply || "").trim()),
    now: NOW + 2,
  });
  return {
    modelCalls: r.modelCalls,
    acceptApplied: r.acceptApplied,
    summaryDelivered: r.summaryDelivered,
    dispatchCount: r.dispatchCount,
    deliveryStatus: r.deliveryStatus,
    ledgerBefore: r.ledgerBefore,
    ledgerAfter: r.ledgerAfter,
  };
}

describe("UX6 closeout idempotency（coordinateCloseoutHostTurn）", () => {
  it("交付鍵綁定 session|dispatch|workPackage；reportId 僅關聯", () => {
    assert.equal(
      buildCloseoutDeliveryKey({ sessionId: S, dispatchId: D, workPackageId: W }),
      `ux6:${S}|${D}|${W}`,
    );
  });

  it("① 最後項首報、無使用者訊息：模型／驗收／總結各 1", async () => {
    const store = createMemoryCloseoutStore();
    let modelCalls = 0;
    const r = await runCloseout({
      store,
      ledger: lastItemLedger(),
      callModel: async () => {
        modelCalls += 1;
        return acceptModel();
      },
    });
    assert.equal(modelCalls, 1);
    assert.equal(r.modelCalls, 1);
    assert.equal(r.acceptApplied, 1);
    assert.equal(r.summaryDelivered, 1);
    assert.equal(r.dispatchCount, 0);
    assert.equal(r.deliveryStatus, "success");
    assert.equal(store.snapshot()[`ux6:${S}|${D}|${W}`]?.status, "success");
  });

  it("② R 重送及相同 D 不同訊息內容：新增驗收／總結／派送 0", async () => {
    const store = createMemoryCloseoutStore();
    let modelCalls = 0;
    const first = await runCloseout({
      store,
      ledger: lastItemLedger(),
      reportId: R,
      callModel: async () => {
        modelCalls += 1;
        return acceptModel();
      },
    });
    assert.equal(first.acceptApplied, 1);
    assert.equal(first.summaryDelivered, 1);

    const resent = await runCloseout({
      store,
      ledger: first.ledgerAfter,
      reportId: R,
      callModel: async () => {
        modelCalls += 1;
        return acceptModel("不應再跑");
      },
    });
    assert.equal(resent.modelCalls, 0);
    assert.equal(resent.acceptApplied, 0);
    assert.equal(resent.summaryDelivered, 0);
    assert.equal(resent.dispatchCount, 0);
    assert.equal(resent.deliveryStatus, "skipped_duplicate");

    const differentContent = await runCloseout({
      store,
      ledger: first.ledgerAfter,
      reportId: "srep_other",
      callModel: async () => {
        modelCalls += 1;
        return acceptModel("不同內容也不應再驗收");
      },
    });
    assert.equal(modelCalls, 1);
    assert.equal(differentContent.modelCalls, 0);
    assert.equal(differentContent.acceptApplied, 0);
    assert.equal(differentContent.summaryDelivered, 0);
    assert.equal(differentContent.dispatchCount, 0);
  });

  it("③ done→report 與 report→done：完成 runner 自動訊息鏈後各驗收 1", async () => {
    // done／report 本身不叫模型；僅 message 鏈（coordinateCloseoutHostTurn）驗收一次
    for (const order of ["done→report→message", "report→done→message"] as const) {
      const store = createMemoryCloseoutStore();
      let modelCalls = 0;
      // 模擬 runner 順序：done/report 無副作用計數，最後進 host
      void order;
      const r = await runCloseout({
        store,
        ledger: lastItemLedger(),
        callModel: async () => {
          modelCalls += 1;
          return acceptModel(`順序 ${order}`);
        },
      });
      assert.equal(modelCalls, 1, order);
      assert.equal(r.acceptApplied, 1, order);
      assert.equal(r.summaryDelivered, 1, order);
      assert.equal(r.deliveryStatus, "success", order);
    }
  });

  it("④ D0 晚到：模型 0、現行工作包及帳本前後相等", async () => {
    const store = createMemoryCloseoutStore();
    const ledger = lastItemLedger();
    const before = snapshotLedger(ledger);
    let modelCalls = 0;
    const staleGate = buildCloseoutStaleGate({
      fromWeb: false,
      dispatchId: D0,
      instruction: {
        pathBinding: {
          mode: "explicit",
          path: "C:\\Users\\Admin\\MyProjects\\other",
          settingsVersion: 1,
          workPackageId: "wp_OLD",
          itemId: "Z",
        },
      },
      currentPackage: { id: W, itemId: "A" },
    });
    assert.equal(staleGate.gate, true);
    const r = await runCloseout({
      store,
      ledger,
      dispatchId: D0,
      workPackageId: "wp_OLD",
      staleGate,
      callModel: async () => {
        modelCalls += 1;
        return acceptModel();
      },
    });
    assert.equal(modelCalls, 0);
    assert.equal(r.modelCalls, 0);
    assert.equal(r.acceptApplied, 0);
    assert.equal(r.summaryDelivered, 0);
    assert.equal(r.deliveryStatus, "skipped_stale");
    assert.equal(snapshotLedger(r.ledgerAfter), before);
    assert.equal(r.ledgerAfter.currentPackage?.id, W);
  });

  it("⑤ 非最後項 accept：下一包派送 1、全案總結 0", async () => {
    const store = createMemoryCloseoutStore();
    let dispatches = 0;
    const r = await runCloseout({
      store,
      ledger: multiItemLedger(),
      callModel: async () => acceptModel("中段驗收"),
      dispatchNext: () => {
        dispatches += 1;
        return 1;
      },
    });
    assert.equal(r.modelCalls, 1);
    assert.equal(r.acceptApplied, 1);
    assert.equal(r.summaryDelivered, 0);
    assert.equal(r.dispatchCount, 1);
    assert.equal(dispatches, 1);
    assert.equal(r.deliveryStatus, "success");
    assert.equal(r.ledgerAfter.currentItemId, "B");
  });

  it("⑥ 同 D 並發兩次：成功驗收及交付各 1", async () => {
    const store = createMemoryCloseoutStore();
    let modelCalls = 0;
    const ledger = lastItemLedger();
    const call = () =>
      runCloseout({
        store,
        ledger,
        callModel: async () => {
          modelCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          return acceptModel("並發");
        },
      });
    const [a, b] = await Promise.all([call(), call()]);
    const wins = [a, b].filter((x) => x.deliveryStatus === "success");
    const skips = [a, b].filter((x) => x.deliveryStatus === "skipped_duplicate");
    assert.equal(wins.length, 1);
    assert.equal(skips.length, 1);
    assert.equal(modelCalls, 1);
    assert.equal(wins[0]!.acceptApplied, 1);
    assert.equal(wins[0]!.summaryDelivered, 1);
    assert.equal(skips[0]!.acceptApplied, 0);
    assert.equal(skips[0]!.summaryDelivered, 0);
    assert.equal(store.snapshot()[`ux6:${S}|${D}|${W}`]?.status, "success");
  });

  it("⑦ 首次模型失敗再重試：首次帳本／總結 0，重試成功後各 1", async () => {
    const store = createMemoryCloseoutStore();
    let attempt = 0;
    const ledger = lastItemLedger();
    const before = snapshotLedger(ledger);
    const fail = await runCloseout({
      store,
      ledger,
      callModel: async () => {
        attempt += 1;
        return { ok: false, error: "model_timeout" };
      },
    });
    assert.equal(fail.modelCalls, 1);
    assert.equal(fail.acceptApplied, 0);
    assert.equal(fail.summaryDelivered, 0);
    assert.equal(fail.dispatchCount, 0);
    assert.equal(fail.deliveryStatus, "failed_retryable");
    assert.equal(snapshotLedger(fail.ledgerAfter), before);
    assert.equal(store.snapshot()[`ux6:${S}|${D}|${W}`]?.status, "failed_retryable");

    const ok = await runCloseout({
      store,
      ledger,
      callModel: async () => {
        attempt += 1;
        return acceptModel("重試成功");
      },
    });
    assert.equal(attempt, 2);
    assert.equal(ok.modelCalls, 1);
    assert.equal(ok.acceptApplied, 1);
    assert.equal(ok.summaryDelivered, 1);
    assert.equal(ok.deliveryStatus, "success");
  });

  it("report 上傳失敗（無 reportId）仍可進驗收", async () => {
    const store = createMemoryCloseoutStore();
    const r = await runCloseout({
      store,
      ledger: lastItemLedger(),
      reportId: null,
      callModel: async () => acceptModel("無 report 仍交付"),
    });
    assert.equal(r.modelCalls, 1);
    assert.equal(r.acceptApplied, 1);
    assert.equal(r.summaryDelivered, 1);
    assert.equal(r.deliveryStatus, "success");
    assert.equal(store.snapshot()[`ux6:${S}|${D}|${W}`]?.reportId ?? null, null);
  });
});

describe("UX6 recovery：租約／fencing／副作用一致性（可控時鐘）", () => {
  it(`租約常數 CLOSEOUT_PROCESSING_LEASE_MS=${LEASE}；時鐘 T_CLAIM=${T_CLAIM}／內=${T_WITHIN_LEASE}／後=${T_AFTER_LEASE}`, () => {
    assert.equal(LEASE, 60_000);
    assert.equal(T_AFTER_LEASE - T_CLAIM, LEASE + 1);
    assert.ok(T_WITHIN_LEASE < T_CLAIM + LEASE);
  });

  it("① 模型成功、回覆持久化失敗後重試：累計 accept=1 summary=1 dispatch=0；重試不重驗收", async () => {
    const store = createMemoryCloseoutStore();
    let persistOk = false;
    let ledgerApplies = 0;
    let modelCalls = 0;
    const run = (t: number, ledger: StrategyLedger) =>
      coordinateCloseoutHostTurn({
        store,
        sessionId: S,
        dispatchId: "dsp_rec1",
        workPackageId: W,
        reportId: R,
        staleGate: { gate: false },
        ledger,
        callModel: async () => {
          modelCalls += 1;
          return acceptModel("rec1");
        },
        applyModelToLedger: (led, model) => {
          ledgerApplies += 1;
          return defaultApplyModelToLedger(led, model, t + 1);
        },
        dispatchNext: () => 0,
        persistHostReply: () => persistOk,
        now: t,
        leaseMs: LEASE,
      });

    const first = await run(T_CLAIM, lastItemLedger());
    assert.equal(first.deliveryStatus, "failed_retryable");
    assert.equal(first.acceptApplied, 1);
    assert.equal(first.summaryDelivered, 0);
    assert.equal(first.dispatchCount, 0);
    assert.equal(first.claimGeneration, 1);
    const rec1 = store.snapshot()[`ux6:${S}|dsp_rec1|${W}`]!;
    assert.equal(rec1.status, "failed_retryable");
    assert.equal(rec1.acceptApplied, 1);
    assert.equal(rec1.summaryDelivered, 0);

    persistOk = true;
    const second = await run(T_WITHIN_LEASE, first.ledgerAfter);
    assert.equal(second.deliveryStatus, "success");
    assert.equal(second.acceptApplied, 0); // 不重驗收
    assert.equal(second.summaryDelivered, 1);
    assert.equal(second.dispatchCount, 0);
    assert.equal(second.modelCalls, 0); // 快取 reply
    assert.equal(second.claimGeneration, 2);
    assert.equal(modelCalls, 1);
    assert.equal(ledgerApplies, 1);
    const done = store.snapshot()[`ux6:${S}|dsp_rec1|${W}`]!;
    assert.equal(done.status, "success");
    assert.equal(done.acceptApplied, 1);
    assert.equal(done.summaryDelivered, 1);
    assert.equal(done.dispatchCount, 0);
  });

  it("② 帳本成功、complete 失敗後重試：累計 accept=1 summary=1；不重派／不重驗收", async () => {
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
    let ledgerApplies = 0;
    let modelCalls = 0;
    const run = (t: number) =>
      coordinateCloseoutHostTurn({
        store,
        sessionId: S,
        dispatchId: "dsp_rec2",
        workPackageId: W,
        reportId: R,
        staleGate: { gate: false },
        ledger: lastItemLedger(),
        callModel: async () => {
          modelCalls += 1;
          return acceptModel("rec2");
        },
        applyModelToLedger: (led, model) => {
          ledgerApplies += 1;
          return defaultApplyModelToLedger(led, model, t + 1);
        },
        dispatchNext: () => 0,
        persistHostReply: () => true,
        now: t,
        leaseMs: LEASE,
      });

    const first = await run(T_CLAIM);
    assert.equal(first.deliveryStatus, "failed_retryable");
    assert.equal(first.acceptApplied, 1);
    assert.equal(first.summaryDelivered, 1);
    const mid = store.snapshot()[`ux6:${S}|dsp_rec2|${W}`]!;
    assert.equal(mid.status, "failed_retryable");
    assert.equal(mid.acceptApplied, 1);
    assert.equal(mid.summaryDelivered, 1);

    completeThrows = false;
    const second = await run(T_WITHIN_LEASE);
    assert.equal(second.deliveryStatus, "success");
    assert.equal(second.acceptApplied, 0);
    assert.equal(second.summaryDelivered, 0); // 已交付，本回合 delta=0
    assert.equal(second.modelCalls, 0);
    assert.equal(modelCalls, 1);
    assert.equal(ledgerApplies, 1);
    const done = store.snapshot()[`ux6:${S}|dsp_rec2|${W}`]!;
    assert.equal(done.acceptApplied, 1);
    assert.equal(done.summaryDelivered, 1);
    assert.equal(done.dispatchCount, 0);
  });

  it("③ processing 中止、租約到期後重入：可恢復且累計 accept=1 summary=1", async () => {
    const store = createMemoryCloseoutStore();
    const key = `ux6:${S}|dsp_rec3|${W}`;
    // 模擬 claim 後中止（無副作用）
    await store.set({
      key,
      sessionId: S,
      dispatchId: "dsp_rec3",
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

    // 未到期重入 → 0
    const blocked = await coordinateCloseoutHostTurn({
      store,
      sessionId: S,
      dispatchId: "dsp_rec3",
      workPackageId: W,
      reportId: R,
      staleGate: { gate: false },
      ledger: lastItemLedger(),
      callModel: async () => acceptModel("should-not"),
      applyModelToLedger: (led, model) => defaultApplyModelToLedger(led, model, T_WITHIN_LEASE),
      dispatchNext: () => 0,
      persistHostReply: () => true,
      now: T_WITHIN_LEASE,
      leaseMs: LEASE,
    });
    assert.equal(blocked.deliveryStatus, "skipped_duplicate");
    assert.equal(blocked.modelCalls, 0);

    const ok = await coordinateCloseoutHostTurn({
      store,
      sessionId: S,
      dispatchId: "dsp_rec3",
      workPackageId: W,
      reportId: R,
      staleGate: { gate: false },
      ledger: lastItemLedger(),
      callModel: async () => acceptModel("after-lease"),
      applyModelToLedger: (led, model) => defaultApplyModelToLedger(led, model, T_AFTER_LEASE),
      dispatchNext: () => 0,
      persistHostReply: () => true,
      now: T_AFTER_LEASE,
      leaseMs: LEASE,
    });
    assert.equal(ok.deliveryStatus, "success");
    assert.equal(ok.claimGeneration, 2);
    assert.equal(ok.acceptApplied, 1);
    assert.equal(ok.summaryDelivered, 1);
    assert.equal(ok.dispatchCount, 0);
    const done = store.snapshot()[key]!;
    assert.equal(done.acceptApplied, 1);
    assert.equal(done.summaryDelivered, 1);
  });

  it("④ 租約未過期並發：僅一勝；新增模型呼叫=0", async () => {
    const store = createMemoryCloseoutStore();
    let modelCalls = 0;
    const call = () =>
      coordinateCloseoutHostTurn({
        store,
        sessionId: S,
        dispatchId: "dsp_rec4",
        workPackageId: W,
        reportId: R,
        staleGate: { gate: false },
        ledger: lastItemLedger(),
        callModel: async () => {
          modelCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return acceptModel("rec4");
        },
        applyModelToLedger: (led, model) => defaultApplyModelToLedger(led, model, T_CLAIM + 1),
        dispatchNext: () => 0,
        persistHostReply: () => true,
        now: T_CLAIM,
        leaseMs: LEASE,
      });
    const [a, b] = await Promise.all([call(), call()]);
    const wins = [a, b].filter((x) => x.deliveryStatus === "success");
    const skips = [a, b].filter((x) => x.deliveryStatus === "skipped_duplicate");
    assert.equal(wins.length, 1);
    assert.equal(skips.length, 1);
    assert.equal(modelCalls, 1);
    assert.equal(skips[0]!.modelCalls, 0);
    assert.equal(store.snapshot()[`ux6:${S}|dsp_rec4|${W}`]?.acceptApplied, 1);
  });

  it("⑤ 租約過期新 claim 後舊 claim 晚到：覆寫=0；新世代可成功", async () => {
    const store = createMemoryCloseoutStore();
    const firstClaim = await claimCloseoutDelivery(store, {
      sessionId: S,
      dispatchId: "dsp_rec5",
      workPackageId: W,
      reportId: R,
      now: T_CLAIM,
      leaseMs: LEASE,
    });
    assert.equal(firstClaim.action, "claimed");
    if (firstClaim.action !== "claimed") return;
    assert.equal(firstClaim.record.claimGeneration, 1);

    const secondClaim = await claimCloseoutDelivery(store, {
      sessionId: S,
      dispatchId: "dsp_rec5",
      workPackageId: W,
      reportId: R,
      now: T_AFTER_LEASE,
      leaseMs: LEASE,
    });
    assert.equal(secondClaim.action, "claimed");
    if (secondClaim.action !== "claimed") return;
    assert.equal(secondClaim.record.claimGeneration, 2);

    // 舊 gen1 晚到 complete → fencing 拒絕（覆寫=0）
    const stale = await completeCloseoutDelivery(store, firstClaim.key, {
      acceptApplied: 1,
      summaryDelivered: 1,
      dispatchCount: 0,
      modelCalls: 1,
      expectedGeneration: 1,
      now: T_AFTER_LEASE + 5,
    });
    assert.equal(stale.ok, false);
    if (stale.ok) return;
    assert.equal(stale.reason, "stale_generation");
    assert.equal(store.snapshot()[firstClaim.key]?.claimGeneration, 2);
    assert.equal(store.snapshot()[firstClaim.key]?.status, "processing");

    // 新世代 complete 成功
    const done = await completeCloseoutDelivery(store, secondClaim.key, {
      acceptApplied: 1,
      summaryDelivered: 1,
      dispatchCount: 0,
      modelCalls: 1,
      expectedGeneration: 2,
      now: T_AFTER_LEASE + 10,
    });
    assert.equal(done.ok, true);
    assert.equal(store.snapshot()[secondClaim.key]?.status, "success");
    assert.equal(store.snapshot()[secondClaim.key]?.claimGeneration, 2);

    // 舊 claim 再試仍不得覆寫成功態
    const again = await completeCloseoutDelivery(store, firstClaim.key, {
      acceptApplied: 9,
      summaryDelivered: 9,
      dispatchCount: 9,
      modelCalls: 9,
      expectedGeneration: 1,
      now: T_AFTER_LEASE + 20,
    });
    assert.equal(again.ok, false);
    assert.equal(store.snapshot()[secondClaim.key]?.acceptApplied, 1);
    assert.equal(store.snapshot()[secondClaim.key]?.summaryDelivered, 1);
  });

  it("非最後項恢復：累計 accept=1 dispatch=1；重試不重派", async () => {
    const base = createMemoryCloseoutStore();
    let completeThrows = true;
    let dispatches = 0;
    const store: CloseoutStore & { snapshot: () => Record<string, CloseoutDeliveryRecord> } = {
      withLock: (fn) => base.withLock(fn),
      get: (key) => base.get(key),
      set: (rec) => {
        if (completeThrows && rec.status === "success") throw new Error("delivery_mark_failed");
        return base.set(rec);
      },
      snapshot: () => base.snapshot(),
    };
    const run = (t: number, ledger: StrategyLedger) =>
      coordinateCloseoutHostTurn({
        store,
        sessionId: S,
        dispatchId: "dsp_rec_mid",
        workPackageId: W,
        reportId: R,
        staleGate: { gate: false },
        ledger,
        callModel: async () => acceptModel("mid"),
        applyModelToLedger: (led, model) => defaultApplyModelToLedger(led, model, t + 1),
        dispatchNext: () => {
          dispatches += 1;
          return 1;
        },
        persistHostReply: () => true,
        now: t,
        leaseMs: LEASE,
      });

    const first = await run(T_CLAIM, multiItemLedger());
    assert.equal(first.deliveryStatus, "failed_retryable");
    assert.equal(first.acceptApplied, 1);
    assert.equal(first.dispatchCount, 1);
    assert.equal(dispatches, 1);

    completeThrows = false;
    const second = await run(T_WITHIN_LEASE, first.ledgerAfter);
    assert.equal(second.deliveryStatus, "success");
    assert.equal(second.acceptApplied, 0);
    assert.equal(second.dispatchCount, 0);
    assert.equal(dispatches, 1);
    const done = store.snapshot()[`ux6:${S}|dsp_rec_mid|${W}`]!;
    assert.equal(done.acceptApplied, 1);
    assert.equal(done.dispatchCount, 1);
    assert.equal(done.summaryDelivered, 0);
  });
});
