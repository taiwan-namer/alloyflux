import { jsonError, requireAdmin, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { listNodes, revokeNode } from "@/lib/node-registry";
import { listEarnings } from "@/lib/supplier-settlement";

export const dynamic = "force-dynamic";

export type NodesRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireAdmin?: (req: Request) => Promise<User>;
  listNodes?: typeof listNodes;
  listEarnings?: typeof listEarnings;
  revokeNode?: typeof revokeNode;
};

export async function handleNodesGet(req: Request, deps: NodesRouteDeps = {}): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    await (deps.requireAdmin ?? requireAdmin)(req);
    const nodesFn = deps.listNodes ?? listNodes;
    const earningsFn = deps.listEarnings ?? listEarnings;
    const nodes = (await nodesFn()).map((n) => ({
      id: n.id,
      accountId: n.accountId,
      accountName: n.accountName,
      label: n.label,
      status: n.status,
      online: n.online,
      acceptingJobs: n.acceptingJobs,
      maxConcurrency: n.maxConcurrency,
      dailyJobLimit: n.dailyJobLimit,
      jobsToday: n.jobsToday,
      lastSeenAt: n.lastSeenAt,
      credentialHint: n.credentialHint,
      capabilities: n.capabilities,
      createdAt: n.createdAt,
    }));
    return Response.json({ nodes, earnings: await earningsFn() });
  } catch (e) {
    return jsonError(e);
  }
}

export async function handleNodesDelete(req: Request, deps: NodesRouteDeps = {}): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    await (deps.requireAdmin ?? requireAdmin)(req);
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return Response.json({ error: "缺少 id" }, { status: 400 });
    const revoke = deps.revokeNode ?? revokeNode;
    await revoke(id);
    return Response.json({ ok: true });
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET(req: Request) {
  return handleNodesGet(req);
}

export async function DELETE(req: Request) {
  return handleNodesDelete(req);
}
