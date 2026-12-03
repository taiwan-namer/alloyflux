import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticateStrategyReader } from "@/lib/platform-api-auth";
import { listStrategyTemplatesFromDb } from "@/lib/strategy-loop";
import { DEFAULT_3_AI_PRESET, toPublicStrategyTemplate } from "@/lib/strategy-templates";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type StrategyTemplatesRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User } | null>;
  listStrategyTemplatesFromDb?: typeof listStrategyTemplatesFromDb;
  toPublicStrategyTemplate?: typeof toPublicStrategyTemplate;
};

/**
 * 共享模板目錄（無 userId 過濾）。
 * 仍須登入；本 handler 不改為個人資源、不改公開目錄契約。
 */
export async function handleTemplatesGet(
  req: Request,
  deps: StrategyTemplatesRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyReader;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const list = deps.listStrategyTemplatesFromDb ?? listStrategyTemplatesFromDb;
  const toPublic = deps.toPublicStrategyTemplate ?? toPublicStrategyTemplate;
  const templates = (await list({ includeDisabled: false })).map(toPublic);

  return Response.json({ templates, default3AiPreset: DEFAULT_3_AI_PRESET });
}

export async function GET(req: Request) {
  return handleTemplatesGet(req);
}
