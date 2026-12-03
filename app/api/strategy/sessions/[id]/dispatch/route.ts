import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticateStrategyActorId } from "@/lib/platform-api-auth";
import {
  closeAllDispatched,
  decideDispatchItems,
  getStrategySession,
  listSessionDispatch,
  touchSessionUpdatedAt,
} from "@/lib/strategy-loop";

export const dynamic = "force-dynamic";

export type SessionDispatchDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: typeof authenticateStrategyActorId;
  getStrategySession?: typeof getStrategySession;
  listSessionDispatch?: typeof listSessionDispatch;
  closeAllDispatched?: typeof closeAllDispatched;
  decideDispatchItems?: typeof decideDispatchItems;
  touchSessionUpdatedAt?: typeof touchSessionUpdatedAt;
};

export async function handleSessionDispatchGet(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: SessionDispatchDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActorId;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const getSession = deps.getStrategySession ?? getStrategySession;
  const listDispatch = deps.listSessionDispatch ?? listSessionDispatch;
  if (!(await getSession(auth.userId, id))) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  return Response.json({ items: await listDispatch(auth.userId, id, 100) });
}

/** body: { action: "dispatch" | "reject", ids: string[] } */
export async function handleSessionDispatchPost(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: SessionDispatchDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActorId;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const getSession = deps.getStrategySession ?? getStrategySession;
  const listDispatch = deps.listSessionDispatch ?? listSessionDispatch;
  const closeAll = deps.closeAllDispatched ?? closeAllDispatched;
  const decide = deps.decideDispatchItems ?? decideDispatchItems;
  const touch = deps.touchSessionUpdatedAt ?? touchSessionUpdatedAt;
  const session = await getSession(auth.userId, id);
  if (!session) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  const body = (await req.json().catch(() => ({}))) as { action?: string; ids?: unknown };
  if (body.action === "clear_dispatched") {
    const closed = await closeAll(auth.userId, id, "cleared stuck dispatched from web");
    if (closed > 0) await touch(auth.userId, id);
    return Response.json({
      changed: closed,
      items: await listDispatch(auth.userId, id, 100),
    });
  }
  if (body.action !== "dispatch" && body.action !== "reject") {
    return Response.json(
      { error: "action must be dispatch, reject, or clear_dispatched" },
      { status: 400 },
    );
  }
  if (body.action === "dispatch" && session.pauseState !== "none") {
    return Response.json(
      {
        error: "會議室目前處於暫停狀態，無法派送指令，請先恢復執行。",
        code: "SESSION_PAUSED",
        pauseState: session.pauseState,
      },
      { status: 409 },
    );
  }
  const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [];
  if (!ids.length) return Response.json({ error: "ids required" }, { status: 400 });
  const changed = await decide(auth.userId, id, ids, body.action, session);
  return Response.json({ changed, items: await listDispatch(auth.userId, id, 100) });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleSessionDispatchGet(req, ctx);
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleSessionDispatchPost(req, ctx);
}
