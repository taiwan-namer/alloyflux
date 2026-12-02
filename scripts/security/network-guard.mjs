/**
 * 隔離外連守衛：須在載入產品模組前安裝。
 * 阻斷 fetch／http／https／net／tls／dns／child_process。
 * loopback 例外僅供本機 harness HTTP（由 allowLoopback 控制）。
 */

import childProcess from "node:child_process";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

/** @type {{ channel: string, detail: string }[]} */
export const guardAttempts = [];

let installed = false;
/** @type {null | (() => void)} */
let restoreFn = null;

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

function isLoopbackHost(host) {
  if (!host) return false;
  const h = String(host).replace(/^\[|\]$/g, "").toLowerCase();
  return LOOPBACK.has(h);
}

function record(channel, detail) {
  guardAttempts.push({ channel, detail: String(detail) });
}

function block(channel, detail) {
  record(channel, detail);
  throw new Error(`SEC3_NETWORK_GUARD: blocked ${channel} → ${detail}`);
}

/**
 * @param {{ allowLoopbackHttp?: boolean }} [opts]
 */
export function installNetworkGuard(opts = {}) {
  if (installed) return restoreFn;
  const allowLoopbackHttp = opts.allowLoopbackHttp === true;

  const original = {
    fetch: globalThis.fetch,
    httpRequest: http.request,
    httpsRequest: https.request,
    netConnect: net.connect,
    tlsConnect: tls.connect,
    dnsLookup: dns.lookup,
    dnsResolve: dns.resolve,
    dnsResolve4: dns.resolve4,
    dnsResolve6: dns.resolve6,
    dnsPromisesLookup: dns.promises?.lookup,
    spawn: childProcess.spawn,
    spawnSync: childProcess.spawnSync,
    fork: childProcess.fork,
    exec: childProcess.exec,
    execSync: childProcess.execSync,
    execFile: childProcess.execFile,
    execFileSync: childProcess.execFileSync,
  };

  globalThis.fetch = async (input, init) => {
    const label =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let url;
    try {
      url = new URL(label, "http://127.0.0.1");
    } catch {
      block("fetch", label);
    }
    if (allowLoopbackHttp && isLoopbackHost(url.hostname) && (url.protocol === "http:" || url.protocol === "https:")) {
      return original.fetch.call(globalThis, input, init);
    }
    block("fetch", label);
  };

  function wrapRequest(modName, orig) {
    return function guardedRequest(...args) {
      const first = args[0];
      let host = "";
      if (typeof first === "string") {
        try {
          host = new URL(first).hostname;
        } catch {
          host = first;
        }
      } else if (first && typeof first === "object") {
        host = first.hostname || first.host || "";
      }
      if (allowLoopbackHttp && isLoopbackHost(String(host).split(":")[0])) {
        return orig.apply(this, args);
      }
      block(modName, host || String(first));
    };
  }

  http.request = wrapRequest("http.request", original.httpRequest);
  https.request = wrapRequest("https.request", original.httpsRequest);

  net.connect = function guardedNetConnect(...args) {
    const a0 = args[0];
    let host = "";
    if (typeof a0 === "object" && a0 && "host" in a0) host = a0.host;
    else if (typeof args[1] === "string") host = args[1];
    if (allowLoopbackHttp && isLoopbackHost(host)) {
      return original.netConnect.apply(this, args);
    }
    block("net.connect", host || String(a0));
  };

  tls.connect = function guardedTlsConnect(...args) {
    const a0 = args[0];
    let host = "";
    if (typeof a0 === "object" && a0 && "host" in a0) host = a0.host;
    else if (typeof a0 === "object" && a0 && "servername" in a0) host = a0.servername;
    block("tls.connect", host || String(a0));
  };

  dns.lookup = function guardedLookup(hostname, ...rest) {
    if (allowLoopbackHttp && isLoopbackHost(hostname)) {
      return original.dnsLookup.call(this, hostname, ...rest);
    }
    block("dns.lookup", hostname);
  };
  dns.resolve = function guardedResolve(hostname, ...rest) {
    block("dns.resolve", hostname);
  };
  dns.resolve4 = function guardedResolve4(hostname, ...rest) {
    block("dns.resolve4", hostname);
  };
  dns.resolve6 = function guardedResolve6(hostname, ...rest) {
    block("dns.resolve6", hostname);
  };
  if (dns.promises) {
    dns.promises.lookup = async function guardedPromisesLookup(hostname, ...rest) {
      if (allowLoopbackHttp && isLoopbackHost(hostname)) {
        return original.dnsPromisesLookup.call(this, hostname, ...rest);
      }
      block("dns.promises.lookup", hostname);
    };
  }

  function blockChild(name) {
    return (...args) => block(`child_process.${name}`, args[0] || "");
  }
  childProcess.spawn = blockChild("spawn");
  childProcess.spawnSync = blockChild("spawnSync");
  childProcess.fork = blockChild("fork");
  childProcess.exec = blockChild("exec");
  childProcess.execSync = blockChild("execSync");
  childProcess.execFile = blockChild("execFile");
  childProcess.execFileSync = blockChild("execFileSync");

  installed = true;
  restoreFn = () => {
    globalThis.fetch = original.fetch;
    http.request = original.httpRequest;
    https.request = original.httpsRequest;
    net.connect = original.netConnect;
    tls.connect = original.tlsConnect;
    dns.lookup = original.dnsLookup;
    dns.resolve = original.dnsResolve;
    dns.resolve4 = original.dnsResolve4;
    dns.resolve6 = original.dnsResolve6;
    if (dns.promises && original.dnsPromisesLookup) {
      dns.promises.lookup = original.dnsPromisesLookup;
    }
    childProcess.spawn = original.spawn;
    childProcess.spawnSync = original.spawnSync;
    childProcess.fork = original.fork;
    childProcess.exec = original.exec;
    childProcess.execSync = original.execSync;
    childProcess.execFile = original.execFile;
    childProcess.execFileSync = original.execFileSync;
    installed = false;
    restoreFn = null;
  };
  return restoreFn;
}

export function assertNoExternalAttempts(allowExampleInvalid = true) {
  const bad = guardAttempts.filter((a) => {
    if (allowExampleInvalid && /example\.invalid/i.test(a.detail)) return false;
    if (/127\.0\.0\.1|localhost|::1/i.test(a.detail)) return false;
    return /supabase|vercel\.app|openai|anthropic|googleapis|alloyflux|https?:\/\//i.test(
      a.detail,
    );
  });
  return bad;
}
