/**
 * SSRF 防護：每次 Redirect 都驗證目的地；通過檢查的公開 IP 綁定到實際連線 lookup／connector。
 * Host／TLS servername 仍用原 hostname；連線不得回退未受約束的 global fetch。
 * 離線測試可注入 lookup／pinnedConnect；省略時用 dns.promises.lookup＋node:https.request。
 */
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { IncomingMessage } from "node:http";
import type { FetchStatus } from "./types";

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 10_000;

/** 明確封鎖的主機／後綴 */
const BLOCKED_HOST_RE =
  /^(localhost|metadata\.google\.internal|metadata\.goog|.*\.internal|.*\.local|.*\.localhost)$/i;

const METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200", // 阿里雲等
]);

export type SafeUrlCheck =
  | { ok: true; url: URL; resolvedIps: string[] }
  | { ok: false; reason: string; fetchStatus: FetchStatus };

export type SsrfLookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

/** 產品／測試共用的釘選連線參數（IP 已驗證；Host／SNI 用原名） */
export type SsrfPinnedConnectArgs = {
  url: URL;
  pinnedIp: string;
  hostname: string;
  servername: string;
  port: number;
  method: string;
  headers: Record<string, string>;
  signal?: AbortSignal;
};

export type SsrfPinnedConnectResult = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
};

export type SsrfPinnedConnect = (
  args: SsrfPinnedConnectArgs,
) => Promise<SsrfPinnedConnectResult>;

/** 產品預設省略；離線測試注入 stub（不得以未消費 pinnedIps 的 fetch 冒充）。 */
export type SsrfDeps = {
  lookup?: SsrfLookup;
  /** 實際出站 connector；預設 https.request＋lookup 僅回傳 pinnedIp */
  pinnedConnect?: SsrfPinnedConnect;
};

export function isBlockedIp(ip: string): boolean {
  const v = net.isIP(ip);
  if (!v) return true;

  if (v === 4) {
    const parts = ip.split(".").map((x) => Number(x));
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  // IPv6
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA
  if (lower.startsWith("fe80")) return true; // link-local
  if (lower.startsWith("ff")) return true; // multicast
  // IPv4-mapped
  const mapped = lower.match(/^:ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedIp(mapped[1]);
  const mappedHex = lower.match(/^:ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    const a = (hi >> 8) & 255;
    const b = hi & 255;
    const c = (lo >> 8) & 255;
    const d = lo & 255;
    return isBlockedIp(`${a}.${b}.${c}.${d}`);
  }
  return false;
}

export async function validatePublicHttpsUrl(raw: string, deps: SsrfDeps = {}): Promise<SafeUrlCheck> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid_url", fetchStatus: "failed" };
  }

  if (url.protocol !== "https:") {
    return { ok: false, reason: "non_https", fetchStatus: "blocked_ssrf" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "userinfo_forbidden", fetchStatus: "blocked_ssrf" };
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || BLOCKED_HOST_RE.test(host) || METADATA_HOSTS.has(host.toLowerCase())) {
    return { ok: false, reason: "blocked_hostname", fetchStatus: "blocked_ssrf" };
  }

  // 字面 IP
  if (net.isIP(host)) {
    if (isBlockedIp(host) || METADATA_HOSTS.has(host)) {
      return { ok: false, reason: "blocked_literal_ip", fetchStatus: "blocked_ssrf" };
    }
    return { ok: true, url, resolvedIps: [host] };
  }

  const lookup = deps.lookup ?? ((h, o) => dns.lookup(h, o));
  try {
    const records = await lookup(host, { all: true, verbatim: true });
    if (!records.length) {
      return { ok: false, reason: "dns_empty", fetchStatus: "unresolved" };
    }
    const ips = records.map((r) => r.address);
    if (ips.some((ip) => isBlockedIp(ip) || METADATA_HOSTS.has(ip))) {
      return { ok: false, reason: "dns_resolves_private", fetchStatus: "blocked_ssrf" };
    }
    return { ok: true, url, resolvedIps: ips };
  } catch {
    return { ok: false, reason: "dns_lookup_failed", fetchStatus: "unresolved" };
  }
}

/**
 * 產品預設 connector：TCP 目的僅用已驗證 pinnedIp（lookup 不再問系統 DNS），
 * Host 與 TLS servername 保留原 hostname。
 */
