import { cloudDbProxy } from "@/lib/cloud-api";
import { isValidRunnerExecutor } from "@/lib/local-runner";
import { authenticateStrategyActorId } from "@/lib/platform-api-auth";
import {
  AUTOPILOT_MAX_STREAK,
  applySessionPauseAction,
  getStrategySession,
  listRunsForSessionBrief,
  listSessionDispatch,
  listSessionMessagesPage,
  listSessionReports,
  readSessionLedgerRaw,
  PAUSE_ACTIONS,
  readDossier,
  softDeleteStrategySession,
  STRATEGY_LIMITS,
  STRATEGY_SESSION_STATUSES,
  templateIdExists,
  updateStrategySession,
  patchRunnerTargetDirAtomic,
  validateSessionModels,
  readRoomMode,
  type PauseAction,
  type StrategySessionStatus,
} from "@/lib/strategy-loop";
import { projectVisibleDelivery, readLedger, renderLedgerForHuman, validateLedgerInput } from "@/lib/strategy-ledger";
import { normalizeSuggestedAsks } from "@/lib/strategy-suggested-asks";
import { normalizeReportFocusIds } from "@/lib/strategy-ux-c9";

export const dynamic = "force-dynamic";

export type StrategySessionGetDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: typeof authenticateStrategyActorId;
  getStrategySession?: typeof getStrategySession;
  listSessionMessagesPage?: typeof listSessionMessagesPage;
  listRunsForSessionBrief?: typeof listRunsForSessionBrief;
  listSessionReports?: typeof listSessionReports;
  listSessionDispatch?: typeof listSessionDispatch;
  readSessionLedgerRaw?: typeof readSessionLedgerRaw;
};

