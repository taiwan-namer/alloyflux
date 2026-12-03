import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticateStrategyReader } from "@/lib/platform-api-auth";
import { readLiveHostTail } from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type SessionTailGetDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User } | null>;
  readLiveHostTail?: typeof readLiveHostTail;
};

/** 最新一則主持人回覆。畫面用這條跟上 Cursor 回合，不重拉整包同步。 */
export async function handleSessionTailGet(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: SessionTailGetDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyReader;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const readTail = deps.readLiveHostTail ?? readLiveHostTail;
  const tail = await readTail(auth.user.id, id);
  return Response.json({ tail });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleSessionTailGet(req, ctx);
}
