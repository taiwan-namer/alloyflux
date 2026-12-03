import { jsonError, requireAdmin, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import {
  deleteStrategyTemplate,
  getStrategyTemplateById,
  updateStrategyTemplate,
} from "@/lib/strategy-loop";
import type { RecommendedModelSlot } from "@/lib/strategy-templates";
import type { StrategyTemplate } from "@/lib/strategy-templates";

export const dynamic = "force-dynamic";

export type AdminTemplateByIdDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireAdmin?: (req: Request) => Promise<User>;
  getById?: (id: string) => Promise<StrategyTemplate>;
  update?: typeof updateStrategyTemplate;
  remove?: typeof deleteStrategyTemplate;
};

export async function handleAdminTemplateGet(
  req: Request,
  id: string,
  deps: AdminTemplateByIdDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    await (deps.requireAdmin ?? requireAdmin)(req);
    const get = deps.getById ?? getStrategyTemplateById;
    const template = await get(id);
    if (template.id !== id) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    return Response.json({ template });
  } catch (e) {
    return jsonError(e);
  }
}

export async function handleAdminTemplatePatch(
  req: Request,
  id: string,
  deps: AdminTemplateByIdDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    await (deps.requireAdmin ?? requireAdmin)(req);
    const body = (await req.json().catch(() => ({}))) as {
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
    const update = deps.update ?? updateStrategyTemplate;
    const updated = await update(id, {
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
    if (!updated) return Response.json({ error: "Not found" }, { status: 404 });
    return Response.json({ ok: true, template: updated });
  } catch (e) {
    return jsonError(e);
  }
}

export async function handleAdminTemplateDelete(
  req: Request,
  id: string,
  deps: AdminTemplateByIdDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    await (deps.requireAdmin ?? requireAdmin)(req);
    const remove = deps.remove ?? deleteStrategyTemplate;
    const result = await remove(id);
    if (!result.ok) {
      const status = result.error === "not found" ? 404 : 400;
      return Response.json({ error: result.error }, { status });
    }
    return Response.json({ ok: true });
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return handleAdminTemplateGet(req, id);
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return handleAdminTemplatePatch(req, id);
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return handleAdminTemplateDelete(req, id);
}
