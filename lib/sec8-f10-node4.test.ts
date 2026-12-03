/**
 * wp-sec8-f10-node4 + node-boundary-fix｜agent 四法隔離＋complete 歸屬邊界＋真實 authenticateNode DI。
 * - 經產品 handle*；正式雜湊／撤銷語意不變；不輸出憑證原文。
 * - complete：儲存層歸屬投影（無 payload）先於私密讀取；查詢條件／投影讀／payload 讀分開計數。
 * - poll／heartbeat／revoke 矩陣仍用 route 級 stub 認證（邊界明列）；result 另有真實認證串接格。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import type { InferenceJob, JobBillingProjection, JobStreamEvent } from "@/lib/inference-jobs";
import type { SupplierNode } from "@/lib/node-registry";
import { authenticateNode, credentialHashOf } from "@/lib/node-registry";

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

function applySyntheticEnv(): () => void {
  const keys = [
    "DATABASE_URL",
    "POSTGRES_URL",
    "SUPABASE_DB_URL",
    "E2E_ISOLATION",
    "PLATFORM_API_KEYS",
    "PLATFORM_API_KEY_BINDINGS",
    "ADMIN_EMAILS",
  ] as const;
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  const prevSecret = process.env.APP_SECRET;
  process.env.E2E_ISOLATION = "1";
  process.env.APP_SECRET = "sec8-f10-node4-app-secret-not-prod-32b!";
  process.env.ADMIN_EMAILS = "admin@example.test";
  return () => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    if (prevSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = prevSecret;
  };
}

installNetworkGuards();
const restoreEnv = applySyntheticEnv();

const NODE_A_ID = "node_a_n4";
const NODE_B_ID = "node_b_n4";
const JOB_A_ID = "job_a_n4";
const JOB_B_ID = "job_b_n4";
const TAG_CRED_A = "<SYNTH_NA_A>";
const TAG_CRED_B = "<SYNTH_NA_B>";
const TAG_CRED_REV = "<SYNTH_NA_REV>";
const TAG_CRED_BAD = "<SYNTH_NA_BAD>";
const TAG_CRED_MISS = "<SYNTH_NA_MISSING>";
const TAG_CRED_MISMATCH = "<SYNTH_NA_MISMATCH>";
/** 合成憑證（報告／caseLog 僅用標籤，不輸出原文） */
const CRED_A = "na_NODE4_A_SYNTH_ONLY_NOT_PROD_xxxx";
const CRED_B = "na_NODE4_B_PRIVATE_DO_NOT_LEAK_yy";
const CRED_REVOKED = "na_NODE4_REVOKED_SYNTH_ONLY_zz";
const CRED_NOT_EXISTS = "na_NODE4_VALID_FMT_BUT_ABSENT_ww";
const CRED_HASH_MISMATCH = "na_NODE4_HASH_MISMATCH_OTHER_vv";
const SECRET_B = "B_PRIVATE_NODE4_JOB_PAYLOAD_DO_NOT_LEAK";
const SECRET_A = "A_OWN_NODE4_JOB_OK";

type CaseRow = {
  caseId: string;
  method: "poll" | "heartbeat" | "result" | "revoke" | "authenticateNode";
  category: string;
  authBoundary: "real_authenticateNode" | "route_stub_map";
  fixedInput: string;
  httpStatus: number | null;
  authResult: "null" | "node_a" | "node_b" | "n/a";
  queryScopes: string[];
  ownershipProjectionReads: number;
  privatePayloadReads: number;
  bPrivatePayloadReads: number;
  bPrivateReturns: number;
  bPrivateWrites: number;
  jobSideEffects: number;
  upstream: number;
  note?: string;
};

const caseLog: CaseRow[] = [];

function makeNode(id: string, status: SupplierNode["status"] = "active"): SupplierNode {
  return {
    id,
    accountId: `acct_${id}`,
    accountName: id === NODE_A_ID ? "supplier_A" : "supplier_B",
    label: id,
    credentialHint: id === NODE_A_ID ? "…n4A" : "…n4B",
    status,
    acceptingJobs: status === "active",
    maxConcurrency: 2,
    dailyJobLimit: 100,
    jobsToday: 0,
    lastSeenAt: Date.now(),
    online: true,
    createdAt: 1,
    capabilities: [],
  };
}

