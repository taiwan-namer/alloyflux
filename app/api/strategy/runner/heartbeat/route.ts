import { cloudDbProxy } from "@/lib/cloud-api";
import { markLocalRunnerOffline, recordLocalRunnerHeartbeat } from "@/lib/local-runner";
import { authenticateStrategyActor } from "@/lib/platform-api-auth";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type StrategyRunnerHeartbeatDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (
    req: Request,
  ) => Promise<{ user: User; via: "api_key" | "session" } | null>;
  markLocalRunnerOffline?: typeof markLocalRunnerOffline;
  recordLocalRunnerHeartbeat?: typeof recordLocalRunnerHeartbeat;
};

export async function handleRunnerHeartbeatPost(
  req: Request,
  deps: StrategyRunnerHeartbeatDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActor;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    offline?: unknown;
    hostname?: unknown;
    rootDirs?: unknown;
    folders?: unknown;
    executors?: unknown;
    setupStatus?: unknown;
    clearSetupId?: unknown;
  };
  const markOffline = deps.markLocalRunnerOffline ?? markLocalRunnerOffline;
  const recordHb = deps.recordLocalRunnerHeartbeat ?? recordLocalRunnerHeartbeat;
  if (body.offline === true) {
    await markOffline(auth.user.id);
    return Response.json({ ok: true, offline: true });
  }
  const { lastSeenAt, pendingSetup } = await recordHb({
    userId: auth.user.id,
    hostname: body.hostname,
    rootDirs: body.rootDirs,
    folders: body.folders,
    executors: body.executors,
    setupStatus: body.setupStatus,
    clearSetupId: body.clearSetupId,
  });
  return Response.json({ ok: true, lastSeenAt, pendingSetup });
}

export async function POST(req: Request) {
  return handleRunnerHeartbeatPost(req);
}
