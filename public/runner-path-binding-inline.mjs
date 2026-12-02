/**
 * public runner 缺伴隨模組時的內嵌同位實作（契約測試直接 import 此檔）。
 * 與 lib/runner-path-binding.mjs 的 resolve／claim 語意對齊；不依賴 public/runner-path-binding.mjs。
 */

export const PATH_BIND_CODES = Object.freeze({
  OK: "OK",
  TARGET_CHANGED: "TARGET_CHANGED",
  LEGACY_TARGET_UNBOUND: "LEGACY_TARGET_UNBOUND",
  TARGET_INVALID: "TARGET_INVALID",
  AUTO_ROOT_UNAVAILABLE: "AUTO_ROOT_UNAVAILABLE",
});

export function readPathBinding(instruction) {
  if (!instruction || typeof instruction !== "object") return null;
  const b = instruction.pathBinding;
  if (!b || typeof b !== "object") return null;
  const mode = b.mode === "auto" || b.mode === "explicit" ? b.mode : null;
  if (!mode) return null;
  const ver = Number(b.settingsVersion);
  return {
    mode,
    path: typeof b.path === "string" ? b.path : "",
    settingsVersion: Number.isFinite(ver) && ver > 0 ? Math.floor(ver) : 1,
    workPackageId: typeof b.workPackageId === "string" && b.workPackageId.trim() ? b.workPackageId.trim() : null,
    itemId: typeof b.itemId === "string" && b.itemId.trim() ? b.itemId.trim() : null,
  };
}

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

export function resolveRunnerCwd(opts) {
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
        note: "AUTO_ROOT_UNAVAILABLE",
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
    return { ok: true, code: PATH_BIND_CODES.OK, spawn: true, cwd, mode: "auto", snapshot: binding };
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
  return { ok: true, code: PATH_BIND_CODES.OK, spawn: true, cwd, mode: "explicit", snapshot: binding };
}

export async function claimAndResolveCwd(opts) {
  const item = opts.item;
  const claim = await opts.claimFetch(item.id);
  if (!claim || claim.authorized !== true || claim.spawn === false) {
    return {
      ok: false,
      spawn: false,
      code: claim?.code || PATH_BIND_CODES.TARGET_CHANGED,
      note: claim?.note || "claim_rejected",
      cwd: null,
      claim,
    };
  }
  const binding =
    claim.pathBinding && typeof claim.pathBinding === "object"
      ? claim.pathBinding
      : item.pathBinding && typeof item.pathBinding === "object"
        ? item.pathBinding
        : readPathBinding(item.instruction);
  const curVer = Number(claim.currentSettingsVersion);
  const pathDecision = resolveRunnerCwd({
    pathBinding: binding,
    currentSettingsVersion: Number.isFinite(curVer) && curVer > 0 ? curVer : 1,
    claimAuthorized: true,
    serverStartedAt: claim.serverStartedAt,
    defaultRoot: opts.defaultRoot,
    existsSync: opts.existsSync,
    isAllowedDir: opts.isAllowedDir,
    resolvePath: opts.resolvePath,
  });
  return { ...pathDecision, claim };
}
