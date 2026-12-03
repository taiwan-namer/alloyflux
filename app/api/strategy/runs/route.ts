import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticatePlatformApiKey } from "@/lib/platform-api-auth";
import {
  createStrategyRun,
  getStrategySession,
  listStrategyRuns,
} from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type StrategyRunsRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User; keyHint: string } | null>;
  listStrategyRuns?: typeof listStrategyRuns;
  createStrategyRun?: typeof createStrategyRun;
  getStrategySession?: typeof getStrategySession;
};

export async function handleStrategyRunsGet(
  req: Request,
  deps: StrategyRunsRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticatePlatformApiKey;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const url = new URL(req.url);
  const limit = Number(url.searchParams.get("limit") || "20");
  const list = deps.listStrategyRuns ?? listStrategyRuns;
  const runs = await list(auth.user.id, limit);
  return Response.json({ runs });
}

/**
 * POST /api/strategy/runs
 * F10：若帶 sessionId，必須通過 getStrategySession(userId, sessionId) 歸屬檢查。
 */
export async function handleStrategyRunsPost(
  req: Request,
  deps: StrategyRunsRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticatePlatformApiKey;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    profileId?: string;
    strategyVersion?: string;
    gitCommit?: string;
    summary?: Record<string, unknown>;
    reviewExcerpt?: string;
    metrics?: Record<string, unknown>;
    sessionId?: string;
  };

  const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  if (sessionId) {
    const getSession = deps.getStrategySession ?? getStrategySession;
    const owned = await getSession(auth.user.id, sessionId);
    if (!owned) return Response.json({ error: "Not found" }, { status: 404 });
  }

  const create = deps.createStrategyRun ?? createStrategyRun;
  const run = await create({
    userId: auth.user.id,
    profileId: body.profileId,
    strategyVersion: body.strategyVersion,
    gitCommit: body.gitCommit,
    summary: body.summary,
    reviewExcerpt: body.reviewExcerpt,
    metrics: body.metrics,
    sessionId: sessionId || undefined,
  });
  return Response.json({ run });
}

export async function GET(req: Request) {
  return handleStrategyRunsGet(req);
}

export async function POST(req: Request) {
  return handleStrategyRunsPost(req);
}
