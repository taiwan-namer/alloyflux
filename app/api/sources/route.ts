import { jsonError, requireSupplier, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { BASE_URL } from "@/lib/providers";
import {
  addSource,
  listSourcesForUser,
  type SourceKind,
  type SourceProvider,
} from "@/lib/sources";

export const dynamic = "force-dynamic";

export type SourcesRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireSupplier?: (req: Request) => Promise<User>;
  listSourcesForUser?: typeof listSourcesForUser;
  addSource?: typeof addSource;
  verifyKey?: (
    provider: SourceProvider,
    apiKey: string,
  ) => Promise<{ ok: boolean; message: string }>;
};

/** 供給者／管理員：綁訂閱與 API Key 貨源（供給者僅見自己的） */
export async function handleSourcesGet(
  req: Request,
  deps: SourcesRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const requireSup = deps.requireSupplier ?? requireSupplier;
    const user = await requireSup(req);
    const list = deps.listSourcesForUser ?? listSourcesForUser;
    return Response.json(await list(user));
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET(req: Request) {
  return handleSourcesGet(req);
}

export async function handleSourcesPost(
  req: Request,
  deps: SourcesRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const requireSup = deps.requireSupplier ?? requireSupplier;
    const user = await requireSup(req);
    const body = (await req.json()) as {
      label?: string;
      kind: SourceKind;
      provider: SourceProvider;
      apiKey: string;
      priority?: number;
      monthlyCapPoints?: number | null;
      /** 客戶端偽造欄位：產品忽略，僅以 session user.id 為 owner */
      ownerUserId?: string;
      userId?: string;
    };
    if (!["supplier", "platform"].includes(body.kind)) return Response.json({ error: "kind 不正確" }, { status: 400 });
    if (!user.isAdmin && body.kind === "platform") {
      return Response.json({ error: "僅管理員可新增平台貨源" }, { status: 403 });
    }
    if (!["gemini", "openai", "anthropic", "xai", "openrouter"].includes(body.provider))
      return Response.json({ error: "provider 不正確" }, { status: 400 });
    if (!body.apiKey?.trim()) return Response.json({ error: "請填入 API Key" }, { status: 400 });

    const verify = deps.verifyKey ?? verifyKey;
    const check = await verify(body.provider, body.apiKey.trim());
    if (!check.ok) return Response.json({ error: `Key 驗證失敗：${check.message}` }, { status: 400 });

    const add = deps.addSource ?? addSource;
    await add({
      label: body.label ?? "",
      kind: body.kind,
      provider: body.provider,
      apiKey: body.apiKey,
      priority: body.priority,
      monthlyCapPoints: body.monthlyCapPoints ?? null,
      ownerUserId: user.id,
    });
    return Response.json({ ok: true });
  } catch (e) {
    return jsonError(e);
  }
}

export async function POST(req: Request) {
  return handleSourcesPost(req);
}

async function verifyKey(provider: SourceProvider, apiKey: string): Promise<{ ok: boolean; message: string }> {
  const req: { url: string; headers: Record<string, string> } =
    provider === "gemini"
      ? { url: `${BASE_URL.gemini}/models?key=${encodeURIComponent(apiKey)}`, headers: {} }
      : provider === "anthropic"
        ? { url: `${BASE_URL.anthropic}/models`, headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" } }
        : provider === "openai"
          ? { url: `${BASE_URL.openai}/models`, headers: { authorization: `Bearer ${apiKey}` } }
          : provider === "xai"
            ? { url: `${BASE_URL.xai}/models`, headers: { authorization: `Bearer ${apiKey}` } }
            : { url: `${BASE_URL.openrouter}/key`, headers: { authorization: `Bearer ${apiKey}` } };
  try {
    const res = await fetch(req.url, { headers: req.headers });
    if (res.ok) return { ok: true, message: "ok" };
    return { ok: false, message: `${res.status} ${(await res.text()).slice(0, 200)}` };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "network error" };
  }
}
