import { after } from "next/server";
import { jsonError, requireSessionUserId } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { deleteUserApiKey, getUserApiKeySecret, syncLegacyUserApiKeyAfterDelete } from "@/lib/store";

export const dynamic = "force-dynamic";

/** 讀取使用者本人指定金鑰密鑰，供點選直接載入至下方本機啟動指令 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  try {
    const userId = requireSessionUserId(req);
    const { id } = await ctx.params;
    if (!id?.trim()) return Response.json({ error: "缺少金鑰 id" }, { status: 400 });
    const apiKey = await getUserApiKeySecret(userId, id.trim());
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

/** 刪除／撤銷指定金鑰（立即失效，單次 DB 往返完成） */
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  try {
    const userId = requireSessionUserId(req);
    const { id } = await ctx.params;
    if (!id?.trim()) return Response.json({ error: "缺少金鑰 id" }, { status: 400 });
    const res = await deleteUserApiKey(userId, id.trim(), { deferLegacySync: true });
    if (!res.deleted) return Response.json({ error: "找不到金鑰或無權限" }, { status: 404 });
    if (res.deletedApiKey) {
      const deletedApiKey = res.deletedApiKey;
      after(async () => {
        try {
          await syncLegacyUserApiKeyAfterDelete(userId, deletedApiKey);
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
