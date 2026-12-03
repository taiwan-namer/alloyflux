import { cloudDbProxy } from "@/lib/cloud-api";
import {
  isValidRunnerExecutor,
  isValidRunnerSetupAction,
  requestLocalRunnerSetup,
} from "@/lib/local-runner";
import { authenticateStrategyActor } from "@/lib/platform-api-auth";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type StrategyRunnerSetupDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (
    req: Request,
  ) => Promise<{ user: User; via: "api_key" | "session" } | null>;
  requestLocalRunnerSetup?: typeof requestLocalRunnerSetup;
  isValidRunnerExecutor?: typeof isValidRunnerExecutor;
  isValidRunnerSetupAction?: typeof isValidRunnerSetupAction;
};

export async function handleRunnerSetupPost(
  req: Request,
  deps: StrategyRunnerSetupDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActor;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    executor?: unknown;
    action?: unknown;
  };
  const validExec = deps.isValidRunnerExecutor ?? isValidRunnerExecutor;
  const validAction = deps.isValidRunnerSetupAction ?? isValidRunnerSetupAction;
  if (!validExec(body.executor)) {
    return Response.json({ error: "無效的執行引擎" }, { status: 400 });
  }
  const action = validAction(body.action) ? body.action : "install";
  const requestSetup = deps.requestLocalRunnerSetup ?? requestLocalRunnerSetup;
  const result = await requestSetup({
    userId: auth.user.id,
    executor: body.executor,
    action,
  });
  if (!result.ok) {
    return Response.json({ error: result.error }, { status: 400 });
  }
  return Response.json({ ok: true, setupStatus: result.setupStatus });
}

export async function POST(req: Request) {
  return handleRunnerSetupPost(req);
}