/** F10 remaining：完整 GET 資料組裝路徑（≠ AccessGet） */
export async function handleStrategySessionGet(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: StrategySessionGetDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActorId;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const url = new URL(req.url);
  const part = url.searchParams.get("part");
  const threadOnly = part === "thread";
  const readLedgerRaw = deps.readSessionLedgerRaw ?? readSessionLedgerRaw;
  const getSession = deps.getStrategySession ?? getStrategySession;
  const listMsgs = deps.listSessionMessagesPage ?? listSessionMessagesPage;
  const listRuns = deps.listRunsForSessionBrief ?? listRunsForSessionBrief;
  const listReports = deps.listSessionReports ?? listSessionReports;
  const listDispatch = deps.listSessionDispatch ?? listSessionDispatch;
  if (part === "ledger") {
    const raw = await readLedgerRaw(auth.userId, id);
    if (!raw.found) return Response.json({ error: "Not found" }, { status: 404 });
    const ledger = readLedger(
      raw.ledger && typeof raw.ledger === "object" ? { ledger: raw.ledger } : null,
    );
    return Response.json({
      ledger,
      ledgerText: renderLedgerForHuman(ledger),
    });
  }
  const session = await getSession(auth.userId, id, threadOnly ? { omitMeta: true } : undefined);
  if (!session) return Response.json({ error: "Not found" }, { status: 404 });
  const withMessages = url.searchParams.get("messages") !== "0";
  const before = url.searchParams.get("before");
  const rawLimit = url.searchParams.get("limit");
  const pageMode = before != null || rawLimit != null;
  const lite = url.searchParams.get("lite") === "1";

  const limit =
    rawLimit == null || !Number.isFinite(Number(rawLimit))
      ? STRATEGY_LIMITS.messagesPageSize
      : Number(rawLimit);

  // #8：訊息／runs／reports／dispatch 平行查；lite 跳過 COUNT 與報告內文、runs 大 JSON
  // 路線圖另走 part=ledger，不要跟訊息綁在同一次回應
  const [page, runs, reportRows, dispatch] = await Promise.all([
    withMessages
      ? listMsgs(auth.userId, id, {
          limit,
          before: pageMode ? before : null,
          skipTotal: lite,
          display: threadOnly,
        })
      : Promise.resolve({
          messages: [] as Awaited<ReturnType<typeof listSessionMessagesPage>>["messages"],
          hasMore: false,
          nextCursor: null as string | null,
          total: 0,
        }),
    threadOnly ? Promise.resolve([]) : listRuns(auth.userId, id, lite ? 5 : 10),
    threadOnly ? Promise.resolve([]) : listReports(auth.userId, id, lite ? 20 : 30, { includeContent: false }),
    threadOnly ? Promise.resolve([]) : listDispatch(auth.userId, id, lite ? 30 : 50),
  ]);

  const reports = reportRows.map((r) => ({
    id: r.id,
    requestId: r.requestId,
    kind: r.kind,
    title: r.title,
    chars: r.chars,
    createdAt: r.createdAt,
  }));
  const messages = threadOnly
    ? page.messages.map((m) => {
        const structured = m.structured ?? {};
        const source = typeof structured.source === "string" ? structured.source : undefined;
        const kind = typeof structured.kind === "string" ? structured.kind : undefined;
        return {
          ...m,
          structured: source || kind ? { source, kind } : {},
        };
      })
    : page.messages;
  const ledger = threadOnly
    ? null
    : projectVisibleDelivery(readLedger(session.meta), page.messages);
  const { meta: _meta, pendingInstructions: _pending, ...threadSession } = session;
  const suggestedAsks = normalizeSuggestedAsks(session.meta?.suggestedAsks);
  const runnerTargetDir =
    typeof session.meta?.runnerTargetDir === "string" ? session.meta.runnerTargetDir : "";
  const runnerExecutor = isValidRunnerExecutor(session.meta?.runnerExecutor)
    ? session.meta.runnerExecutor
    : "cursor";
  const runnerModel =
    typeof session.meta?.runnerModel === "string" ? session.meta.runnerModel : "";
  const autopilot = Boolean(session.meta?.autopilot);
  const autopilotStreak = Number(session.meta?.autopilotStreak || 0);
  return Response.json({
    session: {
      ...(threadOnly ? threadSession : session),
      suggestedAsks,
      runnerTargetDir,
      runnerExecutor,
      runnerModel,
      autopilot,
      autopilotStreak: Number.isFinite(autopilotStreak) && autopilotStreak > 0 ? Math.floor(autopilotStreak) : 0,
      autopilotMaxStreak: AUTOPILOT_MAX_STREAK,
    },
    dossier: threadOnly
      ? { strategies: {}, findings: [], decisions: [], fPlan: null }
      : readDossier(session.meta),
    ...(threadOnly
      ? {}
      : { ledger, ledgerText: ledger ? renderLedgerForHuman(ledger) : "" }),
    mode: "classic",
    messages,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
    messageTotal: page.total,
    runs,
    reports,
    dispatch,
    limits: STRATEGY_LIMITS,
  });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleStrategySessionGet(req, ctx);
}

export type StrategySessionPatchDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: typeof authenticateStrategyActorId;
  getStrategySession?: typeof getStrategySession;
  updateStrategySession?: typeof updateStrategySession;
  applySessionPauseAction?: typeof applySessionPauseAction;
  patchRunnerTargetDirAtomic?: typeof patchRunnerTargetDirAtomic;
  templateIdExists?: typeof templateIdExists;
};

