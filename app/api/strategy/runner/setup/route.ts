import { cloudDbProxy } from "@/lib/cloud-api";
import {
  isValidRunnerExecutor,
  isValidRunnerSetupAction,
  requestLocalRunnerSetup,
} from "@/lib/local-runner";
import { authenticateStrategyActor } from "@/lib/platform-api-auth";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  const auth = await authenticateStrategyActor(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    executor?: unknown;
    action?: unknown;
  };
  if (!isValidRunnerExecutor(body.executor)) {
    return Response.json({ error: "無效的執行引擎" }, { status: 400 });
  }
  const action = isValidRunnerSetupAction(body.action) ? body.action : "install";
  const result = await requestLocalRunnerSetup({
    userId: auth.user.id,
    executor: body.executor,
    action,
  });
  if (!result.ok) {
    return Response.json({ error: result.error }, { status: 400 });
  }
  return Response.json({ ok: true, setupStatus: result.setupStatus });
}
