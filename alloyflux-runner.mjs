#!/usr/bin/env node
/**
 * AlloyFlux 統一本機代理（一次啟動常駐｜網頁直接選資料夾＋四引擎切換：Cursor / Antigravity / Codex / Claude）
 *
 * 啟動方式（Windows PowerShell）：
 *   curl.exe -fsSL https://www.alloyflux.com/alloyflux-runner.mjs -o alloyflux-runner.mjs
 *   $env:ALLOYFLUX_API_KEY="sk_live_你的金鑰"
 *   $env:ALLOYFLUX_ROOTS="C:\Users\Admin\MyProjects"
 *   node alloyflux-runner.mjs
 *
 * 選用環境變數：
 *   ALLOYFLUX_URL       預設 https://www.alloyflux.com
 *   ALLOYFLUX_ROOTS     允許網頁點選的專案根目錄（多個可用 ; 或 , 分隔；預設為目前目錄）
 *   ALLOYFLUX_OPEN_IDE  設為 1 時，Cursor 信箱模式會順便呼叫 `cursor <資料夾>` 開啟專案
 *   DISPATCH_WAIT_MS    長輪詢秒數（預設 25000）
 */
import { appendFile, lstat, mkdir, open, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * UX9 closeout：路徑綁定／claim 邏輯真正內嵌於單檔，不再要求伴隨或 inline 模組檔。
 * （與 lib/runner-path-binding.mjs／runner-claim-client 語意對齊）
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
  const claim = await opts.claimFetch(opts.item.id);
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
      : opts.item.pathBinding && typeof opts.item.pathBinding === "object"
        ? opts.item.pathBinding
        : readPathBinding(opts.item.instruction);
  const curVer = Number(claim.currentSettingsVersion);
  return {
    ...resolveRunnerCwd({
      pathBinding: binding,
      currentSettingsVersion: Number.isFinite(curVer) && curVer > 0 ? curVer : 1,
      claimAuthorized: true,
      serverStartedAt: claim.serverStartedAt,
      defaultRoot: opts.defaultRoot,
      existsSync: opts.existsSync,
      isAllowedDir: opts.isAllowedDir,
      resolvePath: opts.resolvePath,
    }),
    claim,
  };
}

function readArg(name) {
  const prefix = `--${name}=`;
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a.startsWith(prefix)) return a.slice(prefix.length).trim();
    if (a === `--${name}` && process.argv[i + 1]) return process.argv[i + 1].trim();
  }
  return "";
}

const BASE = (readArg("url") || process.env.ALLOYFLUX_URL || "https://www.alloyflux.com").replace(/\/$/, "");
const KEY = (readArg("key") || process.env.ALLOYFLUX_API_KEY || "").trim();
// 預設改短輪詢（waitMs=0，每 3 秒查一次），避免長輪詢 24h 佔住 Vercel Fluid Compute 記憶體計費；
// 若搬回本機/VPS 想零延遲長輪詢，可設 DISPATCH_WAIT_MS=25000
const WAIT_MS = Math.min(Math.max(Number(process.env.DISPATCH_WAIT_MS || 0) || 0, 0), 55_000);
const POLL_INTERVAL_MS = Math.min(
  Math.max(Number(process.env.DISPATCH_POLL_MS || 3_000) || 3_000, 1_000),
  30_000,
);
const IDLE_POLL_INTERVAL_MS = Math.min(
  Math.max(Number(process.env.DISPATCH_IDLE_POLL_MS || 10_000) || 10_000, POLL_INTERVAL_MS),
  60_000,
);
const IDLE_AFTER_MS = 60_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const OPEN_IDE = process.argv.includes("--open-ide") || process.env.ALLOYFLUX_OPEN_IDE === "1";
function defaultRoots() {
  const cwd = path.resolve(process.cwd());
  const home = os.homedir();
  const candidates = [
    cwd,
    path.join(home, "MyProjects"),
    path.join(home, "Projects"),
    path.join(home, "projects"),
    path.join(home, "workspace"),
    path.join(home, "code"),
  ];
  const seen = new Set();
  const out = [];
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key) || !existsSync(resolved)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out.length ? out : [cwd];
}

function findFolderByName(folderName) {
  const target = folderName.trim().toLowerCase();
  if (!target) return [];
  const cwd = path.resolve(process.cwd());
  const home = os.homedir();
  const searchBases = [
    cwd,
    path.dirname(cwd),
    home,
    path.join(home, "MyProjects"),
    path.join(home, "Projects"),
    path.join(home, "projects"),
    path.join(home, "Desktop"),
    path.join(home, "Documents"),
    path.join(home, "workspace"),
    path.join(home, "code"),
  ];
  if (process.platform === "win32") {
    for (const drive of ["C:\\", "D:\\", "E:\\"]) {
      if (existsSync(drive)) searchBases.push(drive);
    }
  }
  const found = [];
  const seen = new Set();
  const push = (p) => {
    const resolved = path.resolve(p);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key) || !existsSync(resolved)) return;
    seen.add(key);
    found.push(resolved);
  };
  for (const base of searchBases) {
    if (!existsSync(base)) continue;
    if (path.basename(base).toLowerCase() === target) push(base);
    const direct = path.join(base, folderName);
    if (existsSync(direct)) push(direct);
  }
  return found;
}

const rawRoots = readArg("roots") || process.env.ALLOYFLUX_ROOTS || "";
const rawFolder = readArg("folder") || "";
const ROOTS = rawRoots
  ? rawRoots
      .split(/[;,]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => path.resolve(s))
  : rawFolder
    ? (() => {
        const hits = findFolderByName(rawFolder);
        return hits.length ? hits : defaultRoots();
      })()
    : defaultRoots();

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".vercel",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  "venv",
]);

