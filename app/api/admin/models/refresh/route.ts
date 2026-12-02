import { jsonError, requireUser } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import {
  latestModelCatalogSnapshot,
  refreshAllModelCatalogs,
} from "@/lib/model-catalog-refresh";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  try {
    const user = await requireUser(req);
    // 最新站級快照對所有已登入者可見；實際探測仍依各自水庫權限
    const latest = await latestModelCatalogSnapshot();
    return Response.json({ ok: true, latest, viewerIsAdmin: user.isAdmin });
  } catch (e) {
    return jsonError(e);
  }
}

export async function POST(req: Request) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  try {
    const user = await requireUser(req);
    const report = await refreshAllModelCatalogs({
      id: user.id,
      isAdmin: user.isAdmin,
    });
    return Response.json({ ok: true, report, viewerIsAdmin: user.isAdmin });
  } catch (e) {
    return jsonError(e);
  }
}
