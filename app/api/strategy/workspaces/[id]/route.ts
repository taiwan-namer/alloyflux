import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticateStrategyActor } from "@/lib/platform-api-auth";
import {
  buildWorkspaceBrief,
  getStrategyWorkspace,
  listWorkspaceSessions,
  softDeleteStrategyWorkspace,
  updateStrategyWorkspace,
} from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type WorkspaceByIdDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User; via: "api_key" | "session" } | null>;
  getStrategyWorkspace?: typeof getStrategyWorkspace;
  listWorkspaceSessions?: typeof listWorkspaceSessions;
  buildWorkspaceBrief?: typeof buildWorkspaceBrief;
  updateStrategyWorkspace?: typeof updateStrategyWorkspace;
  softDeleteStrategyWorkspace?: typeof softDeleteStrategyWorkspace;
};

export async function handleWorkspaceGet(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: WorkspaceByIdDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActor;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const getWs = deps.getStrategyWorkspace ?? getStrategyWorkspace;
  const workspace = await getWs(auth.user.id, id);
  if (!workspace) return Response.json({ error: "Not found" }, { status: 404 });
  const listRooms = deps.listWorkspaceSessions ?? listWorkspaceSessions;
  const briefFn = deps.buildWorkspaceBrief ?? buildWorkspaceBrief;
  const rooms = await listRooms(auth.user.id, id);
  const { text: brief } = await briefFn(auth.user.id, id);
  return Response.json({ workspace, rooms, brief });
}

export async function handleWorkspacePatch(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: WorkspaceByIdDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActor;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as {
    name?: string;
    memoryNotes?: string;
    restore?: boolean;
  };
  const update = deps.updateStrategyWorkspace ?? updateStrategyWorkspace;
  const ok = await update(auth.user.id, id, {
    name: typeof body.name === "string" ? body.name : undefined,
    memoryNotes: typeof body.memoryNotes === "string" ? body.memoryNotes : undefined,
    restore: body.restore === true,
  });
  if (!ok) return Response.json({ error: "Not found" }, { status: 404 });
  const getWs = deps.getStrategyWorkspace ?? getStrategyWorkspace;
  return Response.json({ workspace: await getWs(auth.user.id, id) });
}

export async function handleWorkspaceDelete(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: WorkspaceByIdDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActor;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const softDel = deps.softDeleteStrategyWorkspace ?? softDeleteStrategyWorkspace;
  const ok = await softDel(auth.user.id, id);
  if (!ok) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ ok: true });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleWorkspaceGet(req, ctx);
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleWorkspacePatch(req, ctx);
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleWorkspaceDelete(req, ctx);
}
