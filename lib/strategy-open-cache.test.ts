import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  StrategyLedger,
  StrategySessionDetail,
  StrategySessionMessage,
} from "@/components/strategy-types";
import {
  applyLedgerMonotonic,
  applyStrategyDetailMonotonic,
  applySyncPatchMonotonic,
  createReturnSyncPhase,
  isStrategySnapshotAtLeastAsFresh,
  mergeStrategyMessages,
  preferStrategyMessage,
  reduceReturnSyncPhase,
  strategyDetailVersion,
  strategySnapshotFreshness,
  strategyWorkPackageId,
} from "./strategy-open-cache";

function msg(partial: Partial<StrategySessionMessage> & Pick<StrategySessionMessage, "id" | "role">): StrategySessionMessage {
  return {
    content: "",
    createdAt: 1,
    ...partial,
  };
}

function ledgerAt(
  version: number,
  packageId: string,
  itemTitle = "item",
): StrategyLedger {
  return {
    brief: { topic: "t", problems: [], requirements: [], constraints: [], updatedAt: version },
    items: [
      {
        id: "I1",
        title: itemTitle,
        status: "in_progress",
        updatedAt: version,
      },
    ],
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
  updatedAt = 100,
  opts?: { id?: string; ledger?: StrategyLedger | null },
): StrategySessionDetail {
  return {
    session: {
      id: opts?.id ?? "s1",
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

function triple(d: StrategySessionDetail | null | undefined) {
  return {
    version: strategyDetailVersion(d),
    messageIds: (d?.messages ?? []).map((m) => m.id),
    messageContents: (d?.messages ?? []).map((m) => m.content),
    ledgerVersion: d?.ledger?.brief?.updatedAt ?? 0,
    workPackageId: strategyWorkPackageId(d?.ledger),
  };
}

describe("strategy open cache freshness", () => {
  it("較舊 snapshot 不可覆寫較新快取", () => {
    const newer = detail([
      msg({ id: "u1", role: "user", content: "hi", createdAt: 10 }),
      msg({ id: "a1", role: "assistant", content: "hello world", createdAt: 11, completionStatus: "ok" }),
    ]);
    const older = detail([msg({ id: "u1", role: "user", content: "hi", createdAt: 10 })]);
    assert.equal(isStrategySnapshotAtLeastAsFresh(older, newer), false);
    assert.equal(isStrategySnapshotAtLeastAsFresh(newer, older), true);
  });

  it("同游標時較長內容視為更新", () => {
    const short = detail([
      msg({ id: "a1", role: "assistant", content: "hi", createdAt: 11, completionStatus: "partial" }),
    ]);
    const long = detail([
      msg({ id: "a1", role: "assistant", content: "hi there full answer", createdAt: 11, completionStatus: "ok" }),
    ]);
    assert.equal(isStrategySnapshotAtLeastAsFresh(short, long), false);
    assert.equal(isStrategySnapshotAtLeastAsFresh(long, short), true);
    assert.ok(strategySnapshotFreshness(long).contentChars > strategySnapshotFreshness(short).contentChars);
  });
});

describe("mergeStrategyMessages", () => {
  it("partial 不可蓋掉同 id 的 ok 全文", () => {
    const prev = [
      msg({ id: "a1", role: "assistant", content: "完整回覆內容", createdAt: 11, completionStatus: "ok" }),
    ];
    const incoming = [
      msg({ id: "a1", role: "assistant", content: "完", createdAt: 11, completionStatus: "partial" }),
    ];
    const merged = mergeStrategyMessages(prev, incoming);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.content, "完整回覆內容");
    assert.equal(merged[0]!.completionStatus, "ok");
  });

  it("preferStrategyMessage 取較高 completion + 較長內容", () => {
    const a = msg({ id: "a1", role: "assistant", content: "abc", completionStatus: "partial" });
    const b = msg({ id: "a1", role: "assistant", content: "abcdef", completionStatus: "ok" });
    assert.equal(preferStrategyMessage(a, b).content, "abcdef");
  });
});

describe("UX4 return-sync 六案固定亂序（實際套用接點）", () => {
  const m12 = [
    msg({ id: "u12", role: "user", content: "ask-v12", createdAt: 12 }),
    msg({ id: "a12", role: "assistant", content: "ans-v12", createdAt: 12, completionStatus: "ok" }),
  ];
  const m11 = [
    msg({ id: "u11", role: "user", content: "ask-v11", createdAt: 11 }),
    msg({ id: "a11", role: "assistant", content: "ans-v11", createdAt: 11, completionStatus: "ok" }),
  ];
  const m10 = [msg({ id: "u10", role: "user", content: "ask-v10", createdAt: 10 })];

  it("① 同 session 先 v12 再 v11：三欄保持 v12", () => {
    const v12 = detail(m12, 12, { ledger: ledgerAt(12, "wp-12") });
    const v11 = detail(m11, 11, { ledger: ledgerAt(11, "wp-11") });
    let phase = createReturnSyncPhase(null);
    phase = reduceReturnSyncPhase(phase, { type: "switch", sessionId: "s1" });
    phase = reduceReturnSyncPhase(phase, { type: "request_start" });
    phase = reduceReturnSyncPhase(phase, {
      type: "sync_patch",
      patch: {
        changed: true,
        updatedAt: 12,
        session: v12.session,
        messages: v12.messages,
        ledger: v12.ledger,
        ledgerText: v12.ledgerText,
        messageTotal: 2,
        dossier: v12.dossier,
      },
    });
    phase = reduceReturnSyncPhase(phase, { type: "request_start" });
    phase = reduceReturnSyncPhase(phase, {
      type: "sync_patch",
      patch: {
        changed: true,
        updatedAt: 11,
        session: v11.session,
        messages: v11.messages,
        ledger: v11.ledger,
        ledgerText: v11.ledgerText,
        messageTotal: 2,
        dossier: v11.dossier,
      },
    });
    const t = triple(phase.detail);
    assert.equal(t.version, 12);
    assert.deepEqual(t.messageIds, ["u12", "a12"]);
    assert.equal(t.ledgerVersion, 12);
    assert.equal(t.workPackageId, "wp-12");
    assert.equal(phase.syncing, false);
  });

  it("② 回頁快照 v10 晚到、poll 已 v12：三欄不倒退", () => {
    let phase = createReturnSyncPhase(null);
    phase = reduceReturnSyncPhase(phase, { type: "switch", sessionId: "s1" });
    const v12 = detail(m12, 12, { ledger: ledgerAt(12, "wp-12") });
    phase = reduceReturnSyncPhase(phase, {
      type: "sync_patch",
      patch: {
        changed: true,
        updatedAt: 12,
        session: v12.session,
        messages: v12.messages,
        ledger: v12.ledger,
        ledgerText: v12.ledgerText,
        messageTotal: 2,
        dossier: v12.dossier,
      },
    });
    const lateOpen = detail(m10, 10, { ledger: ledgerAt(10, "wp-10") });
    const open = applyStrategyDetailMonotonic(phase.detail, lateOpen, {
      keepOlder: true,
      activeSessionId: "s1",
    });
    assert.equal(open.applied, false);
    assert.equal(open.reason, "stale_version");
    phase = reduceReturnSyncPhase(phase, {
      type: "open_detail",
      detail: lateOpen,
      keepOlder: true,
    });
    const t = triple(phase.detail);
    assert.equal(t.version, 12);
    assert.deepEqual(t.messageContents, ["ask-v12", "ans-v12"]);
    assert.equal(t.ledgerVersion, 12);
    assert.equal(t.workPackageId, "wp-12");
  });

  it("③ 切 A→B 後 A 晚到：畫面仍為 B，不寫入 A", () => {
    const detailA = detail(
      [msg({ id: "a-only", role: "user", content: "from-A", createdAt: 20 })],
      20,
      { id: "sessA", ledger: ledgerAt(20, "wp-A") },
    );
    const detailB = detail(
      [msg({ id: "b-only", role: "user", content: "from-B", createdAt: 30 })],
      30,
      { id: "sessB", ledger: ledgerAt(30, "wp-B") },
    );
    let phase = createReturnSyncPhase(null);
    phase = reduceReturnSyncPhase(phase, { type: "switch", sessionId: "sessA" });
    phase = reduceReturnSyncPhase(phase, { type: "open_detail", detail: detailA });
    phase = reduceReturnSyncPhase(phase, { type: "switch", sessionId: "sessB" });
    phase = reduceReturnSyncPhase(phase, { type: "open_detail", detail: detailB });
    // A 的晚到 sync／open
    phase = reduceReturnSyncPhase(phase, {
      type: "sync_patch",
      patch: {
        changed: true,
        updatedAt: 99,
        session: detailA.session,
        messages: detailA.messages,
        ledger: detailA.ledger,
        dossier: detailA.dossier,
      },
    });
    phase = reduceReturnSyncPhase(phase, { type: "open_detail", detail: detailA });
    assert.equal(phase.detail?.session.id, "sessB");
    assert.deepEqual(
      phase.detail?.messages.map((m) => m.content),
      ["from-B"],
    );
    assert.equal(strategyWorkPackageId(phase.detail?.ledger), "wp-B");
  });

  it("④ changed:false 結束同步中且資料不清空", () => {
    const v12 = detail(m12, 12, { ledger: ledgerAt(12, "wp-12") });
    let phase = createReturnSyncPhase(v12);
    phase = { ...phase, activeSessionId: "s1" };
    phase = reduceReturnSyncPhase(phase, { type: "request_start" });
    assert.equal(phase.syncing, true);
    phase = reduceReturnSyncPhase(phase, { type: "changed_false", updatedAt: 12 });
    assert.equal(phase.syncing, false);
    assert.equal(phase.detail?.messages.length, 2);
    assert.equal(strategyWorkPackageId(phase.detail?.ledger), "wp-12");
    assert.equal(phase.lastError, null);
  });

  it("⑤ 請求失敗結束同步中並保留；重試成功可更新", () => {
    const v11 = detail(m11, 11, { ledger: ledgerAt(11, "wp-11") });
    const v12 = detail(m12, 12, { ledger: ledgerAt(12, "wp-12") });
    let phase = createReturnSyncPhase(v11);
    phase = { ...phase, activeSessionId: "s1" };
    phase = reduceReturnSyncPhase(phase, { type: "request_start" });
    phase = reduceReturnSyncPhase(phase, { type: "request_error", error: "network" });
    assert.equal(phase.syncing, false);
    assert.equal(phase.lastError, "network");
    assert.equal(strategyDetailVersion(phase.detail), 11);
    assert.equal(strategyWorkPackageId(phase.detail?.ledger), "wp-11");

    phase = reduceReturnSyncPhase(phase, { type: "request_start" });
    phase = reduceReturnSyncPhase(phase, {
      type: "sync_patch",
      patch: {
        changed: true,
        updatedAt: 12,
        session: v12.session,
        messages: v12.messages,
        ledger: v12.ledger,
        ledgerText: v12.ledgerText,
        messageTotal: 2,
        dossier: v12.dossier,
      },
    });
    assert.equal(phase.syncing, false);
    assert.equal(strategyDetailVersion(phase.detail), 12);
    assert.equal(strategyWorkPackageId(phase.detail?.ledger), "wp-12");
    assert.equal(phase.lastError, null);
  });

  it("⑥ 相同版本重送不重複新增訊息", () => {
    const v12 = detail(m12, 12, { ledger: ledgerAt(12, "wp-12") });
    const first = applySyncPatchMonotonic(null, {
      changed: true,
      updatedAt: 12,
      session: v12.session,
      messages: v12.messages,
      ledger: v12.ledger,
      messageTotal: 2,
      dossier: v12.dossier,
    });
    // 需先有 prev
    const seeded = applyStrategyDetailMonotonic(null, v12, { activeSessionId: "s1" });
    assert.equal(seeded.applied, true);
    const again = applySyncPatchMonotonic(seeded.next, {
      changed: true,
      updatedAt: 12,
      session: v12.session,
      messages: v12.messages,
      ledger: v12.ledger,
      messageTotal: 2,
      dossier: v12.dossier,
    });
    assert.equal(again.applied, true);
    assert.equal(again.next?.messages.length, 2);
    assert.deepEqual(
      new Set(again.next?.messages.map((m) => m.id)),
      new Set(["u12", "a12"]),
    );
    // merge 去重
    const merged = mergeStrategyMessages(v12.messages, v12.messages);
    assert.equal(merged.length, 2);
    void first;
  });

  it("ledger 另路較舊不得覆寫（applyLedgerMonotonic 接點）", () => {
    const cur = detail(m12, 12, { ledger: ledgerAt(12, "wp-12") });
    const r = applyLedgerMonotonic(cur, "s1", {
      ledger: ledgerAt(10, "wp-10"),
      ledgerText: "old",
    });
    assert.equal(r.applied, false);
    assert.equal(strategyWorkPackageId(r.next?.ledger), "wp-12");
  });

  it("清空路線圖 items=[] 不被當成舊帳本擋下", () => {
    const cur = detail(m12, 12, { ledger: ledgerAt(12, "wp-12") });
    const empty = {
      brief: cur.ledger!.brief,
      items: [] as StrategyLedger["items"],
      currentItemId: null,
      currentPackage: null,
      lastHostTurn: null,
      log: ["cleared"],
    };
    const r = applyLedgerMonotonic(cur, "s1", { ledger: empty, ledgerText: "" });
    assert.equal(r.applied, true);
    assert.equal(r.next?.ledger?.items.length, 0);
    assert.equal(r.next?.ledger?.currentPackage, null);
  });
});
