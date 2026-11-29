import { cloudDbProxy } from "@/lib/cloud-api";
import { getLocalRunnerState } from "@/lib/local-runner";
import { authenticateStrategyReader } from "@/lib/platform-api-auth";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  const auth = await authenticateStrategyReader(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const state = await getLocalRunnerState(auth.user.id);
  return Response.json(state);
}
