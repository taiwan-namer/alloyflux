import { cloudDbProxy } from "@/lib/cloud-api";
import { decrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { CATEGORY_LABEL, MODELS } from "@/lib/models";
import { fetchAntigravityAvailableModels, type OAuthCredentials } from "@/lib/oauth";
import { NODE_ONLINE_MS, listOnlineNodesForModel } from "@/lib/node-registry";
import { listSources } from "@/lib/sources";

export const dynamic = "force-dynamic";

const MODELS_CACHE_TTL_MS = 30_000;
const AGY_CATALOG_CACHE_TTL_MS = 10 * 60_000;
let modelsResponseCache: { data: unknown[]; at: number } | null = null;
let agyCatalogIdsCache: { ids: Set<string>; at: number } | null = null;

export type ModelsGetDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  /** 測試注入：公開目錄投影，略過 DB／外連目錄探測 */
  buildCatalog?: () => Promise<unknown[]>;
};

/** GET /api/models — 公開目錄；不回傳金鑰／憑證 */
export async function handleModelsGet(req: Request, deps: ModelsGetDeps = {}): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;

  if (deps.buildCatalog) {
    return Response.json(await deps.buildCatalog());
  }

  const url = new URL(req.url);
  if (
    modelsResponseCache &&
    Date.now() - modelsResponseCache.at < MODELS_CACHE_TTL_MS &&
    url.searchParams.get("fresh") !== "1"
  ) {
    return Response.json(modelsResponseCache.data);
  }

  const [allSources, anyOnlineNodeRow] = await Promise.all([
    listSources(),
    db()
      .prepare(
        `SELECT 1 AS ok FROM supplier_nodes
         WHERE status = 'active' AND accepting_jobs = 1 AND last_seen_at > ?
         LIMIT 1`,
      )
      .get(Date.now() - NODE_ONLINE_MS)
      .catch(() => undefined),
  ]);
  const sources = allSources.filter((s) => s.enabled);
  const hasAnyOnlineNode = Boolean(anyOnlineNodeRow);

  let antigravityIds =
    agyCatalogIdsCache && Date.now() - agyCatalogIdsCache.at < AGY_CATALOG_CACHE_TTL_MS
      ? agyCatalogIdsCache.ids
      : new Set<string>();
  if (antigravityIds.size === 0) {
    try {
      const row = (await db()
        .prepare(
          "SELECT encrypted_key FROM sources WHERE auth_type = 'oauth_sub' AND provider = 'gemini' AND enabled = 1 LIMIT 1",
        )
        .get()) as { encrypted_key: string } | undefined;
      if (row) {
        const creds = JSON.parse(decrypt(row.encrypted_key)) as OAuthCredentials;
        const catalog = await Promise.race([
          fetchAntigravityAvailableModels(creds),
          new Promise<Record<string, unknown>>((_, reject) =>
            setTimeout(() => reject(new Error("agy_catalog_timeout")), 2_500),
          ),
        ]);
        antigravityIds = new Set(Object.keys(catalog));
        if (antigravityIds.size > 0) {
          agyCatalogIdsCache = { ids: antigravityIds, at: Date.now() };
        }
      }
    } catch {
      antigravityIds = agyCatalogIdsCache?.ids ?? new Set();
    }
  }

  const hasGeminiOAuth = sources.some((s) => s.provider === "gemini" && s.authType === "oauth_sub");
  const hasOpenRouter = sources.some((s) => s.provider === "openrouter");

  const data = await Promise.all(
    MODELS.map(async (m) => {
      let available = false;
      let note: string | undefined;

      if (m.category === "node-agent" || m.nodeProviderKey) {
        const pk = m.nodeProviderKey ?? (m.antigravityId ? "antigravity" : m.codexId ? "chatgpt-codex" : "");
        const up = m.nodeUpstreamModel ?? m.antigravityId ?? m.codexId ?? m.id;
        const online =
          hasAnyOnlineNode && pk ? (await listOnlineNodesForModel(pk, up)).length > 0 : false;
        available = online || m.id === "node-mock";
        if (m.id === "node-mock") {
          available = hasAnyOnlineNode
            ? (await listOnlineNodesForModel("mock", "node-mock")).length > 0
            : false;
          note = available ? "Node Agent Online" : "請啟動 Node Agent（npm run node-agent -- start）";
        } else if (!online) {
          note = "等待對應能力的 Node Agent 上線";
        }
      } else if (m.antigravityId) {
        if (hasGeminiOAuth && antigravityIds.size > 0) {
          available = antigravityIds.has(m.antigravityId);
          if (!available) note = "此訂閱帳號的 Antigravity 目錄目前未開放此模型";
        } else if (hasGeminiOAuth) {
          available = true;
        } else if (hasOpenRouter) {
          available = true;
          note = "目前僅 OpenRouter 備援（非供給者 Antigravity 訂閱）";
        } else if (m.provider === "gemini" && sources.some((s) => s.provider === "gemini")) {
          available = !m.category.startsWith("antigravity-");
        } else {
          note = "需要已連結的 Google Antigravity 訂閱或 Node Agent";
        }
      } else {
        available =
          sources.some((s) => s.provider === m.provider || s.provider === "openrouter") &&
          !(m.category === "antigravity-claude" || m.category === "antigravity-gpt");
        if (!available) note = "無可用貨源";
      }

      const effort = m.effort ?? null;
      const familyId = effort ? m.id.replace(/-(low|medium|high|xhigh)$/, "") : m.id;
      const baseFamily = m.label.replace(/\s*·\s*(Low|Medium|High|Extra High)\s*/g, "").trim();
      const familyLabel = m.blurb ? `${baseFamily}（${m.blurb}）` : baseFamily;

      return {
        id: m.id,
        label: m.label,
        familyId,
        familyLabel,
        provider: m.provider,
        category: m.category,
        categoryLabel: CATEGORY_LABEL[m.category],
        quotaPool: m.quotaPool,
        tier: m.tier,
        freeTier: Boolean(m.freeTier),
        effort,
        price: m.price,
        available,
        note,
      };
    }),
  );

  modelsResponseCache = { data, at: Date.now() };
  return Response.json(data);
}

export async function GET(req: Request) {
  return handleModelsGet(req);
}
