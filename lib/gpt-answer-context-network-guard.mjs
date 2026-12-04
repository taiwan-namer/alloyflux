/**
 * GPT4 離線測試 preload：封鎖 HTTP／HTTPS／TCP／DNS 外送。
 * 用法：node --import tsx --import ./lib/gpt-answer-context-network-guard.mjs --test ...
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

process.env.E2E_ISOLATION = "1";

const originalFetch = globalThis.fetch;
const originalLookup = dns.lookup;
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
const originalNetConnect = net.connect;

globalThis.fetch = ((input) => {
  const label = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? input);
  throw new Error(`NETWORK_GUARD: blocked fetch → ${label}`);
}) ;

dns.lookup = (...args) => {
  throw new Error(`NETWORK_GUARD: blocked dns → ${String(args[0])}`);
};

http.request = (...args) => {
  throw new Error(`NETWORK_GUARD: blocked http.request → ${String(args[0])}`);
};

https.request = (...args) => {
  throw new Error(`NETWORK_GUARD: blocked https.request → ${String(args[0])}`);
};

net.connect = (...args) => {
  throw new Error(`NETWORK_GUARD: blocked net.connect → ${String(args[0])}`);
};

globalThis.__gpt4NetworkGuard = {
  restore() {
    globalThis.fetch = originalFetch;
    dns.lookup = originalLookup;
    http.request = originalHttpRequest;
    https.request = originalHttpsRequest;
    net.connect = originalNetConnect;
  },
};
