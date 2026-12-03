import { cloudDbProxy } from "@/lib/cloud-api";
import { authenticatePlatformApiKey } from "@/lib/platform-api-auth";
import {
  addSessionReport,
  assessReportDispatchAffinity,
  getStrategySession,
  STRATEGY_LIMITS,
} from "@/lib/strategy-loop";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";

export type SessionReportPostDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: (req: Request) => Promise<{ user: User; keyHint: string } | null>;
  getStrategySession?: typeof getStrategySession;
  addSessionReport?: typeof addSessionReport;
  assessReportDispatchAffinity?: typeof assessReportDispatchAffinity;
};

/**
 * Cursor 本機彙總後的分析報告（不是原始 K 線／fills）。
 * Body: { title, content, kind?, requestId? }
 * 可注入 deps 供 F10 離線 ownership 測試（仍走本產品 handler）。
 */
export async function handleSessionReportPost(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: SessionReportPostDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticatePlatformApiKey;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { id: sessionId } = await ctx.params;
  const getSession = deps.getStrategySession ?? getStrategySession;
  const session = await getSession(auth.user.id, sessionId);
  if (!session) return Response.json({ error: "Not found" }, { status: 404 });

  const body = (await req.json().catch(() => ({}))) as {
    title?: string;
    content?: string;
    kind?: string;
    requestId?: string;
  };
  const content = (body.content || "").trim();
  if (!content) return Response.json({ error: "content required" }, { status: 400 });
  if (content.length > STRATEGY_LIMITS.reportMaxChars) {
    return Response.json(
      {
        error: `報告 ${content.length} 字，超過上限 ${STRATEGY_LIMITS.reportMaxChars} 字；請在本機再彙總（表格、統計、分組），不要上傳原始資料`,
        limits: STRATEGY_LIMITS,
      },
      { status: 413 },
    );
  }

  const assess = deps.assessReportDispatchAffinity ?? assessReportDispatchAffinity;
  const affinity = await assess(auth.user.id, sessionId, body.requestId);
  const addReport = deps.addSessionReport ?? addSessionReport;
  const created = await addReport({
    sessionId,
    userId: auth.user.id,
    title: body.title || "report",
    content,
    kind: body.kind,
    requestId: body.requestId,
  });
  return Response.json({
    report: created,
    limits: STRATEGY_LIMITS,
    affectsCurrentPackage: affinity.affectsCurrentPackage,
    triggers: affinity.triggers,
    affinityReason: affinity.reason,
  });
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleSessionReportPost(req, ctx);
}