function log(msg) {
  console.log(`[alloyflux-runner ${new Date().toISOString()}] ${msg}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function ensureCommonBinPaths(readRegistry = false) {
  const home = os.homedir();
  const candidates =
    process.platform === "win32"
      ? [
          path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "agy", "bin"),
          path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "cursor-agent"),
          path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Programs", "cursor-agent"),
          path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm"),
          path.join(home, ".local", "bin"),
          path.join(home, ".cursor", "bin"),
        ]
      : [
          path.join(home, ".local", "bin"),
          path.join(home, ".cursor", "bin"),
          "/usr/local/bin",
          "/opt/homebrew/bin",
        ];

  if (readRegistry && process.platform === "win32") {
    try {
      const regPath = execFileSync(
        "powershell",
        ["-NoProfile", "-Command", "[Environment]::GetEnvironmentVariable('Path','User')"],
        { encoding: "utf8", timeout: 8_000 },
      ).trim();
      for (const p of regPath.split(";")) {
        if (p.trim()) candidates.push(p.trim());
      }
    } catch {
      /* ignore */
    }
  }

  const sep = process.platform === "win32" ? ";" : ":";
  const current = (process.env.PATH || "").split(sep).filter(Boolean);
  const seen = new Set(current.map((p) => (process.platform === "win32" ? p.toLowerCase() : p)));
  for (const dir of candidates) {
    if (!dir || !existsSync(dir)) continue;
    const key = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    current.unshift(dir);
  }
  process.env.PATH = current.join(sep);
}

function hasCli(cmd) {
  try {
    const checker = process.platform === "win32" ? "where" : "which";
    execFileSync(checker, [cmd], { stdio: "ignore", env: process.env });
    return true;
  } catch {
    return false;
  }
}

let cursorAuthCache = { checkedAt: 0, ok: false };

function checkCursorAuth(force = false) {
  const now = Date.now();
  if (!force && now - cursorAuthCache.checkedAt < 30_000) {
    return cursorAuthCache.ok;
  }
  try {
    const spec = resolveCliExecution("cursor-agent", ["status"]);
    const out = execFileSync(spec.file, spec.args, {
      encoding: "utf8",
      env: process.env,
      timeout: 6_000,
    });
    const ok = /logged\s+in/i.test(out);
    cursorAuthCache = { checkedAt: now, ok };
    return ok;
  } catch {
    cursorAuthCache = { checkedAt: now, ok: false };
    return false;
  }
}

function checkExecutorAuth(id, hasBinary, force = false) {
  if (id === "direct" || id === "alloyflux") return true;
  if (!hasBinary) return false;
  const home = os.homedir();
  if (id === "cursor") return checkCursorAuth(force);
  if (id === "antigravity") {
    return (
      existsSync(path.join(home, ".gemini", "antigravity-cli", "jetski_state.pbtxt")) ||
      existsSync(path.join(home, ".gemini", "antigravity", "oauth_creds.json"))
    );
  }
  if (id === "codex") {
    return existsSync(path.join(home, ".codex", "auth.json"));
  }
  if (id === "claude") {
    return (
      existsSync(path.join(home, ".claude", ".credentials.json")) ||
      existsSync(path.join(home, ".claude.json"))
    );
  }
  return false;
}

function detectExecutors(readRegistry = false, forceAuthCheck = false) {
  ensureCommonBinPaths(readRegistry);
  const hasCursorAgent = hasCli("cursor-agent");
  const hasCursorIde = hasCli("cursor");
  const hasAgy = hasCli("agy");
  const hasCodex = hasCli("codex");
  const hasClaude = hasCli("claude");
  return [
    {
      id: "direct",
      label: "⚡ 主導直改（純手腳）",
      mode: "cli",
      available: true,
      authenticated: true,
    },
    {
      id: "alloyflux",
      label: "AlloyFlux 內建",
      mode: "cli",
      available: true,
      authenticated: true,
    },
    {
      id: "cursor",
      label: "Cursor",
      mode: hasCursorAgent ? "cli" : "mailbox",
      available: hasCursorAgent || hasCursorIde,
      authenticated: checkExecutorAuth("cursor", hasCursorAgent, forceAuthCheck),
    },
    {
      id: "antigravity",
      label: "Antigravity",
      mode: hasAgy ? "cli" : "mailbox",
      available: hasAgy,
      authenticated: checkExecutorAuth("antigravity", hasAgy, forceAuthCheck),
    },
    {
      id: "codex",
      label: "Codex",
      mode: hasCodex ? "cli" : "mailbox",
      available: hasCodex,
      authenticated: checkExecutorAuth("codex", hasCodex, forceAuthCheck),
    },
    {
      id: "claude",
      label: "Claude",
      mode: hasClaude ? "cli" : "mailbox",
      available: hasClaude,
      authenticated: checkExecutorAuth("claude", hasClaude, forceAuthCheck),
    },
  ];
}

async function scanFolders() {
  const out = [];
  const seen = new Set();
  const push = (name, dirPath) => {
    const resolved = path.resolve(dirPath);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name, path: resolved });
  };

  for (const root of ROOTS) {
    if (!existsSync(root)) continue;
    if (existsSync(path.join(root, "package.json")) || existsSync(path.join(root, ".git"))) {
      push(path.basename(root), root);
    }
    try {
      const entries = await readdir(root, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (e.name.startsWith(".") || IGNORE_DIRS.has(e.name)) continue;
        push(e.name, path.join(root, e.name));
        if (out.length >= 60) break;
      }
    } catch {
      /* ignore unreadable dir */
    }
  }
  return out;
}

function isAllowedDir(dirPath) {
  if (!dirPath) return false;
  const target = path.resolve(dirPath);
  const normTarget = process.platform === "win32" ? target.toLowerCase() : target;
  return ROOTS.some((root) => {
    const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
    return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep);
  });
}

async function sendHeartbeat(executors, extra = {}) {
  const folders = await scanFolders();
  const res = await fetch(`${BASE}/api/strategy/runner/heartbeat`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      hostname: os.hostname(),
      rootDirs: ROOTS,
      folders,
      executors,
      ...extra,
    }),
  });
  if (!res.ok) {
    throw new Error(`heartbeat HTTP ${res.status}`);
  }
  const data = await res.json().catch(() => ({}));
  return { folders, pendingSetup: data.pendingSetup || null };
}

const RUNNER_SINCE = Date.now() - 120_000;

async function waitOnce() {
  const url = `${BASE}/api/strategy/dispatch?status=dispatched&waitMs=${WAIT_MS}&limit=50&latest=1&since=${RUNNER_SINCE}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(WAIT_MS, 5_000) + 15_000);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${KEY}`, Accept: "application/json" },
      signal: ac.signal,
      cache: "no-store",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return Array.isArray(data.items) ? data.items : [];
  } finally {
    clearTimeout(timer);
  }
}

function instructionText(raw) {
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object") {
    const o = raw;
    if (typeof o.text === "string") return o.text.trim();
    if (typeof o.action === "string") return o.action.trim();
    if (typeof o.spec === "string") return `${o.title ? `【${o.title}】\n` : ""}${o.spec}`.trim();
  }
  return JSON.stringify(raw ?? "");
}

function resolveCliExecution(cmd, args) {
  if (process.platform !== "win32") {
    return { file: cmd, args, shell: false };
  }
  try {
    const raw = execFileSync("where", [cmd], { encoding: "utf8", env: process.env });
    const hits = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const exe = hits.find((p) => /\.(exe|com)$/i.test(p));
    if (exe) return { file: exe, args, shell: false };
    const ps1 = hits.find((p) => /\.ps1$/i.test(p));
    if (ps1) {
      return {
        file: "powershell.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, ...args],
        shell: false,
      };
    }
    const cmdHit = hits.find((p) => /\.(cmd|bat)$/i.test(p));
    if (cmdHit) {
      const siblingPs1 = cmdHit.replace(/\.(cmd|bat)$/i, ".ps1");
      if (existsSync(siblingPs1)) {
        return {
          file: "powershell.exe",
          args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", siblingPs1, ...args],
          shell: false,
        };
      }
      return { file: "cmd.exe", args: ["/d", "/s", "/c", cmdHit, ...args], shell: false };
    }
  } catch {
    /* fallback below */
  }
  return { file: cmd, args, shell: false };
}

function runCliCapture(cmd, args, cwd, stdinText = null) {
  return new Promise((resolve) => {
    const spec = resolveCliExecution(cmd, args);
    const child = spawn(spec.file, spec.args, {
      cwd,
      env: process.env,
      shell: spec.shell,
      stdio: [stdinText != null ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (stdinText != null && child.stdin) {
      child.stdin.end(stdinText, "utf8");
    }
    let out = "";
    const push = (chunk) => {
      out += chunk.toString("utf8");
      if (out.length > 24_000) out = out.slice(-24_000);
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);
    child.on("close", (code) => resolve({ code: code ?? 1, out: out.trim() }));
    child.on("error", (err) => resolve({ code: 1, out: err.message }));
  });
}

const CURSOR_SESSION_MAX_TURNS = 6;
const cursorSessions = new Map(); // key -> { chatId, turns }

async function createCursorChat(cwd) {
  const res = await runCliCapture("cursor-agent", ["create-chat"], cwd);
  if (res.code !== 0 || !res.out) return "";
  const lines = res.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const candidate = lines[lines.length - 1] || "";
  return /^[A-Za-z0-9_-]{8,80}$/.test(candidate) ? candidate : "";
}

async function runCursorWithResume(item, cwd, model, text) {
  const key = `${item.sessionId || "default"}::${cwd}`;
  let entry = cursorSessions.get(key);
  if (!entry || entry.turns >= CURSOR_SESSION_MAX_TURNS) {
    const newId = await createCursorChat(cwd);
    entry = newId ? { chatId: newId, turns: 0 } : null;
    if (entry) {
      cursorSessions.set(key, entry);
      log(`[cursor-agent] new chat session ${newId.slice(0, 12)}… (reuse up to ${CURSOR_SESSION_MAX_TURNS} turns)`);
    }
  }
  const buildArgs = (chatId) => [
    ...(chatId ? ["--resume", chatId] : []),
    "--trust",
    "-f",
    ...(model ? ["--model", model] : []),
    "-p",
    text,
  ];
  let res = await runCliCapture("cursor-agent", buildArgs(entry?.chatId || ""), cwd);
  if (entry && res.code !== 0 && /not\s+found|invalid\s+chat|session.*expired|unknown\s+chat/i.test(res.out || "")) {
    log(`[cursor-agent] resume ${entry.chatId.slice(0, 12)}… failed; retrying fresh session`);
    cursorSessions.delete(key);
    res = await runCliCapture("cursor-agent", buildArgs(""), cwd);
    return res;
  }
  if (entry) {
    if (res.code === 0) entry.turns += 1;
    else cursorSessions.delete(key);
  }
  return res;
}

async function markDoneAndReport(item, executor, cwd, result, failNote = "") {
  const note =
    typeof failNote === "string" && failNote.trim()
      ? `path_bind_fail:${failNote.trim()}`.slice(0, 500)
      : `${executor} exit=${result.code}`;
  const postDone = async () => {
    try {
      const res = await fetch(`${BASE}/api/strategy/dispatch/${encodeURIComponent(item.id)}/done`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ note }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        log(`[${executor}] mark done failed HTTP ${res.status} id=${item.id} ${body.slice(0, 160)}`);
        const retry = await fetch(`${BASE}/api/strategy/dispatch/${encodeURIComponent(item.id)}/done`, {
          method: "POST",
          headers: { Authorization: `Bearer ${KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ note: `${note}|done_retry` }),
        }).catch(() => null);
        if (!retry?.ok) {
          log(`[${executor}] mark done retry failed id=${item.id} status=${retry?.status ?? "net"}`);
        }
      }
    } catch (e) {
      log(
        `[${executor}] mark done error id=${item.id} ${e instanceof Error ? e.message.slice(0, 120) : "net"}`,
      );
    }
  };
  const donePromise = postDone();

  if (!item.sessionId) {
    await donePromise;
    return;
  }
  const rawOut = (result.out || "").trim();
  const INLINE_MAX = 5_500;
  let bodyText = rawOut || "（無終端輸出）";

  if (rawOut.length > INLINE_MAX) {
    const reportContent =
      rawOut.length > 14_000
        ? `${rawOut.slice(0, 7_000)}\n\n…（中間省略 ${rawOut.length - 14_000} 字）…\n\n${rawOut.slice(-7_000)}`
        : rawOut;
    const reportPromise = fetch(
      `${BASE}/api/strategy/sessions/${encodeURIComponent(item.sessionId)}/report`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          title: `${executor} 執行報告（${path.basename(cwd)}｜${item.id}）`,
          content: reportContent,
          kind: "execution_output",
          requestId: item.id,
        }),
      },
    )
      .then(async (repRes) => {
        const repData = await repRes.json().catch(() => ({}));
        return repRes.ok && repData?.report?.id ? String(repData.report.id) : "";
      })
      .catch(() => "");

    const [, uploadedId] = await Promise.all([donePromise, reportPromise]);
    if (uploadedId) {
      log(`[${executor}] full report uploaded → ${uploadedId} (${reportContent.length} chars)`);
    }
    const head = rawOut.slice(0, 2_200);
    const tail = rawOut.slice(-2_200);
    bodyText = uploadedId
      ? `（完整輸出共 ${rawOut.length} 字，已自動上傳報告 ${uploadedId} 並注入本回合全文；以下為頭尾摘要）\n${head}\n\n…（詳見報告 ${uploadedId}）…\n\n${tail}`
      : `${head}\n\n…（中間省略 ${rawOut.length - 4_400} 字）…\n\n${tail}`;
  } else {
    await donePromise;
  }

  const summary = [
    `【${executor} 本機自動執行回報｜${path.basename(cwd)}｜exit=${result.code}】`,
    bodyText,
  ].join("\n");
  // 網路瞬斷（例如半夜路由器重撥）最多退避重試約 4 分鐘，避免 34 秒就放棄回報
  const retryDelays = [3_000, 6_000, 10_000, 15_000, 30_000, 60_000, 60_000, 60_000];
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      const msgAc = new AbortController();
      // GPT-6.3 High 思考＋生成可能需 2～3 分鐘，對齊 Vercel 300s 上限，避免 90s 誤中斷後重送同一份舊回報
      const msgTimer = setTimeout(() => msgAc.abort(), 300_000);
      let msgRes;
      let msgData = {};
      try {
        msgRes = await fetch(
          `${BASE}/api/strategy/sessions/${encodeURIComponent(item.sessionId)}/message`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${KEY}`, "content-type": "application/json" },
            body: JSON.stringify({
              content: summary,
              turnType: "report",
              executor,
              dispatchId: item.id,
            }),
            signal: msgAc.signal,
          },
        );
        msgData = await msgRes.json().catch(() => ({}));
      } finally {
        clearTimeout(msgTimer);
      }

      if (msgRes.ok) {
        if (msgData?.gated || msgData?.noted) {
          log(`[${executor}] report /message noted (${msgData?.gated || "no_trigger"})`);
        } else if (msgData?.closeout?.skipped) {
          log(`[${executor}] report /message closeout skipped (${msgData.closeout.reason || "dup"})`);
        } else {
          log(`[${executor}] report /message OK → Lead AI replied`);
        }
        return;
      }

      const retryable =
        msgRes.status === 503 ||
        msgRes.status === 409 ||
        msgRes.status === 429 ||
        msgRes.status === 502 ||
        msgRes.status === 504 ||
        (msgRes.status === 500 && attempt < 2);
      const errText = String(msgData?.error || "").slice(0, 140);
      const maxAttempts = msgRes.status === 500 ? 2 : retryDelays.length;
      if (retryable && attempt < maxAttempts) {
        const waitMs = retryDelays[attempt];
        log(
          `[${executor}] report /message HTTP ${msgRes.status} (${errText || "busy"})；${Math.round(waitMs / 1000)}s 後重試 (${attempt + 1}/${maxAttempts})…`,
        );
        await sleep(waitMs);
        continue;
      }
      log(`[${executor}] report /message HTTP ${msgRes.status}: ${errText}`);
      return;
    } catch (e) {
      const isAbort = e instanceof Error && e.name === "AbortError";
      const msg = e instanceof Error ? e.message.slice(0, 140) : "net";
      // 客戶端逾時（AbortError）代表伺服器可能仍在處理中，絕不重送同一份舊回報造成重複觸發
      if (isAbort) {
        log(`[${executor}] report /message timed out after 300s (not retrying to avoid duplicate report)`);
        return;
      }
      if (attempt < retryDelays.length) {
        const waitMs = retryDelays[attempt];
        log(
          `[${executor}] report /message error (${msg})；${Math.round(waitMs / 1000)}s 後重試 (${attempt + 1}/${retryDelays.length})…`,
        );
        await sleep(waitMs);
        continue;
      }
      log(`[${executor}] report /message error: ${msg}`);
      return;
    }
  }
}

const EXECUTOR_SETUP = {
  cursor: {
    label: "Cursor CLI (cursor-agent)",
    loginCmd: "cursor-agent login",
    install: () =>
      process.platform === "win32"
        ? { cmd: "powershell", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm 'https://cursor.com/install?win32=true' | iex"] }
        : { cmd: "sh", args: ["-c", "curl https://cursor.com/install -fsS | bash"] },
  },
  antigravity: {
    label: "Antigravity CLI (agy)",
    loginCmd: "agy",
    install: () =>
      process.platform === "win32"
        ? { cmd: "powershell", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm 'https://antigravity.google/cli/install.ps1' | iex"] }
        : { cmd: "sh", args: ["-c", "curl -fsSL https://antigravity.google/cli/install.sh | bash"] },
  },
  codex: {
    label: "Codex CLI",
    loginCmd: "codex login",
    install: () => ({ cmd: "npm", args: ["install", "-g", "@openai/codex"] }),
  },
  claude: {
    label: "Claude Code CLI",
    loginCmd: "claude",
    install: () => ({ cmd: "npm", args: ["install", "-g", "@anthropic-ai/claude-code"] }),
  },
};

function openLoginTerminal(executor, cwd) {
  const cfg = EXECUTOR_SETUP[executor];
  if (!cfg) return false;
  try {
    if (process.platform === "win32") {
      const child = spawn(
        "cmd.exe",
        ["/c", "start", `AlloyFlux ${cfg.label}`, "cmd", "/k", cfg.loginCmd],
        { cwd, env: process.env, detached: true, stdio: "ignore" },
      );
      child.unref();
      return true;
    }
    if (process.platform === "darwin") {
      const child = spawn(
        "osascript",
        ["-e", `tell application "Terminal" to do script "cd ${cwd.replace(/"/g, '\\"')} && ${cfg.loginCmd}"`],
        { detached: true, stdio: "ignore" },
      );
      child.unref();
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

