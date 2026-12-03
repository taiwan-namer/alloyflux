import { authenticateNode, touchHeartbeat } from "@/lib/node-registry";
import type { SupplierNode } from "@/lib/node-registry";

export const dynamic = "force-dynamic";

function bearer(req: Request): string {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() || "";
}

export type AgentHeartbeatDeps = {
  authenticateNode?: (credential: string) => Promise<SupplierNode | null>;
  touchHeartbeat?: typeof touchHeartbeat;
};

export async function handleAgentHeartbeatPost(
  req: Request,
  deps: AgentHeartbeatDeps = {},
): Promise<Response> {
  const auth = deps.authenticateNode ?? authenticateNode;
  const heartbeat = deps.touchHeartbeat ?? touchHeartbeat;

  const node = await auth(bearer(req));
  if (!node) return Response.json({ error: "節點憑證無效" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    activeJobs?: number;
    acceptingJobs?: boolean;
    meta?: Record<string, unknown>;
  };

  await heartbeat(node.id, {
    activeJobs: body.activeJobs,
    acceptingJobs: body.acceptingJobs,
    meta: body.meta,
  });

  return Response.json({
    ok: true,
    nodeId: node.id,
    status: node.status,
    serverTime: Date.now(),
  });
}

export async function POST(req: Request) {
  return handleAgentHeartbeatPost(req);
}
