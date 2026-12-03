import { authenticateNode, revokeNode } from "@/lib/node-registry";
import type { SupplierNode } from "@/lib/node-registry";

export const dynamic = "force-dynamic";

function bearer(req: Request): string {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() || "";
}

export type AgentRevokeDeps = {
  authenticateNode?: (credential: string) => Promise<SupplierNode | null>;
  revokeNode?: typeof revokeNode;
};

/** 供給者撤銷自己的節點 */
export async function handleAgentRevokePost(
  req: Request,
  deps: AgentRevokeDeps = {},
): Promise<Response> {
  const auth = deps.authenticateNode ?? authenticateNode;
  const revoke = deps.revokeNode ?? revokeNode;

  const node = await auth(bearer(req));
  if (!node) return Response.json({ error: "節點憑證無效" }, { status: 401 });
  await revoke(node.id);
  return Response.json({ ok: true, nodeId: node.id, status: "revoked" });
}

export async function POST(req: Request) {
  return handleAgentRevokePost(req);
}