function runCommandCapture(cmd, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: process.env,
      shell: process.platform === "win32" && cmd === "npm",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const push = (chunk) => {
      out += chunk.toString("utf8");
      if (out.length > 24_000) out = out.slice(-24_000);
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);
    child.on("close", (code) => resolve({ code: code ?? 1, out: out.trim() }));
    child.on("error", (err) => resolve({ code: 1, out: err.message }));
  });
}

let currentExecutors = detectExecutors(false);
let runningSetupId = "";
let awaitingLoginFor = null; // { id, executor, startedAt }

async function runSetupJob(job) {
  if (!job || !job.id || runningSetupId === job.id) return;
  const cfg = EXECUTOR_SETUP[job.executor];
  if (!cfg) return;
  runningSetupId = job.id;
  const cwd = ROOTS[0] || process.cwd();

  const report = async (state, message, clear = false) => {
    try {
      await sendHeartbeat(currentExecutors, {
        clearSetupId: clear ? job.id : undefined,
        setupStatus: {
          id: job.id,
          executor: job.executor,
          action: job.action || "install",
          state,
          message,
        },
      });
    } catch (e) {
      log(`[setup] report failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  try {
    if (job.action === "login") {
      currentExecutors = detectExecutors(true, true);
      const cur = currentExecutors.find((e) => e.id === job.executor);
      if (cur?.authenticated) {
        log(`[setup] ${cfg.label} already authenticated`);
        await report("ready", `✅ ${cfg.label} 已完成登入授權！`, true);
        return;
      }
      log(`[setup] opening login terminal for ${cfg.label}...`);
      const opened = openLoginTerminal(job.executor, cwd);
      awaitingLoginFor = { id: job.id, executor: job.executor, startedAt: Date.now() };
      await report(
        "installed_needs_login",
        opened
          ? `已在本機開啟 ${cfg.label} 登入視窗，請在視窗中完成一次帳號授權。`
          : `請在本機終端機執行 \`${cfg.loginCmd}\` 完成一次帳號授權。`,
        true,
      );
      return;
    }

    currentExecutors = detectExecutors(true, true);
    const already = currentExecutors.find((e) => e.id === job.executor);
    if (already?.mode === "cli") {
      if (already.authenticated) {
        log(`[setup] ${cfg.label} already installed & authenticated`);
        await report("ready", `✅ ${cfg.label} 已安裝並完成登入授權！`, true);
        return;
      }
      log(`[setup] ${cfg.label} already installed (cli); opening login`);
      const opened = openLoginTerminal(job.executor, cwd);
      awaitingLoginFor = { id: job.id, executor: job.executor, startedAt: Date.now() };
      await report(
        "installed_needs_login",
        opened
          ? `✅ ${cfg.label} 已安裝！已為你開啟本機登入視窗，完成一次帳號登入即可直接派工。`
          : `✅ ${cfg.label} 已安裝！首次使用請在本機終端機執行 \`${cfg.loginCmd}\` 登入一次。`,
        true,
      );
      return;
    }

    log(`[setup] installing ${cfg.label}...`);
    await report("installing", `正在本機背景安裝 ${cfg.label}，約需 15～60 秒…`, true);
    const spec = cfg.install();
    const res = await runCommandCapture(spec.cmd, spec.args, cwd);
    currentExecutors = detectExecutors(true, true);
    const updated = currentExecutors.find((e) => e.id === job.executor);
    log(
      `[setup] ${cfg.label} install exit=${res.code} detected=${updated?.mode || "mailbox"} auth=${Boolean(updated?.authenticated)}`,
    );

    if (updated?.mode === "cli") {
      if (updated.authenticated) {
        await report("ready", `✅ ${cfg.label} 安裝完成並已登入，可直接全自動派工！`);
        return;
      }
      const opened = openLoginTerminal(job.executor, cwd);
      awaitingLoginFor = { id: job.id, executor: job.executor, startedAt: Date.now() };
      await report(
        "installed_needs_login",
        opened
          ? `✅ ${cfg.label} 安裝完成並已切換為全自動！已自動開啟本機登入視窗，完成一次帳號登入即可直接派工。`
          : `✅ ${cfg.label} 安裝完成並已切換為全自動！首次使用請在本機終端機執行 \`${cfg.loginCmd}\` 登入一次。`,
      );
    } else if (res.code === 0) {
      await report(
        "installed_needs_login",
        `${cfg.label} 安裝指令已執行完成，若仍顯示信箱請重啟本機代理以載入新 PATH。`,
      );
    } else {
      const tail = (res.out || "").split(/\r?\n/).filter(Boolean).slice(-2).join(" | ").slice(0, 180);
      await report("error", `${cfg.label} 安裝失敗（exit=${res.code}）：${tail || "請檢查本機網路或權限"}`);
    }
  } finally {
    runningSetupId = "";
  }
}

