import { jsonError, requireSupplier, requireUser, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import {
  assertSourceOwnedBy,
  deleteSource,
  getSourceKind,
  updateSource,
} from "@/lib/sources";

export const dynamic = "force-dynamic";

export type SourceByIdRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireUser?: (req: Request) => Promise<User>;
  requireSupplier?: (req: Request) => Promise<User>;
  getSourceKind?: typeof getSourceKind;
  assertSourceOwnedBy?: typeof assertSourceOwnedBy;
  updateSource?: typeof updateSource;
  deleteSource?: typeof deleteSource;
};

export async function handleSourcePatch(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: SourceByIdRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const { id } = await ctx.params;
    const patch = (await req.json()) as {
      enabled?: boolean;
      priority?: number;
      monthlyCapPoints?: number | null;
      shareLimitPct?: number;
    };
    const keys = Object.keys(patch).filter((k) => (patch as Record<string, unknown>)[k] !== undefined);
    // 節點託管貨源啟停：只要已登入即可（後台操作用），不必 ADMIN／supplier／owner
    const enabledOnly = keys.length === 1 && keys[0] === "enabled" && typeof patch.enabled === "boolean";
    if (enabledOnly) {
      const requireU = deps.requireUser ?? requireUser;
      const user = await requireU(req);
      const kindOf = deps.getSourceKind ?? getSourceKind;
      const kind = await kindOf(id);
      if (!kind) return Response.json({ error: "找不到貨源" }, { status: 404 });
      if (kind === "platform" && !user.isAdmin) {
        return Response.json({ error: "僅管理員可啟停平台直連貨源" }, { status: 403 });
      }
      const update = deps.updateSource ?? updateSource;
      await update(id, { enabled: patch.enabled });
      return Response.json({ ok: true, enabled: patch.enabled });
    }
    const requireSup = deps.requireSupplier ?? requireSupplier;
    const user = await requireSup(req);
    const assertOwned = deps.assertSourceOwnedBy ?? assertSourceOwnedBy;
    await assertOwned(id, user);
    const update = deps.updateSource ?? updateSource;
    await update(id, patch);
    return Response.json({ ok: true });
  } catch (e) {
    return jsonError(e);
  }
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleSourcePatch(req, ctx);
}

export async function handleSourceDelete(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: SourceByIdRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const requireSup = deps.requireSupplier ?? requireSupplier;
    const user = await requireSup(req);
    const { id } = await ctx.params;
    const assertOwned = deps.assertSourceOwnedBy ?? assertSourceOwnedBy;
    await assertOwned(id, user);
    const del = deps.deleteSource ?? deleteSource;
    await del(id);
    return Response.json({ ok: true });
  } catch (e) {
    return jsonError(e);
  }
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleSourceDelete(req, ctx);
}
