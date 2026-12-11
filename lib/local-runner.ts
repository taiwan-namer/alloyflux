/**
 * 本機統一代理（AlloyFlux Local Runner）心跳與狀態儲存。
 * - 使用者在本機一次啟動，回報白名單專案資料夾與已安裝引擎（cursor / antigravity / codex / claude）。
 * - 線上會議室讀取此狀態，讓使用者直接在網頁選資料夾與執行引擎，不必每次手動切終端機。
 */
import { db } from "./db";

export type RunnerExecutorId = "direct" | "alloyflux" | "cursor" | "antigravity" | "codex" | "claude";

export const RUNNER_EXECUTOR_IDS: RunnerExecutorId[] = [
  "direct",
  "alloyflux",
  "cursor",
  "antigravity",
  "codex",
  "claude",
];

export type RunnerFolder = {
  name: string;
  path: string;
};

export type RunnerExecutorInfo = {
  id: RunnerExecutorId;
  label: string;
  mode: "cli" | "mailbox";
  available: boolean;
  authenticated?: boolean;
};

export type RunnerSetupAction = "install" | "login";

export type RunnerSetupJob = {
  id: string;
  executor: RunnerExecutorId;
  action: RunnerSetupAction;
  requestedAt: number;
};

export type RunnerSetupState = "queued" | "installing" | "installed_needs_login" | "ready" | "error";

export type RunnerSetupStatus = {
  id: string;
  executor: RunnerExecutorId;
  action: RunnerSetupAction;
  state: RunnerSetupState;
  message: string;
  updatedAt: number;
};

export type LocalRunnerState = {
  online: boolean;
  lastSeenAt: number | null;
  hostname: string;
  rootDirs: string[];
  folders: RunnerFolder[];
  executors: RunnerExecutorInfo[];
  setupStatus: RunnerSetupStatus | null;
};

const ONLINE_TTL_MS = 15_000;
const SETUP_STATUS_TTL_MS = 30 * 60_000;
const EXECUTOR_LABELS: Record<RunnerExecutorId, string> = {
  direct: "⚡ 主導直改（純手腳）",
  alloyflux: "AlloyFlux 內建",
  cursor: "Cursor",
  antigravity: "Antigravity",
  codex: "Codex",
  claude: "Claude",
};
let runnerTableReady = false;

export function isValidRunnerExecutor(v: unknown): v is RunnerExecutorId {
  return typeof v === "string" && (RUNNER_EXECUTOR_IDS as string[]).includes(v);
}

export function isValidRunnerSetupAction(v: unknown): v is RunnerSetupAction {
  return v === "install" || v === "login";
}

async function ensureLocalRunnerTable(): Promise<void> {
  if (runnerTableReady) return;
  try {
    await db().prepare(`SELECT pending_setup, setup_status FROM local_runners LIMIT 0`).all();
    runnerTableReady = true;
    return;
  } catch {
    // 表或缺欄才建立
  }
  await db().exec(`
    CREATE TABLE IF NOT EXISTS local_runners (
      user_id TEXT PRIMARY KEY,
      hostname TEXT NOT NULL DEFAULT '',
      root_dirs TEXT NOT NULL DEFAULT '[]',
      folders TEXT NOT NULL DEFAULT '[]',
      executors TEXT NOT NULL DEFAULT '[]',
      last_seen_at BIGINT NOT NULL DEFAULT 0,
      pending_setup TEXT NOT NULL DEFAULT '',
      setup_status TEXT NOT NULL DEFAULT ''
    )
  `);
  await db().exec(`ALTER TABLE local_runners ADD COLUMN IF NOT EXISTS pending_setup TEXT NOT NULL DEFAULT ''`);
  await db().exec(`ALTER TABLE local_runners ADD COLUMN IF NOT EXISTS setup_status TEXT NOT NULL DEFAULT ''`);
  runnerTableReady = true;
}

function sanitizeFolders(raw: unknown): RunnerFolder[] {
  if (!Array.isArray(raw)) return [];
  const out: RunnerFolder[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { name?: unknown; path?: unknown };
    const folderPath = String(rec.path ?? "").trim().slice(0, 300);
    if (!folderPath || seen.has(folderPath)) continue;
    seen.add(folderPath);
    const name =
      String(rec.name ?? "").trim().slice(0, 80) ||
      folderPath.split(/[\\/]/).filter(Boolean).pop() ||
      folderPath;
    out.push({ name, path: folderPath });
    if (out.length >= 60) break;
  }
  return out;
}

