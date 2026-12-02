/**
 * UX9 路徑綁定：派工快照、auto／explicit 解析、claim 衝突碼。
 * 純函式；lib 與 public 契約測試共用同一語意（public 另有同位檔）。
 */

export const PATH_BIND_CODES = Object.freeze({
  OK: "OK",
  TARGET_CHANGED: "TARGET_CHANGED",
  LEGACY_TARGET_UNBOUND: "LEGACY_TARGET_UNBOUND",
  TARGET_INVALID: "TARGET_INVALID",
  AUTO_ROOT_UNAVAILABLE: "AUTO_ROOT_UNAVAILABLE",
});

/**
 * @param {{ runnerTargetDir?: unknown, settingsVersion?: unknown, workPackageId?: unknown, itemId?: unknown }} meta
 */
export function buildPathBinding(meta = {}) {
  const raw = typeof meta.runnerTargetDir === "string" ? meta.runnerTargetDir.trim() : "";
  const ver = Number(meta.settingsVersion);
  const settingsVersion = Number.isFinite(ver) && ver > 0 ? Math.floor(ver) : 1;
  const workPackageId =
    typeof meta.workPackageId === "string" && meta.workPackageId.trim()
      ? meta.workPackageId.trim()
      : null;
  const itemId =
    typeof meta.itemId === "string" && meta.itemId.trim() ? meta.itemId.trim() : null;
  if (!raw) {
    return {
      mode: "auto",
      path: "",
      settingsVersion,
      workPackageId,
      itemId,
    };
  }
  return {
    mode: "explicit",
    path: raw.slice(0, 300),
    settingsVersion,
    workPackageId,
    itemId,
  };
}

/** @param {unknown} instruction */
export function readPathBinding(instruction) {
  if (!instruction || typeof instruction !== "object") return null;
  const b = /** @type {Record<string, unknown>} */ (instruction).pathBinding;
  if (!b || typeof b !== "object") return null;
  const rec = /** @type {Record<string, unknown>} */ (b);
  const mode = rec.mode === "auto" || rec.mode === "explicit" ? rec.mode : null;
  if (!mode) return null;
  const ver = Number(rec.settingsVersion);
  return {
    mode,
    path: typeof rec.path === "string" ? rec.path : "",
    settingsVersion: Number.isFinite(ver) && ver > 0 ? Math.floor(ver) : 1,
    workPackageId:
      typeof rec.workPackageId === "string" && rec.workPackageId.trim()
        ? rec.workPackageId.trim()
        : null,
    itemId: typeof rec.itemId === "string" && rec.itemId.trim() ? rec.itemId.trim() : null,
  };
}

/**
 * @param {unknown} instruction
 * @param {ReturnType<typeof buildPathBinding>} binding
 */
export function embedPathBinding(instruction, binding) {
  if (instruction && typeof instruction === "object" && !Array.isArray(instruction)) {
    return { .../** @type {Record<string, unknown>} */ (instruction), pathBinding: binding };
  }
  if (typeof instruction === "string") {
    return { text: instruction, pathBinding: binding };
  }
  return { value: instruction ?? null, pathBinding: binding };
}

/**
 * 主持注入列：auto 不假稱已知實際 cwd。
 * @param {string} runnerTargetDir
 */
export function formatRunnerTargetInjectionLine(runnerTargetDir) {
  const raw = typeof runnerTargetDir === "string" ? runnerTargetDir.trim() : "";
  if (!raw) {
    return "- 目前本機目標資料夾：自動（代理根目錄；實際 cwd 由本機代理依允許根解析。主持人端無代理根證據時不宣稱已知路徑）";
  }
  return `- 目前本機目標資料夾：${raw}（指定路徑；本機代理須於此目錄執行，若使用者說「目前資料夾」即指此路徑）`;
}

/**
 * 服務端權威 claim：以 DB started_at 為準，忽略呼叫端偽造 hasStarted。
 * 原子邊界語意：started_at 已寫入 → 沿用快照；未寫入且版號不符 → TARGET_CHANGED。
 * @param {{
 *   pathBinding: ReturnType<typeof readPathBinding>,
 *   currentSettingsVersion: number,
 *   serverStartedAt?: number|null,
 * }} opts
 */
