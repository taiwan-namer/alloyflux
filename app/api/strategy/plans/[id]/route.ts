import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticatePlatformApiKey } from "@/lib/platform-api-auth";
import {
  getStrategyPlan,
  updateStrategyPlanStatus,
  type StrategyPlanStatus,
} from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

const ALLOWED: StrategyPlanStatus[] = [
  "pending_code",
  "coding",
  "needs_review",
  "accepted",
  "rejected",
  "blocked",
];

export type StrategyPlanByIdDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User; keyHint: string } | null>;
  getStrategyPlan?: typeof getStrategyPlan;
  updateStrategyPlanStatus?: typeof updateStrategyPlanStatus;
};

export async function handleStrategyPlanGet(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: StrategyPlanByIdDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticatePlatformApiKey;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const getPlan = deps.getStrategyPlan ?? getStrategyPlan;
  const plan = await getPlan(auth.user.id, id);
  if (!plan) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ plan });
}

/**
 * PATCH：僅允許 status；body 若帶 runId 一律忽略（不改掛、不新增可更新欄位）。
 */
export async function handleStrategyPlanPatch(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: StrategyPlanByIdDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticatePlatformApiKey;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as {
    status?: StrategyPlanStatus;
    runId?: string;
  };
  // runId 出現時忽略：不改關聯、不 400；僅走既有 status 更新
  if (!body.status || !ALLOWED.includes(body.status)) {
    return Response.json({ error: "Invalid status" }, { status: 400 });
  }
  const update = deps.updateStrategyPlanStatus ?? updateStrategyPlanStatus;
  const ok = await update(auth.user.id, id, body.status);
  if (!ok) return Response.json({ error: "Not found" }, { status: 404 });
  const getPlan = deps.getStrategyPlan ?? getStrategyPlan;
  const plan = await getPlan(auth.user.id, id);
  return Response.json({ plan });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleStrategyPlanGet(req, ctx);
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleStrategyPlanPatch(req, ctx);
}
