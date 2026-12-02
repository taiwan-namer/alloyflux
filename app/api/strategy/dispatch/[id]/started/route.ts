import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticateStrategyActor } from "@/lib/platform-api-auth";
import { markDispatchStarted } from "@/lib/strategy-loop";

export const dynamic = "force-dynamic";

/** Cursor／本機代理回報開始：body { phase?: "started" | "executing" }（預設 started＝原子 claim） */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  const auth = await authenticateStrategyActor(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { phase?: unknown };
  const phase = body.phase === "executing" ? "executing" : "started";
  const result = await markDispatchStarted(auth.user.id, id, phase);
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
}
