import { jsonError, requireUser, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import {
  latestModelCatalogSnapshot,
  refreshAllModelCatalogs,
} from "@/lib/model-catalog-refresh";

export const dynamic = "force-dynamic";

export type AdminModelsRefreshDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireUser?: (req: Request) => Promise<User>;
  latestSnapshot?: typeof latestModelCatalogSnapshot;
  refreshAll?: typeof refreshAllModelCatalogs;
};

/** GET — 已登入可見站級快照（既有契約：requireUser，非 requireAdmin） */
export async function handleAdminModelsRefreshGet(
  req: Request,
  deps: AdminModelsRefreshDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const user = await (deps.requireUser ?? requireUser)(req);
    const latestFn = deps.latestSnapshot ?? latestModelCatalogSnapshot;
    const latest = await latestFn();
    return Response.json({ ok: true, latest, viewerIsAdmin: user.isAdmin });
  } catch (e) {
    return jsonError(e);
  }
}

/** POST — 已登入可觸發刷新（探測仍依各自水庫權限） */
export async function handleAdminModelsRefreshPost(
  req: Request,
  deps: AdminModelsRefreshDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const user = await (deps.requireUser ?? requireUser)(req);
    const refresh = deps.refreshAll ?? refreshAllModelCatalogs;
    const report = await refresh({
      id: user.id,
      isAdmin: user.isAdmin,
    });
    return Response.json({ ok: true, report, viewerIsAdmin: user.isAdmin });
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET(req: Request) {
  return handleAdminModelsRefreshGet(req);
}

export async function POST(req: Request) {
  return handleAdminModelsRefreshPost(req);
}
