/**
 * F6／SEC8 安全標頭契約（應用層）。
 * - CSP 僅 Report-Only；不含 report-uri／report-to（不外送報告）。
 * - 不設定強制 Content-Security-Policy；不設定 Strict-Transport-Security（HSTS＝部署責任）。
 * - 來源：layout 字型（fonts.googleapis.com／fonts.gstatic.com）；residual_plan F6。
 */

/** CSP Report-Only 值：觀察用；未標已啟用強制 CSP */
export const CSP_REPORT_ONLY_VALUE = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  // Next／React 水合常見 inline；Report-Only 不阻斷，僅回報
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self'",
].join("; ");

/** 明列契約：名稱 → 值（僅應用層承諾；不含 HSTS／強制 CSP） */
export const SECURITY_HEADERS_CONTRACT: Readonly<Record<string, string>> = {
  "Content-Security-Policy-Report-Only": CSP_REPORT_ONLY_VALUE,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  // 不鎖 microphone（首頁語音輸入）；不鎖 HSTS
  "Permissions-Policy": "camera=(), geolocation=(), payment=(), usb=()",
};

/** next.config headers()／測試用條目 */
export const SECURITY_HEADER_ENTRIES: ReadonlyArray<{ key: string; value: string }> = Object.entries(
  SECURITY_HEADERS_CONTRACT,
).map(([key, value]) => ({ key, value }));

export const FORBIDDEN_SECURITY_HEADERS = [
  "Content-Security-Policy",
  "Strict-Transport-Security",
] as const;

export function applySecurityHeaders(headers: Headers): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS_CONTRACT)) {
    headers.set(name, value);
  }
}

export function assertNoEnforcedCspOrHsts(headers: Headers): {
  hasEnforcedCsp: boolean;
  hasHsts: boolean;
} {
  return {
    hasEnforcedCsp: headers.has("Content-Security-Policy"),
    hasHsts: headers.has("Strict-Transport-Security"),
  };
}

/** next.config.ts 可重用的 headers() 結果 */
export function securityHeadersForNextConfig(): Array<{
  source: string;
  headers: Array<{ key: string; value: string }>;
}> {
  return [
    {
      // 頁面與 API；靜態資源仍可能由托管另設
      source: "/:path*",
      headers: [...SECURITY_HEADER_ENTRIES],
    },
  ];
}
