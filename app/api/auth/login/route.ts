import {
  authenticateEmailPassword,
  homePathFor,
  issueSessionToken,
  jsonError,
  publicUser,
  sessionCookieHeader,
} from "@/lib/auth";
import {
  commitLoginFailureReservation,
  defaultLoginSourceResolver,
  PRODUCT_LOGIN_RATE_LIMIT_POLICY,
  releaseLoginFailureReservation,
  reserveLoginFailureSlot,
  type LoginRateLimitDeps,
} from "@/lib/login-rate-limit";
import { balance } from "@/lib/store";

export const dynamic = "force-dynamic";

const GENERIC_AUTH_ERROR = "帳號或密碼錯誤";
const GENERIC_RATE_LIMIT_ERROR = "登入嘗試過於頻繁，請稍後再試";

export type LoginRouteDeps = {
  authenticate?: typeof authenticateEmailPassword;
  balanceOf?: (userId: string) => Promise<number>;
  rateLimit?: LoginRateLimitDeps;
};

/**
 * 可注入依賴的登入處理（單元測試用）。
 * 非 HTTP 端到端：測試應直接呼叫本函式並 mock 認證／餘額。
 */
export async function handleLoginPost(req: Request, deps: LoginRouteDeps = {}): Promise<Response> {
  const authenticate = deps.authenticate ?? authenticateEmailPassword;
  const balanceOf = deps.balanceOf ?? balance;
  const rateLimit: LoginRateLimitDeps = {
    policy: PRODUCT_LOGIN_RATE_LIMIT_POLICY,
    resolveSource: defaultLoginSourceResolver,
    ...deps.rateLimit,
  };

  try {
    const body = (await req.json()) as { email?: string; password?: string };
    if (!body.email?.trim() || !body.password) {
      return Response.json({ error: "請填 Email 與密碼" }, { status: 400 });
    }
    const email = body.email.trim();

    // 來源主額度＋email 副額度：同步預留，避免並行 await 後再記數繞過
    const reserved = reserveLoginFailureSlot(req, email, rateLimit);
    if (!reserved.allowed) {
      return Response.json(
        { error: GENERIC_RATE_LIMIT_ERROR },
        {
          status: 429,
          headers: {
            "Retry-After": String(reserved.retryAfterSec),
            "Cache-Control": "no-store",
          },
        },
      );
    }

    let user;
    try {
      user = await authenticate(email, body.password);
    } catch (e) {
      const status =
        typeof e === "object" && e && "status" in e ? Number((e as { status: number }).status) : 401;
      if (status === 401) {
        commitLoginFailureReservation(req, email, rateLimit);
        return Response.json(
          { error: GENERIC_AUTH_ERROR },
          { status: 401, headers: { "Cache-Control": "no-store" } },
        );
      }
      // 非認證失敗：撤銷預留
      releaseLoginFailureReservation(req, email, rateLimit);
      return jsonError(e);
    }

    releaseLoginFailureReservation(req, email, rateLimit);
    const token = issueSessionToken(user.id);
    return new Response(
      JSON.stringify({
        ok: true,
        user: publicUser(user),
        balance: await balanceOf(user.id),
        redirect: homePathFor(user),
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": sessionCookieHeader(token),
          "Cache-Control": "no-store",
        },
      },
    );
  } catch (e) {
    return jsonError(e);
  }
}

export async function POST(req: Request) {
  return handleLoginPost(req);
}