export function createDefaultPinnedConnect(): SsrfPinnedConnect {
  return (args) =>
    new Promise<SsrfPinnedConnectResult>((resolve, reject) => {
      if (!args.pinnedIp || isBlockedIp(args.pinnedIp) || METADATA_HOSTS.has(args.pinnedIp)) {
        reject(new Error("pinned_ip_blocked"));
        return;
      }
      const family = net.isIP(args.pinnedIp) === 6 ? 6 : 4;
      const pathWithQuery = `${args.url.pathname}${args.url.search}`;
      const headers: Record<string, string> = {
        ...args.headers,
        Host: args.hostname,
      };

      const req = https.request(
        {
          protocol: "https:",
          hostname: args.hostname,
          port: args.port,
          path: pathWithQuery,
          method: args.method,
          servername: args.servername,
          headers,
          signal: args.signal,
          lookup: (_hostname, _options, callback) => {
            // 僅回傳驗證通過的公開 IP；不呼叫系統解析（防 rebinding）
            callback(null, args.pinnedIp, family);
          },
        },
        (res: IncomingMessage) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end();
    });
}

const defaultPinnedConnect = createDefaultPinnedConnect();

function pickPinnedIp(resolvedIps: string[]): string | null {
  for (const ip of resolvedIps) {
    if (!isBlockedIp(ip) && !METADATA_HOSTS.has(ip) && net.isIP(ip)) return ip;
  }
  return null;
}

function headerGet(headers: http.IncomingHttpHeaders, name: string): string | null {
  const raw = headers[name.toLowerCase()];
  if (raw == null) return null;
  return Array.isArray(raw) ? raw[0] ?? null : raw;
}

export type SafeFetchResult = {
  ok: boolean;
  originalUrl: string;
  resolvedUrl?: string;
  status?: number;
  contentType?: string;
  body?: string;
  fetchStatus: FetchStatus;
  redirectHops: number;
  reason?: string;
  /** 本 hop 實際綁定連線的公開 IP */
  pinnedIps?: string[];
};

export type SafeFetchOnceResult =
  | {
      ok: true;
      url: URL;
      pinnedIp: string;
      pinnedIps: string[];
      status: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }
  | {
      ok: false;
      reason: string;
      fetchStatus: FetchStatus;
      pinnedIps?: string[];
      url?: URL;
    };

/**
 * 單次釘選 GET／HEAD：驗證 → 選公開 IP → connector 綁定該 IP（保留 Host／SNI）。
 * 不做 redirect:'follow'；呼叫端自行處理 Location。
 */
export async function safeFetchOnce(
  rawUrl: string,
  opts?: {
    signal?: AbortSignal;
    deps?: SsrfDeps;
    method?: string;
    headers?: Record<string, string>;
    maxBytes?: number;
  },
): Promise<SafeFetchOnceResult> {
  const deps = opts?.deps ?? {};
  const check = await validatePublicHttpsUrl(rawUrl, deps);
  if (!check.ok) {
    return { ok: false, reason: check.reason, fetchStatus: check.fetchStatus };
  }

  const pinnedIp = pickPinnedIp(check.resolvedIps);
  if (!pinnedIp) {
    return {
      ok: false,
      reason: "no_public_pinned_ip",
      fetchStatus: "blocked_ssrf",
      pinnedIps: check.resolvedIps,
      url: check.url,
    };
  }

  const hostname = check.url.hostname.replace(/^\[|\]$/g, "");
  const port = check.url.port ? Number(check.url.port) : 443;
  const connect = deps.pinnedConnect ?? defaultPinnedConnect;
  const maxBytes = opts?.maxBytes ?? 500_000;

  try {
    const res = await connect({
      url: check.url,
      pinnedIp,
      hostname,
      servername: hostname,
      port,
      method: opts?.method ?? "GET",
      headers: opts?.headers ?? {},
      signal: opts?.signal,
    });
    return {
      ok: true,
      url: check.url,
      pinnedIp,
      pinnedIps: [pinnedIp],
      status: res.status,
      headers: res.headers,
      body: res.body.slice(0, maxBytes),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      reason: msg.slice(0, 120),
      fetchStatus: /abort/i.test(msg) ? "failed" : "unresolved",
      pinnedIps: [pinnedIp],
      url: check.url,
    };
  }
}

/**
 * 手動跟隨 Redirect；每一 hop 重新驗證並把通過檢查的 IP 綁到 connector。
 * 禁止回退未受約束的 fetch。
 */
export async function safeFetchText(
  originalUrl: string,
  opts?: { signal?: AbortSignal; maxBytes?: number; deps?: SsrfDeps },
): Promise<SafeFetchResult> {
  const maxBytes = opts?.maxBytes ?? 500_000;
  const deps = opts?.deps ?? {};
  let current = originalUrl;
  let hops = 0;

  for (;;) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    const onAbort = () => ctrl.abort();
    opts?.signal?.addEventListener("abort", onAbort);
    if (opts?.signal?.aborted) ctrl.abort();

    try {
      const once = await safeFetchOnce(current, {
        signal: ctrl.signal,
        deps,
        method: "GET",
        maxBytes,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9,zh-TW;q=0.8,zh;q=0.7",
        },
      });

      if (!once.ok) {
        return {
          ok: false,
          originalUrl,
          resolvedUrl: current,
          fetchStatus: once.fetchStatus,
          redirectHops: hops,
          reason: once.reason,
          pinnedIps: once.pinnedIps,
        };
      }

      if (once.status >= 300 && once.status < 400) {
        const loc = headerGet(once.headers, "location");
        if (!loc || hops >= MAX_REDIRECTS) {
          return {
            ok: false,
            originalUrl,
            resolvedUrl: current,
            status: once.status,
            fetchStatus: hops >= MAX_REDIRECTS ? "failed" : "unresolved",
            redirectHops: hops,
            reason: hops >= MAX_REDIRECTS ? "too_many_redirects" : "missing_location",
            pinnedIps: once.pinnedIps,
          };
        }
        hops += 1;
        current = new URL(loc, once.url).toString();
        continue;
      }

      if (once.status < 200 || once.status >= 300) {
        return {
          ok: false,
          originalUrl,
          resolvedUrl: current,
          status: once.status,
          fetchStatus: "failed",
          redirectHops: hops,
          reason: `http_${once.status}`,
          pinnedIps: once.pinnedIps,
        };
      }

      const ctype = (headerGet(once.headers, "content-type") || "").toLowerCase();
      if (ctype && !/text\/html|text\/plain|application\/xhtml/i.test(ctype)) {
        return {
          ok: false,
          originalUrl,
          resolvedUrl: current,
          status: once.status,
          contentType: ctype,
          fetchStatus: "failed",
          redirectHops: hops,
          reason: "unsupported_content_type",
          pinnedIps: once.pinnedIps,
        };
      }

      return {
        ok: true,
        originalUrl,
        resolvedUrl: current,
        status: once.status,
        contentType: ctype,
        body: once.body,
        fetchStatus: "ok",
        redirectHops: hops,
        pinnedIps: once.pinnedIps,
      };
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener("abort", onAbort);
    }
  }
}
