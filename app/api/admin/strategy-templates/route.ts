import { jsonError, requireAdmin, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import {
  createStrategyTemplate,
  listStrategyTemplatesFromDb,
} from "@/lib/strategy-loop";
import type { RecommendedModelSlot } from "@/lib/strategy-templates";

export const dynamic = "force-dynamic";

export type AdminTemplatesRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireAdmin?: (req: Request) => Promise<User>;
  listTemplates?: typeof listStrategyTemplatesFromDb;
  createTemplate?: typeof createStrategyTemplate;
};

export async function handleAdminTemplatesGet(
  req: Request,
  deps: AdminTemplatesRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    await (deps.requireAdmin ?? requireAdmin)(req);
    const list = deps.listTemplates ?? listStrategyTemplatesFromDb;
    const templates = await list({ includeDisabled: true });
    return Response.json({ templates });
  } catch (e) {
    return jsonError(e);
  }
}

export async function handleAdminTemplatesPost(
  req: Request,
  deps: AdminTemplatesRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    await (deps.requireAdmin ?? requireAdmin)(req);
    const body = (await req.json().catch(() => ({}))) as {
      id?: string;
      name?: string;
      description?: string;
      stages?: string[];
      quickPrompts?: string[];
      recommendedModels?: RecommendedModelSlot[];
      systemPrompt?: string;
      streamLeadPreface?: string;
      enabled?: boolean;
      sortOrder?: number;
    };
    if (!body.id?.trim() || !body.name?.trim()) {
      return Response.json({ error: "id 與 name 必填" }, { status: 400 });
    }
    const create = deps.createTemplate ?? createStrategyTemplate;
    const created = await create({
      id: body.id,
      name: body.name,
      description: body.description,
      stages: body.stages,
      quickPrompts: body.quickPrompts,
      recommendedModels: body.recommendedModels,
      systemPrompt: body.systemPrompt,
      streamLeadPreface: body.streamLeadPreface,
      enabled: body.enabled,
      sortOrder: body.sortOrder,
    });
    return Response.json({ ok: true, template: created });
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET(req: Request) {
  return handleAdminTemplatesGet(req);
}

export async function POST(req: Request) {
  return handleAdminTemplatesPost(req);
}
