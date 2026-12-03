import { buyerGoogleConfigured, buyerGoogleRedirectUri } from "@/lib/auth";
import { hmacSign, randomToken } from "@/lib/crypto";

export const dynamic = "force-dynamic";

function sanitizeNextPath(raw: string | null, role: "buyer" | "supplier"): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) {
    return role === "supplier" ? "/sources" : "/";
  }
  return raw;
}

export type GoogleStartDeps = {
  buyerGoogleConfigured?: () => boolean;
  buyerGoogleRedirectUri?: (req?: Request) => string;
  clientId?: string;
};

/** GET /api/auth/google/start — 公開 OAuth 啟動；缺設定 503 */
export async function handleGoogleStartGet(
  req: Request,
  deps: GoogleStartDeps = {},
): Promise<Response> {
  const configured = deps.buyerGoogleConfigured ?? buyerGoogleConfigured;
  if (!configured()) {
    return Response.json({ error: "未設定 BUYER_GOOGLE_CLIENT_ID" }, { status: 503 });
  }

  const url = new URL(req.url);
  const role = url.searchParams.get("role") === "supplier" ? "supplier" : "buyer";
  const nextPath = sanitizeNextPath(url.searchParams.get("next"), role);

  const stateObj = JSON.stringify({
    n: randomToken(16),
    exp: Date.now() + 600_000,
    role,
    next: nextPath,
  });
  const stateToken = `${Buffer.from(stateObj).toString("base64url")}.${hmacSign(stateObj)}`;

  const redirectUri = (deps.buyerGoogleRedirectUri ?? buyerGoogleRedirectUri)(req);
  const clientId = deps.clientId ?? process.env.BUYER_GOOGLE_CLIENT_ID!;
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    access_type: "online",
    prompt: "select_account",
    state: stateToken,
  });

  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return new Response(null, {
    status: 302,
    headers: {
      Location: `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
      "set-cookie": `aup_oauth_state=${stateToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure}`,
    },
  });
}

export async function GET(req: Request) {
  return handleGoogleStartGet(req);
}
