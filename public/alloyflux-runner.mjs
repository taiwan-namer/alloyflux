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
import { appendFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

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
const WAIT_MS = Math.min(Math.max(Number(process.env.DISPATCH_WAIT_MS || 25_000) || 25_000, 1_000), 55_000);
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

function detectExecutors(readRegistry = false) {
  ensureCommonBinPaths(readRegistry);
  const hasCursorAgent = hasCli("cursor-agent");
  const hasCursorIde = hasCli("cursor");
  const hasAgy = hasCli("agy");
  const hasCodex = hasCli("codex");
  const hasClaude = hasCli("claude");
  return [
    {
      id: "cursor",
      label: "Cursor",
      mode: hasCursorAgent ? "cli" : "mailbox",
      available: hasCursorAgent || hasCursorIde,
    },
    {
      id: "antigravity",
      label: "Antigravity",
      mode: hasAgy ? "cli" : "mailbox",
      available: hasAgy,
    },
    {
      id: "codex",
      label: "Codex",
      mode: hasCodex ? "cli" : "mailbox",
      available: hasCodex,
    },
    {
      id: "claude",
      label: "Claude",
      mode: hasClaude ? "cli" : "mailbox",
      available: hasClaude,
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
  const timer = setTimeout(() => ac.abort(), WAIT_MS + 15_000);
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
      if (out.length > 12_000) out = out.slice(-12_000);
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);
    child.on("close", (code) => resolve({ code: code ?? 1, out: out.trim() }));
    child.on("error", (err) => resolve({ code: 1, out: err.message }));
  });
}

async function markDoneAndReport(item, executor, cwd, result) {
  try {
    await fetch(`${BASE}/api/strategy/dispatch/${encodeURIComponent(item.id)}/done`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ note: `${executor} exit=${result.code}` }),
    });
  } catch {
    /* ignore */
  }
  if (!item.sessionId) return;
  const summary = [
    `【${executor} 本機自動執行回報｜${path.basename(cwd)}｜exit=${result.code}】`,
    result.out ? result.out.slice(-3200) : "（無終端輸出）",
  ].join("\n");
  try {
    await fetch(`${BASE}/api/strategy/sessions/${encodeURIComponent(item.sessionId)}/message`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ content: summary, turnType: "report" }),
    });
  } catch {
    /* ignore */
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
    loginCmd: "codex",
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
      if (out.length > 8_000) out = out.slice(-8_000);
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);
    child.on("close", (code) => resolve({ code: code ?? 1, out: out.trim() }));
    child.on("error", (err) => resolve({ code: 1, out: err.message }));
  });
}

let currentExecutors = detectExecutors(false);
let runningSetupId = "";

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
      log(`[setup] opening login terminal for ${cfg.label}...`);
      const opened = openLoginTerminal(job.executor, cwd);
      await report(
        "installed_needs_login",
        opened
          ? `已在本機開啟 ${cfg.label} 登入視窗，請在視窗中完成一次帳號授權。`
          : `請在本機終端機執行 \`${cfg.loginCmd}\` 完成一次帳號授權。`,
        true,
      );
      return;
    }

    currentExecutors = detectExecutors(true);
    const already = currentExecutors.find((e) => e.id === job.executor);
    if (already?.mode === "cli") {
      log(`[setup] ${cfg.label} already installed (cli); skipping reinstall`);
      const opened = openLoginTerminal(job.executor, cwd);
      await report(
        "installed_needs_login",
        opened
          ? `✅ ${cfg.label} 已安裝並啟用全自動！已為你開啟本機登入視窗（若已登入過可直接關閉視窗）。`
          : `✅ ${cfg.label} 已安裝並啟用全自動！`,
        true,
      );
      return;
    }

    log(`[setup] installing ${cfg.label}...`);
    await report("installing", `正在本機背景安裝 ${cfg.label}，約需 15～60 秒…`, true);
    const spec = cfg.install();
    const res = await runCommandCapture(spec.cmd, spec.args, cwd);
    currentExecutors = detectExecutors(true);
    const updated = currentExecutors.find((e) => e.id === job.executor);
    log(
      `[setup] ${cfg.label} install exit=${res.code} detected=${updated?.mode || "mailbox"}`,
    );

    if (updated?.mode === "cli") {
      const opened = openLoginTerminal(job.executor, cwd);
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

async function handleInstruction(item, executors) {
  const cwd = item.targetDir && isAllowedDir(item.targetDir) && existsSync(item.targetDir) ? path.resolve(item.targetDir) : ROOTS[0];
  const executor = item.executor || "cursor";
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
  if (executor === "codex" && execInfo?.mode === "cli") {
    log(`[codex] executing in ${cwd}...`);
    const res = await runCliCapture("codex", ["exec", "-"], cwd, text);
    logCliResult("codex", res);
    await markDoneAndReport(item, "codex", cwd, res);
    return;
  }
  if (executor === "claude" && execInfo?.mode === "cli") {
    log(`[claude] executing in ${cwd}...`);
    const res = await runCliCapture("claude", ["-p"], cwd, text);
    logCliResult("claude", res);
    await markDoneAndReport(item, "claude", cwd, res);
    return;
  }
  if (executor === "cursor" && execInfo?.mode === "cli") {
    log(`[cursor-agent] executing in ${cwd}...`);
    const res = await runCliCapture("cursor-agent", ["-p", text], cwd);
    logCliResult("cursor-agent", res);
    await markDoneAndReport(item, "cursor", cwd, res);
    return;
  }
  if (executor === "antigravity" && execInfo?.mode === "cli") {
    log(`[agy] executing in ${cwd}...`);
    const res = await runCliCapture("agy", ["-p", text], cwd);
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
    const { folders, pendingSetup } = await sendHeartbeat(currentExecutors);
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
  }, 5_000);

  let backoff = 1_000;
  const seenIds = new Set();

  for (;;) {
    try {
      const items = await waitOnce();
      backoff = 1_000;
      if (!items.length) continue;
      const fresh = items.filter((it) => it.id && !seenIds.has(it.id));
      if (!fresh.length) {
        await sleep(4_000);
        continue;
      }
      for (const it of fresh) {
        seenIds.add(it.id);
        if (seenIds.size > 500) {
          const oldest = seenIds.values().next().value;
          if (oldest) seenIds.delete(oldest);
        }
        await handleInstruction(it, currentExecutors);
      }
    } catch (e) {
      log(`wait failed: ${e instanceof Error ? e.message : String(e)}; retry in ${backoff}ms`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

await main();