const BUILTIN_MODEL_PREF = [
  readArg("model") || process.env.ALLOYFLUX_AGENT_MODEL || "",
  "gemini-3.8-flash-medium",
  "gemini-3.8-flash-low",
  "gemini-3.1-pro",
  "gemini-3.5-flash-lite",
].filter(Boolean);
let resolvedBuiltinModel = "";

function isInsideDir(baseDir, targetPath) {
  const base = path.resolve(baseDir);
  const target = path.resolve(targetPath);
  const normBase = process.platform === "win32" ? base.toLowerCase() : base;
  const normTarget = process.platform === "win32" ? target.toLowerCase() : target;
  return normTarget === normBase || normTarget.startsWith(normBase + path.sep);
}

function resolveScopedPath(cwd, relPath) {
  const raw = String(relPath || ".").trim() || ".";
  const resolved = path.resolve(cwd, raw);
  if (!isInsideDir(cwd, resolved)) {
    throw new Error(`路徑超出工作目錄範圍：${raw}`);
  }
  return resolved;
}

const SHELL_ENV = {
  ...process.env,
  PYTHONUTF8: "1",
  PYTHONIOENCODING: "utf-8",
  PYTHONDONTWRITEBYTECODE: "1",
};

const bgTasks = new Map();

function killChildTree(child) {
  const isWin = process.platform === "win32";
  try {
    if (isWin && child?.pid) {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else if (child) {
      child.kill("SIGKILL");
    }
  } catch {
    /* ignore */
  }
}

function runShellInCwd(command, cwd, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const file = isWin ? "powershell.exe" : "sh";
    const args = isWin ? ["-NoProfile", "-Command", command] : ["-c", command];
    const child = spawn(file, args, {
      cwd,
      env: SHELL_ENV,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const clampedTimeout = Math.min(Math.max(Number(timeoutMs) || 60_000, 3_000), 600_000);
    let out = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
    }, clampedTimeout);
    const push = (chunk) => {
      out += chunk.toString("utf8");
      if (out.length > 24_000) out = out.slice(-24_000);
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : code ?? 1,
        out: (timedOut ? "[TIMEOUT 30s]\n" : "") + out.trim(),
      });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, out: err.message });
    });
  });
}

async function searchFilesInDir(baseDir, currentDir, queryLower, hits, maxResults, budget) {
  if (hits.length >= maxResults || budget.scanned >= budget.maxFiles || Date.now() > budget.deadline) return;
  if (budget.depth > 8) return;
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (hits.length >= maxResults || budget.scanned >= budget.maxFiles || Date.now() > budget.deadline) break;
    if (IGNORE_DIRS.has(e.name)) continue;
    const full = path.join(currentDir, e.name);
    if (e.isDirectory()) {
      budget.depth += 1;
      await searchFilesInDir(baseDir, full, queryLower, hits, maxResults, budget);
      budget.depth -= 1;
      continue;
    }
    if (/\.(png|jpg|jpeg|gif|webp|ico|pdf|zip|tgz|gz|exe|dll|wasm|mp4|woff2?|csv|parquet|jsonl|log|db|sqlite|pkl|npy|npz)$/i.test(e.name)) {
      continue;
    }
    budget.scanned += 1;
    try {
      const st = await stat(full);
      if (st.size > 512 * 1024) continue;
      const raw = await readFile(full, "utf8");
      const lines = raw.split(/\r?\n/);
      const rel = path.relative(baseDir, full).replace(/\\/g, "/");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(queryLower)) {
          hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
          if (hits.length >= maxResults) break;
        }
      }
    } catch {
      /* ignore unreadable */
    }
  }
}

async function listDirDepth(baseDir, currentDir, depth, maxDepth, lines, limit = 200) {
  if (lines.length >= limit) return;
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const e of entries) {
    if (lines.length >= limit) break;
    if (IGNORE_DIRS.has(e.name)) continue;
    const full = path.join(currentDir, e.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, "/");
    lines.push(`${e.isDirectory() ? "[DIR]" : "[FILE]"} ${rel}`);
    if (e.isDirectory() && depth < maxDepth) {
      await listDirDepth(baseDir, full, depth + 1, maxDepth, lines, limit);
    }
  }
}

function globToRegExp(pattern) {
  const escaped = String(pattern || "*")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "___DS___")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/___DS___/g, ".*");
  return new RegExp(`(^|/)${escaped}$`, "i");
}

