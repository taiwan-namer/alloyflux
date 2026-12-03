import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticatePlatformApiKey } from "@/lib/platform-api-auth";
import {
  createStrategyPlan,
  getStrategyRun,
  listStrategyPlans,
  type StrategyPlanStatus,
} from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type StrategyPlansRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User; keyHint: string } | null>;
  listStrategyPlans?: typeof listStrategyPlans;
  getStrategyRun?: typeof getStrategyRun;
  createStrategyPlan?: typeof createStrategyPlan;
};

export async function handleStrategyPlansGet(
  req: Request,
  deps: StrategyPlansRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticatePlatformApiKey;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const status = url.searchParams.get("status") as StrategyPlanStatus | null;
  const limit = Number(url.searchParams.get("limit") || "20");
  const list = deps.listStrategyPlans ?? listStrategyPlans;
  const plans = await list(auth.user.id, {
    status: status || undefined,
    limit,
  });
  return Response.json({ plans });
}

/**
 * POST /api/strategy/plans
 * F10：持久化前以可信身份 getStrategyRun(auth.user.id, runId) 驗證歸屬（不得只信客戶端 userId）。
 */
export async function handleStrategyPlansPost(
  req: Request,
  deps: StrategyPlansRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticatePlatformApiKey;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    runId?: string;
    hypotheses?: unknown[];
    changeRequests?: unknown[];
    acceptance?: unknown[];
    rawAnalysis?: string;
    roundIndex?: number;
    status?: StrategyPlanStatus;
  };
  if (!body.runId) {
    return Response.json({ error: "runId required" }, { status: 400 });
  }

  const getRun = deps.getStrategyRun ?? getStrategyRun;
  const ownedRun = await getRun(auth.user.id, body.runId);
  if (!ownedRun) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  const create = deps.createStrategyPlan ?? createStrategyPlan;
  const created = await create({
    userId: auth.user.id,
    runId: body.runId,
    hypotheses: body.hypotheses,
    changeRequests: body.changeRequests,
    acceptance: body.acceptance,
    rawAnalysis: body.rawAnalysis,
    roundIndex: body.roundIndex,
    status: body.status,
  });
  if (!created) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  return Response.json({ plan: { id: created.id } });
}

export async function GET(req: Request) {
  return handleStrategyPlansGet(req);
}

export async function POST(req: Request) {
  return handleStrategyPlansPost(req);
}
