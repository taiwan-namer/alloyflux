import { authenticateNode, touchHeartbeat } from "@/lib/node-registry";
import type { SupplierNode } from "@/lib/node-registry";
import {
  completeJob,
  failJob,
  getJobBillingProjectionForNode,
  markJobRunning,
  pushJobEvent,
  type JobStreamEvent,
} from "@/lib/inference-jobs";
import { chargePointsFromUsd, findModel } from "@/lib/models";
import { supplierRewardShare } from "@/lib/supplier-settlement";

export const dynamic = "force-dynamic";

function bearer(req: Request): string {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() || "";
}

export type AgentResultDeps = {
  authenticateNode?: (credential: string) => Promise<SupplierNode | null>;
  touchHeartbeat?: typeof touchHeartbeat;
  /** 完整 getJob 不得用於 complete 授權前；保留僅供測試／相容，complete 路徑不呼叫 */
  getJobBillingProjectionForNode?: typeof getJobBillingProjectionForNode;
  markJobRunning?: typeof markJobRunning;
  pushJobEvent?: typeof pushJobEvent;
  failJob?: typeof failJob;
  completeJob?: typeof completeJob;
  findModel?: typeof findModel;
  chargePointsFromUsd?: typeof chargePointsFromUsd;
  supplierRewardShare?: typeof supplierRewardShare;
};

/**
 * 節點回報：event（串流）／complete／fail
 * 平台依 usage 計算點數並冪等結算。
 */
export async function handleAgentResultPost(
  req: Request,
  deps: AgentResultDeps = {},
): Promise<Response> {
  const auth = deps.authenticateNode ?? authenticateNode;
  const heartbeat = deps.touchHeartbeat ?? touchHeartbeat;
  const loadBillingProjection =
    deps.getJobBillingProjectionForNode ?? getJobBillingProjectionForNode;
  const markRunning = deps.markJobRunning ?? markJobRunning;
  const pushEvent = deps.pushJobEvent ?? pushJobEvent;
  const fail = deps.failJob ?? failJob;
  const complete = deps.completeJob ?? completeJob;
  const resolveModel = deps.findModel ?? findModel;
  const charge = deps.chargePointsFromUsd ?? chargePointsFromUsd;
  const rewardShare = deps.supplierRewardShare ?? supplierRewardShare;

  const node = await auth(bearer(req));
  if (!node) return Response.json({ error: "節點憑證無效" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    action?: "event" | "complete" | "fail" | "running";
    jobId?: string;
    event?: JobStreamEvent;
    usage?: {
      inputTokens: number;
      cachedInputTokens?: number;
      outputTokens: number;
      groundingSources?: { title: string; uri: string }[];
      webSearchQueries?: string[];
    };
    platformCostUsd?: number;
    error?: string;
    status?: number;
  };

  if (!body.jobId) return Response.json({ error: "缺少 jobId" }, { status: 400 });
  await heartbeat(node.id, {});

  if (body.action === "running") {
    return Response.json({ ok: await markRunning(body.jobId, node.id) });
  }

  if (body.action === "event") {
    if (!body.event) return Response.json({ error: "缺少 event" }, { status: 400 });
    // 拒絕任意 URL／shell 類 payload
    if (body.event.type === "text" && body.event.text.length > 100_000) {
      return Response.json({ error: "text 過大" }, { status: 413 });
    }
    return Response.json({ ok: await pushEvent(body.jobId, node.id, body.event) });
  }

  if (body.action === "fail") {
    return Response.json({
      ok: await fail(body.jobId, node.id, body.error || "node failed", body.status ?? 500),
    });
  }

  if (body.action === "complete") {
    const sanitizedSources = Array.isArray(body.usage?.groundingSources)
      ? body.usage.groundingSources
          .filter(
            (s): s is {
              title: string;
              uri: string;
              sourceId?: string;
              imageUrl?: string;
              imageAlt?: string;
            } => Boolean(s && typeof s.uri === "string" && /^https?:\/\//i.test(s.uri)),
          )
          .slice(0, 16)
          .map((s) => {
            const out: {
              title: string;
              uri: string;
              sourceId?: string;
              imageUrl?: string;
              imageAlt?: string;
            } = {
              title: String(s.title || s.uri).slice(0, 200),
              uri: s.uri.slice(0, 2048),
            };
            if (typeof s.sourceId === "string" && s.sourceId.trim()) {
              out.sourceId = s.sourceId.trim().slice(0, 128);
            }
            // 可選配圖欄：僅傳遞字串，合法性由 GPT 來源卡契約驗證；不代理、不抓圖
            if (typeof s.imageUrl === "string" && s.imageUrl.trim()) {
              out.imageUrl = s.imageUrl.trim().slice(0, 2048);
            }
            if (typeof s.imageAlt === "string" && s.imageAlt.trim()) {
              out.imageAlt = s.imageAlt.trim().slice(0, 200);
            }
            return out;
          })
      : undefined;
    const sanitizedQueries = Array.isArray(body.usage?.webSearchQueries)
      ? body.usage.webSearchQueries
          .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
          .slice(0, 8)
          .map((q) => q.trim().slice(0, 200))
      : undefined;
    const usage = {
      inputTokens: body.usage?.inputTokens ?? 0,
      cachedInputTokens: body.usage?.cachedInputTokens ?? 0,
      outputTokens: body.usage?.outputTokens ?? 0,
      groundingSources: sanitizedSources?.length ? sanitizedSources : undefined,
      webSearchQueries: sanitizedQueries?.length ? sanitizedQueries : undefined,
    };
    const costUsd =
      typeof body.platformCostUsd === "number"
        ? body.platformCostUsd
        : (usage.inputTokens * 0.1 + usage.outputTokens * 0.4) / 1_000_000;
    // 授權邊界在私密 payload 載入之前：以認證 node.id 做儲存層歸屬篩選（不含 messages／result）
    const projection = await loadBillingProjection(body.jobId, node.id);
    if (!projection) {
      return Response.json({ ok: false });
    }
    const jobModel = resolveModel(projection.modelId);
    const bill = charge(costUsd, jobModel?.tier, jobModel?.effort);
    const supplierRewardPoints =
      Math.round(bill.chargedPoints * rewardShare() * 10000) / 10000;
    return Response.json({
      ok: await complete(body.jobId, node.id, {
        usage,
        platformCostPoints: bill.officialCostPoints,
        chargedPoints: bill.chargedPoints,
        supplierRewardPoints,
      }),
    });
  }

  return Response.json({ error: "未知 action" }, { status: 400 });
}

export async function POST(req: Request) {
  return handleAgentResultPost(req);
}