function sanitizeExecutors(raw: unknown): RunnerExecutorInfo[] {
  const defaults: Record<RunnerExecutorId, string> = {
    direct: "⚡ 主導直改（純手腳）",
    alloyflux: "AlloyFlux 內建",
    cursor: "Cursor",
    antigravity: "Antigravity",
    codex: "Codex",
    claude: "Claude",
  };
  const isBuiltinReady = (id: RunnerExecutorId) => id === "direct" || id === "alloyflux";
  const byId = new Map<RunnerExecutorId, RunnerExecutorInfo>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const rec = item as {
        id?: unknown;
        label?: unknown;
        mode?: unknown;
        available?: unknown;
        authenticated?: unknown;
      };
      if (!isValidRunnerExecutor(rec.id)) continue;
      byId.set(rec.id, {
        id: rec.id,
        label: String(rec.label ?? defaults[rec.id]).trim().slice(0, 40) || defaults[rec.id],
        mode: isBuiltinReady(rec.id) ? "cli" : rec.mode === "cli" ? "cli" : "mailbox",
        available: isBuiltinReady(rec.id) ? true : Boolean(rec.available),
        authenticated: isBuiltinReady(rec.id) ? true : Boolean(rec.authenticated),
      });
    }
  }
  return RUNNER_EXECUTOR_IDS.map(
    (id) =>
      byId.get(id) ?? {
        id,
        label: defaults[id],
        mode: isBuiltinReady(id) ? "cli" : "mailbox",
        available: isBuiltinReady(id),
        authenticated: isBuiltinReady(id),
      },
  );
}

function sanitizeSetupJob(raw: unknown): RunnerSetupJob | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as { id?: unknown; executor?: unknown; action?: unknown; requestedAt?: unknown };
  const id = String(rec.id ?? "").trim().slice(0, 80);
  if (!id || !isValidRunnerExecutor(rec.executor)) return null;
  const action: RunnerSetupAction = isValidRunnerSetupAction(rec.action) ? rec.action : "install";
  const requestedAt = Number(rec.requestedAt) || 0;
  return { id, executor: rec.executor, action, requestedAt };
}

function sanitizeSetupStatus(raw: unknown): RunnerSetupStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as {
    id?: unknown;
    executor?: unknown;
    action?: unknown;
    state?: unknown;
    message?: unknown;
    updatedAt?: unknown;
  };
  const id = String(rec.id ?? "").trim().slice(0, 80);
  if (!id || !isValidRunnerExecutor(rec.executor)) return null;
  const action: RunnerSetupAction = isValidRunnerSetupAction(rec.action) ? rec.action : "install";
  const stateRaw = String(rec.state ?? "");
  const validStates: RunnerSetupState[] = ["queued", "installing", "installed_needs_login", "ready", "error"];
  const state: RunnerSetupState = (validStates as string[]).includes(stateRaw)
    ? (stateRaw as RunnerSetupState)
    : "queued";
  const message = String(rec.message ?? "").trim().slice(0, 400);
  const updatedAt = Number(rec.updatedAt) || Date.now();
  return { id, executor: rec.executor, action, state, message, updatedAt };
}