export function evaluateClaimTarget(opts) {
  const binding = opts.pathBinding;
  if (!binding) {
    return {
      ok: false,
      authorized: false,
      code: PATH_BIND_CODES.LEGACY_TARGET_UNBOUND,
      spawn: false,
      cwd: null,
      note: "LEGACY_TARGET_UNBOUND: 歷史派工無路徑快照，不得靜默重綁",
    };
  }
  const alreadyStarted =
    opts.serverStartedAt != null &&
    Number.isFinite(Number(opts.serverStartedAt)) &&
    Number(opts.serverStartedAt) > 0;
  if (alreadyStarted) {
    // 已寫入 started_at：沿用快照授權，但不得再發新 spawn 許可（防重送／雙 claim）
    return {
      ok: true,
      authorized: true,
      alreadyStarted: true,
      code: PATH_BIND_CODES.OK,
      spawn: false,
      binding,
      note: "claim_already_authorized: 沿用已授權快照；spawn=0",
    };
  }
  const cur = Number(opts.currentSettingsVersion);
  const curVer = Number.isFinite(cur) && cur > 0 ? Math.floor(cur) : 1;
  if (binding.settingsVersion !== curVer) {
    return {
      ok: false,
      authorized: false,
      code: PATH_BIND_CODES.TARGET_CHANGED,
      spawn: false,
      cwd: null,
      note: `TARGET_CHANGED: 快照 v${binding.settingsVersion} ≠ 現行 v${curVer}`,
      snapshot: binding,
    };
  }
  return { ok: true, authorized: true, alreadyStarted: false, code: PATH_BIND_CODES.OK, spawn: true, binding };
}

/**
 * /message 舊件隔離：僅非網頁＋有 dispatchId 時檢查；網頁使用者訊息永不攔截。
 * @param {{
 *   fromWeb: boolean,
 *   dispatchId?: string|null,
 *   pathBinding: ReturnType<typeof readPathBinding>,
 *   currentPackage?: { id?: string, itemId?: string }|null,
 * }} opts
 */
export function evaluateRunnerMessageGate(opts) {
  if (opts.fromWeb) {
    return { gate: false, reason: "web_user", triggers: 0, saveDiagnosticOnly: false };
  }
  const did = typeof opts.dispatchId === "string" ? opts.dispatchId.trim() : "";
  if (!did) {
    return { gate: false, reason: "no_dispatch_id", triggers: 0, saveDiagnosticOnly: false };
  }
  const affinity = dispatchMayAffectCurrentPackage({
    pathBinding: opts.pathBinding,
    currentPackage: opts.currentPackage ?? null,
  });
  if (affinity.allow) {
    return { gate: false, reason: affinity.reason, triggers: affinity.triggers, saveDiagnosticOnly: false };
  }
  return {
    gate: true,
    reason: affinity.reason,
    triggers: 0,
    saveDiagnosticOnly: true,
    dispatchId: did,
  };
}

/**
 * 解析實際 cwd。須先經服務端 claim 授權（claimAuthorized=true）；
 * 呼叫端偽造 hasStarted 無效。explicit 非法不得 fallback。
 * @param {{
 *   pathBinding: ReturnType<typeof readPathBinding>,
 *   currentSettingsVersion: number,
 *   claimAuthorized?: boolean,
 *   serverStartedAt?: number|null,
 *   defaultRoot?: string|null,
 *   existsSync: (p: string) => boolean,
 *   isAllowedDir: (p: string) => boolean,
 *   resolvePath?: (p: string) => string,
 * }} opts
 */
