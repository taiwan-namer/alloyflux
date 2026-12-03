import { after } from "next/server";
import { jsonError, requireSessionUserId } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { createUserApiKey, listUserApiKeys, syncLegacyUserApiKey } from "@/lib/store";

export const dynamic = "force-dynamic";

export type AccountApiKeysRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireSessionUserId?: (req: Request) => string;
  listUserApiKeys?: typeof listUserApiKeys;
  createUserApiKey?: typeof createUserApiKey;
  syncLegacyUserApiKey?: typeof syncLegacyUserApiKey;
  /** 預設＝next/server `after`；測試可改為同步執行以隔離排程 */
  scheduleAfter?: (task: () => void | Promise<void>) => void;
};

/** 列出目前金鑰（只回 hint，不含完整密鑰） */
export async function handleApiKeysGet(
  req: Request,
  deps: AccountApiKeysRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const requireUid = deps.requireSessionUserId ?? requireSessionUserId;
    const userId = requireUid(req);
    const list = deps.listUserApiKeys ?? listUserApiKeys;
    return Response.json(
      { keys: await list(userId) },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate",
          Pragma: "no-cache",
        },
      },
    );
  } catch (e) {
    return jsonError(e);
  }
}

export async function GET(req: Request) {
  return handleApiKeysGet(req);
}

/** 新增一把金鑰；回應含完整 apiKey（僅此一次），單次 DB 往返完成 */
export async function handleApiKeysPost(
  req: Request,
  deps: AccountApiKeysRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const requireUid = deps.requireSessionUserId ?? requireSessionUserId;
    const userId = requireUid(req);
    const body = (await req.json().catch(() => ({}))) as { label?: string };
    const create = deps.createUserApiKey ?? createUserApiKey;
    const created = await create(userId, body.label, { deferLegacySync: true });
    const syncLegacy = deps.syncLegacyUserApiKey ?? syncLegacyUserApiKey;
    const schedule = deps.scheduleAfter ?? ((task) => after(task));
    schedule(async () => {
      try {
        await syncLegacy(userId, created.apiKey, created.keyHint);
      } catch {
        /* ignore legacy sync failure */
      }
    });
    return Response.json(
      {
        key: {
          id: created.id,
          label: created.label,
          keyHint: created.keyHint,
          createdAt: created.createdAt,
        },
        apiKey: created.apiKey,
      },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate",
          Pragma: "no-cache",
        },
      },
    );
  } catch (e) {
    return jsonError(e);
  }
}

export async function POST(req: Request) {
  return handleApiKeysPost(req);
}