function parseJsonSafe(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function recordLocalRunnerHeartbeat(input: {
  userId: string;
  hostname?: unknown;
  rootDirs?: unknown;
  folders?: unknown;
  executors?: unknown;
  setupStatus?: unknown;
  clearSetupId?: unknown;
}): Promise<{ lastSeenAt: number; pendingSetup: RunnerSetupJob | null }> {
  await ensureLocalRunnerTable();
  const now = Date.now();
  const hostname = String(input.hostname ?? "").trim().slice(0, 120);
  const rootDirs = Array.isArray(input.rootDirs)
    ? input.rootDirs
        .map((x) => String(x ?? "").trim().slice(0, 300))
        .filter(Boolean)
        .slice(0, 12)
    : [];
  const folders = sanitizeFolders(input.folders);
  const executors = sanitizeExecutors(input.executors);
  const incomingStatus = sanitizeSetupStatus(input.setupStatus);
  const clearSetupId = String(input.clearSetupId ?? "").trim().slice(0, 80);

  await db()
    .prepare(
      `INSERT INTO local_runners (user_id, hostname, root_dirs, folders, executors, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         hostname = EXCLUDED.hostname,
         root_dirs = EXCLUDED.root_dirs,
         folders = EXCLUDED.folders,
         executors = EXCLUDED.executors,
         last_seen_at = EXCLUDED.last_seen_at`,
    )
    .run(
      input.userId,
      hostname,
      JSON.stringify(rootDirs),
      JSON.stringify(folders),
      JSON.stringify(executors),
      now,
    );

  const row = (await db()
    .prepare(`SELECT pending_setup FROM local_runners WHERE user_id = ?`)
    .get(input.userId)) as { pending_setup?: string } | undefined;

  let pendingSetup = sanitizeSetupJob(parseJsonSafe(row?.pending_setup));
  if (pendingSetup && clearSetupId && pendingSetup.id === clearSetupId) {
    await db().prepare(`UPDATE local_runners SET pending_setup = '' WHERE user_id = ?`).run(input.userId);
    pendingSetup = null;
  }
  if (incomingStatus) {
    await db()
      .prepare(`UPDATE local_runners SET setup_status = ? WHERE user_id = ?`)
      .run(JSON.stringify({ ...incomingStatus, updatedAt: now }), input.userId);
  }

  return { lastSeenAt: now, pendingSetup };
}

/** 本機代理主動下線（Ctrl+C / SIGTERM）時立刻標記離線，免等 TTL 逾時 */
export async function markLocalRunnerOffline(userId: string): Promise<void> {
  await ensureLocalRunnerTable();
  await db()
    .prepare(`UPDATE local_runners SET last_seen_at = 0 WHERE user_id = ?`)
    .run(userId);
}

export async function requestLocalRunnerSetup(input: {
  userId: string;
  executor: RunnerExecutorId;
  action?: RunnerSetupAction;
}): Promise<{ ok: true; setupStatus: RunnerSetupStatus } | { ok: false; error: string }> {
  if (input.executor === "alloyflux") {
    return { ok: false, error: "AlloyFlux 內建引擎免安裝、免登入，連線後即可直接全自動執行。" };
  }
  await ensureLocalRunnerTable();
  const state = await getLocalRunnerState(input.userId);
  if (!state.online) {
    return { ok: false, error: "本機代理尚未連線，請先點『🔌 API 連線』啟動本機代理。" };
  }
  const now = Date.now();
  const action: RunnerSetupAction = input.action === "login" ? "login" : "install";
  const id = `setup_${now}_${Math.random().toString(36).slice(2, 7)}`;
  const label = EXECUTOR_LABELS[input.executor];
  const job: RunnerSetupJob = {
    id,
    executor: input.executor,
    action,
    requestedAt: now,
  };
  const status: RunnerSetupStatus = {
    id,
    executor: input.executor,
    action,
    state: "queued",
    message:
      action === "login"
        ? `已送出 ${label} 登入視窗指令，等待本機開啟…`
        : `已送出 ${label} 一鍵安裝指令，等待本機代理開始…`,
    updatedAt: now,
  };

  await db()
    .prepare(`UPDATE local_runners SET pending_setup = ?, setup_status = ? WHERE user_id = ?`)
    .run(JSON.stringify(job), JSON.stringify(status), input.userId);

  return { ok: true, setupStatus: status };
}

export async function getLocalRunnerState(userId: string): Promise<LocalRunnerState> {
  await ensureLocalRunnerTable();
  const row = (await db()
    .prepare(
      `SELECT hostname, root_dirs, folders, executors, last_seen_at, setup_status
       FROM local_runners
       WHERE user_id = ?`,
    )
    .get(userId)) as
    | {
        hostname: string;
        root_dirs: string;
        folders: string;
        executors: string;
        last_seen_at: number;
        setup_status?: string;
      }
    | undefined;

  if (!row) {
    return {
      online: false,
      lastSeenAt: null,
      hostname: "",
      rootDirs: [],
      folders: [],
      executors: sanitizeExecutors([]),
      setupStatus: null,
    };
  }

  const lastSeenAt = Number(row.last_seen_at) || 0;
  const parsedRoots = parseJsonSafe(row.root_dirs);
  const parsedStatus = sanitizeSetupStatus(parseJsonSafe(row.setup_status));
  const freshStatus =
    parsedStatus && Date.now() - parsedStatus.updatedAt < SETUP_STATUS_TTL_MS ? parsedStatus : null;

  return {
    online: lastSeenAt > 0 && Date.now() - lastSeenAt < ONLINE_TTL_MS,
    lastSeenAt: lastSeenAt || null,
    hostname: String(row.hostname || ""),
    rootDirs: Array.isArray(parsedRoots) ? (parsedRoots as string[]) : [],
    folders: sanitizeFolders(parseJsonSafe(row.folders)),
    executors: sanitizeExecutors(parseJsonSafe(row.executors)),
    setupStatus: freshStatus,
  };
}
