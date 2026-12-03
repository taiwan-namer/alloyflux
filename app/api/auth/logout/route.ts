import { clearSessionCookieHeader } from "@/lib/auth";

export const dynamic = "force-dynamic";

/** POST /api/auth/logout — 公開清 cookie，無身分檢查（既有契約） */
export async function handleLogoutPost(): Promise<Response> {
  return new Response(JSON.stringify({ ok: true }), {
    headers: {
      "content-type": "application/json",
      "set-cookie": clearSessionCookieHeader(),
    },
  });
}

export async function POST() {
  return handleLogoutPost();
}
