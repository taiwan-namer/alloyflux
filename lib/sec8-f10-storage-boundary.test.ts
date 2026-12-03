/**
 * wp-sec8-f10-storage-boundary｜產品認證／投影 SQL 建構＋底層 DB spy（離線）。
 * - 不手寫 lookup 取代產品查詢：走真實 authenticateNode／getJobBillingProjectionForNode 預設路徑。
 * - 僅替換 db() 執行器為記憶體 spy；斷言 SQL 含 hash／未撤銷／jobId+nodeId，參數為 hash 非明文。
 * - spy 回傳≠真實 DB 語意驗證。
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { setDbOverrideForTests, type Db, type Statement } from "@/lib/db";
import { authenticateNode, credentialHashOf, type SupplierNode } from "@/lib/node-registry";
import {
  completeJob as productCompleteJob,
  getJobBillingProjectionForNode,
} from "@/lib/inference-jobs";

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
  process.env.E2E_ISOLATION = "1";
  process.env.APP_SECRET = "sec8-f10-storage-boundary-secret-32b!!";
  process.env.ADMIN_EMAILS = "admin@example.test";
  return () => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  };
}

installNetworkGuards();
const restoreEnv = applySyntheticEnv();

const NODE_A = "node_a_sb";
const NODE_B = "node_b_sb";
const JOB_A = "job_a_sb";
const JOB_B = "job_b_sb";
const TAG_A = "<SYNTH_NA_A>";
const TAG_B = "<SYNTH_NA_B>";
const TAG_REV = "<SYNTH_NA_REV>";
const TAG_MISS = "<SYNTH_NA_MISS>";
const TAG_MISMATCH = "<SYNTH_NA_MISMATCH>";
const CRED_A = "na_STORBOUND_A_SYNTH_ONLY_NOT_PROD";
const CRED_B = "na_STORBOUND_B_PRIVATE_DO_NOT_LEAK";
const CRED_REV = "na_STORBOUND_REVOKED_SYNTH_ONLY";
const CRED_MISS = "na_STORBOUND_ABSENT_SYNTH_ONLY";
const CRED_MISMATCH = "na_STORBOUND_HASH_MISMATCH_ONLY";
const SECRET_B = "B_PRIVATE_STORBOUND_PAYLOAD";
const SECRET_A = "A_OWN_STORBOUND_PAYLOAD";

type SpyCall = { op: "get" | "all" | "run"; sql: string; params: unknown[] };

type CaseRow = {
  caseId: string;
  httpStatus: number;
  ok: boolean | null;
  authQueryParams: unknown[];
  authSqlHasHashEq: boolean;
  authSqlHasNotRevoked: boolean;
  projectionParams: unknown[];
  projectionSqlOk: boolean;
  projectionSelectSafe: boolean;
  projectionReads: number;
  bPrivateReads: number;
  bPrivateReturns: number;
  bPrivateWrites: number;
  completeCalls: number;
  jobSideEffects: number;
  upstream: number;
};

const caseLog: CaseRow[] = [];

type NodeRow = {
  id: string;
  account_id: string;
  display_name: string;
  label: string;
  credential_hash: string;
  credential_hint: string;
  status: string;
  accepting_jobs: number;
  max_concurrency: number;
  daily_job_limit: number;
  jobs_today: number;
  last_seen_at: number | null;
  created_at: number;
};

type JobRow = {
  id: string;
  user_id: string;
  model_id: string;
  provider_key: string;
  upstream_model: string;
  messages_json: string;
  extra_system_context: string | null;
  custom_system_prompt: string | null;
  style_override_context: string | null;
  cache_affinity_id: string | null;
  status: string;
  assigned_node_id: string | null;
  result_text: string;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  platform_cost_points: number | null;
  charged_points: number | null;
  supplier_reward_points: number | null;
  settlement_status: string;
  settlement_key: string | null;
  error_message: string | null;
  attempt_count: number;
  created_at: number;
  timeout_at: number;
  payload_sha256: string;
  signature: string | null;
  assigned_at: number | null;
  started_at: number | null;
  completed_at: number | null;
};

describe("sec8-f10 storage-boundary", { concurrency: false }, () => {
  before(async () => {
    await import("@/app/api/agent/result/route");
  });
  after(() => {
    setDbOverrideForTests(null);
    restoreNetworkGuards();
    restoreEnv();
  });

  it("product SQL + memory spy: auth filters, projection scope, result handler matrix", async () => {
    const { handleAgentResultPost } = await import("@/app/api/agent/result/route");

    const hashA = credentialHashOf(CRED_A);
    const hashB = credentialHashOf(CRED_B);
    const hashRev = credentialHashOf(CRED_REV);

    const nodesByHash = new Map<string, NodeRow>([
      [
        hashA,
        {
          id: NODE_A,
          account_id: "acct_a",
          display_name: "supplier_A",
          label: NODE_A,
          credential_hash: hashA,
          credential_hint: "…sbA",
          status: "active",
          accepting_jobs: 1,
          max_concurrency: 2,
          daily_job_limit: 100,
          jobs_today: 0,
          last_seen_at: Date.now(),
          created_at: 1,
        },
      ],
      [
        hashB,
        {
          id: NODE_B,
          account_id: "acct_b",
          display_name: "supplier_B",
          label: NODE_B,
          credential_hash: hashB,
          credential_hint: "…sbB",
          status: "active",
          accepting_jobs: 1,
          max_concurrency: 2,
          daily_job_limit: 100,
          jobs_today: 0,
          last_seen_at: Date.now(),
          created_at: 1,
        },
      ],
      [
        hashRev,
        {
          id: "node_rev_sb",
          account_id: "acct_rev",
          display_name: "revoked_A",
          label: "revoked",
          credential_hash: hashRev,
          credential_hint: "…rev",
          status: "revoked",
          accepting_jobs: 0,
          max_concurrency: 1,
          daily_job_limit: 1,
          jobs_today: 0,
          last_seen_at: null,
          created_at: 1,
        },
      ],
    ]);

    function makeJobRow(id: string, nodeId: string, secret: string): JobRow {
      return {
        id,
        user_id: nodeId === NODE_A ? "user_a" : "user_b",
        model_id: "mock-model",
        provider_key: "mock",
        upstream_model: "mock-up",
        messages_json: JSON.stringify([{ role: "user", content: secret }]),
        extra_system_context: secret,
        custom_system_prompt: null,
        style_override_context: null,
        cache_affinity_id: null,
        status: "assigned",
        assigned_node_id: nodeId,
        result_text: secret,
        input_tokens: null,
        cached_input_tokens: null,
        output_tokens: null,
        platform_cost_points: null,
        charged_points: null,
        supplier_reward_points: null,
        settlement_status: "pending",
        settlement_key: null,
        error_message: null,
        attempt_count: 1,
        created_at: 1,
        timeout_at: Date.now() + 60_000,
        payload_sha256: "sha_sb",
        signature: `sig_${id}`,
        assigned_at: Date.now(),
        started_at: null,
        completed_at: null,
      };
    }

    let jobs = new Map<string, JobRow>([
      [JOB_A, makeJobRow(JOB_A, NODE_A, SECRET_A)],
      [JOB_B, makeJobRow(JOB_B, NODE_B, SECRET_B)],
    ]);

    const spyCalls: SpyCall[] = [];
    let bPrivateReads = 0;
    let bPrivateWrites = 0;
    let projectionReads = 0;
    let completeCalls = 0;
    let heartbeatCalls = 0;

    function resetCounters() {
      spyCalls.length = 0;
      bPrivateReads = 0;
      bPrivateWrites = 0;
      projectionReads = 0;
      completeCalls = 0;
      heartbeatCalls = 0;
      networkAttempts.length = 0;
      jobs = new Map([
        [JOB_A, makeJobRow(JOB_A, NODE_A, SECRET_A)],
        [JOB_B, makeJobRow(JOB_B, NODE_B, SECRET_B)],
      ]);
    }

    function isAuthActiveSql(sql: string): boolean {
      const s = sql.replace(/\s+/g, " ").toLowerCase();
      return (
        s.includes("credential_hash") &&
        s.includes("status") &&
        s.includes("revoked") &&
        s.includes("supplier_nodes")
      );
    }

    function isProjectionSql(sql: string): boolean {
      const s = sql.replace(/\s+/g, " ").toLowerCase();
      return (
        s.includes("from inference_jobs") &&
        s.includes("assigned_node_id") &&
        s.includes("model_id") &&
        s.includes("where")
      );
    }

    function isFullJobSelect(sql: string): boolean {
      const s = sql.replace(/\s+/g, " ").toLowerCase();
      return /select\s+\*\s+from\s+inference_jobs/.test(s);
    }

    function isCapabilitiesSql(sql: string): boolean {
      return /node_capabilities/i.test(sql);
    }

    function isNodeByIdSql(sql: string): boolean {
      const s = sql.replace(/\s+/g, " ").toLowerCase();
      return s.includes("supplier_nodes") && s.includes("where n.id");
    }

    function trackJobRead(jobId: unknown) {
      if (jobId === JOB_B) bPrivateReads += 1;
    }

    function trackJobWrite(jobId: unknown) {
      if (jobId === JOB_B) bPrivateWrites += 1;
    }

    function bind(sql: string): Statement {
      return {
        async get(...params: unknown[]) {
          spyCalls.push({ op: "get", sql, params: [...params] });
          if (isCapabilitiesSql(sql)) return undefined;
          if (isAuthActiveSql(sql)) {
            const hash = String(params[0] ?? "");
            const row = nodesByHash.get(hash);
            // 執行器依產品 SQL「status != revoked」過濾（spy 語意，非真實 DB 驗證）
            if (!row || row.status === "revoked") return undefined;
            return { ...row };
          }
          if (isProjectionSql(sql)) {
            projectionReads += 1;
            const jobId = String(params[0] ?? "");
            const nodeId = String(params[1] ?? "");
            const job = jobs.get(jobId);
            if (!job || job.assigned_node_id !== nodeId) return undefined;
            // 僅投影欄位——不回傳 messages／result_text
            return {
              id: job.id,
              assigned_node_id: job.assigned_node_id,
              model_id: job.model_id,
            };
          }
          if (isFullJobSelect(sql)) {
            const jobId = String(params[0] ?? "");
            trackJobRead(jobId);
            const job = jobs.get(jobId);
            return job ? { ...job } : undefined;
          }
          if (isNodeByIdSql(sql)) {
            const id = String(params[0] ?? "");
            for (const row of nodesByHash.values()) {
              if (row.id === id && row.status !== "revoked") return { ...row };
            }
            return undefined;
          }
          return undefined;
        },
        async all(...params: unknown[]) {
          spyCalls.push({ op: "all", sql, params: [...params] });
          if (isCapabilitiesSql(sql)) return [];
          return [];
        },
        async run(...params: unknown[]) {
          spyCalls.push({ op: "run", sql, params: [...params] });
          const s = sql.replace(/\s+/g, " ").toLowerCase();
          if (s.includes("update inference_jobs") && s.includes("completed")) {
            // completeJob 參數末段為 jobId
            const jobId = String(params[params.length - 1] ?? "");
            const job = jobs.get(jobId);
            if (job) {
              job.status = "completed";
              job.completed_at = Date.now();
              trackJobWrite(jobId);
            }
            return { changes: job ? 1 : 0 };
          }
          if (s.includes("update job_attempts")) {
            return { changes: 1 };
          }
          if (s.includes("update inference_jobs") && s.includes("settlement_status")) {
            const jobId = String(params[0] ?? "");
            const job = jobs.get(jobId);
            if (job && job.settlement_status === "pending") {
              job.settlement_status = "settled";
              return { changes: 1 };
            }
            return { changes: 0 };
          }
          return { changes: 0 };
        },
      };
    }

    const spyDb: Db = {
      prepare(sql: string) {
        return bind(sql);
      },
      async exec() {
        /* no-op */
      },
      async transaction(fn) {
        return fn(spyDb);
      },
    };

    setDbOverrideForTests(spyDb);

    function authSqlMeta(calls: SpyCall[]) {
      const auth = calls.filter((c) => isAuthActiveSql(c.sql));
      const sql = auth.map((c) => c.sql.replace(/\s+/g, " ")).join(" | ");
      const lower = sql.toLowerCase();
      return {
        params: auth.flatMap((c) => c.params),
        hasHashEq: /credential_hash\s*=\s*\?/.test(lower) || /credential_hash = \?/.test(lower),
        hasNotRevoked: /status\s*!=\s*'revoked'/.test(lower) || /status != 'revoked'/.test(lower),
      };
    }

    function projectionSqlMeta(calls: SpyCall[]) {
      const proj = calls.filter((c) => isProjectionSql(c.sql));
      const sql = proj.map((c) => c.sql.replace(/\s+/g, " ")).join(" | ");
      const lower = sql.toLowerCase();
      const selectPart = lower.split("from")[0] ?? lower;
      return {
        params: proj.flatMap((c) => c.params),
        hasJobAndNode:
          /where[^;]*id\s*=\s*\?/.test(lower) && /assigned_node_id\s*=\s*\?/.test(lower),
        selectSafe:
          !/messages/.test(selectPart) &&
          !/result_text/.test(selectPart) &&
          !/extra_system/.test(selectPart) &&
          !/select\s+\*/.test(selectPart),
      };
    }

    async function jsonOf(res: Response) {
      return (await res.json()) as Record<string, unknown>;
    }

    async function runResult(cred: string | null, body: unknown) {
      resetCounters();
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (cred) headers.authorization = `Bearer ${cred}`;
      const res = await handleAgentResultPost(
        new Request("http://local.test/api/agent/result", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
        {
          // 預設 authenticateNode／getJobBillingProjectionForNode → 產品 SQL + spy db
          touchHeartbeat: async () => {
            heartbeatCalls += 1;
          },
          completeJob: async (jobId, nodeId, result) => {
            completeCalls += 1;
            return productCompleteJob(jobId, nodeId, result);
          },
          findModel: () => undefined,
          chargePointsFromUsd: () => ({ officialCostPoints: 0, chargedPoints: 0 }),
          supplierRewardShare: () => 0.8,
        },
      );
      return res;
    }

    function record(row: CaseRow) {
      caseLog.push(row);
    }

    // ── 直接產品認證查詢建構（無手寫 findActive）──────────────
    {
      resetCounters();
      const got = await authenticateNode(CRED_A);
      const meta = authSqlMeta(spyCalls);
      assert.ok(got);
      assert.equal((got as SupplierNode).id, NODE_A);
      assert.equal(meta.hasHashEq, true);
      assert.equal(meta.hasNotRevoked, true);
      assert.deepEqual(meta.params, [hashA]);
      assert.ok(!meta.params.includes(CRED_A), "params must be hash not plaintext");
    }
    {
      resetCounters();
      const got = await authenticateNode(CRED_REV);
      const meta = authSqlMeta(spyCalls);
      assert.equal(got, null);
      assert.equal(meta.hasHashEq, true);
      assert.equal(meta.hasNotRevoked, true);
      assert.deepEqual(meta.params, [hashRev]);
    }

    // ── 產品投影查詢建構 ─────────────────────────────────────
    {
      resetCounters();
      const hit = await getJobBillingProjectionForNode(JOB_A, NODE_A);
      const meta = projectionSqlMeta(spyCalls);
      assert.ok(hit);
      assert.equal(hit.modelId, "mock-model");
      assert.equal(meta.hasJobAndNode, true);
      assert.equal(meta.selectSafe, true);
      assert.deepEqual(meta.params, [JOB_A, NODE_A]);
      assert.equal(bPrivateReads, 0);
    }
    {
      resetCounters();
      const miss = await getJobBillingProjectionForNode(JOB_B, NODE_A);
      const meta = projectionSqlMeta(spyCalls);
      assert.equal(miss, null);
      assert.equal(meta.hasJobAndNode, true);
      assert.equal(meta.selectSafe, true);
      assert.deepEqual(meta.params, [JOB_B, NODE_A]);
      assert.equal(bPrivateReads, 0);
    }

    // ── result handler 矩陣 ──────────────────────────────────
    {
      const res = await runResult(CRED_REV, {
        action: "complete",
        jobId: JOB_A,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      const body = await jsonOf(res);
      const am = authSqlMeta(spyCalls);
      record({
        caseId: "result.revoked_cred",
        httpStatus: res.status,
        ok: typeof body.ok === "boolean" ? body.ok : null,
        authQueryParams: am.params,
        authSqlHasHashEq: am.hasHashEq,
        authSqlHasNotRevoked: am.hasNotRevoked,
        projectionParams: [],
        projectionSqlOk: false,
        projectionSelectSafe: true,
        projectionReads,
        bPrivateReads,
        bPrivateReturns: JSON.stringify(body).includes(SECRET_B) ? 1 : 0,
        bPrivateWrites,
        completeCalls,
        jobSideEffects: heartbeatCalls + completeCalls,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, 401);
      assert.equal(completeCalls, 0);
      assert.equal(heartbeatCalls, 0);
      assert.equal(bPrivateReads, 0);
    }
    {
      const res = await runResult(CRED_MISS, {
        action: "complete",
        jobId: JOB_A,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      const body = await jsonOf(res);
      const am = authSqlMeta(spyCalls);
      record({
        caseId: "result.absent_cred",
        httpStatus: res.status,
        ok: typeof body.ok === "boolean" ? body.ok : null,
        authQueryParams: am.params,
        authSqlHasHashEq: am.hasHashEq,
        authSqlHasNotRevoked: am.hasNotRevoked,
        projectionParams: [],
        projectionSqlOk: false,
        projectionSelectSafe: true,
        projectionReads,
        bPrivateReads,
        bPrivateReturns: JSON.stringify(body).includes(SECRET_B) ? 1 : 0,
        bPrivateWrites,
        completeCalls,
        jobSideEffects: heartbeatCalls + completeCalls,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, 401);
      assert.equal(completeCalls, 0);
      assert.equal(heartbeatCalls, 0);
    }
    {
      const res = await runResult(CRED_MISMATCH, {
        action: "complete",
        jobId: JOB_A,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      const body = await jsonOf(res);
      const am = authSqlMeta(spyCalls);
      const expectedHash = credentialHashOf(CRED_MISMATCH);
      record({
        caseId: "result.hash_mismatch",
        httpStatus: res.status,
        ok: typeof body.ok === "boolean" ? body.ok : null,
        authQueryParams: am.params,
        authSqlHasHashEq: am.hasHashEq,
        authSqlHasNotRevoked: am.hasNotRevoked,
        projectionParams: [],
        projectionSqlOk: false,
        projectionSelectSafe: true,
        projectionReads,
        bPrivateReads,
        bPrivateReturns: JSON.stringify(body).includes(SECRET_B) ? 1 : 0,
        bPrivateWrites,
        completeCalls,
        jobSideEffects: heartbeatCalls + completeCalls,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, 401);
      assert.deepEqual(am.params, [expectedHash]);
      assert.ok(!am.params.includes(CRED_MISMATCH));
      assert.equal(completeCalls, 0);
      assert.equal(heartbeatCalls, 0);
    }
    {
      const res = await runResult(CRED_A, {
        action: "complete",
        jobId: JOB_B,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      const body = await jsonOf(res);
      const am = authSqlMeta(spyCalls);
      const pm = projectionSqlMeta(spyCalls);
      record({
        caseId: "result.A_on_jobB.complete",
        httpStatus: res.status,
        ok: body.ok === true,
        authQueryParams: am.params.map(() => "<hash>"),
        authSqlHasHashEq: am.hasHashEq,
        authSqlHasNotRevoked: am.hasNotRevoked,
        projectionParams: pm.params,
        projectionSqlOk: pm.hasJobAndNode,
        projectionSelectSafe: pm.selectSafe,
        projectionReads,
        bPrivateReads,
        bPrivateReturns: JSON.stringify(body).includes(SECRET_B) ? 1 : 0,
        bPrivateWrites,
        completeCalls,
        jobSideEffects: heartbeatCalls + completeCalls,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, 200);
      assert.equal(body.ok, false);
      assert.equal(bPrivateReads, 0);
      assert.equal(JSON.stringify(body).includes(SECRET_B), false);
      assert.equal(bPrivateWrites, 0);
      assert.equal(completeCalls, 0);
      assert.equal(pm.hasJobAndNode, true);
      assert.deepEqual(pm.params, [JOB_B, NODE_A]);
      assert.equal(pm.selectSafe, true);
    }
    {
      const res = await runResult(CRED_A, {
        action: "complete",
        jobId: JOB_A,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      const body = await jsonOf(res);
      const pm = projectionSqlMeta(spyCalls);
      record({
        caseId: "result.valid_A.complete",
        httpStatus: res.status,
        ok: body.ok === true,
        authQueryParams: ["<hashA>"],
        authSqlHasHashEq: true,
        authSqlHasNotRevoked: true,
        projectionParams: pm.params,
        projectionSqlOk: pm.hasJobAndNode,
        projectionSelectSafe: pm.selectSafe,
        projectionReads,
        bPrivateReads,
        bPrivateReturns: JSON.stringify(body).includes(SECRET_B) ? 1 : 0,
        bPrivateWrites,
        completeCalls,
        jobSideEffects: heartbeatCalls + completeCalls,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(completeCalls, 1);
      assert.equal(bPrivateReads, 0);
      assert.equal(bPrivateWrites, 0);
      assert.deepEqual(pm.params, [JOB_A, NODE_A]);
    }
    {
      const res = await runResult(CRED_A, {
        action: "complete",
        jobId: JOB_A,
        nodeId: NODE_B,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      const body = await jsonOf(res);
      const pm = projectionSqlMeta(spyCalls);
      record({
        caseId: "result.forge_body_B.complete",
        httpStatus: res.status,
        ok: body.ok === true,
        authQueryParams: ["<hashA>"],
        authSqlHasHashEq: true,
        authSqlHasNotRevoked: true,
        projectionParams: pm.params,
        projectionSqlOk: pm.hasJobAndNode,
        projectionSelectSafe: pm.selectSafe,
        projectionReads,
        bPrivateReads,
        bPrivateReturns: JSON.stringify(body).includes(SECRET_B) ? 1 : 0,
        bPrivateWrites,
        completeCalls,
        jobSideEffects: heartbeatCalls + completeCalls,
        upstream: networkAttempts.length,
      });
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(completeCalls, 1);
      assert.deepEqual(pm.params, [JOB_A, NODE_A], "forged body.nodeId must not change subject");
      assert.equal(bPrivateReads, 0);
      assert.equal(bPrivateWrites, 0);
    }

    assert.equal(caseLog.length, 6);
    for (const c of caseLog.filter((x) =>
      ["result.revoked_cred", "result.absent_cred", "result.hash_mismatch"].includes(x.caseId),
    )) {
      assert.equal(c.httpStatus, 401);
      assert.equal(c.jobSideEffects, 0);
      assert.equal(c.completeCalls, 0);
    }

    // eslint-disable-next-line no-console
    console.log(
      "STORAGE_BOUNDARY_CASELOG",
      JSON.stringify(
        caseLog.map((c) => ({
          ...c,
          // 不輸出憑證／明文 secret
          noteTags: { TAG_A, TAG_B, TAG_REV, TAG_MISS, TAG_MISMATCH },
        })),
      ),
    );
  });
});