export async function handleStrategySessionPatch(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: StrategySessionPatchDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActorId;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const getSession = deps.getStrategySession ?? getStrategySession;
  const updateSession = deps.updateStrategySession ?? updateStrategySession;
  const pauseActionFn = deps.applySessionPauseAction ?? applySessionPauseAction;
  const patchTarget = deps.patchRunnerTargetDirAtomic ?? patchRunnerTargetDirAtomic;
  const templateExists = deps.templateIdExists ?? templateIdExists;
  const body = (await req.json().catch(() => ({}))) as {
    status?: StrategySessionStatus;
    pendingInstructions?: unknown[];
    meta?: Record<string, unknown>;
    model?: string;
    name?: string;
    topic?: string;
    autoDispatch?: boolean;
    pauseAction?: string;
    pauseState?: unknown;
    models?: unknown;
    templateId?: string;
    ledger?: unknown;
    reportFocus?: unknown;
    mode?: string;
    runnerTargetDir?: string;
    runnerExecutor?: string;
    runnerModel?: string;
    autopilot?: boolean;
  };

  if (
    body.runnerTargetDir !== undefined ||
    body.runnerExecutor !== undefined ||
    body.runnerModel !== undefined ||
    typeof body.autopilot === "boolean"
  ) {
    if (body.runnerExecutor !== undefined && !isValidRunnerExecutor(body.runnerExecutor)) {
      return Response.json(
        { error: "runnerExecutor 只能是 direct / alloyflux / cursor / antigravity / codex / claude" },
        { status: 400 },
      );
    }
    const cur = await getSession(auth.userId, id);
    if (!cur) return Response.json({ error: "Not found" }, { status: 404 });
    // UX9：選夾變更與 claim 共享 FOR UPDATE 臨界區（patchRunnerTargetDirAtomic）
    let nextMeta: Record<string, unknown> = { ...cur.meta };
    if (body.runnerTargetDir !== undefined) {
      const atomic = await patchTarget(auth.userId, id, String(body.runnerTargetDir));
      if (!atomic.ok || !atomic.meta) return Response.json({ error: "Not found" }, { status: 404 });
      nextMeta = { ...atomic.meta };
    }
    if (body.runnerExecutor !== undefined) {
      nextMeta.runnerExecutor = body.runnerExecutor;
    }
    if (body.runnerModel !== undefined) {
      nextMeta.runnerModel = String(body.runnerModel).trim().slice(0, 80);
    }
    const patchPatch: { meta: Record<string, unknown>; autoDispatch?: boolean } = { meta: nextMeta };
    if (typeof body.autopilot === "boolean") {
      nextMeta.autopilot = body.autopilot;
      nextMeta.autopilotStreak = 0;
      if (body.autopilot) patchPatch.autoDispatch = true;
    }
    // 若僅改選夾且無其他 meta／autopilot 欄，atomic 已寫入；其餘欄再走 update
    const onlyTarget =
      body.runnerTargetDir !== undefined &&
      body.runnerExecutor === undefined &&
      body.runnerModel === undefined &&
      typeof body.autopilot !== "boolean";
    if (!onlyTarget) {
      const ok = await updateSession(auth.userId, id, patchPatch);
      if (!ok) return Response.json({ error: "Not found" }, { status: 404 });
    }
    return Response.json({
      session: {
        ...cur,
        ...(patchPatch.autoDispatch !== undefined ? { autoDispatch: patchPatch.autoDispatch } : {}),
        meta: nextMeta,
        runnerTargetDir:
          typeof nextMeta.runnerTargetDir === "string" ? nextMeta.runnerTargetDir : "",
        runnerExecutor: isValidRunnerExecutor(nextMeta.runnerExecutor)
          ? nextMeta.runnerExecutor
          : "cursor",
        runnerModel: typeof nextMeta.runnerModel === "string" ? nextMeta.runnerModel : "",
        autopilot: Boolean(nextMeta.autopilot),
        autopilotStreak: Number(nextMeta.autopilotStreak || 0),
        autopilotMaxStreak: AUTOPILOT_MAX_STREAK,
      },
    });
  }

  if (body.mode !== undefined) {
    const cur = await getSession(auth.userId, id);
    if (!cur) return Response.json({ error: "Not found" }, { status: 404 });
    const ok = await updateSession(auth.userId, id, { meta: { ...cur.meta, mode: "classic" } });
    if (!ok) return Response.json({ error: "Not found" }, { status: 404 });
    return Response.json({ session: await getSession(auth.userId, id), mode: "classic" });
  }

  if (body.ledger !== undefined) {
    const checked = validateLedgerInput(body.ledger);
    if (!checked.ok) return Response.json({ error: checked.error }, { status: 400 });
    const cur = await getSession(auth.userId, id);
    if (!cur) return Response.json({ error: "Not found" }, { status: 404 });
    const ok = await updateSession(auth.userId, id, {
      meta: { ...cur.meta, ledger: checked.ledger },
    });
    if (!ok) return Response.json({ error: "Not found" }, { status: 404 });
    const session = await getSession(auth.userId, id);
    return Response.json({
      session,
      ledger: checked.ledger,
      ledgerText: renderLedgerForHuman(checked.ledger),
    });
  }

  /** C9／U1：網頁帶入 reportFocus（最多 3 份；既有 meta 欄位，非新持久化格式） */
  if (body.reportFocus !== undefined) {
    const nextFocus = normalizeReportFocusIds(body.reportFocus);
    if (nextFocus == null) {
      return Response.json({ error: "reportFocus 須為字串陣列（srep_…）" }, { status: 400 });
    }
    const cur = await getSession(auth.userId, id);
    if (!cur) return Response.json({ error: "Not found" }, { status: 404 });
    const nextMeta: Record<string, unknown> = { ...cur.meta, reportFocus: nextFocus };
    const ok = await updateSession(auth.userId, id, { meta: nextMeta });
    if (!ok) return Response.json({ error: "Not found" }, { status: 404 });
    return Response.json({
      session: { ...cur, meta: nextMeta, reportFocus: nextFocus },
      reportFocus: nextFocus,
    });
  }

  if (body.pauseState !== undefined) {
    return Response.json(
      { error: "Direct pauseState writes are forbidden; use pauseAction instead" },
      { status: 400 },
    );
  }

  if (body.pauseAction !== undefined) {
    if (!PAUSE_ACTIONS.includes(body.pauseAction as PauseAction)) {
      return Response.json(
        { error: "pauseAction must be graceful_pause | force_pause | resume" },
        { status: 400 },
      );
    }
    const pauseResult = await pauseActionFn(auth.userId, id, body.pauseAction as PauseAction);
    if (!pauseResult) return Response.json({ error: "Not found" }, { status: 404 });
    return Response.json({ session: pauseResult.session, pauseResult });
  }

  if (body.status && !STRATEGY_SESSION_STATUSES.includes(body.status)) {
    return Response.json({ error: "Invalid status" }, { status: 400 });
  }

  let modelsPatch: ReturnType<typeof validateSessionModels> | undefined;
  if (body.models !== undefined) {
    modelsPatch = validateSessionModels(body.models);
    if (!modelsPatch.ok) return Response.json({ error: modelsPatch.error }, { status: 400 });
  }
  if (body.templateId !== undefined && body.templateId !== "" && !(await templateExists(body.templateId))) {
    return Response.json({ error: "unknown templateId" }, { status: 400 });
  }

  const patch =
    auth.via === "api_key"
      ? {
          status: body.status,
          pendingInstructions: body.pendingInstructions,
          meta: body.meta,
          model: body.model,
          name: body.name,
          topic: body.topic,
          autoDispatch: body.autoDispatch,
          models: modelsPatch?.ok ? modelsPatch.models : undefined,
          templateId: typeof body.templateId === "string" ? body.templateId : undefined,
        }
      : {
          name: typeof body.name === "string" ? body.name : undefined,
          topic: typeof body.topic === "string" ? body.topic : undefined,
          autoDispatch: typeof body.autoDispatch === "boolean" ? body.autoDispatch : undefined,
          model: typeof body.model === "string" ? body.model : undefined,
          models: modelsPatch?.ok ? modelsPatch.models : undefined,
          templateId: typeof body.templateId === "string" ? body.templateId : undefined,
        };
  const ok = await updateSession(auth.userId, id, patch);
  if (!ok) return Response.json({ error: "Not found" }, { status: 404 });
  const session = await getSession(auth.userId, id);
  return Response.json({ session });
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleStrategySessionPatch(req, ctx);
}

export type StrategySessionAccessDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: typeof authenticateStrategyActorId;
  getStrategySession?: typeof getStrategySession;
  softDeleteStrategySession?: typeof softDeleteStrategySession;
};

/**
 * F10 可注入：GET 所有權閘（回傳 session 本體；巢狀列表由完整 GET 負責）。
 * 產品完整 GET 仍走下方 export；本 handler 供離線矩陣與閘道複用。
 */
export async function handleStrategySessionAccessGet(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: StrategySessionAccessDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActorId;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const getSession = deps.getStrategySession ?? getStrategySession;
  const session = await getSession(auth.userId, id);
  if (!session) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ session });
}

/** 軟刪會議室：側欄消失；訊息仍留庫（與對話垃圾桶同概念，暫無還原 UI） */
export async function handleStrategySessionDelete(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: StrategySessionAccessDeps = {},
): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActorId;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const softDel = deps.softDeleteStrategySession ?? softDeleteStrategySession;
  const ok = await softDel(auth.userId, id);
  if (!ok) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ ok: true });
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleStrategySessionDelete(req, ctx);
}
