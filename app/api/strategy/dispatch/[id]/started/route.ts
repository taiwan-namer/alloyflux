import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticateStrategyActor } from "@/lib/platform-api-auth";
import { markDispatchStarted } from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type DispatchStartedDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User; via: "api_key" | "session" } | null>;
  markDispatchStarted?: typeof markDispatchStarted;
};

/** Cursor／本機代理回報開始：body { phase?: "started" | "executing" }（預設 started＝原子 claim） */
export async function handleDispatchStartedPost(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: DispatchStartedDeps = {},
): Promise<Response> {
  try {
    const proxy = deps.cloudDbProxy ?? cloudDbProxy;
    const proxied = await proxy(req);
    if (proxied) return proxied;
    const authenticate = deps.authenticate ?? authenticateStrategyActor;
    const auth = await authenticate(req);
    if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const { id } = await ctx.params;
    const body = (await req.json().catch(() => ({}))) as { phase?: unknown };
    const phase = body.phase === "executing" ? "executing" : "started";
    const mark = deps.markDispatchStarted ?? markDispatchStarted;
    const result = await mark(auth.user.id, id, phase);
    if (!result.ok) return Response.json({ error: "Not found or not dispatched" }, { status: 404 });
    return Response.json({
      ok: true,
      sessionId: result.sessionId,
      changed: result.changed ?? false,
      phase,
      authorized: result.authorized ?? true,
      spawn: result.spawn ?? true,
      code: result.code ?? "OK",
      note: result.note ?? null,
      pathBinding: result.pathBinding ?? null,
      serverStartedAt: result.serverStartedAt ?? null,
      currentSettingsVersion: result.currentSettingsVersion ?? null,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[dispatch/started]", message);
    return Response.json({ error: message.slice(0, 300) }, { status: 500 });
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleDispatchStartedPost(req, ctx);
}
