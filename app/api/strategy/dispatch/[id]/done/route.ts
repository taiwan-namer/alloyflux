import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticateStrategyActor } from "@/lib/platform-api-auth";
import { markDispatchDone } from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type DispatchDoneDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User; via: "api_key" | "session" } | null>;
  markDispatchDone?: typeof markDispatchDone;
};

/** Cursor 回報完成：body { note?: string } */
export async function handleDispatchDonePost(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: DispatchDoneDeps = {},
): Promise<Response> {
  try {
    const proxy = deps.cloudDbProxy ?? cloudDbProxy;
    const proxied = await proxy(req);
    if (proxied) return proxied;
    const authenticate = deps.authenticate ?? authenticateStrategyActor;
    const auth = await authenticate(req);
    if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const { id } = await ctx.params;
    const body = (await req.json().catch(() => ({}))) as { note?: unknown };
    const mark = deps.markDispatchDone ?? markDispatchDone;
    const result = await mark(auth.user.id, id, typeof body.note === "string" ? body.note : "");
    if (!result.ok) return Response.json({ error: "Not found or not dispatched" }, { status: 404 });
    return Response.json({
      ok: true,
      sessionId: result.sessionId,
      pauseState: result.pauseState,
      affectsCurrentPackage: Boolean(result.affectsCurrentPackage),
      triggers: result.triggers ?? 0,
      affinityReason: result.affinityReason ?? null,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[dispatch/done]", message);
    return Response.json({ error: message.slice(0, 300) }, { status: 500 });
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleDispatchDonePost(req, ctx);
}
