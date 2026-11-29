import { cloudDbProxy } from "@/lib/cloud-api";
import { recordLocalRunnerHeartbeat } from "@/lib/local-runner";
import { authenticateStrategyActor } from "@/lib/platform-api-auth";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  const auth = await authenticateStrategyActor(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    hostname?: unknown;
    rootDirs?: unknown;
    folders?: unknown;
    executors?: unknown;
  };
  const { lastSeenAt } = await recordLocalRunnerHeartbeat({
    userId: auth.user.id,
    hostname: body.hostname,
    rootDirs: body.rootDirs,
    folders: body.folders,
    executors: body.executors,
  });
  return Response.json({ ok: true, lastSeenAt });
}