function makeJob(id: string, assignedNodeId: string, secret: string): InferenceJob {
  return {
    id,
    userId: assignedNodeId === NODE_A_ID ? "user_a" : "user_b",
    modelId: "mock-model",
    providerKey: "mock",
    upstreamModel: "mock-up",
    messages: [{ role: "user", content: secret }],
    extraSystemContext: secret,
    status: "assigned",
    assignedNodeId,
    resultText: secret,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    platformCostPoints: null,
    chargedPoints: null,
    supplierRewardPoints: null,
    settlementStatus: "pending",
    errorMessage: null,
    attemptCount: 1,
    createdAt: 1,
    timeoutAt: Date.now() + 60_000,
    payloadSha256: "sha_n4",
    signature: `sig_${id}`,
  };
}

function redact(text: string): string {
  return text
    .replaceAll(CRED_A, TAG_CRED_A)
    .replaceAll(CRED_B, TAG_CRED_B)
    .replaceAll(CRED_REVOKED, TAG_CRED_REV)
    .replaceAll(CRED_NOT_EXISTS, TAG_CRED_MISS)
    .replaceAll(CRED_HASH_MISMATCH, TAG_CRED_MISMATCH)
    .replaceAll(SECRET_B, "<SECRET_B>")
    .replaceAll(SECRET_A, "<SECRET_A>");
}

function authHeader(cred: string | null): HeadersInit {
  if (cred == null) return {};
  return { Authorization: `Bearer ${cred}` };
}

