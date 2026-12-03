import { cloudDbProxy } from "@/lib/cloud-api";
import { getLocalRunnerState } from "@/lib/local-runner";
import { authenticateStrategyReader } from "@/lib/platform-api-auth";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type StrategyRunnerStatusDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User } | null>;
  getLocalRunnerState?: typeof getLocalRunnerState;
};

export async function handleRunnerStatusGet(
  req: Request,
  deps: StrategyRunnerStatusDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyReader;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const getState = deps.getLocalRunnerState ?? getLocalRunnerState;
  const state = await getState(auth.user.id);
  return Response.json(state);
}

export async function GET(req: Request) {
  return handleRunnerStatusGet(req);
}
