import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticateStrategyActor } from "@/lib/platform-api-auth";
import {
  createStrategyWorkspace,
  listStrategyWorkspacesBrief,
  listWorkspaceSessionsBriefMany,
} from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type StrategyWorkspacesRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (
    req: Request,
  ) => Promise<{ user: User; via: "api_key" | "session" } | null>;
  listStrategyWorkspacesBrief?: typeof listStrategyWorkspacesBrief;
  listWorkspaceSessionsBriefMany?: typeof listWorkspaceSessionsBriefMany;
  createStrategyWorkspace?: typeof createStrategyWorkspace;
};

export async function handleWorkspacesGet(
  req: Request,
  deps: StrategyWorkspacesRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActor;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const trash = new URL(req.url).searchParams.get("trash") === "1";
  // #8：側欄投影＋一次撈齊房間（無 1+N）
  const listWs = deps.listStrategyWorkspacesBrief ?? listStrategyWorkspacesBrief;
  const listRooms = deps.listWorkspaceSessionsBriefMany ?? listWorkspaceSessionsBriefMany;
  const workspaces = await listWs(auth.user.id, { trash });
  const roomsByWs = await listRooms(
    auth.user.id,
    workspaces.map((ws) => ws.id),
  );
  const withRooms = workspaces.map((ws) => ({
    id: ws.id,
    name: ws.name,
    memory: ws.memory,
    rooms: (roomsByWs.get(ws.id) ?? []).map((s) => ({
      id: s.id,
      name: s.name,
      topic: s.topic,
      status: s.status,
      autoDispatch: s.autoDispatch,
      updatedAt: s.updatedAt,
    })),
  }));
  return Response.json({ workspaces: withRooms });
}

export async function handleWorkspacesPost(
  req: Request,
  deps: StrategyWorkspacesRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActor;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as {
    name?: string;
    templateId?: string;
    userId?: string;
  };
  if (!body.name?.trim()) return Response.json({ error: "name required" }, { status: 400 });
  const create = deps.createStrategyWorkspace ?? createStrategyWorkspace;
  const created = await create({
    userId: auth.user.id,
    name: body.name,
    templateId: body.templateId,
  });
  return Response.json({ workspace: { id: created.id } });
}

export async function GET(req: Request) {
  return handleWorkspacesGet(req);
}

export async function POST(req: Request) {
  return handleWorkspacesPost(req);
}
