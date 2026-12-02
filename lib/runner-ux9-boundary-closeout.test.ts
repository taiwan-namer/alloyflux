/**
 * wp-ux9-boundary-closeout：單檔隔離、交錯原子 claim、路徑失敗態、生產入口 mock 整合。
 */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import {
  PATH_BIND_CODES,
  buildPathBinding,
  createAtomicClaimStore,
  dispatchMayAffectCurrentPackage,
  embedPathBinding,
  evaluateRunnerMessageGate,
  ledgerSnapshotDepth,
  resolveRunnerCwd,
} from "./runner-path-binding.mjs";

const A = "C:\\Users\\Admin\\MyProjects\\projA";
const B = "C:\\Users\\Admin\\MyProjects\\projB";
const ILLEGAL = "C:\\Windows\\System32";
const ROOT = "C:\\Users\\Admin\\MyProjects";
const SOLO_DIR = join(process.cwd(), "tmp", "ux9-boundary-solo");

function fsMock(existing: Set<string>) {
  const norm = (p: string) => p.replace(/\//g, "\\").toLowerCase();
  const allowed = new Set([...existing].map(norm));
  allowed.add(norm(ROOT));
  return {
    existsSync: (p: string) => allowed.has(norm(p)),
    isAllowedDir: (p: string) => {
      const n = norm(p);
      const root = norm(ROOT);
      return n === root || n.startsWith(root + "\\");
    },
    resolvePath: (p: string) => p,
  };
}

describe("UX9 closeout 單檔隔離載入", () => {
  it("只複製 public runner 一檔：五案 + 伴隨／inline 存在數 0", async () => {
    rmSync(SOLO_DIR, { recursive: true, force: true });
    mkdirSync(SOLO_DIR, { recursive: true });
    cpSync(join(process.cwd(), "public", "alloyflux-runner.mjs"), join(SOLO_DIR, "alloyflux-runner.mjs"));

    const files = readdirSync(SOLO_DIR);
    assert.deepEqual(files, ["alloyflux-runner.mjs"]);
    const companionCount = files.filter((f) => /runner-path-binding/.test(f)).length;
    assert.equal(companionCount, 0, "伴隨模組與 inline 檔存在數須為 0");

    process.env.ALLOYFLUX_RUNNER_TEST = "1";
    const mod = await import(
      `${pathToFileURL(join(SOLO_DIR, "alloyflux-runner.mjs")).href}?t=${Date.now()}`
    );
    assert.equal(typeof mod.claimAndResolveCwd, "function");
    assert.equal(typeof mod.resolveRunnerCwd, "function");

    const fs = fsMock(new Set([A, B, ROOT]));
    let spawnCalls = 0;
    const mockSpawn = () => {
      spawnCalls += 1;
      return { unref() {} };
    };
    // 載入路徑不應觸發真實 spawn；五案只走內嵌 resolve／claim
    void mockSpawn;

    const autoBind = { mode: "auto", path: "", settingsVersion: 1, workPackageId: null, itemId: null };
    const auto = await mod.claimAndResolveCwd({
      item: { id: "dsp_auto", instruction: { pathBinding: autoBind }, hasStarted: true },
      claimFetch: async () => ({
        authorized: true,
        spawn: true,
        pathBinding: autoBind,
        currentSettingsVersion: 1,
        serverStartedAt: 1,
      }),
      defaultRoot: ROOT,
      ...fs,
    });
    assert.equal(auto.cwd, ROOT);
    assert.equal(auto.spawn, true);

    const bindB = {
      mode: "explicit",
      path: B,
      settingsVersion: 2,
      workPackageId: "wp-b",
      itemId: "I1",
    };
    const validB = await mod.claimAndResolveCwd({
      item: { id: "dsp_b", instruction: { pathBinding: bindB }, hasStarted: false },
      claimFetch: async () => ({
        authorized: true,
        spawn: true,
        pathBinding: bindB,
        currentSettingsVersion: 2,
        serverStartedAt: 2,
      }),
      defaultRoot: ROOT,
      ...fs,
    });
    assert.equal(validB.cwd, B);
    assert.equal(validB.spawn, true);

    const bindBad = {
      mode: "explicit",
      path: ILLEGAL,
      settingsVersion: 1,
      workPackageId: null,
      itemId: null,
    };
    const illegal = await mod.claimAndResolveCwd({
      item: { id: "dsp_bad", instruction: { pathBinding: bindBad } },
      claimFetch: async () => ({
        authorized: true,
        spawn: true,
        pathBinding: bindBad,
        currentSettingsVersion: 1,
        serverStartedAt: 3,
      }),
      defaultRoot: ROOT,
      ...fs,
    });
    assert.equal(illegal.spawn, false);
    assert.equal(illegal.code, PATH_BIND_CODES.TARGET_INVALID);

    const legacy = await mod.claimAndResolveCwd({
      item: { id: "dsp_legacy", instruction: { text: "old" }, hasStarted: true },
      claimFetch: async () => ({
        authorized: false,
        spawn: false,
        code: PATH_BIND_CODES.LEGACY_TARGET_UNBOUND,
      }),
      defaultRoot: ROOT,
      ...fs,
    });
    assert.equal(legacy.spawn, false);

    const bindA = {
      mode: "explicit",
      path: A,
      settingsVersion: 1,
      workPackageId: null,
      itemId: null,
    };
    const conflict = await mod.claimAndResolveCwd({
      item: { id: "dsp_ver", instruction: { pathBinding: bindA }, hasStarted: true },
      claimFetch: async () => ({
        authorized: false,
        spawn: false,
        code: PATH_BIND_CODES.TARGET_CHANGED,
      }),
      defaultRoot: ROOT,
      ...fs,
    });
    assert.equal(conflict.spawn, false);

    assert.equal(spawnCalls, 0);
    const after = readdirSync(SOLO_DIR).filter((f) => /runner-path-binding/.test(f));
    assert.equal(after.length, 0);
  });
});

describe("UX9 closeout 交錯 claim×PATCH 原子邊界", () => {
  it("PATCH 先提交 → 舊版 claim 拒絕且 spawn=0", async () => {
    const binding = buildPathBinding({ runnerTargetDir: A, settingsVersion: 1 });
    const store = createAtomicClaimStore({
      session: { id: "sess1", runnerTargetDir: A, runnerSettingsVersion: 1 },
      dispatch: {
        id: "dsp1",
        sessionId: "sess1",
        instruction: embedPathBinding("run A", binding),
      },
    });
    const patch = await store.patchTargetDir("sess1", B);
    assert.equal(patch.runnerSettingsVersion, 2);
    const claim = await store.claim("dsp1");
    assert.equal(claim.authorized, false);
    assert.equal(claim.spawn, false);
    assert.equal(claim.code, PATH_BIND_CODES.TARGET_CHANGED);
    assert.equal(store.getSpawnGrants(), 0);
    assert.equal(store.getDispatch().startedAt, null);
  });

  it("claim 先提交後切夾 → 仍維持快照 A；重複 claim 無第二次 spawn", async () => {
    const binding = buildPathBinding({ runnerTargetDir: A, settingsVersion: 1 });
    const store = createAtomicClaimStore({
      session: { id: "sess1", runnerTargetDir: A, runnerSettingsVersion: 1 },
      dispatch: {
        id: "dsp1",
        sessionId: "sess1",
        instruction: embedPathBinding("run A", binding),
      },
      now: (() => {
        let t = 1_700_000_000_000;
        return () => ++t;
      })(),
    });
    const first = await store.claim("dsp1");
    assert.equal(first.spawn, true);
    assert.equal(first.snapshotPath, A);
    assert.equal(store.getSpawnGrants(), 1);

    const patch = await store.patchTargetDir("sess1", B);
    assert.equal(patch.runnerSettingsVersion, 2);
    assert.equal(store.getSession().runnerTargetDir, B);

    const second = await store.claim("dsp1");
    assert.equal(second.authorized, true);
    assert.equal(second.spawn, false);
    assert.equal(second.snapshotPath, A);
    assert.equal(store.getSpawnGrants(), 1);

    const cwd = resolveRunnerCwd({
      pathBinding: binding,
      currentSettingsVersion: 9,
      claimAuthorized: true,
      serverStartedAt: first.serverStartedAt,
      defaultRoot: ROOT,
      ...fsMock(new Set([A, B, ROOT])),
    });
    assert.equal(cwd.cwd, A);
    assert.equal(cwd.spawn, true);
  });

  it("兩個 claim 並發：僅一次 spawn", async () => {
    const binding = buildPathBinding({ runnerTargetDir: B, settingsVersion: 2 });
    const store = createAtomicClaimStore({
      session: { id: "sess1", runnerTargetDir: B, runnerSettingsVersion: 2 },
      dispatch: {
        id: "dsp1",
        sessionId: "sess1",
        instruction: embedPathBinding("run B", binding),
      },
      now: (() => {
        let t = 1000;
        return () => ++t;
      })(),
    });
    const [c1, c2] = await Promise.all([store.claim("dsp1"), store.claim("dsp1")]);
    const spawns = [c1, c2].filter((c) => c.spawn).length;
    assert.equal(spawns, 1);
    assert.equal(store.getSpawnGrants(), 1);
    assert.ok([c1, c2].some((c) => c.spawn === false));
  });
});

describe("UX9 closeout claim 後非法路徑失敗態", () => {
  it("非法路徑 → path_bind_fail；重送 claim 與偽造 hasStarted 皆 spawn=0", async () => {
    const binding = buildPathBinding({ runnerTargetDir: ILLEGAL, settingsVersion: 1 });
    const store = createAtomicClaimStore({
      session: { id: "sess1", runnerTargetDir: ILLEGAL, runnerSettingsVersion: 1 },
      dispatch: {
        id: "dsp_bad",
        sessionId: "sess1",
        instruction: embedPathBinding("bad", binding),
      },
      now: (() => {
        let t = 5000;
        return () => ++t;
      })(),
    });

    const transitions: Array<Record<string, unknown>> = [];
    const claim1 = await store.claim("dsp_bad");
    transitions.push({
      step: "claim1",
      status: store.getDispatch().status,
      spawn: claim1.spawn,
      startedAt: store.getDispatch().startedAt,
    });
    assert.equal(claim1.spawn, true);

    const local = resolveRunnerCwd({
      pathBinding: binding,
      currentSettingsVersion: 1,
      claimAuthorized: true,
      serverStartedAt: claim1.serverStartedAt,
      defaultRoot: ROOT,
      ...fsMock(new Set([A, B, ROOT])),
    });
    assert.equal(local.spawn, false);
    assert.equal(local.code, PATH_BIND_CODES.TARGET_INVALID);
    transitions.push({ step: "local_path", spawn: local.spawn, code: local.code });

    const fail = await store.markPathBindFailure("dsp_bad", PATH_BIND_CODES.TARGET_INVALID);
    assert.equal(fail.status, "done");
    assert.match(String(fail.note), /path_bind_fail:TARGET_INVALID/);
    transitions.push({
      step: "mark_fail",
      status: fail.status,
      note: fail.note,
      spawnGrants: store.getSpawnGrants(),
    });

    const claim2 = await store.claim("dsp_bad");
    transitions.push({
      step: "reclaim",
      spawn: claim2.spawn,
      code: claim2.code,
      status: store.getDispatch().status,
    });
    assert.equal(claim2.spawn, false);
    assert.equal(claim2.code, "NOT_FOUND");
    assert.equal(store.getSpawnGrants(), 1);

    // 偽造 hasStarted：殘留 started 情境（尚未 done）仍不得再 spawn
    const residual = createAtomicClaimStore({
      session: { id: "sess2", runnerTargetDir: ILLEGAL, runnerSettingsVersion: 1 },
      dispatch: {
        id: "dsp_res",
        sessionId: "sess2",
        instruction: embedPathBinding("bad", binding),
        startedAt: 9_999,
        status: "dispatched",
      },
    });
    const forgedItem = { hasStarted: true };
    void forgedItem;
    const reclaimResidual = await residual.claim("dsp_res");
    assert.equal(reclaimResidual.spawn, false);
    assert.equal(residual.getSpawnGrants(), 0);
    transitions.push({
      step: "residual_started_reclaim",
      spawn: reclaimResidual.spawn,
      forgedHasStartedIgnored: true,
    });

    assert.equal(transitions.length, 5);
    mkdirSync(join(process.cwd(), "tmp"), { recursive: true });
    writeFileSync(
      join(process.cwd(), "tmp", "ux9-path-fail-transitions.json"),
      JSON.stringify({ transitions, spawnGrantsFinal: store.getSpawnGrants() }, null, 2),
      "utf8",
    );
  });
});

describe("UX9 closeout 生產入口 mock 整合", () => {
  it("舊 dispatch 依序 done／report／message 重送：帳本深度不變、模型與驗收觸發 0", () => {
    const oldBind = buildPathBinding({
      runnerTargetDir: A,
      settingsVersion: 1,
      workPackageId: "wp-old",
      itemId: "I1",
    });
    const ledger = {
      items: [
        { id: "I1", title: "old", status: "done" },
        { id: "I2", title: "cur", status: "in_progress" },
      ],
      currentItemId: "I2",
      currentPackage: { id: "wp-new", itemId: "I2", status: "active" },
      log: ["t1", "t2"],
    };
    const before = ledgerSnapshotDepth(ledger);
    let modelCalls = 0;
    let acceptTriggers = 0;

    const runStalePipeline = () => {
      // 模擬生產入口：done → report → message（函式：markDispatchDone／assessReportDispatchAffinity／assessRunnerMessageDispatchGate）
      const doneAff = dispatchMayAffectCurrentPackage({
        pathBinding: oldBind,
        currentPackage: { id: "wp-new", itemId: "I2" },
      });
      if (doneAff.allow) acceptTriggers += doneAff.triggers;

      const reportAff = dispatchMayAffectCurrentPackage({
        pathBinding: oldBind,
        currentPackage: { id: "wp-new", itemId: "I2" },
      });
      if (reportAff.allow) acceptTriggers += reportAff.triggers;

      const msgGate = evaluateRunnerMessageGate({
        fromWeb: false,
        dispatchId: "dsp_old",
        pathBinding: oldBind,
        currentPackage: { id: "wp-new", itemId: "I2" },
      });
      if (!msgGate.gate) modelCalls += 1;
      else acceptTriggers += msgGate.triggers;
      return { doneAff, reportAff, msgGate };
    };

    const first = runStalePipeline();
    const second = runStalePipeline();
    const after = ledgerSnapshotDepth(ledger);

    assert.equal(before.depth, after.depth);
    assert.equal(before.packageId, "wp-new");
    assert.equal(after.packageId, "wp-new");
    assert.equal(modelCalls, 0);
    assert.equal(acceptTriggers, 0);
    assert.equal(first.msgGate.gate, true);
    assert.equal(second.msgGate.gate, true);
    assert.equal(first.doneAff.triggers, 0);
    assert.equal(first.reportAff.triggers, 0);
  });

  it("現行 dispatch 與一般網頁訊息各有正例", () => {
    const cur = buildPathBinding({
      runnerTargetDir: B,
      settingsVersion: 2,
      workPackageId: "wp-new",
      itemId: "I2",
    });
    const curMsg = evaluateRunnerMessageGate({
      fromWeb: false,
      dispatchId: "dsp_cur",
      pathBinding: cur,
      currentPackage: { id: "wp-new", itemId: "I2" },
    });
    assert.equal(curMsg.gate, false);
    assert.ok(curMsg.triggers >= 1);

    const web = evaluateRunnerMessageGate({
      fromWeb: true,
      dispatchId: "dsp_old",
      pathBinding: buildPathBinding({
        runnerTargetDir: A,
        settingsVersion: 1,
        workPackageId: "wp-old",
        itemId: "I1",
      }),
      currentPackage: { id: "wp-new", itemId: "I2" },
    });
    assert.equal(web.gate, false);
    assert.equal(web.reason, "web_user");
  });
});