export function resolveRunnerCwd(opts) {
  // 未帶服務端授權時，仍可本地重算 claim（測試／fallback）；不可用客戶端 hasStarted 繞過
  const claim =
    opts.claimAuthorized === true
      ? { ok: true, authorized: true, code: PATH_BIND_CODES.OK, binding: opts.pathBinding }
      : evaluateClaimTarget({
          pathBinding: opts.pathBinding,
          currentSettingsVersion: opts.currentSettingsVersion,
          serverStartedAt: opts.serverStartedAt,
        });
  if (!claim.ok || !claim.authorized) {
    return {
      ok: false,
      code: claim.code,
      spawn: false,
      cwd: null,
      note: claim.note,
      snapshot: opts.pathBinding,
    };
  }
  const binding = opts.pathBinding;
  if (!binding) {
    return {
      ok: false,
      code: PATH_BIND_CODES.LEGACY_TARGET_UNBOUND,
      spawn: false,
      cwd: null,
      note: "LEGACY_TARGET_UNBOUND",
      snapshot: null,
    };
  }
  const resolvePath = opts.resolvePath || ((p) => p);
  if (binding.mode === "auto") {
    const root = typeof opts.defaultRoot === "string" ? opts.defaultRoot.trim() : "";
    if (!root) {
      return {
        ok: false,
        code: PATH_BIND_CODES.AUTO_ROOT_UNAVAILABLE,
        spawn: false,
        cwd: null,
        note: "AUTO_ROOT_UNAVAILABLE: auto 無可用代理根",
        snapshot: binding,
      };
    }
    const cwd = resolvePath(root);
    if (!opts.isAllowedDir(cwd) || !opts.existsSync(cwd)) {
      return {
        ok: false,
        code: PATH_BIND_CODES.AUTO_ROOT_UNAVAILABLE,
        spawn: false,
        cwd: null,
        note: `AUTO_ROOT_UNAVAILABLE: ${cwd}`,
        snapshot: binding,
      };
    }
    return {
      ok: true,
      code: PATH_BIND_CODES.OK,
      spawn: true,
      cwd,
      mode: "auto",
      snapshot: binding,
    };
  }
  const raw = typeof binding.path === "string" ? binding.path.trim() : "";
  if (!raw) {
    return {
      ok: false,
      code: PATH_BIND_CODES.TARGET_INVALID,
      spawn: false,
      cwd: null,
      note: "TARGET_INVALID: explicit 路徑為空",
      snapshot: binding,
    };
  }
  const cwd = resolvePath(raw);
  if (!opts.isAllowedDir(cwd) || !opts.existsSync(cwd)) {
    return {
      ok: false,
      code: PATH_BIND_CODES.TARGET_INVALID,
      spawn: false,
      cwd: null,
      note: `TARGET_INVALID: ${cwd}`,
      snapshot: binding,
    };
  }
  return {
    ok: true,
    code: PATH_BIND_CODES.OK,
    spawn: true,
    cwd,
    mode: "explicit",
    snapshot: binding,
  };
}

/**
 * 晚到 done／report：是否允許影響目前工作包／帳本／驗收。
 * @param {{
 *   pathBinding: ReturnType<typeof readPathBinding>,
 *   currentPackage?: { id?: string, itemId?: string }|null,
 * }} opts
 */
export function dispatchMayAffectCurrentPackage(opts) {
  const binding = opts.pathBinding;
  const cur = opts.currentPackage;
  if (!cur || (!cur.id && !cur.itemId)) {
    // 無目前工作包：不得藉舊回報開新驗收
    return { allow: false, reason: "no_current_package", triggers: 0 };
  }
  if (!binding) {
    return { allow: false, reason: "LEGACY_TARGET_UNBOUND", triggers: 0 };
  }
  if (binding.workPackageId && cur.id && binding.workPackageId !== cur.id) {
    return { allow: false, reason: "work_package_mismatch", triggers: 0 };
  }
  if (binding.itemId && cur.itemId && binding.itemId !== cur.itemId) {
    return { allow: false, reason: "item_mismatch", triggers: 0 };
  }
  // 快照未帶 wp／item 時保守：不觸發驗收推進
  if (!binding.workPackageId && !binding.itemId) {
    return { allow: false, reason: "binding_missing_package_ref", triggers: 0 };
  }
  return { allow: true, reason: "matched", triggers: 1 };
}

/**
 * poll 附加欄：只用快照，不用現行 meta 覆蓋路徑。
 * @param {unknown} instruction
 * @param {{ runnerExecutor?: unknown, runnerModel?: unknown, runnerSettingsVersion?: unknown }} currentMeta
 */
