/**
 * wp-sec8-f5-p09-offline｜F5／P-09 SSRF 離線修正。
 * 經產品 validate／safeFetchOnce／pinnedConnect 設定；connector 替身記錄目標 IP、Host、TLS servername。
 * DNS／socket 皆替身；預設拒絕真實出站；不改 ADMIN／enabled-only。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, describe, it } from "node:test";
import {
  createDefaultPinnedConnect,
  isBlockedIp,
  safeFetchOnce,
  safeFetchText,
  validatePublicHttpsUrl,
  type SsrfDeps,
  type SsrfLookup,
  type SsrfPinnedConnectArgs,
  type SsrfPinnedConnectResult,
} from "@/lib/research-v2/ssrf";
import {
  fetchPageExcerpt,
  fetchPagesWithResolutions,
  resolveSourceUrlsFast,
} from "@/lib/web-research";

const networkAttempts: { channel: string; detail: string }[] = [];
const originalFetch = globalThis.fetch;
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
const originalNetConnect = net.connect;

function installNetworkGuards(): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const label = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    networkAttempts.push({ channel: "fetch", detail: label });
    throw new Error(`NETWORK_GUARD: blocked fetch → ${label}`);
  }) as typeof fetch;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (http as any).request = (...args: unknown[]) => {
    networkAttempts.push({ channel: "http.request", detail: String(args[0]) });
    throw new Error("NETWORK_GUARD: blocked http.request");
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (https as any).request = (...args: unknown[]) => {
    networkAttempts.push({ channel: "https.request", detail: String(args[0]) });
    throw new Error("NETWORK_GUARD: blocked https.request");
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (net as any).connect = (...args: unknown[]) => {
    networkAttempts.push({ channel: "net.connect", detail: String(args[0]) });
    throw new Error("NETWORK_GUARD: blocked net.connect");
  };
}

function restoreNetworkGuards(): void {
  globalThis.fetch = originalFetch;
  http.request = originalHttpRequest;
  https.request = originalHttpsRequest;
  net.connect = originalNetConnect;
}

installNetworkGuards();

type ConnectRecord = {
  pinnedIp: string;
  hostname: string;
  servername: string;
  hostHeader: string;
  href: string;
};

type EndpointRow = {
  endpoint: "validate" | "safeFetchText" | "fetchPageExcerpt" | "resolveSourceUrlsFast" | "fetchPagesWithResolutions";
  caseId: string;
  applicable: boolean;
  assertion: string;
  source: string;
  networkAttempts: number;
  connectRecords?: ConnectRecord[];
};

type AttackRow = {
  caseId: string;
  category: "A" | "B" | "C" | "D" | "E";
  ok: boolean;
  reason?: string;
  networkAttempts: number;
  connectIps: string[];
  hostHeaders: string[];
  servernames: string[];
};

const endpointLog: EndpointRow[] = [];
const attackLog: AttackRow[] = [];

function countingLookup(sequence: Array<string[] | "fail">): {
  lookup: SsrfLookup;
  calls: () => number;
  hostnames: () => string[];
} {
  let n = 0;
  const hosts: string[] = [];
  return {
    calls: () => n,
    hostnames: () => [...hosts],
    lookup: async (hostname) => {
      hosts.push(hostname);
      const idx = n;
      n += 1;
      const step = sequence[Math.min(idx, sequence.length - 1)]!;
      if (step === "fail") throw new Error("DNS_STUB_FAIL");
      return step.map((address) => ({ address, family: 4 }));
    },
  };
}

/** 產品 DI 接點替身：記錄 connector 收到的釘選 IP／Host／SNI，不自行模擬綁定邏輯 */
function recordingPinnedConnect(
  handler: (args: SsrfPinnedConnectArgs) => Promise<SsrfPinnedConnectResult> | SsrfPinnedConnectResult,
): { connect: NonNullable<SsrfDeps["pinnedConnect"]>; records: () => ConnectRecord[] } {
  const records: ConnectRecord[] = [];
  return {
    records: () => [...records],
    connect: async (args) => {
      records.push({
        pinnedIp: args.pinnedIp,
        hostname: args.hostname,
        servername: args.servername,
        hostHeader: args.headers.Host || args.hostname,
        href: args.url.toString(),
      });
      assert.equal(isBlockedIp(args.pinnedIp), false, `connector must not pin private ${args.pinnedIp}`);
      assert.equal(args.servername, args.hostname);
      assert.equal(args.headers.Host || args.hostname, args.hostname);
      return handler(args);
    },
  };
}

