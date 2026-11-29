import { after } from "next/server";
import { jsonError, requireSessionUserId } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import { createUserApiKey, listUserApiKeys, syncLegacyUserApiKey } from "@/lib/store";

export const dynamic = "force-dynamic";

/** 列出目前金鑰（只回 hint，不含完整密鑰） */
export async function GET(req: Request) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  try {
    const userId = requireSessionUserId(req);
    return Response.json(
      { keys: await listUserApiKeys(userId) },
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

/** 新增一把金鑰；回應含完整 apiKey（僅此一次），單次 DB 往返完成 */
export async function POST(req: Request) {
  const proxied = await cloudDbProxy(req);
  if (proxied) return proxied;
  try {
    const userId = requireSessionUserId(req);
    const body = (await req.json().catch(() => ({}))) as { label?: string };
    const created = await createUserApiKey(userId, body.label, { deferLegacySync: true });
    after(async () => {
      try {
        await syncLegacyUserApiKey(userId, created.apiKey, created.keyHint);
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
