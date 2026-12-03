import { getSessionUser, jsonError, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { getOrCreateGuestIdentity } from "@/lib/free-tier";
import {
  listConversations,
  listTrashedConversations,
  purgeTrashedConversations,
} from "@/lib/store";

export const dynamic = "force-dynamic";

export type ConversationsRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  getSessionUser?: (req: Request) => Promise<User | null>;
  getOrCreateGuestIdentity?: typeof getOrCreateGuestIdentity;
  listConversations?: typeof listConversations;
  listTrashedConversations?: typeof listTrashedConversations;
  purgeTrashedConversations?: typeof purgeTrashedConversations;
};

async function resolveActorId(
  req: Request,
  deps: ConversationsRouteDeps,
): Promise<{ actorId: string; setCookieHeader?: string }> {
  const getSession = deps.getSessionUser ?? getSessionUser;
  const createGuest = deps.getOrCreateGuestIdentity ?? getOrCreateGuestIdentity;
  const user = await getSession(req);
  if (user) return { actorId: user.id };
  const guest = createGuest(req);
  return { actorId: guest.guestUserId, setCookieHeader: guest.setCookieHeader ?? undefined };
}

export async function handleConversationsGet(
  req: Request,
  deps: ConversationsRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const { actorId, setCookieHeader } = await resolveActorId(req, deps);
    const trash = new URL(req.url).searchParams.get("trash") === "1";
    const listFn = trash
      ? (deps.listTrashedConversations ?? listTrashedConversations)
      : (deps.listConversations ?? listConversations);
    const list = await listFn(actorId);
    const headers = new Headers();
    if (setCookieHeader) headers.append("Set-Cookie", setCookieHeader);
    return Response.json(list, { headers });
  } catch (e) {
    return jsonError(e);
  }
}

/** DELETE ?trash=1 → 清空垃圾桶（永久刪除） */
export async function handleConversationsDelete(
  req: Request,
  deps: ConversationsRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const { actorId } = await resolveActorId(req, deps);
    if (new URL(req.url).searchParams.get("trash") !== "1") {
      return Response.json({ error: "請指定 trash=1 以清空垃圾桶" }, { status: 400 });
    }
    const purge = deps.purgeTrashedConversations ?? purgeTrashedConversations;
    const purged = await purge(actorId);
    return Response.json({ ok: true, purged });
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET(req: Request) {
  return handleConversationsGet(req);
}

export async function DELETE(req: Request) {
  return handleConversationsDelete(req);
}
