import { after } from "next/server";
import { jsonError, requireSessionUserId } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { deleteUserApiKey, getUserApiKeySecret, syncLegacyUserApiKeyAfterDelete } from "@/lib/store";

export const dynamic = "force-dynamic";

export type RevealApiKeyDeps = {
  requireSessionUserId?: (req: Request) => string;
  getSecret?: (userId: string, keyId: string) => Promise<string | null>;
  cloudProxy?: (req: Request) => Promise<Response | null>;
};

/**
 * 受認證揭示完整金鑰（可重複呼叫；非「一次性顯示」）。
 * 歸屬：getSecret(userId, keyId) 必須以 session userId 約束（既有 SQL `id=? AND user_id=?`）。
 * 本包未新增此入口——HEAD 已存在；僅抽出可注入 handler 供離線授權鏈測試。
 */
export async function handleGetApiKeyReveal(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: RevealApiKeyDeps = {},
): Promise<Response> {
  const cloudProxy = deps.cloudProxy ?? cloudDbProxy;
  const requireUid = deps.requireSessionUserId ?? requireSessionUserId;
  const getSecret = deps.getSecret ?? getUserApiKeySecret;

  const proxied = await cloudProxy(req);
  if (proxied) return proxied;
  try {
    const userId = requireUid(req);
    const { id } = await ctx.params;
    if (!id?.trim()) return Response.json({ error: "缺少金鑰 id" }, { status: 400 });
    const apiKey = await getSecret(userId, id.trim());
    if (!apiKey) return Response.json({ error: "找不到金鑰或無權限" }, { status: 404 });
    return Response.json(
      { id: id.trim(), apiKey },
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

/** 讀取使用者本人指定金鑰密鑰，供點選直接載入至下方本機啟動指令（可重複揭示） */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleGetApiKeyReveal(req, ctx);
}

export type DeleteApiKeyDeps = {
  requireSessionUserId?: (req: Request) => string;
  deleteUserApiKey?: typeof deleteUserApiKey;
  cloudProxy?: (req: Request) => Promise<Response | null>;
  syncLegacy?: typeof syncLegacyUserApiKeyAfterDelete;
};

/** 刪除／撤銷指定金鑰（立即失效，單次 DB 往返完成） */
export async function handleDeleteApiKey(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: DeleteApiKeyDeps = {},
): Promise<Response> {
  const cloudProxy = deps.cloudProxy ?? cloudDbProxy;
  const proxied = await cloudProxy(req);
  if (proxied) return proxied;
  try {
    const requireUid = deps.requireSessionUserId ?? requireSessionUserId;
    const userId = requireUid(req);
    const { id } = await ctx.params;
    if (!id?.trim()) return Response.json({ error: "缺少金鑰 id" }, { status: 400 });
    const del = deps.deleteUserApiKey ?? deleteUserApiKey;
    const res = await del(userId, id.trim(), { deferLegacySync: true });
    if (!res.deleted) return Response.json({ error: "找不到金鑰或無權限" }, { status: 404 });
    if (res.deletedApiKey) {
      const deletedApiKey = res.deletedApiKey;
      const syncLegacy = deps.syncLegacy ?? syncLegacyUserApiKeyAfterDelete;
      after(async () => {
        try {
          await syncLegacy(userId, deletedApiKey);
        } catch {
          /* ignore legacy sync failure */
        }
      });
    }
    return Response.json(
      { ok: true, deletedId: id.trim() },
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

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleDeleteApiKey(req, ctx);
}
