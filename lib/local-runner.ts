/**
 * 本機統一代理（AlloyFlux Local Runner）心跳與狀態儲存。
 * - 使用者在本機一次啟動，回報白名單專案資料夾與已安裝引擎（cursor / antigravity / codex / claude）。
 * - 線上會議室讀取此狀態，讓使用者直接在網頁選資料夾與執行引擎，不必每次手動切終端機。
 */
import { db } from "./db";

export type RunnerExecutorId = "cursor" | "antigravity" | "codex" | "claude";

export const RUNNER_EXECUTOR_IDS: RunnerExecutorId[] = ["cursor", "antigravity", "codex", "claude"];

export type RunnerFolder = {
  name: string;
  path: string;
};

export type RunnerExecutorInfo = {
  id: RunnerExecutorId;
  label: string;
  mode: "cli" | "mailbox";
  available: boolean;
};

export type LocalRunnerState = {
  online: boolean;
  lastSeenAt: number | null;
  hostname: string;
  rootDirs: string[];
  folders: RunnerFolder[];
  executors: RunnerExecutorInfo[];
};

const ONLINE_TTL_MS = 45_000;
let runnerTableReady = false;

export function isValidRunnerExecutor(v: unknown): v is RunnerExecutorId {
  return typeof v === "string" && (RUNNER_EXECUTOR_IDS as string[]).includes(v);
}

async function ensureLocalRunnerTable(): Promise<void> {
  if (runnerTableReady) return;
  await db().exec(`
    CREATE TABLE IF NOT EXISTS local_runners (
      user_id TEXT PRIMARY KEY,
      hostname TEXT NOT NULL DEFAULT '',
      root_dirs TEXT NOT NULL DEFAULT '[]',
      folders TEXT NOT NULL DEFAULT '[]',
      executors TEXT NOT NULL DEFAULT '[]',
      last_seen_at BIGINT NOT NULL DEFAULT 0
    )
  `);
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
    cursor: "Cursor",
    antigravity: "Antigravity",
    codex: "Codex",
    claude: "Claude",
  };
  const byId = new Map<RunnerExecutorId, RunnerExecutorInfo>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { id?: unknown; label?: unknown; mode?: unknown; available?: unknown };
      if (!isValidRunnerExecutor(rec.id)) continue;
      byId.set(rec.id, {
        id: rec.id,
        label: String(rec.label ?? defaults[rec.id]).trim().slice(0, 40) || defaults[rec.id],
        mode: rec.mode === "cli" ? "cli" : "mailbox",
        available: Boolean(rec.available),
      });
    }
  }
  return RUNNER_EXECUTOR_IDS.map(
    (id) =>
      byId.get(id) ?? {
        id,
        label: defaults[id],
        mode: "mailbox",
        available: false,
      },
  );
}

export async function recordLocalRunnerHeartbeat(input: {
  userId: string;
  hostname?: unknown;
  rootDirs?: unknown;
  folders?: unknown;
  executors?: unknown;
}): Promise<{ lastSeenAt: number }> {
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
  return { lastSeenAt: now };
}

export async function getLocalRunnerState(userId: string): Promise<LocalRunnerState> {
  await ensureLocalRunnerTable();
  const row = (await db()
    .prepare(
      `SELECT hostname, root_dirs, folders, executors, last_seen_at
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
    };
  }

  const lastSeenAt = Number(row.last_seen_at) || 0;
  const parseJson = (s: string) => {
    try {
      return JSON.parse(s);
    } catch {
      return [];
    }
  };

  return {
    online: lastSeenAt > 0 && Date.now() - lastSeenAt < ONLINE_TTL_MS,
    lastSeenAt: lastSeenAt || null,
    hostname: String(row.hostname || ""),
    rootDirs: Array.isArray(parseJson(row.root_dirs)) ? (parseJson(row.root_dirs) as string[]) : [],
    folders: sanitizeFolders(parseJson(row.folders)),
    executors: sanitizeExecutors(parseJson(row.executors)),
  };
}
