/**
 * Runner 端 claim→解析 cwd 接線（根目錄／測試共用）。
 * 權威 started／版號來自 claimFetch 回傳，不信任 item.hasStarted。
 */
import { PATH_BIND_CODES, readPathBinding, resolveRunnerCwd } from "./runner-path-binding.mjs";

/**
 * @param {{
 *   item: { id: string, instruction?: unknown, pathBinding?: unknown, currentSettingsVersion?: unknown, hasStarted?: unknown },
 *   claimFetch: (dispatchId: string) => Promise<{
 *     authorized?: boolean,
 *     spawn?: boolean,
 *     code?: string,
 *     note?: string,
 *     pathBinding?: unknown,
 *     serverStartedAt?: number|null,
 *     currentSettingsVersion?: number,
 *   }>,
 *   defaultRoot?: string|null,
 *   existsSync: (p: string) => boolean,
 *   isAllowedDir: (p: string) => boolean,
 *   resolvePath?: (p: string) => string,
 * }} opts
 */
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