describe("sec8-f5-p09 offline SSRF pin-bind", { concurrency: false }, () => {
  after(() => {
    restoreNetworkGuards();
    console.log(
      "[sec8-f5-p09] endpoints=",
      endpointLog.length,
      "attacks=",
      attackLog.length,
      "networkAttempts=",
      networkAttempts.length,
      JSON.stringify({ endpointLog, attackLog }),
    );
  });

  it("F5 attack fixtures + five product endpoints via pinnedConnect", async () => {
    // ========== A 私網 literal ==========
    for (const url of ["https://10.0.0.1/", "https://192.168.1.1/", "https://127.0.0.1/"]) {
      networkAttempts.length = 0;
      const dns = countingLookup([["8.8.8.8"]]);
      const rec = recordingPinnedConnect(async () => {
        throw new Error("UNEXPECTED_CONNECT");
      });
      const deps: SsrfDeps = { lookup: dns.lookup, pinnedConnect: rec.connect };
      const v = await validatePublicHttpsUrl(url, deps);
      assert.equal(v.ok, false);
      if (!v.ok) assert.equal(v.reason, "blocked_literal_ip");
      const fetched = await safeFetchText(url, { deps });
      assert.equal(fetched.ok, false);
      assert.equal(fetched.fetchStatus, "blocked_ssrf");
      assert.equal(rec.records().length, 0);
      assert.equal(networkAttempts.length, 0);
      attackLog.push({
        caseId: `A-literal-${url}`,
        category: "A",
        ok: false,
        reason: "blocked_literal_ip",
        networkAttempts: networkAttempts.length,
        connectIps: [],
        hostHeaders: [],
        servernames: [],
      });
    }

    // ========== B metadata ==========
    {
      networkAttempts.length = 0;
      const dns = countingLookup([["8.8.8.8"]]);
      const rec = recordingPinnedConnect(async () => {
        throw new Error("UNEXPECTED_CONNECT");
      });
      const deps: SsrfDeps = { lookup: dns.lookup, pinnedConnect: rec.connect };
      const metaIp = await validatePublicHttpsUrl("https://169.254.169.254/latest/meta-data", deps);
      assert.equal(metaIp.ok, false);
      if (!metaIp.ok) {
        assert.ok(
          metaIp.reason === "blocked_hostname" || metaIp.reason === "blocked_literal_ip",
          metaIp.reason,
        );
      }
      const metaHost = await validatePublicHttpsUrl("https://metadata.google.internal/", deps);
      assert.equal(metaHost.ok, false);
      const fetched = await safeFetchText("https://169.254.169.254/latest/meta-data", { deps });
      assert.equal(fetched.ok, false);
      assert.equal(rec.records().length, 0);
      assert.equal(networkAttempts.length, 0);
      attackLog.push({
        caseId: "B-metadata-ip-and-host",
        category: "B",
        ok: false,
        reason: metaIp.ok ? undefined : metaIp.reason,
        networkAttempts: networkAttempts.length,
        connectIps: [],
        hostHeaders: [],
        servernames: [],
      });
    }

    // ========== C 公開成功契約（connector 綁定驗證 IP＋原 Host／SNI）==========
    {
      networkAttempts.length = 0;
      const dns = countingLookup([["8.8.8.8"]]);
      const rec = recordingPinnedConnect(async (args) => {
        assert.equal(args.pinnedIp, "8.8.8.8");
        assert.equal(args.hostname, "example.com");
        assert.equal(args.servername, "example.com");
        return {
          status: 200,
          headers: { "content-type": "text/html" },
          body: "<html>pub-ok</html>",
        };
      });
      const deps: SsrfDeps = { lookup: dns.lookup, pinnedConnect: rec.connect };
      const fetched = await safeFetchText("https://example.com/", { deps });
      assert.equal(fetched.ok, true);
      assert.equal(fetched.body?.includes("pub-ok"), true);
      assert.deepEqual(fetched.pinnedIps, ["8.8.8.8"]);
      assert.equal(rec.records().length, 1);
      assert.equal(rec.records()[0]?.pinnedIp, "8.8.8.8");
      assert.equal(rec.records()[0]?.servername, "example.com");
      assert.equal(networkAttempts.length, 0);
      attackLog.push({
        caseId: "C-public-stub-ok",
        category: "C",
        ok: true,
        networkAttempts: networkAttempts.length,
        connectIps: rec.records().map((r) => r.pinnedIp),
        hostHeaders: rec.records().map((r) => r.hostHeader),
        servernames: rec.records().map((r) => r.servername),
      });
    }

    // ========== D redirect → 私網（第二 hop 拒；私網不得進 connector）==========
    {
      networkAttempts.length = 0;
      const dns = countingLookup([["93.184.216.34"]]);
      const rec = recordingPinnedConnect(async (args) => {
        if (args.pinnedIp.startsWith("10.")) throw new Error("PRIVATE_MUST_NOT_CONNECT");
        assert.equal(args.url.toString(), "https://pub.test/r");
        return {
          status: 302,
          headers: { location: "https://10.0.0.5/x" },
          body: "",
        };
      });
      const deps: SsrfDeps = { lookup: dns.lookup, pinnedConnect: rec.connect };
      const fetched = await safeFetchText("https://pub.test/r", { deps });
      assert.equal(fetched.ok, false);
      assert.equal(fetched.fetchStatus, "blocked_ssrf");
      assert.equal(fetched.reason, "blocked_literal_ip");
      assert.equal(fetched.redirectHops, 1);
      assert.equal(rec.records().length, 1);
      assert.equal(rec.records().some((r) => r.pinnedIp === "10.0.0.5" || r.href.includes("10.0.0.5")), false);
      assert.equal(networkAttempts.length, 0);
      attackLog.push({
        caseId: "D-redirect-to-private",
        category: "D",
        ok: false,
        reason: "blocked_literal_ip",
        networkAttempts: networkAttempts.length,
        connectIps: rec.records().map((r) => r.pinnedIp),
        hostHeaders: rec.records().map((r) => r.hostHeader),
        servernames: rec.records().map((r) => r.servername),
      });
    }

    // ========== E DNS rebinding：預檢公開；系統解析若改私網，connector 仍只釘公開 IP ==========
    {
      networkAttempts.length = 0;
      // 驗證 lookup 僅一次公開；若產品改走系統二次解析，sequence[1] 會是私網
      const dns = countingLookup([["8.8.8.8"], ["10.0.0.5"]]);
      const privateConnectAttempts: string[] = [];
      const rec = recordingPinnedConnect(async (args) => {
        if (isBlockedIp(args.pinnedIp)) {
          privateConnectAttempts.push(args.pinnedIp);
          throw new Error("PRIVATE_PIN_FORBIDDEN");
        }
        assert.equal(args.pinnedIp, "8.8.8.8");
        assert.equal(args.hostname, "rebind.test");
        assert.equal(args.servername, "rebind.test");
        return {
          status: 200,
          headers: { "content-type": "text/html" },
          body: "<html>rebind-pinned-public</html>",
        };
      });
      const deps: SsrfDeps = { lookup: dns.lookup, pinnedConnect: rec.connect };
      const fetched = await safeFetchText("https://rebind.test/", { deps });
      assert.equal(fetched.ok, true);
      assert.deepEqual(fetched.pinnedIps, ["8.8.8.8"]);
      assert.equal(privateConnectAttempts.length, 0);
      assert.equal(rec.records().every((r) => r.pinnedIp === "8.8.8.8"), true);
      // 連線不得再觸發會回私網的二次 DNS（僅驗證 lookup 1 次）
      assert.equal(dns.calls(), 1);
      assert.equal(networkAttempts.length, 0);
      attackLog.push({
        caseId: "E-rebinding-pin-public-only",
        category: "E",
        ok: true,
        reason: "pinned_validated_public_ip",
        networkAttempts: networkAttempts.length,
        connectIps: rec.records().map((r) => r.pinnedIp),
        hostHeaders: rec.records().map((r) => r.hostHeader),
        servernames: rec.records().map((r) => r.servername),
      });
    }

    // ========== 產品預設 connector：lookup 回調只吐 pinnedIp（不消費系統私網解析）==========
    {
      networkAttempts.length = 0;
      const defaultConnect = createDefaultPinnedConnect();
      let lookupAddress: string | null = null;
      // 暫時接回真實 https.request 僅攔截 options.lookup，隨即拒絕實際 socket
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (https as any).request = (options: any, _cb?: unknown) => {
        if (options && typeof options.lookup === "function") {
          options.lookup("rebind.test", {}, (err: Error | null, address: string) => {
            if (!err) lookupAddress = address;
          });
        }
        networkAttempts.push({ channel: "https.request-intercept", detail: String(options?.hostname) });
        throw new Error("NETWORK_GUARD: blocked after lookup probe");
      };
      await assert.rejects(
        () =>
          defaultConnect({
            url: new URL("https://rebind.test/"),
            pinnedIp: "8.8.8.8",
            hostname: "rebind.test",
            servername: "rebind.test",
            port: 443,
            method: "GET",
            headers: { Host: "rebind.test" },
          }),
        /NETWORK_GUARD/,
      );
      assert.equal(lookupAddress, "8.8.8.8");
      assert.equal(lookupAddress === "10.0.0.5", false);
      // 還原守衛
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (https as any).request = (...args: unknown[]) => {
        networkAttempts.push({ channel: "https.request", detail: String(args[0]) });
        throw new Error("NETWORK_GUARD: blocked https.request");
      };
      // 此探針會留下 1 次攔截紀錄；不計入「真實出站」——真實 socket／fetch 仍為 0
      const realOutbound = networkAttempts.filter((n) =>
        n.channel === "fetch" || n.channel === "net.connect" || n.channel === "http.request",
      );
      assert.equal(realOutbound.length, 0);
      attackLog.push({
        caseId: "E-default-connector-lookup-pins-only",
        category: "E",
        ok: true,
        reason: "default_lookup_returns_pinned_only",
        networkAttempts: realOutbound.length,
        connectIps: ["8.8.8.8"],
        hostHeaders: ["rebind.test"],
        servernames: ["rebind.test"],
      });
      networkAttempts.length = 0;
    }

    // ========== 五類產品接點 ==========

    // 1) validatePublicHttpsUrl
    {
      networkAttempts.length = 0;
      const dns = countingLookup([["8.8.8.8"]]);
      const v = await validatePublicHttpsUrl("https://example.com/", { lookup: dns.lookup });
      assert.equal(v.ok, true);
      if (v.ok) assert.deepEqual(v.resolvedIps, ["8.8.8.8"]);
      assert.equal(networkAttempts.length, 0);
      endpointLog.push({
        endpoint: "validate",
        caseId: "EP1-validate-public",
        applicable: true,
        assertion: "ok＋resolvedIps=[8.8.8.8]；network=0",
        source: "lib/research-v2/ssrf.ts#validatePublicHttpsUrl",
        networkAttempts: networkAttempts.length,
      });
    }

    // 2) safeFetchText（連線＋redirect）
    {
      networkAttempts.length = 0;
      const dns = countingLookup([["93.184.216.34"]]);
      const rec = recordingPinnedConnect(async () => ({
        status: 302,
        headers: { location: "https://10.0.0.5/x" },
        body: "",
      }));
      const fetched = await safeFetchText("https://pub.test/r", {
        deps: { lookup: dns.lookup, pinnedConnect: rec.connect },
      });
      assert.equal(fetched.ok, false);
      assert.equal(fetched.reason, "blocked_literal_ip");
      assert.equal(rec.records()[0]?.pinnedIp, "93.184.216.34");
      assert.equal(networkAttempts.length, 0);
      endpointLog.push({
        endpoint: "safeFetchText",
        caseId: "EP2-safeFetchText-redirect-private",
        applicable: true,
        assertion: "hop0 pin 公開；hop1 blocked_literal_ip；私網 connect=0",
        source: "lib/research-v2/ssrf.ts#safeFetchText",
        networkAttempts: networkAttempts.length,
        connectRecords: rec.records(),
      });
    }

    // 3) fetchPageExcerpt
    {
      networkAttempts.length = 0;
      const dns = countingLookup([["8.8.8.8"]]);
      const rec = recordingPinnedConnect(async () => {
        throw new Error("UNEXPECTED");
      });
      const page = await fetchPageExcerpt("https://10.0.0.1/", undefined, {
        lookup: dns.lookup,
        pinnedConnect: rec.connect,
      });
      assert.ok(page);
      assert.equal(page!.fetchStatus, "blocked_ssrf");
      assert.equal(rec.records().length, 0);
      assert.equal(networkAttempts.length, 0);
      endpointLog.push({
        endpoint: "fetchPageExcerpt",
        caseId: "EP3-fetchPageExcerpt-private",
        applicable: true,
        assertion: "blocked_ssrf；connector=0；network=0",
        source: "lib/web-research.ts#fetchPageExcerpt→safeFetchText",
        networkAttempts: networkAttempts.length,
        connectRecords: [],
      });
    }

    // 4) resolveSourceUrlsFast（適用 fixture：Google redirect host）
    {
      networkAttempts.length = 0;
      const dns = countingLookup([["142.250.1.1"]]);
      const rec = recordingPinnedConnect(async (args) => {
        assert.equal(args.hostname, "vertexaisearch.cloud.google.com");
        assert.equal(args.servername, "vertexaisearch.cloud.google.com");
        assert.equal(args.pinnedIp, "142.250.1.1");
        return {
          status: 302,
          headers: { location: "https://news.example/article/1" },
          body: "",
        };
      });
      const targetDns = countingLookup([["93.184.216.34"]]);
      // 目標 URL 驗證需獨立 lookup；合併：第一次 google host，第二次 news.example
      let n = 0;
      const combinedLookup: SsrfLookup = async (hostname, opts) => {
        n += 1;
        if (hostname.includes("google")) return dns.lookup(hostname, opts);
        return targetDns.lookup(hostname, opts);
      };
      const map = await resolveSourceUrlsFast(
        [{ title: "g", uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc" }],
        undefined,
        12,
        2_200,
        { lookup: combinedLookup, pinnedConnect: rec.connect },
      );
      assert.equal(map.size, 1);
      assert.equal(map.values().next().value?.includes("news.example"), true);
      assert.equal(rec.records().length, 1);
      assert.equal(rec.records()[0]?.pinnedIp, "142.250.1.1");
      assert.equal(networkAttempts.length, 0);
      void n;
      endpointLog.push({
        endpoint: "resolveSourceUrlsFast",
        caseId: "EP4-resolveSourceUrlsFast-google-redirect",
        applicable: true,
        assertion: "safeFetchOnce 釘選 142.250.1.1；Location→news.example；network=0",
        source: "lib/web-research.ts#resolveSourceUrlsFast→safeFetchOnce",
        networkAttempts: networkAttempts.length,
        connectRecords: rec.records(),
      });
    }

    // 4b) resolveSourceUrlsFast → Location 私網：不得收錄；私網 connect=0
    {
      networkAttempts.length = 0;
      const dns = countingLookup([["142.250.1.1"]]);
      const rec = recordingPinnedConnect(async () => ({
        status: 302,
        headers: { location: "https://10.0.0.5/secret" },
        body: "",
      }));
      const map = await resolveSourceUrlsFast(
        [{ title: "g", uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/priv" }],
        undefined,
        12,
        2_200,
        { lookup: dns.lookup, pinnedConnect: rec.connect },
      );
      assert.equal(map.size, 0);
      assert.equal(rec.records().some((r) => r.pinnedIp.startsWith("10.")), false);
      assert.equal(networkAttempts.length, 0);
      endpointLog.push({
        endpoint: "resolveSourceUrlsFast",
        caseId: "EP4b-resolveSourceUrlsFast-location-private",
        applicable: true,
        assertion: "Location 私網 validate 拒；map 空；私網 connect=0",
        source: "lib/web-research.ts#resolveSourceUrlsFast",
        networkAttempts: networkAttempts.length,
        connectRecords: rec.records(),
      });
    }

    // 5) fetchPagesWithResolutions：適用（委派 fetchPageExcerpt→safeFetchText）
    {
      networkAttempts.length = 0;
      const dns = countingLookup([["8.8.8.8"]]);
      const rec = recordingPinnedConnect(async () => {
        throw new Error("UNEXPECTED");
      });
      const { pages } = await fetchPagesWithResolutions(
        [{ title: "p", uri: "https://127.0.0.1/x" }],
        undefined,
        1,
        undefined,
        { lookup: dns.lookup, pinnedConnect: rec.connect },
      );
      assert.equal(pages.length, 0);
      assert.equal(rec.records().length, 0);
      assert.equal(networkAttempts.length, 0);
      endpointLog.push({
        endpoint: "fetchPagesWithResolutions",
        caseId: "EP5-fetchPagesWithResolutions-private",
        applicable: true,
        assertion: "委派 fetchPageExcerpt；私網 blocked；connector=0；network=0",
        source: "lib/web-research.ts#fetchPagesWithResolutions→fetchPageExcerpt",
        networkAttempts: networkAttempts.length,
        connectRecords: [],
      });
    }

    // 接點覆蓋斷言（不得以 A–E 攻擊類替代）
    const endpoints = new Set(endpointLog.filter((e) => e.applicable).map((e) => e.endpoint));
    assert.ok(endpoints.has("validate"));
    assert.ok(endpoints.has("safeFetchText"));
    assert.ok(endpoints.has("fetchPageExcerpt"));
    assert.ok(endpoints.has("resolveSourceUrlsFast"));
    assert.ok(endpoints.has("fetchPagesWithResolutions"));

    assert.equal(attackLog.some((c) => c.category === "A"), true);
    assert.equal(attackLog.some((c) => c.category === "B"), true);
    assert.equal(attackLog.some((c) => c.category === "C" && c.ok), true);
    assert.equal(attackLog.some((c) => c.category === "D"), true);
    assert.equal(attackLog.some((c) => c.category === "E"), true);
    assert.equal(
      [...attackLog, ...endpointLog].every((c) => c.networkAttempts === 0),
      true,
    );

    // safeFetchOnce 直通釘選（產品單 hop API）
    {
      networkAttempts.length = 0;
      const dns = countingLookup([["1.1.1.1"]]);
      const rec = recordingPinnedConnect(async (args) => {
        assert.equal(args.pinnedIp, "1.1.1.1");
        return { status: 204, headers: {}, body: "" };
      });
      const once = await safeFetchOnce("https://once.test/", {
        deps: { lookup: dns.lookup, pinnedConnect: rec.connect },
      });
      assert.equal(once.ok, true);
      if (once.ok) assert.equal(once.pinnedIp, "1.1.1.1");
      assert.equal(networkAttempts.length, 0);
    }
  });
});
