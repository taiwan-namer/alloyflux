import { authenticateNode, touchHeartbeat } from "@/lib/node-registry";
import { jobPublicForNode, pollJobForNode } from "@/lib/inference-jobs";
import type { SupplierNode } from "@/lib/node-registry";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function bearer(req: Request): string {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() || "";
}

export type AgentPollDeps = {
  authenticateNode?: (credential: string) => Promise<SupplierNode | null>;
  touchHeartbeat?: typeof touchHeartbeat;
  pollJobForNode?: typeof pollJobForNode;
  jobPublicForNode?: typeof jobPublicForNode;
};

/** Long poll：只回傳指派給此節點的任務（含簽章，無 API Key／OAuth） */
export async function handleAgentPollPost(
  req: Request,
  deps: AgentPollDeps = {},
): Promise<Response> {
  const auth = deps.authenticateNode ?? authenticateNode;
  const heartbeat = deps.touchHeartbeat ?? touchHeartbeat;
  const poll = deps.pollJobForNode ?? pollJobForNode;
  const toPublic = deps.jobPublicForNode ?? jobPublicForNode;

  const node = await auth(bearer(req));
  if (!node) return Response.json({ error: "節點憑證無效" }, { status: 401 });
  if (node.status === "revoked") return Response.json({ error: "節點已撤銷" }, { status: 403 });

  const body = (await req.json().catch(() => ({}))) as {
    acceptingJobs?: boolean;
    activeJobs?: number;
    waitMs?: number;
  };

  await heartbeat(node.id, {
    acceptingJobs: body.acceptingJobs,
    activeJobs: body.activeJobs,
  });

  if (body.acceptingJobs === false || node.status === "paused") {
    return Response.json({ job: null, reason: "not_accepting" });
  }

  const waitMs = Math.min(Math.max(body.waitMs ?? 25_000, 1000), 55_000);
  const got = await poll(node.id, waitMs);
  if (!got) return Response.json({ job: null });

  return Response.json({
    job: toPublic(got.job),
    signature: got.signature,
  });
}

export async function POST(req: Request) {
  return handleAgentPollPost(req);
}
