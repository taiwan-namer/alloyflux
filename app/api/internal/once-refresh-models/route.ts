import { refreshAllModelCatalogs } from "@/lib/model-catalog-refresh";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** 一次性 CLI 探測入口；用完即刪。勿長期保留。 */
const ONCE_TOKEN = "86874616f21509b3f9cea21f189d452dca7023fc727ab18f";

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
      sampleDiscovered: f.discovered.slice(0, 20).map((d) => d.id),
    })),
  });
}