export function pollFieldsFromSnapshot(instruction, currentMeta = {}) {
  const binding = readPathBinding(instruction);
  const curVer = Number(currentMeta.runnerSettingsVersion);
  const currentSettingsVersion = Number.isFinite(curVer) && curVer > 0 ? Math.floor(curVer) : 1;
  let executor = "cursor";
  let model = "";
  if (typeof currentMeta.runnerExecutor === "string" && currentMeta.runnerExecutor) {
    executor = currentMeta.runnerExecutor;
  }
  if (typeof currentMeta.runnerModel === "string") {
    model = currentMeta.runnerModel.trim();
  }
  return {
    pathBinding: binding,
    targetMode: binding?.mode ?? "legacy",
    targetDir: binding?.mode === "explicit" ? binding.path : "",
    settingsVersion: binding?.settingsVersion ?? null,
    currentSettingsVersion,
    executor,
    model,
    legacyUnbound: !binding,
  };
}

/** 帳本前後深度（mock 整合用；不依賴 DB） */
export function ledgerSnapshotDepth(ledger) {
  const L = ledger && typeof ledger === "object" ? ledger : {};
  const items = Array.isArray(L.items) ? L.items.length : 0;
  const log = Array.isArray(L.log) ? L.log.length : 0;
  const pkg = L.currentPackage && typeof L.currentPackage === "object" ? L.currentPackage : null;
  return {
    items,
    log,
    packageId: pkg && typeof pkg.id === "string" ? pkg.id : null,
    itemId: pkg && typeof pkg.itemId === "string" ? pkg.itemId : null,
    depth: items + log + (pkg ? 1 : 0),
  };
}

/**
 * 可交錯 mock 儲存層：claim 與選夾 PATCH 共享同一把鎖／臨界區，
 * 版號讀取與 started_at 寫入不得拆成獨立步驟對外可見。
 * @param {{
 *   session?: { id: string, runnerTargetDir?: string, runnerSettingsVersion?: number, ledger?: unknown },
 *   dispatch?: {
 *     id: string,
 *     sessionId: string,
 *     status?: string,
 *     instruction?: unknown,
 *     startedAt?: number|null,
 *     note?: string,
 *   },
 *   now?: () => number,
 * }} seed
 */
