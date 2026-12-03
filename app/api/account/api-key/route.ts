import { jsonError, requireUser, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { createUserApiKey, listUserApiKeys } from "@/lib/store";

export const dynamic = "force-dynamic";

export type AccountLegacyApiKeyRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  requireUser?: (req: Request) => Promise<User>;
  createUserApiKey?: typeof createUserApiKey;
  listUserApiKeys?: typeof listUserApiKeys;
};

/**
 * 相容舊前端：POST 改為「新增一把金鑰」（不再覆寫唯一金鑰）。
 * 新介面請改用 /api/account/api-keys。
 */
export async function handleLegacyApiKeyPost(
  req: Request,
  deps: AccountLegacyApiKeyRouteDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  try {
    const requireU = deps.requireUser ?? requireUser;
    const user = await requireU(req);
    const body = (await req.json().catch(() => ({}))) as { label?: string };
    const create = deps.createUserApiKey ?? createUserApiKey;
    const list = deps.listUserApiKeys ?? listUserApiKeys;
    const created = await create(user.id, body.label ?? "新金鑰");
    return Response.json(
      {
        apiKey: created.apiKey,
        key: {
          id: created.id,
          label: created.label,
          keyHint: created.keyHint,
          createdAt: created.createdAt,
        },
        keys: await list(user.id),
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
  return handleLegacyApiKeyPost(req);
}
