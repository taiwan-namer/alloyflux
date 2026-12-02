import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  PATH_BIND_CODES,
  buildPathBinding,
  dispatchMayAffectCurrentPackage,
  embedPathBinding,
  evaluateClaimTarget,
  evaluateRunnerMessageGate,
  formatRunnerTargetInjectionLine,
  pollFieldsFromSnapshot,
  readPathBinding,
  resolveRunnerCwd,
} from "./runner-path-binding.mjs";
import { claimAndResolveCwd as rootClaimClient } from "./runner-claim-client.mjs";
import * as publicCompanion from "../public/runner-path-binding.mjs";
import * as publicInline from "../public/runner-path-binding-inline.mjs";
import {
  applyLedgerTurn,
  isIrreversibleInstruction,
  validateLedgerInput,
} from "./strategy-ledger";

const A = "C:\\Users\\Admin\\MyProjects\\projA";
const B = "C:\\Users\\Admin\\MyProjects\\projB";
const B_MISSING = "C:\\Users\\Admin\\MyProjects\\__no_such_B__";
const ROOT = "C:\\Users\\Admin\\MyProjects";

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

function contractCases(resolveFn: typeof resolveRunnerCwd, claimAuth = true) {
  const fs = fsMock(new Set([A, B, ROOT]));
  const auto = buildPathBinding({ runnerTargetDir: "", settingsVersion: 1 });
  const explicitB = buildPathBinding({ runnerTargetDir: B, settingsVersion: 2 });
  const illegal = buildPathBinding({ runnerTargetDir: "C:\\Windows\\System32", settingsVersion: 1 });
  return {
    auto: resolveFn({
      pathBinding: auto,
      currentSettingsVersion: 1,
      claimAuthorized: claimAuth,
      defaultRoot: ROOT,
      ...fs,
    }),
    validB: resolveFn({
      pathBinding: explicitB,
      currentSettingsVersion: 2,
      claimAuthorized: claimAuth,
      defaultRoot: ROOT,
      ...fs,
    }),
    illegal: resolveFn({
      pathBinding: illegal,
      currentSettingsVersion: 1,
      claimAuthorized: claimAuth,
      defaultRoot: ROOT,
      ...fs,
    }),
    legacy: resolveFn({
      pathBinding: null,
      currentSettingsVersion: 1,
      claimAuthorized: false,
      serverStartedAt: null,
      defaultRoot: ROOT,
      ...fs,
    }),
    versionConflict: resolveFn({
      pathBinding: buildPathBinding({ runnerTargetDir: A, settingsVersion: 1 }),
      currentSettingsVersion: 2,
      claimAuthorized: false,
      serverStartedAt: null,
      defaultRoot: ROOT,
      ...fs,
    }),
  };
}

