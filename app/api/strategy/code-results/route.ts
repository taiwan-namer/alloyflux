import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticatePlatformApiKey } from "@/lib/platform-api-auth";
import { createCodeResult, getStrategyPlan } from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type CodeResultsDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User; keyHint: string } | null>;
  getStrategyPlan?: typeof getStrategyPlan;
  createCodeResult?: typeof createCodeResult;
};

export async function handleCodeResultsPost(
  req: Request,
  deps: CodeResultsDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticatePlatformApiKey;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    planId?: string;
    summary?: string;
    filesChanged?: string[];
    checksOk?: boolean;
    notes?: string;
  };
  if (!body.planId) {
    return Response.json({ error: "planId required" }, { status: 400 });
  }
  const getPlan = deps.getStrategyPlan ?? getStrategyPlan;
  const plan = await getPlan(auth.user.id, body.planId);
  if (!plan) return Response.json({ error: "Plan not found" }, { status: 404 });

  const create = deps.createCodeResult ?? createCodeResult;
  const created = await create({
    userId: auth.user.id,
    planId: body.planId,
    summary: body.summary,
    filesChanged: body.filesChanged,
    checksOk: body.checksOk,
    notes: body.notes,
  });
  const updated = await getPlan(auth.user.id, body.planId);
  return Response.json({ result: { id: created.id }, plan: updated });
}

export async function POST(req: Request) {
  return handleCodeResultsPost(req);
}
