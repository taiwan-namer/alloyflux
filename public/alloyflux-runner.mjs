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

function hasCli(cmd) {
  try {
    const checker = process.platform === "win32" ? "where" : "which";
    execFileSync(checker, [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function detectExecutors() {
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

async function sendHeartbeat(executors) {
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
    }),
  });
  if (!res.ok) {
    throw new Error(`heartbeat HTTP ${res.status}`);
  }
  return folders;
}

async function waitOnce() {
  const url = `${BASE}/api/strategy/dispatch?status=dispatched&waitMs=${WAIT_MS}&limit=50`;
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

function runCliCapture(cmd, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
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

  const execInfo = executors.find((e) => e.id === executor);
  if (executor === "codex" && execInfo?.mode === "cli") {
    log(`[codex] executing in ${cwd}...`);
    const res = await runCliCapture("codex", ["exec", text], cwd);
    log(`[codex] done exit=${res.code}`);
    await markDoneAndReport(item, "codex", cwd, res);
    return;
  }
  if (executor === "claude" && execInfo?.mode === "cli") {
    log(`[claude] executing in ${cwd}...`);
    const res = await runCliCapture("claude", ["-p", text], cwd);
    log(`[claude] done exit=${res.code}`);
    await markDoneAndReport(item, "claude", cwd, res);
    return;
  }
  if (executor === "cursor" && execInfo?.mode === "cli") {
    log(`[cursor-agent] executing in ${cwd}...`);
    const res = await runCliCapture("cursor-agent", ["-p", text], cwd);
    log(`[cursor-agent] done exit=${res.code}`);
    await markDoneAndReport(item, "cursor", cwd, res);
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
  const executors = detectExecutors();
  log(`roots: ${ROOTS.join(", ")}`);
  log(
    `executors: ${executors.map((e) => `${e.id}=${e.mode === "cli" ? "CLI" : e.available ? "IDE/mailbox" : "mailbox"}`).join(" | ")}`,
  );

  try {
    const folders = await sendHeartbeat(executors);
    log(`connected to ${BASE} (${folders.length} folders reported)`);
  } catch (e) {
    log(`initial heartbeat failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  setInterval(() => {
    void sendHeartbeat(executors).catch((e) => {
      log(`heartbeat failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  }, 15_000);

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
        await handleInstruction(it, executors);
      }
    } catch (e) {
      log(`wait failed: ${e instanceof Error ? e.message : String(e)}; retry in ${backoff}ms`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

await main();
