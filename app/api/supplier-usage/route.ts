import { jsonError, requireSupplier, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { listSourcesForUser } from "@/lib/sources";
import { supplierUsage } from "@/lib/store";

export const dynamic = "force-dynamic";

const WEEK_MS = 7 * 24 * 3600_000;

export type SupplierUsageRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireSupplier?: (req: Request) => Promise<User>;
  listSourcesForUser?: typeof listSourcesForUser;
  supplierUsage?: typeof supplierUsage;
  nowMs?: () => number;
};

export async function handleSupplierUsageGet(
  req: Request,
  deps: SupplierUsageRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const requireSup = deps.requireSupplier ?? requireSupplier;
    const user = await requireSup(req);
    const now = deps.nowMs ?? Date.now;
    const since = now() - WEEK_MS;
    const list = deps.listSourcesForUser ?? listSourcesForUser;
    // 含已軟刪節點：移除綁定後「近 7 天已累計分潤」不得歸零
    const sources = (await list(user, { includeRemoved: true })).filter(
      (s) => s.authType === "oauth_sub",
    );
    const usageOf = deps.supplierUsage ?? supplierUsage;
    return Response.json(
      await Promise.all(
        sources.map(async (s) => ({
          sourceId: s.id,
          label: s.removedAt ? `${s.label}（已移除）` : s.label,
          provider: s.provider,
          quota: s.quota,
          removed: Boolean(s.removedAt),
          ...(await usageOf(s.id, since)),
        })),
      ),
    );
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET(req: Request) {
  return handleSupplierUsageGet(req);
}
