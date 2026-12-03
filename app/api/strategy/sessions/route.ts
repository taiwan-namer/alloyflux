import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticateStrategyActor, authenticateStrategyReader } from "@/lib/platform-api-auth";
import {
  createStrategySession,
  listStrategySessions,
  templateIdExists,
  validateSessionModels,
  type StrategySessionStatus,
} from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type StrategySessionsRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticateReader?: (req: Request) => Promise<{ user: User } | null>;
  authenticateActor?: (
    req: Request,
  ) => Promise<{ user: User; via: "api_key" | "session" } | null>;
  listStrategySessions?: typeof listStrategySessions;
  createStrategySession?: typeof createStrategySession;
  templateIdExists?: typeof templateIdExists;
  validateSessionModels?: typeof validateSessionModels;
};

export async function handleStrategySessionsGet(
  req: Request,
  deps: StrategySessionsRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticateReader ?? authenticateStrategyReader;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const url = new URL(req.url);
  const limit = Number(url.searchParams.get("limit") || "20");
  const list = deps.listStrategySessions ?? listStrategySessions;
  return Response.json({ sessions: await list(auth.user.id, limit) });
}

export async function handleStrategySessionsPost(
  req: Request,
  deps: StrategySessionsRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticateActor ?? authenticateStrategyActor;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const fromWeb = auth.via === "session";

  try {
    const body = (await req.json().catch(() => ({}))) as {
      name?: string;
      profileId?: string;
      strategyVersion?: string;
      model?: string;
      meta?: Record<string, unknown>;
      status?: StrategySessionStatus;
      workspaceId?: string;
      topic?: string;
      autoDispatch?: boolean;
      templateId?: string;
      models?: unknown;
      userId?: string;
    };
    if (!body.name?.trim()) {
      return Response.json({ error: "name required" }, { status: 400 });
    }
    const tplExists = deps.templateIdExists ?? templateIdExists;
    if (body.templateId != null && body.templateId !== "" && !(await tplExists(body.templateId))) {
      return Response.json({ error: "unknown templateId" }, { status: 400 });
    }
    let models;
    if (body.models !== undefined) {
      const validate = deps.validateSessionModels ?? validateSessionModels;
      const v = validate(body.models);
      if (!v.ok) return Response.json({ error: v.error }, { status: 400 });
      models = v.models;
    }
    const create = deps.createStrategySession ?? createStrategySession;
    const created = await create({
      userId: auth.user.id,
      name: body.name,
      profileId: body.profileId,
      strategyVersion: body.strategyVersion,
      model: body.model,
      meta: fromWeb ? undefined : body.meta,
      status: fromWeb ? "discovery" : body.status,
      workspaceId: body.workspaceId,
      topic: body.topic,
      autoDispatch: typeof body.autoDispatch === "boolean" ? body.autoDispatch : !fromWeb,
      templateId: body.templateId,
      models,
    });
    return Response.json({ session: { id: created.id } });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return Response.json({ error: msg }, { status: msg === "workspace not found" ? 404 : 500 });
  }
}

export async function GET(req: Request) {
  return handleStrategySessionsGet(req);
}

export async function POST(req: Request) {
  return handleStrategySessionsPost(req);
}
