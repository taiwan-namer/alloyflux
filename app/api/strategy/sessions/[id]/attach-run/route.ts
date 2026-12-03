import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticatePlatformApiKey } from "@/lib/platform-api-auth";
import {
  attachRunToSession,
  createStrategyRun,
  getStrategySession,
  listRunsForSession,
  updateStrategySession,
} from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type AttachRunDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User; keyHint: string } | null>;
  getStrategySession?: typeof getStrategySession;
  attachRunToSession?: typeof attachRunToSession;
  createStrategyRun?: typeof createStrategyRun;
  updateStrategySession?: typeof updateStrategySession;
  listRunsForSession?: typeof listRunsForSession;
};

/**
 * 把既有 run 掛到會議室，或直接上傳一份新 run 並掛上。
 * Body: { runId } 或 { profileId, summary, reviewExcerpt, metrics, ... }
 */
export async function handleAttachRunPost(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: AttachRunDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticatePlatformApiKey;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { id: sessionId } = await ctx.params;
  const getSession = deps.getStrategySession ?? getStrategySession;
  const session = await getSession(auth.user.id, sessionId);
  if (!session) return Response.json({ error: "Not found" }, { status: 404 });

  const body = (await req.json().catch(() => ({}))) as {
    runId?: string;
    profileId?: string;
    strategyVersion?: string;
    gitCommit?: string;
    summary?: Record<string, unknown>;
    reviewExcerpt?: string;
    metrics?: Record<string, unknown>;
  };

  const attach = deps.attachRunToSession ?? attachRunToSession;
  const createRun = deps.createStrategyRun ?? createStrategyRun;
  const updateSession = deps.updateStrategySession ?? updateStrategySession;
  const listRuns = deps.listRunsForSession ?? listRunsForSession;

  let runId = body.runId?.trim() || "";
  if (runId) {
    const ok = await attach(auth.user.id, sessionId, runId);
    if (!ok) return Response.json({ error: "run not found" }, { status: 404 });
  } else {
    const created = await createRun({
      userId: auth.user.id,
      profileId: body.profileId || session.profileId,
      strategyVersion: body.strategyVersion || session.strategyVersion,
      gitCommit: body.gitCommit,
      summary: body.summary,
      reviewExcerpt: body.reviewExcerpt,
      metrics: body.metrics,
      sessionId,
    });
    runId = created.id;
  }

  if (session.status === "collecting") {
    await updateSession(auth.user.id, sessionId, { status: "reviewing" });
  }

  const runs = await listRuns(auth.user.id, sessionId, 10);
  const updated = await getSession(auth.user.id, sessionId);
  return Response.json({ runId, session: updated, runs });
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleAttachRunPost(req, ctx);
}
