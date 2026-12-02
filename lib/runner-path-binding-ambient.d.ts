declare module "@/lib/runner-path-binding.mjs" {
  export const PATH_BIND_CODES: {
    readonly OK: "OK";
    readonly TARGET_CHANGED: "TARGET_CHANGED";
    readonly LEGACY_TARGET_UNBOUND: "LEGACY_TARGET_UNBOUND";
    readonly TARGET_INVALID: "TARGET_INVALID";
    readonly AUTO_ROOT_UNAVAILABLE: "AUTO_ROOT_UNAVAILABLE";
  };

  export type PathBinding = {
    mode: "auto" | "explicit";
    path: string;
    settingsVersion: number;
    workPackageId: string | null;
    itemId: string | null;
  };

  export function buildPathBinding(meta?: {
    runnerTargetDir?: unknown;
    settingsVersion?: unknown;
    workPackageId?: unknown;
    itemId?: unknown;
  }): PathBinding;

  export function readPathBinding(instruction: unknown): PathBinding | null;

  export function embedPathBinding(instruction: unknown, binding: PathBinding): unknown;

  export function formatRunnerTargetInjectionLine(runnerTargetDir: string): string;

  export function evaluateClaimTarget(opts: {
    pathBinding: PathBinding | null;
    currentSettingsVersion: number;
    serverStartedAt?: number | null;
  }): {
    ok: boolean;
    authorized: boolean;
    alreadyStarted?: boolean;
    code: string;
    spawn: boolean;
    cwd?: null;
    note?: string;
    binding?: PathBinding;
    snapshot?: PathBinding | null;
  };

  export function evaluateRunnerMessageGate(opts: {
    fromWeb: boolean;
    dispatchId?: string | null;
    pathBinding: PathBinding | null;
    currentPackage?: { id?: string; itemId?: string } | null;
  }): {
    gate: boolean;
    reason: string;
    triggers: number;
    saveDiagnosticOnly: boolean;
    dispatchId?: string;
  };

  export function resolveRunnerCwd(opts: {
    pathBinding: PathBinding | null;
    currentSettingsVersion: number;
    claimAuthorized?: boolean;
    serverStartedAt?: number | null;
    defaultRoot?: string | null;
    existsSync: (p: string) => boolean;
    isAllowedDir: (p: string) => boolean;
    resolvePath?: (p: string) => string;
  }): {
    ok: boolean;
    code: string;
    spawn: boolean;
    cwd: string | null;
    note?: string;
    mode?: string;
    snapshot?: PathBinding | null;
  };

  export function dispatchMayAffectCurrentPackage(opts: {
    pathBinding: PathBinding | null;
    currentPackage?: { id?: string; itemId?: string } | null;
  }): { allow: boolean; reason: string; triggers: number };

  export function pollFieldsFromSnapshot(
    instruction: unknown,
    currentMeta?: {
      runnerExecutor?: unknown;
      runnerModel?: unknown;
      runnerSettingsVersion?: unknown;
    },
  ): {
    pathBinding: PathBinding | null;
    targetMode: string;
    targetDir: string;
    settingsVersion: number | null;
    currentSettingsVersion: number;
    executor: string;
    model: string;
    legacyUnbound: boolean;
  };

  export function ledgerSnapshotDepth(ledger: unknown): {
    items: number;
    log: number;
    packageId: string | null;
    itemId: string | null;
    depth: number;
  };

  export function createAtomicClaimStore(seed?: {
    session?: {
      id?: string;
      runnerTargetDir?: string;
      runnerSettingsVersion?: number;
      ledger?: unknown;
    };
    dispatch?: {
      id?: string;
      sessionId?: string;
      status?: string;
      instruction?: unknown;
      startedAt?: number | null;
      note?: string;
    };
    now?: () => number;
  }): {
    claim: (dispatchId?: string) => Promise<{
      ok: boolean;
      authorized: boolean;
      spawn: boolean;
      code: string;
      note: string;
      pathBinding: PathBinding | null;
      serverStartedAt: number | null;
      currentSettingsVersion: number;
      changed: boolean;
      status?: string;
      snapshotPath?: string | null;
      alreadyStarted?: boolean;
    }>;
    patchTargetDir: (
      sessionId: string,
      nextDir: string,
    ) => Promise<{
      ok: boolean;
      runnerTargetDir?: string;
      runnerSettingsVersion?: number;
    }>;
    markPathBindFailure: (
      dispatchId: string,
      code?: string,
    ) => Promise<{
      ok: boolean;
      status?: string;
      note?: string;
      startedAt?: number | null;
      spawnGrants?: number;
    }>;
    getSpawnGrants: () => number;
    getTimeline: () => Array<{ op: string; at: number; detail?: string }>;
    getDispatch: () => Record<string, unknown>;
    getSession: () => Record<string, unknown>;
    ledgerDepth: () => {
      items: number;
      log: number;
      packageId: string | null;
      itemId: string | null;
      depth: number;
    };
  };
}
