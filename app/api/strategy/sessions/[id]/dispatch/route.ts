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

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  const auth = await authenticateStrategyActorId(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  if (!(await getStrategySession(auth.userId, id))) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  return Response.json({ items: await listSessionDispatch(auth.userId, id, 100) });
}

/** body: { action: "dispatch" | "reject", ids: string[] } */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  const auth = await authenticateStrategyActorId(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const session = await getStrategySession(auth.userId, id);
  if (!session) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  const body = (await req.json().catch(() => ({}))) as { action?: string; ids?: unknown };
  if (body.action === "clear_dispatched") {
    const closed = await closeAllDispatched(auth.userId, id, "cleared stuck dispatched from web");
    if (closed > 0) await touchSessionUpdatedAt(auth.userId, id);
    return Response.json({
      changed: closed,
      items: await listSessionDispatch(auth.userId, id, 100),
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
  const changed = await decideDispatchItems(auth.userId, id, ids, body.action, session);
  return Response.json({ changed, items: await listSessionDispatch(auth.userId, id, 100) });
}