const BULK_DATA_EXT_RE = /\.(npz|npy|csv|parquet|pkl|db|sqlite|log|jsonl|png|jpg|jpeg|gif|webp|zip|tgz|gz|mp4)$/i;

async function globFilesInDir(baseDir, currentDir, regex, hits, maxResults, budget) {
  if (hits.length >= maxResults || budget.scanned >= budget.maxFiles || Date.now() > budget.deadline) return;
  if (budget.depth > 8) return;
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (hits.length >= maxResults || budget.scanned >= budget.maxFiles || Date.now() > budget.deadline) break;
    if (IGNORE_DIRS.has(e.name)) continue;
    const full = path.join(currentDir, e.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, "/");
    if (e.isDirectory()) {
      budget.depth += 1;
      await globFilesInDir(baseDir, full, regex, hits, maxResults, budget);
      budget.depth -= 1;
    } else {
      if (budget.skipBulkData && BULK_DATA_EXT_RE.test(e.name)) {
        continue;
      }
      budget.scanned += 1;
      if (regex.test(rel) || regex.test(e.name)) {
        hits.push(rel);
      }
    }
  }
}

function compactEditDiff(target, replacement) {
  const oldLines = target.split(/\r?\n/).slice(0, 10).map((l) => `- ${l}`);
  const newLines = replacement.split(/\r?\n/).slice(0, 10).map((l) => `+ ${l}`);
  return [...oldLines, ...newLines].join("\n");
}

