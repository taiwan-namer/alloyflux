import { jsonError, requireUser, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { getFreeDailyStatus } from "@/lib/free-tier";
import { redeemCode } from "@/lib/redeem";
import { balance, quotaCapFromLedger } from "@/lib/store";

export const dynamic = "force-dynamic";

export type WalletRedeemRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireUser?: (req: Request) => Promise<User>;
  redeemCode?: typeof redeemCode;
  balance?: typeof balance;
  quotaCapFromLedger?: typeof quotaCapFromLedger;
  getFreeDailyStatus?: typeof getFreeDailyStatus;
};

export async function handleWalletRedeemPost(
  req: Request,
  deps: WalletRedeemRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const requireU = deps.requireUser ?? requireUser;
    const user = await requireU(req);
    const body = (await req.json()) as { code?: string };
    const redeem = deps.redeemCode ?? redeemCode;
    const result = await redeem(user.id, body.code || "");
    const balOf = deps.balance ?? balance;
    const bal = await balOf(user.id);
    const quotaOf = deps.quotaCapFromLedger ?? quotaCapFromLedger;
    const freeOf = deps.getFreeDailyStatus ?? getFreeDailyStatus;
    return Response.json(
      {
        ok: true,
        points: result.points,
        message: result.balanceNote,
        balance: bal,
        quotaCap: await quotaOf(user.id),
        hasPaidAccess: user.isAdmin || bal > 0,
        freeQuota: await freeOf({ userId: user.id, isGuest: false }),
      },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate",
          Pragma: "no-cache",
        },
      },
    );
  } catch (e) {
    return jsonError(e);
  }
}

export async function POST(req: Request) {
  return handleWalletRedeemPost(req);
}
