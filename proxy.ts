/**
 * Next.js 16 Proxy（原 middleware 慣例）：套用 F6 安全標頭契約。
 * 不改寫路徑、不擋 API、不啟用強制 CSP／HSTS。
 */
import { NextResponse, type NextRequest } from "next/server";
import { applySecurityHeaders } from "@/lib/security-headers";

export function proxy(_request: NextRequest): NextResponse {
  const response = NextResponse.next();
  applySecurityHeaders(response.headers);
  return response;
}

export const config = {
  matcher: [
    /*
     * 含首頁與 /api/*；排除 Next 靜態／圖片優化與常見靜態副檔名。
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|xml)$).*)",
  ],
};