async function execBuiltinTool(tool, args, cwd) {
  const a = args && typeof args === "object" ? args : {};
  if (tool === "list_dir") {
    const dir = resolveScopedPath(cwd, a.path || ".");
    const maxDepth = Math.min(Math.max(Number(a.depth) || 1, 1), 3);
    const lines = [];
    await listDirDepth(cwd, dir, 1, maxDepth, lines, 240);
    return lines.length ? lines.join("\n") : "(空目錄)";
  }
  if (tool === "glob_files") {
    const pattern = String(a.pattern || "*").trim();
    const dir = resolveScopedPath(cwd, a.path || ".");
    const maxResults = Math.min(Math.max(Number(a.maxResults) || 80, 1), 200);
    const hits = [];
    const wantsBulkData = BULK_DATA_EXT_RE.test(pattern);
    const budget = {
      scanned: 0,
      maxFiles: 8000,
      deadline: Date.now() + 5_000,
      depth: 0,
      skipBulkData: !wantsBulkData,
    };
    await globFilesInDir(cwd, dir, globToRegExp(pattern), hits, maxResults, budget);
    const note = budget.scanned >= budget.maxFiles || Date.now() > budget.deadline
      ? `\n（已掃描 ${budget.scanned} 檔達快速上限；可縮小 path 子目錄再搜）`
      : "";
    return (hits.length ? hits.join("\n") : `找不到符合 "${pattern}" 的檔案`) + note;
  }
  if (tool === "search_files") {
    const query = String(a.query || "").trim();
    if (!query) throw new Error("query 不可為空");
    const dir = resolveScopedPath(cwd, a.path || ".");
    const maxResults = Math.min(Math.max(Number(a.maxResults) || 60, 1), 150);
    const hits = [];
    const budget = { scanned: 0, maxFiles: 3000, deadline: Date.now() + 6_000, depth: 0 };
    await searchFilesInDir(cwd, dir, query.toLowerCase(), hits, maxResults, budget);
    const note = budget.scanned >= budget.maxFiles || Date.now() > budget.deadline
      ? `\n（已掃描 ${budget.scanned} 檔達快速上限；大型資料檔如 .csv/.log 已自動略過）`
      : "";
    return (hits.length ? hits.join("\n") : `找不到包含 "${query}" 的內容`) + note;
  }
  if (tool === "read_file") {
    const filePath = resolveScopedPath(cwd, a.path);
    const rel = path.relative(cwd, filePath).replace(/\\/g, "/");
    const st = await stat(filePath);
    const tailLines = Math.min(Math.max(Number(a.tailLines) || 0, 0), 500);
    if (st.size > 4 * 1024 * 1024) {
      const fh = await open(filePath, "r");
      try {
        if (tailLines > 0) {
          const readLen = Math.min(st.size, 65_536);
          const buf = Buffer.alloc(readLen);
          const { bytesRead } = await fh.read(buf, 0, readLen, Math.max(0, st.size - readLen));
          const tailArr = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/).slice(-tailLines);
          return `檔案：${rel}（大型檔 ${(st.size / 1024 / 1024).toFixed(2)} MB，顯示尾端 ${tailArr.length} 行）\n${tailArr.join("\n").slice(-12_000)}`;
        }
        const buf = Buffer.alloc(32_768);
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        const preview = buf.subarray(0, bytesRead).toString("utf8");
        return `檔案：${rel}（檔案過大：${(st.size / 1024 / 1024).toFixed(2)} MB，僅顯示前 32KB 預覽；可傳 tailLines 看尾端或改用 Python 統計）\n${preview.slice(0, 12_000)}`;
      } finally {
        await fh.close();
      }
    }
    const raw = await readFile(filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    if (tailLines > 0) {
      const start = Math.max(1, lines.length - tailLines + 1);
      const slice = lines
        .slice(start - 1)
        .map((ln, idx) => `${start + idx}: ${ln}`)
        .join("\n");
      return `檔案：${rel}（共 ${lines.length} 行，顯示尾端 ${start}-${lines.length}）\n${slice.slice(-12_000)}`;
    }
    const start = Math.max(1, Number(a.startLine) || 1);
    const end = Math.min(lines.length, Number(a.endLine) || start + 499);
    const slice = lines
      .slice(start - 1, end)
      .map((ln, idx) => `${start + idx}: ${ln}`)
      .join("\n");
    return `檔案：${rel}（共 ${lines.length} 行，顯示 ${start}-${end}）\n${slice.slice(0, 12_000)}`;
  }
  if (tool === "file_info") {
    const rawList = Array.isArray(a.paths) ? a.paths : a.path ? [a.path] : [];
    const targets = rawList.slice(0, 15).map((p) => String(p || "").trim()).filter(Boolean);
    if (!targets.length) throw new Error("paths 不可為空");
    const summaries = [];
    for (const tp of targets) {
      try {
        const fp = resolveScopedPath(cwd, tp);
        const rel = path.relative(cwd, fp).replace(/\\/g, "/");
        const st = await stat(fp);
        const kb = (st.size / 1024).toFixed(1);
        if (st.size > 4 * 1024 * 1024) {
          summaries.push(`- ${rel}｜${kb} KB（大檔，略過行數統計）`);
          continue;
        }
        const raw = await readFile(fp, "utf8");
        const lines = raw.split(/\r?\n/);
        const head = lines.slice(0, 3).map((l, i) => `  ${i + 1}: ${l.slice(0, 160)}`);
        const tail =
          lines.length > 6
            ? ["  …", ...lines.slice(-3).map((l, i) => `  ${lines.length - 2 + i}: ${l.slice(0, 160)}`)]
            : lines.slice(3).map((l, i) => `  ${i + 4}: ${l.slice(0, 160)}`);
        summaries.push(`- ${rel}｜${kb} KB｜${lines.length} 行\n${[...head, ...tail].join("\n")}`);
      } catch (e) {
        summaries.push(`- ${tp}｜ERROR: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return summaries.join("\n");
  }
  if (tool === "append_file") {
    const filePath = resolveScopedPath(cwd, a.path);
    if (existsSync(filePath)) {
      const st = await lstat(filePath);
      if (st.isSymbolicLink()) throw new Error("拒絕寫入符號連結");
    }
    await mkdir(path.dirname(filePath), { recursive: true });
    const content = String(a.content ?? "");
    await appendFile(filePath, content, "utf8");
    return `已追加至 ${path.relative(cwd, filePath).replace(/\\/g, "/")}（+${Buffer.byteLength(content, "utf8")} bytes）`;
  }
  if (tool === "write_file") {
    const filePath = resolveScopedPath(cwd, a.path);
    if (existsSync(filePath)) {
      const st = await lstat(filePath);
      if (st.isSymbolicLink()) throw new Error("拒絕寫入符號連結");
    }
    await mkdir(path.dirname(filePath), { recursive: true });
    const content = String(a.content ?? "");
    await writeFile(filePath, content, "utf8");
    return `已寫入 ${path.relative(cwd, filePath).replace(/\\/g, "/")}（${Buffer.byteLength(content, "utf8")} bytes）`;
  }
  if (tool === "edit_file") {
    const filePath = resolveScopedPath(cwd, a.path);
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) throw new Error("拒絕修改符號連結");
    let updated = await readFile(filePath, "utf8");
    const editList =
      Array.isArray(a.edits) && a.edits.length > 0
        ? a.edits
        : [{ target: a.target, replacement: a.replacement }];
    let replacedCount = 0;
    const diffs = [];
    for (let i = 0; i < editList.length; i++) {
      const target = String(editList[i]?.target ?? "");
      const replacement = String(editList[i]?.replacement ?? "");
      if (!target) throw new Error(`第 ${i + 1} 筆 edit 的 target 不可為空`);
      if (!updated.includes(target)) throw new Error(`第 ${i + 1} 筆 edit 找不到完全符合的 target 片段`);
      updated = updated.replace(target, replacement);
      replacedCount += 1;
      diffs.push(compactEditDiff(target, replacement));
    }
    await writeFile(filePath, updated, "utf8");
    const rel = path.relative(cwd, filePath).replace(/\\/g, "/");
    return `已更新 ${rel}（套用 ${replacedCount} 處修改）\n${diffs.join("\n---\n")}`;
  }
  if (tool === "delete_file") {
    const filePath = resolveScopedPath(cwd, a.path);
    const st = await lstat(filePath);
    if (st.isDirectory()) throw new Error("delete_file 僅支援刪除單一檔案");
    await unlink(filePath);
    return `已刪除檔案：${path.relative(cwd, filePath).replace(/\\/g, "/")}`;
  }
  if (tool === "run_command") {
    const command = String(a.command ?? "").trim();
    if (!command) throw new Error("command 不可為空");
    const timeoutMs = Math.min(Math.max(Number(a.timeoutMs) || 60_000, 3_000), 600_000);
    const res = await runShellInCwd(command, cwd, timeoutMs);
    const rawOut = res.out || "(無輸出)";
    const clippedOut =
      rawOut.length > 8_000
        ? `${rawOut.slice(0, 3_000)}\n\n…（中間省略 ${rawOut.length - 7_500} 字）…\n\n${rawOut.slice(-4_500)}`
        : rawOut;
    return `exit=${res.code}\n${clippedOut}`;
  }
  if (tool === "run_background") {
    const command = String(a.command ?? "").trim();
    if (!command) throw new Error("command 不可為空");
    const timeoutMs = Math.min(Math.max(Number(a.timeoutMs) || 1_800_000, 10_000), 3_600_000);
    const logPath = a.logPath ? resolveScopedPath(cwd, a.logPath) : null;
    if (logPath) await mkdir(path.dirname(logPath), { recursive: true });
    const taskId = `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const isWin = process.platform === "win32";
    const file = isWin ? "powershell.exe" : "sh";
    const args = isWin ? ["-NoProfile", "-Command", command] : ["-c", command];
    const child = spawn(file, args, {
      cwd,
      env: SHELL_ENV,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const rec = {
      id: taskId,
      command: command.slice(0, 160),
      cwd,
      startedAt: Date.now(),
      finishedAt: null,
      status: "running",
      exitCode: null,
      out: "",
      child,
      donePromise: null,
    };
    const timer = setTimeout(() => {
      if (rec.status === "running") {
        rec.status = "timeout";
        rec.exitCode = 124;
        rec.out += `\n[background timeout after ${Math.round(timeoutMs / 1000)}s]`;
        killChildTree(child);
      }
    }, timeoutMs);
    const push = (chunk) => {
      const s = chunk.toString("utf8");
      rec.out += s;
      if (rec.out.length > 24_000) rec.out = rec.out.slice(-24_000);
      if (logPath) void appendFile(logPath, s, "utf8").catch(() => {});
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);
    rec.donePromise = new Promise((resolve) => {
      child.on("close", (code) => {
        clearTimeout(timer);
        rec.finishedAt = Date.now();
        if (rec.status === "running") {
          rec.exitCode = code ?? 1;
          rec.status = code === 0 ? "done" : "error";
        }
        resolve();
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        rec.finishedAt = Date.now();
        rec.status = "error";
        rec.exitCode = 1;
        rec.out += `\n${err.message}`;
        resolve();
      });
    });
    bgTasks.set(taskId, rec);
    if (bgTasks.size > 20) {
      for (const [k, v] of bgTasks) {
        if (v.status !== "running") {
          bgTasks.delete(k);
          if (bgTasks.size <= 20) break;
        }
      }
    }
    return `已啟動背景任務 ${taskId}（最長 ${Math.round(timeoutMs / 60000)} 分鐘）｜指令：${rec.command}${logPath ? `｜日誌：${path.relative(cwd, logPath).replace(/\\/g, "/")}` : ""}\n後續可用 {"tool":"check_task","args":{"taskId":"${taskId}","waitSec":20}} 查詢進度與輸出。`;
  }
  if (tool === "check_task") {
    const taskId = String(a.taskId || "list").trim();
    if (!taskId || taskId === "list") {
      if (!bgTasks.size) return "(目前無背景任務)";
      return [...bgTasks.values()]
        .map((r) => {
          const sec = Math.round(((r.finishedAt || Date.now()) - r.startedAt) / 1000);
          return `- ${r.id}｜${r.status}｜exit=${r.exitCode ?? "-"}｜${sec}s｜${r.command}`;
        })
        .join("\n");
    }
    const rec = bgTasks.get(taskId);
    if (!rec) throw new Error(`找不到背景任務：${taskId}`);
    if (a.kill && rec.status === "running") {
      rec.status = "killed";
      rec.exitCode = 137;
      killChildTree(rec.child);
      await sleep(300);
    } else if (rec.status === "running" && Number(a.waitSec) > 0) {
      const waitMs = Math.min(Number(a.waitSec) * 1000, 30_000);
      await Promise.race([rec.donePromise, sleep(waitMs)]);
    }
    const sec = Math.round(((rec.finishedAt || Date.now()) - rec.startedAt) / 1000);
    const tailChars = Math.min(Math.max(Number(a.tailChars) || 4000, 500), 12_000);
    const tailOut = rec.out ? rec.out.slice(-tailChars) : "(尚無輸出)";
    return `任務 ${rec.id}｜狀態=${rec.status}｜exit=${rec.exitCode ?? "-"}｜耗時=${sec}s\n${tailOut}`;
  }
  throw new Error(`未知工具：${tool}`);
}

function extractBalancedJsonSlices(text) {
  const slices = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") {
      i += 1;
      continue;
    }
    const open = ch;
    const close = ch === "{" ? "}" : "]";
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (c === "\\") {
          esc = true;
        } else if (c === '"') {
          inStr = false;
        }
        continue;
      }
      if (c === '"') {
        inStr = true;
      } else if (c === open) {
        depth += 1;
      } else if (c === close) {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end > i) {
      slices.push(text.slice(i, end + 1));
      i = end + 1;
    } else {
      i += 1;
    }
  }
  return slices;
}

function parseJsonTolerant(str) {
  try {
    return JSON.parse(str);
  } catch {
    // 修正 Windows 路徑（如 C:\Users\Admin\...）在雙層 JSON 裡未雙寫反斜線導致的 SyntaxError
    const fixed = String(str).replace(/\\(?!["\\/bfnrt]|u[0-9a-fA-F]{4})/g, "\\\\");
    return JSON.parse(fixed);
  }
}

function extractDirectToolCalls(raw) {
  let text = String(raw || "").trim();
  // 若被包成 {"text": "...", "pathBinding": ...} 先解開 text
  try {
    const outer = parseJsonTolerant(text);
    if (outer && typeof outer === "object" && !Array.isArray(outer) && typeof outer.text === "string") {
      text = outer.text.trim();
    }
  } catch {
    /* not wrapped json */
  }

  const out = [];
  const pushParsed = (parsed) => {
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of list) {
      if (item && typeof item === "object" && typeof item.tool === "string" && item.tool.trim()) {
        out.push({
          tool: item.tool.trim(),
          args: item.args && typeof item.args === "object" ? item.args : {},
        });
      }
    }
  };

  try {
    pushParsed(parseJsonTolerant(text));
    if (out.length) return out;
  } catch {
    /* try fenced / balanced scan */
  }

  const fenceRe = /```(?:tool|json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(text)) !== null) {
    try {
      pushParsed(parseJsonTolerant(m[1].trim()));
    } catch {
      /* ignore */
    }
  }
  if (out.length) return out;

  for (const slice of extractBalancedJsonSlices(text)) {
    try {
      pushParsed(parseJsonTolerant(slice));
    } catch {
      /* ignore */
    }
  }
  return out;
}

async function runDirectToolInstruction(text, cwd) {
  const startedAt = Date.now();
  const calls = extractDirectToolCalls(text);
  if (!calls.length) {
    return {
      code: 1,
      out: `【主導直改（純手腳）】無法解析工具 JSON。請主導 AI 在 instructions 輸出標準 JSON，例如 {"tool":"read_file","args":{"path":"package.json"}}。\n原始內容：${String(text || "").slice(0, 300)}`,
    };
  }
  const isReadOnly = (c) =>
    c.tool === "list_dir" ||
    c.tool === "glob_files" ||
    c.tool === "search_files" ||
    c.tool === "read_file" ||
    c.tool === "file_info" ||
    (c.tool === "check_task" && !c.args?.kill && !Number(c.args?.waitSec));
  const readOnly = calls.filter(isReadOnly);
  const sequential = calls.filter((c) => !isReadOnly(c));
  const results = [];
  let hasError = false;

  const execOne = async (c) => {
    const preview = c.args?.path || c.args?.query || c.args?.command || c.args?.taskId || "";
    log(`[direct] ${c.tool}${preview ? ` ${String(preview).slice(0, 80)}` : ""}`);
    try {
      const out = await execBuiltinTool(c.tool, c.args, cwd);
      const exitMatch = c.tool === "run_command" ? /^exit=(\d+)/.exec(String(out)) : null;
      const cmdFailed = Boolean(exitMatch && Number(exitMatch[1]) !== 0);
      if (cmdFailed) hasError = true;
      return { tool: c.tool, ok: !cmdFailed, exitCode: exitMatch ? Number(exitMatch[1]) : 0, out };
    } catch (e) {
      hasError = true;
      return { tool: c.tool, ok: false, exitCode: 1, out: `ERROR: ${e instanceof Error ? e.message : String(e)}` };
    }
  };

  if (readOnly.length > 0) {
    const par = await Promise.all(readOnly.map(execOne));
    results.push(...par);
  }
  let seqFailed = false;
  for (const c of sequential) {
    if (seqFailed && c.tool === "run_command" && !c.args?.continueOnError) {
      results.push({
        tool: c.tool,
        ok: false,
        exitCode: 1,
        out: "SKIPPED（前一步工具失敗，已止損跳過後續 run_command；若需強制執行可傳 continueOnError:true）",
      });
      continue;
    }
    const r = await execOne(c);
    results.push(r);
    if (!r.ok) seqFailed = true;
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2);
  const body = results
    .map((r, i) => `### 工具 ${i + 1}: ${r.tool} (${r.ok ? "OK" : r.tool === "run_command" ? `EXIT=${r.exitCode}` : "ERROR"})\n${r.out}`)
    .join("\n\n");
  return {
    code: hasError ? 1 : 0,
    out: `${body}\n\n（主導直改純手腳執行完畢：共 ${results.length} 個工具｜耗時 ${elapsed}s｜0 第二 AI 呼叫）`,
  };
}

function extractJsonAction(raw) {
  const text = String(raw || "").trim();
  const tryParse = (s) => {
    try {
      const obj = JSON.parse(s);
      return obj && typeof obj === "object" && typeof obj.tool === "string" ? obj : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(text);
  if (direct) return direct;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced) {
    const parsed = tryParse(fenced[1].trim());
    if (parsed) return parsed;
  }
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const parsed = tryParse(text.slice(firstBrace, lastBrace + 1));
    if (parsed) return parsed;
  }
  return null;
}

async function callPlatformCompletion(messages, preferredModel = "") {
  const ordered = [
    preferredModel,
    resolvedBuiltinModel,
    ...BUILTIN_MODEL_PREF,
  ].filter(Boolean);
  const candidates = [...new Set(ordered)];
  let lastErr = "無可用模型";
  for (const model of candidates) {
    const res = await fetch(`${BASE}/api/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model, messages, stream: false }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content === "string" && content.trim()) {
        if (!preferredModel) resolvedBuiltinModel = model;
        return { content, model };
      }
      lastErr = `模型 ${model} 回傳空白`;
      continue;
    }
    const msg = data?.error?.message || `HTTP ${res.status}`;
    if (res.status === 401 || res.status === 402) {
      throw new Error(msg);
    }
    lastErr = `${model}: ${msg}`;
  }
  throw new Error(lastErr);
}

async function runBuiltinAgent(instruction, cwd, preferredModel = "") {
  const startedAt = Date.now();
  let usedModel = preferredModel || resolvedBuiltinModel || BUILTIN_MODEL_PREF[0] || "";
  const sysPrompt = [
    `你是 AlloyFlux 本機全自動執行代理，正在使用者的電腦上執行專案任務。`,
    `目前工作目錄：${cwd}（OS: ${process.platform}）`,
    `你每一回合「只能」輸出單一 JSON 物件，不要加任何多餘說明文字。`,
    `可用工具：`,
    `1. {"tool":"list_dir","args":{"path":"."}}`,
    `2. {"tool":"read_file","args":{"path":"相對路徑","startLine":1,"endLine":200}}`,
    `3. {"tool":"write_file","args":{"path":"相對路徑","content":"完整檔案內容"}}`,
    `4. {"tool":"edit_file","args":{"path":"相對路徑","target":"原文字","replacement":"新文字"}}`,
    `5. {"tool":"run_command","args":{"command":"要在工作目錄執行的指令"}}`,
    `6. {"tool":"done","summary":"清楚回報做了什麼、檔案絕對路徑、驗證輸出與結果","exitCode":0}`,
    `安全規則：不可存取工作目錄外的路徑；不擅自 git push 或部署除非指令明確要求；完成任務並驗證後務必呼叫 tool="done"。`,
  ].join("\n");

  const messages = [
    { role: "system", content: sysPrompt },
    { role: "user", content: `請在工作目錄 ${cwd} 執行以下交付命令並驗證結果：\n\n${instruction}` },
  ];

  const trace = [];
  for (let step = 1; step <= 12; step++) {
    if (Date.now() - startedAt > 180_000) {
      return { code: 124, out: `執行超過 180 秒上限。\n${trace.join("\n")}` };
    }
    let reply;
    try {
      const resp = await callPlatformCompletion(messages, preferredModel);
      reply = resp.content;
      usedModel = resp.model;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { code: 1, out: `呼叫 AlloyFlux 平台模型失敗：${msg}` };
    }
    const action = extractJsonAction(reply);
    if (!action) {
      return { code: 0, out: reply.slice(0, 3200) };
    }
    if (action.tool === "done") {
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      const code = Number.isFinite(Number(action.exitCode)) ? Number(action.exitCode) : 0;
      const summary = String(action.summary || "已完成執行").trim();
      log(`[alloyflux] done exit=${code} (${elapsed}s, model=${usedModel})`);
      return { code, out: `${summary}\n（使用模型：${usedModel}｜耗時：${elapsed}s）` };
    }

    const argPreview = action.args?.path || action.args?.command || "";
    log(`[alloyflux] step ${step}: ${action.tool}${argPreview ? ` ${String(argPreview).slice(0, 80)}` : ""}`);
    let toolResult;
    try {
      toolResult = await execBuiltinTool(action.tool, action.args, cwd);
    } catch (e) {
      toolResult = `ERROR: ${e instanceof Error ? e.message : String(e)}`;
    }
    trace.push(`[step ${step} ${action.tool}] ${toolResult.slice(0, 300)}`);
    messages.push({ role: "assistant", content: reply });
    messages.push({
      role: "user",
      content: `工具 ${action.tool} 執行結果：\n${toolResult.slice(0, 6000)}\n\n請繼續下一步，若已完成並驗證請輸出 {"tool":"done","summary":"...","exitCode":0}。`,
    });
  }
  return { code: 1, out: `已達最大步驟數（12 步）尚未收尾。\n${trace.slice(-5).join("\n")}` };
}

async function claimFetch(dispatchId) {
  try {
    const res = await fetch(`${BASE}/api/strategy/dispatch/${encodeURIComponent(dispatchId)}/started`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ phase: "started" }),
    });
    if (!res.ok) return { authorized: false, spawn: false, code: `HTTP_${res.status}` };
    return await res.json();
  } catch {
    return { authorized: false, spawn: false, code: "CLAIM_FETCH_ERROR" };
  }
}

async function handleInstruction(item, executors) {
  const executor = item.executor || "cursor";
  const pathDecision = await claimAndResolveCwd({
    item,
    claimFetch,
    defaultRoot: ROOTS[0] || null,
    existsSync,
    isAllowedDir,
    resolvePath: (p) => path.resolve(p),
  });
  if (!pathDecision.ok || !pathDecision.spawn) {
    const note = pathDecision.note || pathDecision.code || "TARGET_INVALID";
    log(`[${executor}] claim/path ${pathDecision.code} spawn=0`);
    await markDoneAndReport(item, executor, "", { code: 1, out: `【path_bind】${note}` }, note);
    return;
  }
  const cwd = pathDecision.cwd;
  const text = instructionText(item.instruction);
  const mailbox = path.join(cwd, "alloyflux-dispatch-mailbox.jsonl");

  await appendFile(
    mailbox,
    `${JSON.stringify({
      receivedAt: Date.now(),
      id: item.id,
      sessionId: item.sessionId,
      sessionName: item.sessionName,
      executor,
      targetDir: cwd,
      instruction: item.instruction,
    })}\n`,
    "utf8",
  );
  log(`[${executor}] written → ${mailbox}`);

  const logCliResult = (name, res) => {
    log(`[${name}] done exit=${res.code}`);
    if (res.code !== 0 && res.out) {
      const tail = res.out.split(/\r?\n/).filter(Boolean).slice(-2).join(" | ").slice(0, 240);
      if (tail) log(`[${name}] output: ${tail}`);
    }
  };

  const execInfo = executors.find((e) => e.id === executor);
  const model = typeof item.model === "string" ? item.model.trim() : "";
  const modelTag = model ? ` (model=${model})` : "";
  if (executor === "direct") {
    log(`[direct] pure-hands tool exec in ${cwd}...`);
    const res = await runDirectToolInstruction(text, cwd);
    logCliResult("direct", res);
    await markDoneAndReport(item, "direct", cwd, res);
    return;
  }
  if (executor === "alloyflux") {
    log(`[alloyflux] executing in ${cwd}${modelTag}...`);
    const res = await runBuiltinAgent(text, cwd, model);
    logCliResult("alloyflux", res);
    await markDoneAndReport(item, "alloyflux", cwd, res);
    return;
  }
  if (executor === "codex" && execInfo?.mode === "cli") {
    log(`[codex] executing in ${cwd}${modelTag}...`);
    const args = model ? ["exec", "--full-auto", "-m", model, "-"] : ["exec", "--full-auto", "-"];
    const res = await runCliCapture("codex", args, cwd, text);
    logCliResult("codex", res);
    await markDoneAndReport(item, "codex", cwd, res);
    return;
  }
  if (executor === "claude" && execInfo?.mode === "cli") {
    log(`[claude] executing in ${cwd}${modelTag}...`);
    const args = model
      ? ["--permission-mode", "acceptEdits", "--model", model, "-p"]
      : ["--permission-mode", "acceptEdits", "-p"];
    const res = await runCliCapture("claude", args, cwd, text);
    logCliResult("claude", res);
    await markDoneAndReport(item, "claude", cwd, res);
    return;
  }
  if (executor === "cursor" && execInfo?.mode === "cli") {
    log(`[cursor-agent] executing in ${cwd}${modelTag}...`);
    const res = await runCursorWithResume(item, cwd, model, text);
    logCliResult("cursor-agent", res);
    await markDoneAndReport(item, "cursor", cwd, res);
    return;
  }
  if (executor === "antigravity" && execInfo?.mode === "cli") {
    log(`[agy] executing in ${cwd}${modelTag}...`);
    const args = model
      ? ["--dangerously-skip-permissions", "--model", model, "-p", text]
      : ["--dangerously-skip-permissions", "-p", text];
    const res = await runCliCapture("agy", args, cwd);
    logCliResult("agy", res);
    await markDoneAndReport(item, "antigravity", cwd, res);
    return;
  }
  if (executor === "cursor" && OPEN_IDE && hasCli("cursor")) {
    spawn("cursor", [cwd], { shell: process.platform === "win32", detached: true, stdio: "ignore" }).unref();
  }
}

async function main() {
  if (!KEY.startsWith("sk_")) {
    console.error(`請先設定 ALLOYFLUX_API_KEY="sk_live_你的金鑰"`);
    process.exit(1);
  }
  currentExecutors = detectExecutors(true);
  log(`roots: ${ROOTS.join(", ")}`);
  log(
    `executors: ${currentExecutors.map((e) => `${e.id}=${e.mode === "cli" ? "CLI" : e.available ? "IDE/mailbox" : "mailbox"}`).join(" | ")}`,
  );

  const pulse = async (initial = false) => {
    let extra = {};
    if (awaitingLoginFor) {
      if (Date.now() - awaitingLoginFor.startedAt > 10 * 60_000) {
        awaitingLoginFor = null;
      } else {
        currentExecutors = detectExecutors(false, true);
        const target = currentExecutors.find((e) => e.id === awaitingLoginFor.executor);
        if (target?.authenticated) {
          const cfg = EXECUTOR_SETUP[awaitingLoginFor.executor];
          log(`[setup] ${cfg?.label || awaitingLoginFor.executor} login confirmed!`);
          extra = {
            setupStatus: {
              id: awaitingLoginFor.id,
              executor: awaitingLoginFor.executor,
              action: "login",
              state: "ready",
              message: `✅ ${cfg?.label || target.label} 已完成登入授權！`,
            },
          };
          awaitingLoginFor = null;
        }
      }
    }
    const { folders, pendingSetup } = await sendHeartbeat(currentExecutors, extra);
    if (initial) log(`connected to ${BASE} (${folders.length} folders reported)`);
    if (pendingSetup && !runningSetupId) {
      void runSetupJob(pendingSetup);
    }
  };

  try {
    await pulse(true);
  } catch (e) {
    log(`initial heartbeat failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  setInterval(() => {
    void pulse(false).catch((e) => {
      log(`heartbeat failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  }, HEARTBEAT_INTERVAL_MS);

  let shuttingDown = false;
  const gracefulOffline = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${sig}, notifying offline...`);
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1_200);
      await fetch(`${BASE}/api/strategy/runner/heartbeat`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ offline: true }),
        signal: ctrl.signal,
      }).catch(() => {});
      clearTimeout(t);
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void gracefulOffline("SIGINT"));
  process.on("SIGTERM", () => void gracefulOffline("SIGTERM"));

  let backoff = 1_000;
  let lastWorkAt = Date.now();
  const seenIds = new Set();

  for (;;) {
    try {
      const items = await waitOnce();
      backoff = 1_000;
      if (!items.length) {
        if (WAIT_MS === 0) {
          const idle = Date.now() - lastWorkAt > IDLE_AFTER_MS;
          await sleep(idle ? IDLE_POLL_INTERVAL_MS : POLL_INTERVAL_MS);
        }
        continue;
      }
      const fresh = items.filter((it) => it.id && !seenIds.has(it.id));
      if (!fresh.length) {
        const idle = Date.now() - lastWorkAt > IDLE_AFTER_MS;
        await sleep(idle ? IDLE_POLL_INTERVAL_MS : 4_000);
        continue;
      }
      lastWorkAt = Date.now();
      for (const it of fresh) {
        seenIds.add(it.id);
        if (seenIds.size > 500) {
          const oldest = seenIds.values().next().value;
          if (oldest) seenIds.delete(oldest);
        }
        await handleInstruction(it, currentExecutors);
        lastWorkAt = Date.now();
      }
    } catch (e) {
      log(`wait failed: ${e instanceof Error ? e.message : String(e)}; retry in ${backoff}ms`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

/** 直接執行時才進主迴圈；隔離測試以 import 載入單檔時不啟動網路／spawn */
const __runnerEntry = process.argv[1] ? path.resolve(process.argv[1]) : "";
const __runnerSelf = path.resolve(fileURLToPath(import.meta.url));
const __isDirectRun =
  Boolean(__runnerEntry) &&
  (__runnerEntry === __runnerSelf ||
    (process.platform === "win32" && __runnerEntry.toLowerCase() === __runnerSelf.toLowerCase()));
if (__isDirectRun && process.env.ALLOYFLUX_RUNNER_TEST !== "1") {
  await main();
}
