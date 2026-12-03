import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticatePlatformApiKey } from "@/lib/platform-api-auth";
import { createRetro, listRetros, listStrategyPlans, listStrategyRuns } from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type RetrosRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User; keyHint: string } | null>;
  listRetros?: typeof listRetros;
  createRetro?: typeof createRetro;
  listStrategyRuns?: typeof listStrategyRuns;
  listStrategyPlans?: typeof listStrategyPlans;
};

export async function handleRetrosGet(
  req: Request,
  deps: RetrosRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticatePlatformApiKey;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const url = new URL(req.url);
  const limit = Number(url.searchParams.get("limit") || "10");
  const list = deps.listRetros ?? listRetros;
  return Response.json({ retros: await list(auth.user.id, limit) });
}

export async function handleRetrosPost(
  req: Request,
  deps: RetrosRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticatePlatformApiKey;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    windowHours?: number;
    summary?: Record<string, unknown>;
    nextHypotheses?: unknown[];
    auto?: boolean;
  };

  const listRuns = deps.listStrategyRuns ?? listStrategyRuns;
  const listPlans = deps.listStrategyPlans ?? listStrategyPlans;
  const create = deps.createRetro ?? createRetro;

  let summary = body.summary;
  let nextHypotheses = body.nextHypotheses;
  if (body.auto || !summary) {
    const runs = await listRuns(auth.user.id, 50);
    const plans = await listPlans(auth.user.id, { limit: 50 });
    const windowMs = (body.windowHours ?? 12) * 3600_000;
    const since = Date.now() - windowMs;
    const recentRuns = runs.filter((r) => r.createdAt >= since);
    const recentPlans = plans.filter((p) => p.createdAt >= since);
    const byStatus: Record<string, number> = {};
    for (const p of recentPlans) {
      byStatus[p.status] = (byStatus[p.status] || 0) + 1;
    }
    summary = {
      windowHours: body.windowHours ?? 12,
      runs: recentRuns.length,
      plans: recentPlans.length,
      planStatus: byStatus,
      latestRunIds: recentRuns.slice(0, 5).map((r) => r.id),
      ...(body.summary || {}),
    };
    if (!nextHypotheses) {
      nextHypotheses = recentPlans
        .filter((p) => p.status === "accepted" || p.status === "rejected")
        .flatMap((p) => (Array.isArray(p.hypotheses) ? p.hypotheses : []))
        .slice(0, 5);
    }
  }

  const created = await create({
    userId: auth.user.id,
    windowHours: body.windowHours ?? 12,
    summary,
    nextHypotheses,
  });
  return Response.json({ retro: { id: created.id, summary, nextHypotheses } });
}

export async function GET(req: Request) {
  return handleRetrosGet(req);
}

export async function POST(req: Request) {
  return handleRetrosPost(req);
}
