/**
 * SEC3 隔離啟動器。
 * 用法：E2E_ISOLATION=1 node_modules\.bin\tsx scripts/security/harness.mts
 * 無旗標 → 拒絕啟動 HTTP。
 */
import { installNetworkGuard } from "./network-guard.mjs";
import { assertIsolationFlagOrThrow, bootstrapIsolationEnv } from "./env-bootstrap.mjs";

// 1) 環境 2) 守衛（允許 loopback）3) 再載入 adapter
const boot = bootstrapIsolationEnv();
assertIsolationFlagOrThrow();
installNetworkGuard({ allowLoopbackHttp: true });

const { startIsolationHttpServer } = await import("./http-adapter.mts");

const server = await startIsolationHttpServer(0);
console.log(
  JSON.stringify({
    ok: true,
    baseUrl: server.baseUrl,
    isolationId: boot.isolationId,
    message: "isolation harness listening (Ctrl+C to stop)",
  }),
);

const shutdown = async () => {
  await server.close();
  boot.restore();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
