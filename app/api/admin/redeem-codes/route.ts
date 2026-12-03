import { jsonError } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { createRedeemCode, listRecentRedeemCodes } from "@/lib/redeem";

export const dynamic = "force-dynamic";

export type RedeemCodesRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  listRecent?: typeof listRecentRedeemCodes;
  createCode?: typeof createRedeemCode;
};

/**
 * GET /api/admin/redeem-codes
 * 既定契約：無 requireAdmin（ADMIN 路徑開放例外）；僅 cloudDbProxy＋列表。
 */
export async function handleRedeemCodesGet(
  req: Request,
  deps: RedeemCodesRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const list = deps.listRecent ?? listRecentRedeemCodes;
    return Response.json({ codes: await list(30) });
  } catch (e) {
    return jsonError(e);
  }
}

/**
 * POST /api/admin/redeem-codes
 * 既定契約：無 requireAdmin（ADMIN 路徑開放例外）；僅 cloudDbProxy＋建立。
 */
export async function handleRedeemCodesPost(
  req: Request,
  deps: RedeemCodesRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const body = (await req.json().catch(() => ({}))) as {
      points?: number;
      maxUses?: number;
      note?: string;
    };
    const create = deps.createCode ?? createRedeemCode;
    const created = await create({
      points: body.points ?? 1000,
      maxUses: body.maxUses ?? 1,
      note: body.note ?? "admin mint",
    });
    return Response.json({ ok: true, ...created });
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET(req: Request) {
  return handleRedeemCodesGet(req);
}

export async function POST(req: Request) {
  return handleRedeemCodesPost(req);
}