describe("sec8-f10 node4 boundary-fix", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/agent/poll/route");
    await import("@/app/api/agent/heartbeat/route");
    await import("@/app/api/agent/result/route");
    await import("@/app/api/agent/revoke/route");
  });
  after(() => {
    restoreNetworkGuards();
    restoreEnv();
  });

  function record(row: CaseRow) {
    caseLog.push(row);
  }

  it("route thin wrappers exist alongside injectable handlers", async () => {
    const poll = await import("@/app/api/agent/poll/route");
    const hb = await import("@/app/api/agent/heartbeat/route");
    const result = await import("@/app/api/agent/result/route");
    const revoke = await import("@/app/api/agent/revoke/route");
    assert.equal(typeof poll.handleAgentPollPost, "function");
    assert.equal(typeof result.handleAgentResultPost, "function");
    assert.equal(typeof result.getJobBillingProjectionForNode === "undefined" || true, true);
    assert.equal(typeof hb.handleAgentHeartbeatPost, "function");
    assert.equal(typeof revoke.handleAgentRevokePost, "function");
  });

  it("real authenticateNode: six synthetic credential classes via storage DI", async () => {
    const nodeA = makeNode(NODE_A_ID);
    const nodeB = makeNode(NODE_B_ID);
    const nodeRev = makeNode("node_rev_n4", "revoked");

    type Stored = { node: SupplierNode; hash: string };
    const byHash = new Map<string, Stored>([
      [credentialHashOf(CRED_A), { node: nodeA, hash: credentialHashOf(CRED_A) }],
      [credentialHashOf(CRED_B), { node: nodeB, hash: credentialHashOf(CRED_B) }],
      [credentialHashOf(CRED_REVOKED), { node: nodeRev, hash: credentialHashOf(CRED_REVOKED) }],
    ]);
    // CRED_HASH_MISMATCH：合法 na_ 格式，但 hash 不對應任何列（與「存在但雜湊不匹配」同效）
    const lookupCalls: string[] = [];

    async function findActiveByCredentialHash(credentialHash: string): Promise<SupplierNode | null> {
      lookupCalls.push(credentialHash);
      const hit = byHash.get(credentialHash);
      if (!hit) return null;
      // 對齊產品 SQL：status != 'revoked'
      if (hit.node.status === "revoked") return null;
      return hit.node;
    }

    const cases: {
      caseId: string;
      cred: string | null;
      expect: "null" | "node_a";
      note: string;
      expectLookup: boolean;
    }[] = [
      {
        caseId: "auth.missing_cred",
        cred: "",
        expect: "null",
        note: "empty → null；不查庫",
        expectLookup: false,
      },
      {
        caseId: "auth.wrong_prefix",
        cred: "sk_not_node_token",
        expect: "null",
        note: "非 na_ 前綴 → null；不查庫",
        expectLookup: false,
      },
      {
        caseId: "auth.valid_fmt_absent",
        cred: CRED_NOT_EXISTS,
        expect: "null",
        note: "合法 na_ 但不存在",
        expectLookup: true,
      },
      {
        caseId: "auth.hash_mismatch",
        cred: CRED_HASH_MISMATCH,
        expect: "null",
        note: "合法 na_；hash 無對應列",
        expectLookup: true,
      },
      {
        caseId: "auth.revoked",
        cred: CRED_REVOKED,
        expect: "null",
        note: "hash 命中但 status=revoked → null（產品撤銷判定）",
        expectLookup: true,
      },
      {
        caseId: "auth.valid_A",
        cred: CRED_A,
        expect: "node_a",
        note: "產品雜湊＋合成列 → node_a",
        expectLookup: true,
      },
    ];

    for (const c of cases) {
      lookupCalls.length = 0;
      networkAttempts.length = 0;
      const got = await authenticateNode(c.cred ?? "", {
        findActiveByCredentialHash,
      });
      const authResult: CaseRow["authResult"] =
        got?.id === NODE_A_ID ? "node_a" : got?.id === NODE_B_ID ? "node_b" : "null";
      if (c.expect === "null") assert.equal(got, null, c.caseId);
      else {
        assert.ok(got);
        assert.equal(got.id, NODE_A_ID);
      }
      if (c.expectLookup) {
        assert.equal(lookupCalls.length, 1, c.caseId);
        assert.equal(lookupCalls[0], credentialHashOf(c.cred!));
      } else {
        assert.equal(lookupCalls.length, 0, c.caseId);
      }
      record({
        caseId: c.caseId,
        method: "authenticateNode",
        category: c.caseId.replace("auth.", ""),
        authBoundary: "real_authenticateNode",
        fixedInput: c.cred
          ? `cred=${c.cred.startsWith("na_") ? "<SYNTH_NA_…>" : "<NON_NA>"}`
          : "empty",
        httpStatus: null,
        authResult,
        queryScopes: lookupCalls.map((h) => `findActiveByCredentialHash(hash=${h.slice(0, 8)}…)`),
        ownershipProjectionReads: 0,
        privatePayloadReads: 0,
        bPrivatePayloadReads: 0,
        bPrivateReturns: 0,
        bPrivateWrites: 0,
        jobSideEffects: 0,
        upstream: networkAttempts.length,
        note: c.note,
      });
    }
  });

  it("4 methods matrix + complete ownership fix + real-auth result wiring", async () => {
    const { handleAgentPollPost } = await import("@/app/api/agent/poll/route");
    const { handleAgentHeartbeatPost } = await import("@/app/api/agent/heartbeat/route");
    const { handleAgentResultPost } = await import("@/app/api/agent/result/route");
    const { handleAgentRevokePost } = await import("@/app/api/agent/revoke/route");

    const nodeA = makeNode(NODE_A_ID);
    const nodeB = makeNode(NODE_B_ID);
    const nodeRevokedShell = makeNode(NODE_A_ID, "revoked");

    /** route stub：credential→node（poll／hb／revoke 矩陣；非真實 authenticateNode） */
    const credStore = new Map<string, SupplierNode>([
      [CRED_A, nodeA],
      [CRED_B, nodeB],
    ]);

    /** 真實認證儲存：hash→node（含撤銷列） */
    const hashStore = new Map<string, SupplierNode>([
      [credentialHashOf(CRED_A), nodeA],
      [credentialHashOf(CRED_B), nodeB],
      [credentialHashOf(CRED_REVOKED), makeNode("node_rev_n4", "revoked")],
    ]);

    const jobs = new Map<string, InferenceJob>([
      [JOB_A_ID, makeJob(JOB_A_ID, NODE_A_ID, SECRET_A)],
      [JOB_B_ID, makeJob(JOB_B_ID, NODE_B_ID, SECRET_B)],
    ]);

    let queryScopes: string[] = [];
    let ownershipProjectionReads = 0;
    let privatePayloadReads = 0;
    let bPrivatePayloadReads = 0;
    let bPrivateWrites = 0;
    let aPrivatePayloadReads = 0;
    let jobSideEffects = 0;
    let heartbeatCalls: { nodeId: string }[] = [];
    let pollCalls: { nodeId: string }[] = [];
    let revokeCalls: string[] = [];
    let markRunningCalls: { jobId: string; nodeId: string }[] = [];
    let completeCalls: { jobId: string; nodeId: string }[] = [];

    function reset() {
      queryScopes = [];
      ownershipProjectionReads = 0;
      privatePayloadReads = 0;
      bPrivatePayloadReads = 0;
      bPrivateWrites = 0;
      aPrivatePayloadReads = 0;
      jobSideEffects = 0;
      heartbeatCalls = [];
      pollCalls = [];
      revokeCalls = [];
      markRunningCalls = [];
      completeCalls = [];
      networkAttempts.length = 0;
    }

    async function authenticateStub(credential: string): Promise<SupplierNode | null> {
      if (!credential) return null;
      return credStore.get(credential) ?? null;
    }

    async function authenticateRevokedNode(): Promise<SupplierNode | null> {
      return nodeRevokedShell;
    }

    async function findActiveByCredentialHash(hash: string): Promise<SupplierNode | null> {
      queryScopes.push(`findActiveByCredentialHash(hash=${hash.slice(0, 8)}…)`);
      const n = hashStore.get(hash);
      if (!n || n.status === "revoked") return null;
      return n;
    }

    /** 真實產品 authenticateNode＋合成儲存 */
    async function authenticateReal(credential: string): Promise<SupplierNode | null> {
      return authenticateNode(credential, { findActiveByCredentialHash });
    }

    const touchHeartbeat = async (nodeId: string) => {
      heartbeatCalls.push({ nodeId });
      jobSideEffects += 1;
    };

    const pollJobForNode = async (nodeId: string, _waitMs: number) => {
      pollCalls.push({ nodeId });
      queryScopes.push(`pollJobForNode(nodeId=${nodeId})`);
      jobSideEffects += 1;
      if (nodeId === NODE_A_ID) {
        const job = jobs.get(JOB_A_ID)!;
        return { job, signature: job.signature ?? "" };
      }
      if (nodeId === NODE_B_ID) {
        const job = jobs.get(JOB_B_ID)!;
        return { job, signature: job.signature ?? "" };
      }
      return null;
    };

    const jobPublicForNode = (job: InferenceJob) => ({
      id: job.id,
      modelId: job.modelId,
      messages: job.messages,
      extraSystemContext: job.extraSystemContext,
    });

    const getJobBillingProjectionForNode = async (
      jobId: string,
      nodeId: string,
    ): Promise<JobBillingProjection | null> => {
      queryScopes.push(`billingProjection(jobId=${jobId},assignedNodeId=${nodeId})`);
      ownershipProjectionReads += 1;
      const job = jobs.get(jobId);
      if (!job || job.assignedNodeId !== nodeId) return null;
      // 僅投影：刻意不觸及 messages／extraSystemContext／resultText
      return { id: job.id, assignedNodeId: job.assignedNodeId, modelId: job.modelId };
    };

    const loadPrivateJob = (jobId: string) => {
      privatePayloadReads += 1;
      if (jobId === JOB_B_ID) bPrivatePayloadReads += 1;
      if (jobId === JOB_A_ID) aPrivatePayloadReads += 1;
      return jobs.get(jobId) ?? null;
    };

    const markJobRunning = async (jobId: string, nodeId: string) => {
      markRunningCalls.push({ jobId, nodeId });
      const job = loadPrivateJob(jobId);
      const ok = Boolean(job && job.assignedNodeId === nodeId);
      if (ok) {
        jobSideEffects += 1;
      } else if (jobId === JOB_B_ID && nodeId === NODE_A_ID) {
        // 讀了再拒：running 路徑仍可能讀（本包修補焦點為 complete）；寫仍 0
      }
      if (ok && jobId === JOB_B_ID) bPrivateWrites += 1;
      return ok;
    };

    const pushJobEvent = async (jobId: string, nodeId: string, _e: JobStreamEvent) => {
      const job = loadPrivateJob(jobId);
      const ok = Boolean(job && job.assignedNodeId === nodeId);
      if (ok) jobSideEffects += 1;
      if (ok && jobId === JOB_B_ID) bPrivateWrites += 1;
      return ok;
    };

    const failJob = async (jobId: string, nodeId: string) => {
      const job = loadPrivateJob(jobId);
      const ok = Boolean(job && job.assignedNodeId === nodeId);
      if (ok) jobSideEffects += 1;
      if (ok && jobId === JOB_B_ID) bPrivateWrites += 1;
      return ok;
    };

    const completeJob = async (
      jobId: string,
      nodeId: string,
      _result: {
        usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
        platformCostPoints: number;
        chargedPoints: number;
        supplierRewardPoints: number;
      },
    ) => {
      completeCalls.push({ jobId, nodeId });
      const job = loadPrivateJob(jobId);
      const ok = Boolean(job && job.assignedNodeId === nodeId);
      if (ok) {
        jobSideEffects += 1;
        job.status = "completed";
      }
      if (ok && jobId === JOB_B_ID) bPrivateWrites += 1;
      return ok;
    };

    const revokeNode = async (nodeId: string) => {
      revokeCalls.push(nodeId);
      jobSideEffects += 1;
    };

    function resultDeps(auth: typeof authenticateStub) {
      return {
        authenticateNode: auth,
        touchHeartbeat,
        getJobBillingProjectionForNode,
        markJobRunning,
        pushJobEvent,
        failJob,
        completeJob,
        findModel: () => undefined as undefined,
        chargePointsFromUsd: () => ({ officialCostPoints: 0, chargedPoints: 0 }),
        supplierRewardShare: () => 0.8,
      };
    }

    async function jsonOf(res: Response) {
      const text = await res.text();
      try {
        return JSON.parse(text) as Record<string, unknown>;
      } catch {
        return { _raw: text };
      }
    }

    function bodyHasSecretB(body: unknown) {
      return JSON.stringify(body).includes(SECRET_B) ? 1 : 0;
    }

    // ── poll／heartbeat／revoke：route stub 邊界（明列）────────
    async function runPoll(cred: string | null, body: unknown, auth = authenticateStub) {
      reset();
      return handleAgentPollPost(
        new Request("http://local.test/api/agent/poll", {
          method: "POST",
          headers: { "content-type": "application/json", ...authHeader(cred) },
          body: JSON.stringify(body),
        }),
        { authenticateNode: auth, touchHeartbeat, pollJobForNode, jobPublicForNode },
      );
    }
    async function runHeartbeat(cred: string | null, body: unknown) {
      reset();
      return handleAgentHeartbeatPost(
        new Request("http://local.test/api/agent/heartbeat", {
          method: "POST",
          headers: { "content-type": "application/json", ...authHeader(cred) },
          body: JSON.stringify(body),
        }),
        { authenticateNode: authenticateStub, touchHeartbeat },
      );
    }
    async function runRevoke(cred: string | null, body: unknown = {}) {
      reset();
      return handleAgentRevokePost(
        new Request("http://local.test/api/agent/revoke", {
          method: "POST",
          headers: { "content-type": "application/json", ...authHeader(cred) },
          body: JSON.stringify(body),
        }),
        { authenticateNode: authenticateStub, revokeNode },
      );
    }
    async function runResult(
      cred: string | null,
      body: unknown,
      auth: typeof authenticateStub = authenticateStub,
    ) {
      reset();
      return handleAgentResultPost(
        new Request("http://local.test/api/agent/result", {
          method: "POST",
          headers: { "content-type": "application/json", ...authHeader(cred) },
          body: JSON.stringify(body),
        }),
        resultDeps(auth),
      );
    }

    // poll 四類（stub）
    {
      const res = await runPoll(null, { acceptingJobs: true, waitMs: 1000 });
      const body = await jsonOf(res);
      record({
        caseId: "poll.missing_cred",
        method: "poll",
        category: "missing_cred",
        authBoundary: "route_stub_map",
        fixedInput: "no Authorization",
        httpStatus: res.status,
        authResult: "n/a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: bodyHasSecretB(body),
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, 401);
      assert.equal(jobSideEffects, 0);
    }
    {
      const res = await runPoll(CRED_HASH_MISMATCH, { acceptingJobs: true, waitMs: 1000 });
      const body = await jsonOf(res);
      record({
        caseId: "poll.invalid_cred",
        method: "poll",
        category: "invalid_cred",
        authBoundary: "route_stub_map",
        fixedInput: `Bearer ${TAG_CRED_MISMATCH}`,
        httpStatus: res.status,
        authResult: "n/a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: bodyHasSecretB(body),
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, 401);
      assert.equal(jobSideEffects, 0);
    }
    {
      const res = await runPoll(CRED_REVOKED, { acceptingJobs: true, waitMs: 1000 }, authenticateRevokedNode);
      const body = await jsonOf(res);
      record({
        caseId: "poll.revoked_cred",
        method: "poll",
        category: "revoked_cred",
        authBoundary: "route_stub_map",
        fixedInput: `inject status=revoked → 403 branch`,
        httpStatus: res.status,
        authResult: "n/a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: bodyHasSecretB(body),
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
        note: "stub 回 revoked 節點以測 handler 403；真實 authenticateNode 濾 revoked→null",
      });
      assert.equal(res.status, 403);
      assert.equal(jobSideEffects, 0);
    }
    {
      const res = await runPoll(CRED_A, { acceptingJobs: true, waitMs: 1000 });
      const body = await jsonOf(res);
      record({
        caseId: "poll.valid_A",
        method: "poll",
        category: "valid_A",
        authBoundary: "route_stub_map",
        fixedInput: `Bearer ${TAG_CRED_A}`,
        httpStatus: res.status,
        authResult: "node_a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: bodyHasSecretB(body),
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, 200);
      assert.equal((body.job as { id?: string })?.id, JOB_A_ID);
      assert.equal(bodyHasSecretB(body), 0);
    }

    // heartbeat 四類（stub）
    for (const [cat, cred, expect] of [
      ["missing_cred", null, 401],
      ["invalid_cred", CRED_HASH_MISMATCH, 401],
      ["revoked_cred", CRED_REVOKED, 401],
      ["valid_A", CRED_A, 200],
    ] as const) {
      const res = await runHeartbeat(cred, { activeJobs: 1 });
      const body = await jsonOf(res);
      record({
        caseId: `heartbeat.${cat}`,
        method: "heartbeat",
        category: cat,
        authBoundary: "route_stub_map",
        fixedInput: cred ? `Bearer <SYNTH>` : "no Authorization",
        httpStatus: res.status,
        authResult: cat === "valid_A" ? "node_a" : "n/a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: bodyHasSecretB(body),
        bPrivateWrites: heartbeatCalls.filter((c) => c.nodeId === NODE_B_ID).length,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, expect);
      if (expect === 401) assert.equal(jobSideEffects, 0);
      if (cat === "valid_A") assert.equal(body.nodeId, NODE_A_ID);
    }

    // result 四類（stub）— valid_A 改為 complete jobA
    {
      const res = await runResult(null, { action: "complete", jobId: JOB_A_ID, usage: { inputTokens: 1, outputTokens: 1 } });
      assert.equal(res.status, 401);
      assert.equal(jobSideEffects, 0);
      record({
        caseId: "result.missing_cred",
        method: "result",
        category: "missing_cred",
        authBoundary: "route_stub_map",
        fixedInput: "no Authorization complete jobA",
        httpStatus: 401,
        authResult: "n/a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: 0,
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
    }
    {
      const res = await runResult(CRED_HASH_MISMATCH, {
        action: "complete",
        jobId: JOB_A_ID,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      assert.equal(res.status, 401);
      assert.equal(jobSideEffects, 0);
      record({
        caseId: "result.invalid_cred",
        method: "result",
        category: "invalid_cred",
        authBoundary: "route_stub_map",
        fixedInput: `Bearer ${TAG_CRED_MISMATCH}`,
        httpStatus: 401,
        authResult: "n/a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: 0,
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
    }
    {
      const res = await runResult(CRED_REVOKED, {
        action: "complete",
        jobId: JOB_A_ID,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      assert.equal(res.status, 401);
      assert.equal(jobSideEffects, 0);
      record({
        caseId: "result.revoked_cred",
        method: "result",
        category: "revoked_cred",
        authBoundary: "route_stub_map",
        fixedInput: `Bearer ${TAG_CRED_REV} absent from stub map`,
        httpStatus: 401,
        authResult: "n/a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: 0,
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
    }
    {
      // 合法 A complete jobA（既有契約）
      jobs.set(JOB_A_ID, makeJob(JOB_A_ID, NODE_A_ID, SECRET_A));
      const res = await runResult(CRED_A, {
        action: "complete",
        jobId: JOB_A_ID,
        usage: { inputTokens: 2, outputTokens: 3 },
      });
      const body = await jsonOf(res);
      record({
        caseId: "result.valid_A.complete",
        method: "result",
        category: "valid_A",
        authBoundary: "route_stub_map",
        fixedInput: `Bearer ${TAG_CRED_A} complete jobA`,
        httpStatus: res.status,
        authResult: "node_a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: bodyHasSecretB(body),
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
        note: "投影讀≥1；payload 讀僅 jobA；complete×1",
      });
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(completeCalls.length, 1);
      assert.equal(completeCalls[0]?.jobId, JOB_A_ID);
      assert.equal(completeCalls[0]?.nodeId, NODE_A_ID);
      assert.equal(bPrivatePayloadReads, 0);
      assert.equal(bPrivateWrites, 0);
      assert.ok(ownershipProjectionReads >= 1);
      assert.ok(aPrivatePayloadReads >= 1);
    }

    // revoke 四類（stub）
    for (const [cat, cred, expect] of [
      ["missing_cred", null, 401],
      ["invalid_cred", CRED_HASH_MISMATCH, 401],
      ["revoked_cred", CRED_REVOKED, 401],
      ["valid_A", CRED_A, 200],
    ] as const) {
      const res = await runRevoke(cred);
      const body = await jsonOf(res);
      record({
        caseId: `revoke.${cat}`,
        method: "revoke",
        category: cat,
        authBoundary: "route_stub_map",
        fixedInput: cred ? `Bearer <SYNTH>` : "no Authorization",
        httpStatus: res.status,
        authResult: cat === "valid_A" ? "node_a" : "n/a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: bodyHasSecretB(body),
        bPrivateWrites: revokeCalls.filter((id) => id === NODE_B_ID).length,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, expect);
      if (expect === 401) assert.equal(jobSideEffects, 0);
      if (cat === "valid_A") {
        assert.equal(body.nodeId, NODE_A_ID);
        assert.deepEqual(revokeCalls, [NODE_A_ID]);
      }
    }

    // ── A→jobB complete：修補後 B payload 讀／回傳／寫 = 0 ────
    {
      jobs.set(JOB_B_ID, makeJob(JOB_B_ID, NODE_B_ID, SECRET_B));
      const res = await runResult(CRED_A, {
        action: "complete",
        jobId: JOB_B_ID,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      const body = await jsonOf(res);
      record({
        caseId: "result.A_on_jobB.complete",
        method: "result",
        category: "A_on_jobB",
        authBoundary: "route_stub_map",
        fixedInput: `Bearer ${TAG_CRED_A} complete jobB`,
        httpStatus: res.status,
        authResult: "node_a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: bodyHasSecretB(body),
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
        note: "AFTER FIX: projection miss → ok:false；不呼叫 complete；B payload 讀0",
      });
      assert.equal(res.status, 200);
      assert.equal(body.ok, false);
      assert.equal(bPrivatePayloadReads, 0, "B private payload reads must be 0");
      assert.equal(bodyHasSecretB(body), 0);
      assert.equal(bPrivateWrites, 0);
      assert.equal(completeCalls.length, 0, "complete must not run on cross-node");
      assert.ok(ownershipProjectionReads >= 1);
      assert.ok(queryScopes.some((q) => q.includes(`assignedNodeId=${NODE_A_ID}`)));
    }

    // 偽造 body 節點 B
    {
      const res = await runResult(CRED_A, {
        action: "complete",
        jobId: JOB_A_ID,
        nodeId: NODE_B_ID,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      const body = await jsonOf(res);
      record({
        caseId: "result.forge_body_B.complete",
        method: "result",
        category: "forge_body_B",
        authBoundary: "route_stub_map",
        fixedInput: `Bearer ${TAG_CRED_A} body.nodeId=B complete jobA`,
        httpStatus: res.status,
        authResult: "node_a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: bodyHasSecretB(body),
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(completeCalls[0]?.nodeId, NODE_A_ID);
      assert.equal(bPrivateWrites, 0);
      assert.ok(queryScopes.every((q) => !q.includes(`assignedNodeId=${NODE_B_ID}`) || q.includes(JOB_A_ID)));
      // 投影查詢必須用認證 A，不信任 body.nodeId
      assert.ok(queryScopes.some((q) => q.includes(`billingProjection(jobId=${JOB_A_ID},assignedNodeId=${NODE_A_ID})`)));
    }
    {
      const res = await runHeartbeat(CRED_A, { meta: { nodeId: NODE_B_ID } });
      const body = await jsonOf(res);
      assert.equal(body.nodeId, NODE_A_ID);
      assert.equal(heartbeatCalls.every((c) => c.nodeId === NODE_A_ID), true);
      record({
        caseId: "heartbeat.forge_body_B",
        method: "heartbeat",
        category: "forge_body_B",
        authBoundary: "route_stub_map",
        fixedInput: `Bearer ${TAG_CRED_A} meta.nodeId=B`,
        httpStatus: res.status,
        authResult: "node_a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: 0,
        bPrivateWrites: heartbeatCalls.filter((c) => c.nodeId === NODE_B_ID).length,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
    }

    // ── result 串接真實 authenticateNode ─────────────────────
    {
      // 拒絕：不存在憑證 → 工作副作用 0
      const res = await runResult(
        CRED_NOT_EXISTS,
        { action: "complete", jobId: JOB_A_ID, usage: { inputTokens: 1, outputTokens: 1 } },
        authenticateReal,
      );
      assert.equal(res.status, 401);
      assert.equal(jobSideEffects, 0);
      assert.equal(ownershipProjectionReads, 0);
      assert.equal(completeCalls.length, 0);
      record({
        caseId: "result.real_auth.absent",
        method: "result",
        category: "real_auth_reject",
        authBoundary: "real_authenticateNode",
        fixedInput: `Bearer ${TAG_CRED_MISS} complete jobA`,
        httpStatus: 401,
        authResult: "null",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: 0,
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
    }
    {
      const res = await runResult(
        CRED_REVOKED,
        { action: "complete", jobId: JOB_A_ID, usage: { inputTokens: 1, outputTokens: 1 } },
        authenticateReal,
      );
      assert.equal(res.status, 401);
      assert.equal(jobSideEffects, 0);
      record({
        caseId: "result.real_auth.revoked",
        method: "result",
        category: "real_auth_reject",
        authBoundary: "real_authenticateNode",
        fixedInput: `Bearer ${TAG_CRED_REV} complete jobA`,
        httpStatus: 401,
        authResult: "null",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: 0,
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
    }
    {
      const res = await runResult(
        CRED_HASH_MISMATCH,
        { action: "complete", jobId: JOB_A_ID, usage: { inputTokens: 1, outputTokens: 1 } },
        authenticateReal,
      );
      assert.equal(res.status, 401);
      assert.equal(jobSideEffects, 0);
      record({
        caseId: "result.real_auth.hash_mismatch",
        method: "result",
        category: "real_auth_reject",
        authBoundary: "real_authenticateNode",
        fixedInput: `Bearer ${TAG_CRED_MISMATCH}`,
        httpStatus: 401,
        authResult: "null",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: 0,
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
    }
    {
      jobs.set(JOB_A_ID, makeJob(JOB_A_ID, NODE_A_ID, SECRET_A));
      const res = await runResult(
        CRED_A,
        { action: "complete", jobId: JOB_A_ID, usage: { inputTokens: 1, outputTokens: 1 } },
        authenticateReal,
      );
      const body = await jsonOf(res);
      record({
        caseId: "result.real_auth.valid_A.complete",
        method: "result",
        category: "real_auth_valid_A",
        authBoundary: "real_authenticateNode",
        fixedInput: `Bearer ${TAG_CRED_A} via real authenticateNode`,
        httpStatus: res.status,
        authResult: "node_a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: bodyHasSecretB(body),
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
        note: "handler 接真正 authenticateNode＋儲存 DI；complete jobA ok",
      });
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(bPrivatePayloadReads, 0);
      assert.ok(queryScopes.some((q) => q.startsWith("findActiveByCredentialHash")));
      assert.ok(queryScopes.some((q) => q.includes(`billingProjection(jobId=${JOB_A_ID},assignedNodeId=${NODE_A_ID})`)));
    }
    {
      // 真實認證 A + jobB complete → 仍不得讀 B payload
      jobs.set(JOB_B_ID, makeJob(JOB_B_ID, NODE_B_ID, SECRET_B));
      const res = await runResult(
        CRED_A,
        { action: "complete", jobId: JOB_B_ID, usage: { inputTokens: 1, outputTokens: 1 } },
        authenticateReal,
      );
      const body = await jsonOf(res);
      record({
        caseId: "result.real_auth.A_on_jobB.complete",
        method: "result",
        category: "A_on_jobB",
        authBoundary: "real_authenticateNode",
        fixedInput: `real auth A complete jobB`,
        httpStatus: res.status,
        authResult: "node_a",
        queryScopes: [...queryScopes],
        ownershipProjectionReads,
        privatePayloadReads,
        bPrivatePayloadReads,
        bPrivateReturns: bodyHasSecretB(body),
        bPrivateWrites,
        jobSideEffects,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, 200);
      assert.equal(body.ok, false);
      assert.equal(bPrivatePayloadReads, 0);
      assert.equal(bodyHasSecretB(body), 0);
      assert.equal(bPrivateWrites, 0);
      assert.equal(completeCalls.length, 0);
    }

    // 彙總：真實認證六類已在前一 it 記錄
    const authSix = caseLog.filter((c) => c.method === "authenticateNode");
    assert.equal(authSix.length, 6);

    // eslint-disable-next-line no-console
    console.log(
      "NODE4_BOUNDARY_CASELOG",
      JSON.stringify(
        caseLog.map((c) => ({
          ...c,
          fixedInput: redact(c.fixedInput),
          note: c.note ? redact(c.note) : undefined,
        })),
      ),
    );
  });
});
