import { jsonError, requireAdmin, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { listNodes } from "@/lib/node-registry";

export const dynamic = "force-dynamic";

export type NodesEgressDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireAdmin?: (req: Request) => Promise<User>;
  listNodes?: typeof listNodes;
};

export async function handleNodesEgressGet(
  req: Request,
  deps: NodesEgressDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    await (deps.requireAdmin ?? requireAdmin)(req);
    const nodesFn = deps.listNodes ?? listNodes;
    const nodes = await nodesFn();
    return Response.json({
      online: nodes.filter((n) => n.online).length,
      total: nodes.length,
      nodes: nodes.map((n) => ({
        id: n.id,
        label: n.label,
        online: n.online,
        status: n.status,
        acceptingJobs: n.acceptingJobs,
        lastSeenAt: n.lastSeenAt,
        capabilities: n.capabilities.map((c) => `${c.providerKey}:${c.modelId}`),
      })),
      note: "Agent 主動 long poll，無需公開住宅 IP／Port Forward／住宅代理。",
    });
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET(req: Request) {
  return handleNodesEgressGet(req);
}
