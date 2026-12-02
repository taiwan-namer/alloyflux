/**
 * 隔離環境啟動：不讀 .env* 檔；清除正式 DB／雲 base；強制 E2E_ISOLATION=1。
 * 呼叫端必須在任何產品 import 之前執行。
 */

export const SEC3_ISOLATION_ID = "sec3-isolation-fixture-v1";

const CLEAR_KEYS = [
  "DATABASE_URL",
  "POSTGRES_URL",
  "SUPABASE_DB_URL",
  "OAUTH_CLOUD_API_BASE",
  "NEXT_PUBLIC_APP_URL",
  "PLATFORM_API_KEYS",
  "PLATFORM_API_KEY_BINDINGS",
];

/**
 * @param {{ requireFlag?: boolean }} [opts]
 * @returns {{ restore: () => void, isolationId: string }}
 */
export function bootstrapIsolationEnv(opts = {}) {
  const requireFlag = opts.requireFlag !== false;
  const prev = {};

  for (const k of CLEAR_KEYS) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  prev.E2E_ISOLATION = process.env.E2E_ISOLATION;
  prev.ADMIN_EMAILS = process.env.ADMIN_EMAILS;
  prev.APP_SECRET = process.env.APP_SECRET;
  prev.LOGIN_TRUST_PROXY_SOURCE = process.env.LOGIN_TRUST_PROXY_SOURCE;
  prev.DOTENV_CONFIG_PATH = process.env.DOTENV_CONFIG_PATH;
  prev.DOTENV_CONFIG_QUIET = process.env.DOTENV_CONFIG_QUIET;

  // 阻斷常見 dotenv 自動路徑（不讀正式檔）
  process.env.DOTENV_CONFIG_PATH = "nul";
  process.env.DOTENV_CONFIG_QUIET = "1";

  if (requireFlag && process.env.E2E_ISOLATION && process.env.E2E_ISOLATION !== "1") {
    throw new Error("SEC3: E2E_ISOLATION must be exactly 1 or unset before bootstrap");
  }
  process.env.E2E_ISOLATION = "1";
  process.env.ADMIN_EMAILS = "admin@example.test";
  process.env.APP_SECRET =
    process.env.APP_SECRET && process.env.APP_SECRET.length >= 32
      ? process.env.APP_SECRET
      : "sec3-test-app-secret-not-production-32b";
  process.env.LOGIN_TRUST_PROXY_SOURCE = "0";

  return {
    isolationId: SEC3_ISOLATION_ID,
    restore() {
      for (const k of CLEAR_KEYS) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
      for (const k of [
        "E2E_ISOLATION",
        "ADMIN_EMAILS",
        "APP_SECRET",
        "LOGIN_TRUST_PROXY_SOURCE",
        "DOTENV_CONFIG_PATH",
        "DOTENV_CONFIG_QUIET",
      ]) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    },
  };
}

/** 啟動器：無 E2E_ISOLATION=1 則失敗（不啟動 HTTP） */
export function assertIsolationFlagOrThrow() {
  if (process.env.E2E_ISOLATION !== "1") {
    throw new Error("SEC3_HARNESS_REFUSED: E2E_ISOLATION must be exactly 1");
  }
}
