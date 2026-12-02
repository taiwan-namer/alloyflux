import { refreshAllModelCatalogs } from "@/lib/model-catalog-refresh";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** 一次性 CLI 探測入口；用完即刪。 */
const ONCE_TOKEN = "eeb0564791a141f0f3c947488ce68cac7d207c50457299c3";

export async function POST(req: Request) {
  const auth = req.headers.get("authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m || m[1].trim() !== ONCE_TOKEN) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const report = await refreshAllModelCatalogs({ id: "once-cli", isAdmin: true });
  return Response.json({
    ok: true,
    summary: report.summary,
    fetchedAt: report.fetchedAt,
    families: report.families.map((f) => ({
      family: f.family,
      ok: f.ok,
      error: f.error || null,
      discovered: f.discovered.length,
      matched: f.matchedCatalogIds.length,
      newUpstreamIds: f.newUpstreamIds,
      missingUpstreamIds: f.missingUpstreamIds,
      sampleDiscovered: f.discovered.slice(0, 30).map((d) => d.id),
    })),
  });
}
