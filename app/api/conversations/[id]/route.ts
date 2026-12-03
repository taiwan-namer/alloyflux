import { getSessionUser, jsonError, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { getOrCreateGuestIdentity } from "@/lib/free-tier";
import {
  deleteConversation,
  getConversation,
  listMessagesPage,
  renameConversation,
  restoreConversation,
  softDeleteConversation,
  type Conversation,
  type MessagesPage,
} from "@/lib/store";

export const dynamic = "force-dynamic";

export type ConversationByIdDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  getSessionUser?: (req: Request) => Promise<User | null>;
  getOrCreateGuestIdentity?: typeof getOrCreateGuestIdentity;
  getConversation?: typeof getConversation;
  listMessagesPage?: typeof listMessagesPage;
  renameConversation?: typeof renameConversation;
  restoreConversation?: typeof restoreConversation;
  softDeleteConversation?: typeof softDeleteConversation;
  deleteConversation?: typeof deleteConversation;
};

async function resolveActorId(
  req: Request,
  deps: ConversationByIdDeps,
): Promise<string> {
  const getSession = deps.getSessionUser ?? getSessionUser;
  const createGuest = deps.getOrCreateGuestIdentity ?? getOrCreateGuestIdentity;
  const user = await getSession(req);
  if (user) return user.id;
  return createGuest(req).guestUserId;
}

/**
 * GET /api/conversations/[id] — 先 ownership 再讀訊息（防平行讀他人物件）。
 */
export async function handleConversationGet(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: ConversationByIdDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const actorId = await resolveActorId(req, deps);
    const { id } = await ctx.params;
    const url = new URL(req.url);
    const limitRaw = Number(url.searchParams.get("limit") ?? "5");
    const beforeCreatedAtRaw = url.searchParams.get("beforeCreatedAt");
    const beforeId = url.searchParams.get("beforeId") ?? undefined;
    const beforeCreatedAt =
      beforeCreatedAtRaw != null && beforeCreatedAtRaw !== ""
        ? Number(beforeCreatedAtRaw)
        : undefined;

    const pageOpts = {
      limit: Number.isFinite(limitRaw) ? limitRaw : 5,
      beforeCreatedAt:
        typeof beforeCreatedAt === "number" && Number.isFinite(beforeCreatedAt)
          ? beforeCreatedAt
          : undefined,
      beforeId,
    };

    const getConv = deps.getConversation ?? getConversation;
    const listPage = deps.listMessagesPage ?? listMessagesPage;

    // F10：必須先確認對話歸屬，再讀 messages（不得平行預取他人物件）
    const conversation = (await getConv(actorId, id)) as Conversation | undefined;
    if (!conversation) return Response.json({ error: "找不到對話" }, { status: 404 });

    const page = (await listPage(id, pageOpts)) as MessagesPage;

    return Response.json({
      conversation,
      messages: page.messages,
      hasMore: page.hasMore,
    });
  } catch (e) {
    return jsonError(e);
  }
}

export async function handleConversationPatch(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: ConversationByIdDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const actorId = await resolveActorId(req, deps);
    const { id } = await ctx.params;
    const body = (await req.json()) as { title?: string; restore?: boolean };
    const restore = deps.restoreConversation ?? restoreConversation;
    const rename = deps.renameConversation ?? renameConversation;

    if (body.restore === true) {
      const ok = await restore(actorId, id);
      if (!ok) return Response.json({ error: "找不到可還原的對話" }, { status: 404 });
      return Response.json({ ok: true });
    }

    if (typeof body.title === "string") {
      const ok = await rename(actorId, id, body.title);
      if (!ok) return Response.json({ error: "重新命名失敗" }, { status: 400 });
      return Response.json({ ok: true, title: body.title.trim().slice(0, 80) });
    }

    return Response.json({ error: "請提供 title 或 restore" }, { status: 400 });
  } catch (e) {
    return jsonError(e);
  }
}

export async function handleConversationDelete(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: ConversationByIdDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const actorId = await resolveActorId(req, deps);
    const { id } = await ctx.params;
    const permanent = new URL(req.url).searchParams.get("permanent") === "1";
    const softDel = deps.softDeleteConversation ?? softDeleteConversation;
    const hardDel = deps.deleteConversation ?? deleteConversation;

    if (permanent) {
      await hardDel(actorId, id);
      return Response.json({ ok: true, permanent: true });
    }

    const ok = await softDel(actorId, id);
    if (!ok) return Response.json({ error: "找不到對話" }, { status: 404 });
    return Response.json({ ok: true, trashed: true });
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleConversationGet(req, ctx);
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleConversationPatch(req, ctx);
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleConversationDelete(req, ctx);
}