export function createAtomicClaimStore(seed = {}) {
  const session = {
    id: seed.session?.id || "sess_t",
    runnerTargetDir:
      typeof seed.session?.runnerTargetDir === "string" ? seed.session.runnerTargetDir : "",
    runnerSettingsVersion: (() => {
      const v = Number(seed.session?.runnerSettingsVersion);
      return Number.isFinite(v) && v > 0 ? Math.floor(v) : 1;
    })(),
    ledger: seed.session?.ledger ?? {
      items: [{ id: "I2", title: "cur", status: "in_progress" }],
      currentItemId: "I2",
      currentPackage: { id: "wp-new", itemId: "I2", status: "active" },
      log: ["seed"],
    },
  };
  const dispatch = {
    id: seed.dispatch?.id || "dsp_t",
    sessionId: seed.dispatch?.sessionId || session.id,
    status: seed.dispatch?.status || "dispatched",
    instruction: seed.dispatch?.instruction ?? null,
    startedAt:
      seed.dispatch?.startedAt === undefined || seed.dispatch?.startedAt === null
        ? null
        : Number(seed.dispatch.startedAt),
    note: typeof seed.dispatch?.note === "string" ? seed.dispatch.note : "",
  };
  const nowFn = typeof seed.now === "function" ? seed.now : () => Date.now();
  let chain = Promise.resolve();
  let spawnGrants = 0;
  /** @type {Array<{op: string, at: number, detail?: string}>} */
  const timeline = [];

  function withLock(fn) {
    const run = chain.then(() => fn());
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function readVersion() {
    const v = Number(session.runnerSettingsVersion);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 1;
  }

  /**
   * 臨界區內：讀版號 → evaluate → 條件寫 started_at（僅 NULL 可寫）→ spawn 僅首次成功寫入。
   */
  async function claim(dispatchId = dispatch.id) {
    return withLock(async () => {
      if (dispatch.id !== dispatchId || dispatch.status !== "dispatched") {
        timeline.push({ op: "claim_miss", at: nowFn(), detail: dispatch.status });
        return {
          ok: false,
          authorized: false,
          spawn: false,
          code: "NOT_FOUND",
          note: "Not found or not dispatched",
          pathBinding: readPathBinding(dispatch.instruction),
          serverStartedAt: dispatch.startedAt,
          currentSettingsVersion: readVersion(),
          changed: false,
          status: dispatch.status,
        };
      }
      const binding = readPathBinding(dispatch.instruction);
      const currentSettingsVersion = readVersion();
      const serverStartedAt = dispatch.startedAt;
      const evaluated = evaluateClaimTarget({
        pathBinding: binding,
        currentSettingsVersion,
        serverStartedAt,
      });
      if (!evaluated.ok || !evaluated.authorized) {
        timeline.push({ op: "claim_reject", at: nowFn(), detail: String(evaluated.code) });
        return {
          ok: true,
          authorized: false,
          spawn: false,
          code: String(evaluated.code || PATH_BIND_CODES.TARGET_CHANGED),
          note: String(evaluated.note || evaluated.code || "claim_rejected"),
          pathBinding: binding,
          serverStartedAt,
          currentSettingsVersion,
          changed: false,
          status: dispatch.status,
          snapshotPath: binding?.path ?? null,
        };
      }
      if (serverStartedAt) {
        timeline.push({ op: "claim_already", at: nowFn() });
        return {
          ok: true,
          authorized: true,
          spawn: false,
          code: PATH_BIND_CODES.OK,
          note: "claim_already_authorized",
          pathBinding: binding,
          serverStartedAt,
          currentSettingsVersion,
          changed: false,
          alreadyStarted: true,
          status: dispatch.status,
          snapshotPath: binding?.path ?? null,
        };
      }
      const ts = nowFn();
      // 條件更新：僅 started_at IS NULL；與版號讀取同鎖，PATCH 無法插入中間
      if (dispatch.startedAt != null) {
        timeline.push({ op: "claim_race", at: ts });
        return {
          ok: true,
          authorized: true,
          spawn: false,
          code: "CLAIM_RACE",
          note: "claim_race",
          pathBinding: binding,
          serverStartedAt: dispatch.startedAt,
          currentSettingsVersion,
          changed: false,
          status: dispatch.status,
          snapshotPath: binding?.path ?? null,
        };
      }
      dispatch.startedAt = ts;
      spawnGrants += 1;
      timeline.push({ op: "claim_spawn", at: ts, detail: binding?.path || binding?.mode || "" });
      return {
        ok: true,
        authorized: true,
        spawn: true,
        code: PATH_BIND_CODES.OK,
        note: "claim_authorized",
        pathBinding: binding,
        serverStartedAt: ts,
        currentSettingsVersion,
        changed: true,
        status: dispatch.status,
        snapshotPath: binding?.path ?? null,
      };
    });
  }

  async function patchTargetDir(sessionId, nextDir) {
    return withLock(async () => {
      if (session.id !== sessionId) return { ok: false };
      const next = String(nextDir ?? "").trim().slice(0, 300);
      const prev = String(session.runnerTargetDir ?? "").trim();
      if (next !== prev) {
        session.runnerSettingsVersion = readVersion() + 1;
        session.runnerTargetDir = next;
        timeline.push({
          op: "patch_bump",
          at: nowFn(),
          detail: `v${session.runnerSettingsVersion}:${next}`,
        });
      }
      return {
        ok: true,
        runnerTargetDir: session.runnerTargetDir,
        runnerSettingsVersion: readVersion(),
      };
    });
  }

  /** claim 成功後本機路徑失敗：明確失敗態（done + path_bind_fail），殘留 started 不得再發 spawn */
  async function markPathBindFailure(dispatchId, code = PATH_BIND_CODES.TARGET_INVALID) {
    return withLock(async () => {
      if (dispatch.id !== dispatchId) return { ok: false };
      dispatch.status = "done";
      dispatch.note = `path_bind_fail:${code}`;
      timeline.push({ op: "path_bind_fail", at: nowFn(), detail: String(code) });
      return {
        ok: true,
        status: dispatch.status,
        note: dispatch.note,
        startedAt: dispatch.startedAt,
        spawnGrants,
      };
    });
  }

  return {
    claim,
    patchTargetDir,
    markPathBindFailure,
    getSpawnGrants: () => spawnGrants,
    getTimeline: () => timeline.slice(),
    getDispatch: () => ({ ...dispatch }),
    getSession: () => ({
      id: session.id,
      runnerTargetDir: session.runnerTargetDir,
      runnerSettingsVersion: readVersion(),
      ledger: session.ledger,
    }),
    ledgerDepth: () => ledgerSnapshotDepth(session.ledger),
  };
}
