import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticateStrategyActorId } from "@/lib/platform-api-auth";
import {
  AUTOPILOT_MAX_STREAK,
  getSessionSyncMeta,
  getStrategySession,
  readSessionSyncMetaExtras,
  listRunsForSessionBrief,
  listSessionDispatch,
  listSessionMessagesAfter,
  listSessionMessagesPage,
  listSessionReports,
  STRATEGY_LIMITS,
} from "@/lib/strategy-loop";

export const dynamic = "force-dynamic";

const SYNC_AFTER_MAX = 50;

export type SessionSyncGetDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: typeof authenticateStrategyActorId;
  getSessionSyncMeta?: typeof getSessionSyncMeta;
  getStrategySession?: typeof getStrategySession;
  listSessionMessagesPage?: typeof listSessionMessagesPage;
  listSessionMessagesAfter?: typeof listSessionMessagesAfter;
  listRunsForSessionBrief?: typeof listRunsForSessionBrief;
  listSessionReports?: typeof listSessionReports;
  listSessionDispatch?: typeof listSessionDispatch;
  readSessionSyncMetaExtras?: typeof readSessionSyncMetaExtras;
};

/** 輕量增量同步：GET /api/strategy/sessions/[id]/sync?since=<ms>&count=<n> */
export async function handleSessionSyncGet(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: SessionSyncGetDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActorId;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await ctx.params;
  const url = new URL(req.url);
  const rawSince = url.searchParams.get("since");
  const since = rawSince == null || rawSince === "" ? 0 : Number(rawSince);
  if (!Number.isFinite(since) || since < 0) {
    return Response.json({ error: "since must be a non-negative number" }, { status: 400 });
  }
  const rawCount = url.searchParams.get("count");
  const clientCount = rawCount == null || rawCount === "" ? null : Number(rawCount);
  if (clientCount != null && (!Number.isFinite(clientCount) || clientCount < 0)) {
    return Response.json({ error: "count must be a non-negative number" }, { status: 400 });
  }

  const getMeta = deps.getSessionSyncMeta ?? getSessionSyncMeta;
  const meta = await getMeta(auth.userId, id);
  if (!meta) return Response.json({ error: "Not found" }, { status: 404 });

  const watermarkAdvanced = !(since > 0 && meta.maxUpdatedAt <= since);
  const countChanged = clientCount != null && clientCount !== meta.messageCount;
  const changed = watermarkAdvanced || countChanged;

  if (!changed) {
    return Response.json({
      changed: false,
      updatedAt: meta.maxUpdatedAt,
      sessionUpdatedAt: meta.sessionUpdatedAt,
      workspaceUpdatedAt: meta.workspaceUpdatedAt,
      messageCount: meta.messageCount,
    });
  }

  const getSession = deps.getStrategySession ?? getStrategySession;
  const listMsgs = deps.listSessionMessagesPage ?? listSessionMessagesPage;
  const listAfter = deps.listSessionMessagesAfter ?? listSessionMessagesAfter;
  const listRuns = deps.listRunsForSessionBrief ?? listRunsForSessionBrief;
  const listReports = deps.listSessionReports ?? listSessionReports;
  const listDispatch = deps.listSessionDispatch ?? listSessionDispatch;
  const readExtras = deps.readSessionSyncMetaExtras ?? readSessionSyncMetaExtras;

  // 對話同步不讀 meta。路線圖另載，避免資訊查詢拖住新訊息
  const session = await getSession(auth.userId, id, { omitMeta: true });
  if (!session) return Response.json({ error: "Not found" }, { status: 404 });

  const rawPage = Number(url.searchParams.get("limit") || "5");
  const requested = Number.isFinite(rawPage) ? Math.min(Math.max(Math.floor(rawPage), 1), 8) : 5;
  const grown =
    clientCount != null && clientCount > 0 ? Math.max(0, meta.messageCount - clientCount) : 0;
  const pageLimit =
    grown > 0 && grown <= 8 ? Math.min(8, Math.max(requested, grown + 1)) : requested;
  const after = url.searchParams.get("after");
  const [page, gapFill, runs, reportRows, dispatch, metaExtras] = await Promise.all([
    listMsgs(auth.userId, id, {
      limit: pageLimit,
      skipTotal: true,
    }),
    after ? listAfter(auth.userId, id, after, SYNC_AFTER_MAX) : null,
    listRuns(auth.userId, id, 10),
    listReports(auth.userId, id, 30, { includeContent: false }),
    listDispatch(auth.userId, id, 50),
    readExtras(auth.userId, id),
  ]);
  let messages = page.messages;
  if (gapFill?.messages.length) {
    const byId = new Map(gapFill.messages.map((m) => [m.id, m]));
    for (const m of page.messages) byId.set(m.id, m);
    messages = [...byId.values()].sort((a, b) =>
      a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
  }
  const gap = Boolean(gapFill?.truncated);
  const reports = reportRows.map((r) => ({
    id: r.id,
    requestId: r.requestId,
    kind: r.kind,
    title: r.title,
    chars: r.chars,
    createdAt: r.createdAt,
  }));
  const { meta: _meta, pendingInstructions: _pending, ...lightSession } = session;

  return Response.json({
    changed: true,
    updatedAt: meta.maxUpdatedAt,
    sessionUpdatedAt: meta.sessionUpdatedAt,
    workspaceUpdatedAt: meta.workspaceUpdatedAt,
    messageCount: meta.messageCount,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
    messageTotal: page.total,
    workspaceMemoryNotes: meta.workspaceMemoryNotes,
    session: {
      ...lightSession,
      suggestedAsks: metaExtras.suggestedAsks,
      autopilot: metaExtras.autopilot,
      autopilotStreak: metaExtras.autopilotStreak,
      autopilotMaxStreak: AUTOPILOT_MAX_STREAK,
      runnerExecutor: metaExtras.runnerExecutor,
      runnerTargetDir: metaExtras.runnerTargetDir,
      runnerModel: metaExtras.runnerModel,
    },
    messages,
    gap,
    runs,
    reports,
    dispatch,
    limits: STRATEGY_LIMITS,
  });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleSessionSyncGet(req, ctx);
}
