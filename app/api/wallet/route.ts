import { jsonError, publicUser, requireUser, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { getFreeDailyStatus } from "@/lib/free-tier";
import { testTopUpKey, testTopUpPoints } from "@/lib/redeem";
import { balance, quotaCapFromLedger, topUp, usageSummary } from "@/lib/store";

export const dynamic = "force-dynamic";

export type WalletRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireUser?: (req: Request) => Promise<User>;
  balance?: typeof balance;
  quotaCapFromLedger?: typeof quotaCapFromLedger;
  usageSummary?: typeof usageSummary;
  getFreeDailyStatus?: typeof getFreeDailyStatus;
  topUp?: typeof topUp;
  testTopUpKey?: typeof testTopUpKey;
  testTopUpPoints?: typeof testTopUpPoints;
  publicUser?: typeof publicUser;
};

export async function handleWalletGet(
  req: Request,
  deps: WalletRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const requireU = deps.requireUser ?? requireUser;
    const user = await requireU(req);
    const balOf = deps.balance ?? balance;
    let bal = await balOf(user.id);

    // 封測：設了 TEST_AUTO_TOPUP=1 且有 TEST_TOPUP_KEY 時，餘額過低自動補點
    const auto = process.env.TEST_AUTO_TOPUP?.trim() === "1";
    const topKey = deps.testTopUpKey ?? testTopUpKey;
    const topPts = deps.testTopUpPoints ?? testTopUpPoints;
    const doTopUp = deps.topUp ?? topUp;
    if (auto && topKey() && bal < 100) {
      const pts = topPts();
      await doTopUp(user.id, pts, "封測自動儲值（餘額不足）");
      bal = await balOf(user.id);
    }

    const toPublic = deps.publicUser ?? publicUser;
    const pub = toPublic(user);
    const quotaOf = deps.quotaCapFromLedger ?? quotaCapFromLedger;
    const usageOf = deps.usageSummary ?? usageSummary;
    const freeOf = deps.getFreeDailyStatus ?? getFreeDailyStatus;
    return Response.json(
      {
        balance: bal,
        quotaCap: await quotaOf(user.id),
        usage: await usageOf(user.id),
        hasPaidAccess: user.isAdmin || bal > 0,
        freeQuota: await freeOf({ userId: user.id, isGuest: false }),
        apiKeyHint: pub.apiKeyHint,
        hasApiKey: pub.hasApiKey,
        testTopUpEnabled: Boolean(topKey()),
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

export async function GET(req: Request) {
  return handleWalletGet(req);
}

/**
 * 封測儲值：POST { key: TEST_TOPUP_KEY, points?: number }
 * 未設定 TEST_TOPUP_KEY 時回 410（正式環境請勿設定）。
 */
export async function handleWalletPost(
  req: Request,
  deps: WalletRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const topKey = deps.testTopUpKey ?? testTopUpKey;
    const expected = topKey();
    if (!expected) {
      return Response.json({ error: "測試儲值已關閉，請使用兌換碼入帳" }, { status: 410 });
    }
    const requireU = deps.requireUser ?? requireUser;
    const user = await requireU(req);
    const body = (await req.json().catch(() => ({}))) as { key?: string; points?: number };
    if (!body.key || body.key.trim().toUpperCase() !== expected.toUpperCase()) {
      return Response.json({ error: "儲值金鑰不正確" }, { status: 403 });
    }
    const topPts = deps.testTopUpPoints ?? testTopUpPoints;
    const pts =
      typeof body.points === "number" && Number.isFinite(body.points) && body.points > 0
        ? Math.min(Math.floor(body.points), 100_000)
        : topPts();
    const doTopUp = deps.topUp ?? topUp;
    await doTopUp(user.id, pts, "封測金鑰儲值");
    const balOf = deps.balance ?? balance;
    const bal = await balOf(user.id);
    const quotaOf = deps.quotaCapFromLedger ?? quotaCapFromLedger;
    return Response.json({
      ok: true,
      points: pts,
      balance: bal,
      quotaCap: await quotaOf(user.id),
      hasPaidAccess: true,
      message: `已儲值 ${pts} 額度`,
    });
  } catch (e) {
    return jsonError(e);
  }
}

export async function POST(req: Request) {
  return handleWalletPost(req);
}