describe("UX9 path binding", () => {
  it("有效 B：注入／payload／cwd 皆 B", () => {
    const binding = buildPathBinding({
      runnerTargetDir: B,
      settingsVersion: 2,
      workPackageId: "wp-b",
      itemId: "I1",
    });
    const inj = formatRunnerTargetInjectionLine(B);
    assert.ok(inj.includes(B));
    const stored = embedPathBinding({ text: "do B" }, binding);
    assert.equal(pollFieldsFromSnapshot(stored, { runnerSettingsVersion: 2 }).targetDir, B);
    const r = resolveRunnerCwd({
      pathBinding: binding,
      currentSettingsVersion: 2,
      claimAuthorized: true,
      defaultRoot: ROOT,
      ...fsMock(new Set([A, B, ROOT])),
    });
    assert.equal(r.cwd, B);
    assert.equal(r.spawn, true);
  });

  it("不存在 B：啟動 spawn=0", () => {
    const r = resolveRunnerCwd({
      pathBinding: buildPathBinding({ runnerTargetDir: B_MISSING, settingsVersion: 1 }),
      currentSettingsVersion: 1,
      claimAuthorized: true,
      defaultRoot: ROOT,
      ...fsMock(new Set([A, ROOT])),
    });
    assert.equal(r.spawn, false);
    assert.equal(r.code, PATH_BIND_CODES.TARGET_INVALID);
  });

  it("A 切 B 後新件：快照與 cwd 皆 B", () => {
    const binding = buildPathBinding({ runnerTargetDir: B, settingsVersion: 3 });
    const poll = pollFieldsFromSnapshot(embedPathBinding("run", binding), {
      runnerSettingsVersion: 3,
    });
    assert.equal(poll.targetDir, B);
    const r = resolveRunnerCwd({
      pathBinding: binding,
      currentSettingsVersion: 3,
      claimAuthorized: true,
      defaultRoot: ROOT,
      ...fsMock(new Set([A, B, ROOT])),
    });
    assert.equal(r.cwd, B);
  });

  it("PATCH 先於 claim：TARGET_CHANGED 且 spawn=0", () => {
    const claim = evaluateClaimTarget({
      pathBinding: buildPathBinding({ runnerTargetDir: A, settingsVersion: 1 }),
      currentSettingsVersion: 2,
      serverStartedAt: null,
    });
    assert.equal(claim.authorized, false);
    assert.equal(claim.spawn, false);
    assert.equal(claim.code, PATH_BIND_CODES.TARGET_CHANGED);
  });

  it("claim 先於 PATCH：serverStartedAt 已寫入則沿用快照 A", () => {
    const binding = buildPathBinding({ runnerTargetDir: A, settingsVersion: 1 });
    const claim = evaluateClaimTarget({
      pathBinding: binding,
      currentSettingsVersion: 9,
      serverStartedAt: 1_700_000_000_000,
    });
    assert.equal(claim.authorized, true);
    assert.equal(claim.alreadyStarted, true);
    const r = resolveRunnerCwd({
      pathBinding: binding,
      currentSettingsVersion: 9,
      claimAuthorized: true,
      serverStartedAt: 1_700_000_000_000,
      defaultRoot: ROOT,
      ...fsMock(new Set([A, B, ROOT])),
    });
    assert.equal(r.cwd, A);
    assert.equal(r.spawn, true);
  });

  it("偽造 hasStarted=true 不能繞過拒絕", () => {
    const binding = buildPathBinding({ runnerTargetDir: A, settingsVersion: 1 });
    const forgedItem = { id: "dsp_x", instruction: embedPathBinding("x", binding), hasStarted: true };
    // 未帶 serverStartedAt／claimAuthorized → 版號衝突仍拒絕
    const r = resolveRunnerCwd({
      pathBinding: binding,
      currentSettingsVersion: 2,
      // @ts-expect-error intentional: client hasStarted must be ignored
      hasStarted: forgedItem.hasStarted,
      serverStartedAt: null,
      defaultRoot: ROOT,
      ...fsMock(new Set([A, B, ROOT])),
    });
    assert.equal(r.spawn, false);
    assert.equal(r.code, PATH_BIND_CODES.TARGET_CHANGED);
  });

  it("晚到 done／report／message：不改新工作包且 triggers=0", () => {
    const oldBind = buildPathBinding({
      runnerTargetDir: A,
      settingsVersion: 1,
      workPackageId: "wp-old",
      itemId: "I1",
    });
    const affinity = dispatchMayAffectCurrentPackage({
      pathBinding: oldBind,
      currentPackage: { id: "wp-new", itemId: "I2" },
    });
    assert.equal(affinity.triggers, 0);
    const gate = evaluateRunnerMessageGate({
      fromWeb: false,
      dispatchId: "dsp_old",
      pathBinding: oldBind,
      currentPackage: { id: "wp-new", itemId: "I2" },
    });
    assert.equal(gate.gate, true);
    assert.equal(gate.triggers, 0);
    assert.equal(gate.saveDiagnosticOnly, true);
  });

  it("現行 dispatch 回報仍可觸發；普通使用者訊息不被閘門攔截", () => {
    const cur = buildPathBinding({
      runnerTargetDir: B,
      settingsVersion: 2,
      workPackageId: "wp-new",
      itemId: "I2",
    });
    const ok = evaluateRunnerMessageGate({
      fromWeb: false,
      dispatchId: "dsp_cur",
      pathBinding: cur,
      currentPackage: { id: "wp-new", itemId: "I2" },
    });
    assert.equal(ok.gate, false);
    assert.ok(ok.triggers >= 1);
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

  it("生產入口接線：message／started／runners 呼叫 claim／gate／dispatchId", () => {
    const msg = readFileSync(
      join(process.cwd(), "app/api/strategy/sessions/[id]/message/route.ts"),
      "utf8",
    );
    assert.match(msg, /assessRunnerMessageDispatchGate/);
    assert.match(msg, /dispatchId/);
    const started = readFileSync(
      join(process.cwd(), "app/api/strategy/dispatch/[id]/started/route.ts"),
      "utf8",
    );
    assert.match(started, /authorized/);
    assert.match(started, /pathBinding/);
    const rootRunner = readFileSync(join(process.cwd(), "alloyflux-runner.mjs"), "utf8");
    assert.match(rootRunner, /claimAndResolveCwd/);
    assert.match(rootRunner, /dispatchId:\s*item\.id/);
    const pubRunner = readFileSync(join(process.cwd(), "public/alloyflux-runner.mjs"), "utf8");
    assert.match(pubRunner, /claimAndResolveCwd/);
    assert.match(pubRunner, /dispatchId:\s*item\.id/);
    // closeout：單檔內嵌，不得再動態載入伴隨／inline
    assert.doesNotMatch(pubRunner, /runner-path-binding-inline/);
    assert.doesNotMatch(pubRunner, /import\s*\(.*runner-path-binding/);
  });

  it("auto／非法／歷史無快照", () => {
    const c = contractCases(resolveRunnerCwd);
    assert.equal(c.auto.cwd, ROOT);
    assert.equal(c.illegal.spawn, false);
    assert.equal(c.legacy.code, PATH_BIND_CODES.LEGACY_TARGET_UNBOUND);
    assert.equal(c.versionConflict.code, PATH_BIND_CODES.TARGET_CHANGED);
  });
});

describe("UX9 三種 runner 載入模式契約", () => {
  const fs = fsMock(new Set([A, B, ROOT]));

  async function runClaimClient(
    claimClient: typeof rootClaimClient,
    binding: ReturnType<typeof buildPathBinding> | null,
    claim: Record<string, unknown>,
  ) {
    let spawns = 0;
    const out = await claimClient({
      item: {
        id: "dsp_t",
        instruction: binding ? embedPathBinding("t", binding) : { text: "legacy" },
        hasStarted: true, // 偽造：不得繞過
      },
      claimFetch: async () => {
        spawns += 0;
        return claim as never;
      },
      defaultRoot: ROOT,
      ...fs,
    });
    return { out, spawns };
  }

  it("根目錄 runner 接線（lib/runner-claim-client）", async () => {
    const binding = buildPathBinding({ runnerTargetDir: B, settingsVersion: 2 });
    const { out } = await runClaimClient(rootClaimClient, binding, {
      authorized: true,
      spawn: true,
      pathBinding: binding,
      currentSettingsVersion: 2,
      serverStartedAt: 111,
    });
    assert.equal(out.cwd, B);
    assert.equal(out.spawn, true);
    const rejected = await runClaimClient(rootClaimClient, binding, {
      authorized: false,
      spawn: false,
      code: "TARGET_CHANGED",
    });
    assert.equal(rejected.out.spawn, false);
  });

  it("public 正常匯入伴隨模組", () => {
    const c = contractCases(publicCompanion.resolveRunnerCwd);
    assert.equal(c.auto.cwd, ROOT);
    assert.equal(c.validB.cwd, B);
    assert.equal(c.illegal.spawn, false);
    assert.equal(c.legacy.spawn, false);
    assert.equal(c.versionConflict.spawn, false);
  });

  it("public 單檔內嵌（不再依賴 inline／伴隨檔）", async () => {
    // 契約仍可由 inline 模組驗證語意同位；public runner 本身已內嵌
    assert.equal(publicInline.PATH_BIND_CODES.TARGET_CHANGED, "TARGET_CHANGED");
    const c = contractCases(publicInline.resolveRunnerCwd);
    assert.equal(c.auto.cwd, ROOT);
    assert.equal(c.validB.cwd, B);
    assert.equal(c.illegal.spawn, false);
    assert.equal(c.legacy.spawn, false);
    assert.equal(c.versionConflict.spawn, false);
    const binding = buildPathBinding({ runnerTargetDir: A, settingsVersion: 1 });
    const { out } = await runClaimClient(publicInline.claimAndResolveCwd, binding, {
      authorized: false,
      spawn: false,
      code: "TARGET_CHANGED",
      note: "patched first",
    });
    assert.equal(out.spawn, false);
    const pubRunner = readFileSync(join(process.cwd(), "public/alloyflux-runner.mjs"), "utf8");
    assert.match(pubRunner, /export async function claimAndResolveCwd/);
    assert.doesNotMatch(pubRunner, /runner-path-binding-inline/);
    assert.doesNotMatch(pubRunner, /import\s*\(.*runner-path-binding/);
  });
});

describe("UX9 批准分類回歸", () => {
  function seededLedger() {
    const r = validateLedgerInput(
      {
        currentItemId: "I1",
        items: [{ id: "I1", title: "路徑綁定", status: "in_progress" }],
      },
      1_795_600_000_000,
    );
    assert.equal(r.ok, true);
    return r.ledger;
  }

  it("唯讀指令含禁止高風險文字 → 可派送", () => {
    const text =
      "Cursor：執行 wp-ux9-trace-closeout，僅唯讀補齊現行定位報告，不修改檔案、不安裝、不跑測試、不連遠端、不讀憑證、不操作現行進程。不要 git push、不部署、不連正式資料庫。";
    assert.equal(isIrreversibleInstruction(text), false);
    const r = applyLedgerTurn(
      seededLedger(),
      { instructions: [text], reportRequests: [], allowIrreversible: false },
      1_795_600_000_000,
    );
    assert.equal(r.held.length, 0);
    assert.ok(r.allowedInstructions.length >= 1);
  });

  it("真正要求高風險 → 仍 held", () => {
    const text = "完成後 git push 並 vercel --prod 部署到正式";
    assert.equal(isIrreversibleInstruction(text), true);
    const r = applyLedgerTurn(
      seededLedger(),
      { instructions: [text], reportRequests: [], allowIrreversible: false },
      1_795_600_000_000,
    );
    assert.ok(r.held.length >= 1);
    assert.equal(r.allowedInstructions.length, 0);
  });
});
