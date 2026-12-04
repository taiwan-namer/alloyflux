import { after } from "next/server";
import { MODELS, findModel, type ModelInfo } from "@/lib/models";
import { routeChat } from "@/lib/gateway";
import {
  GPT_DEPTH_UNSUPPORTED_CODE,
  confirmGptDepthFromUpstream,
  isGptDepthCategory,
  resolveGptCatalogModelId,
  resolveGptDepth,
  serializeGptDepth,
} from "@/lib/gpt-depth-contract";
import {
  modelNeedsPlatformResearch,
  planResearch,
  preparePlatformResearch,
  resolveResearchUserText,
} from "@/lib/research-v2";
import { AUTO_MODEL_ID, applyDeepThink, resolveAutoModel, type AutoDecision } from "@/lib/auto-router";
import { isAbortError, ModelNotInCatalogError, type ChatImage, type ChatMessage } from "@/lib/providers";
import {
  buildConversationStateContext,
  buildInThreadRecallContext,
  refineConversationStateWithFlash,
  updateConversationStateAfterTurn,
} from "@/lib/conversation-state";
import { alignedTail, slideMessagesForUpstream } from "@/lib/context-window";
import { selectUpstreamMessagesForModel, toChatMessages } from "@/lib/gpt-context";
import { getSessionUser, jsonError, type User } from "@/lib/auth";
import { cloudDbProxy } from "@/lib/cloud-api";
import {
  freeQuotaBucketId,
  getFreeDailyStatus,
  getOrCreateGuestIdentity,
  isFreeTierModel,
  releaseFreeDailySlot,
  tryReserveFreeDailySlot,
  type FreeDailyReservationDeps,
  type GuestSourceResolver,
} from "@/lib/free-tier";
import {
  releaseChatSlot,
  tryAcquireChatSlot,
  type ChatConcurrencyDeps,
} from "@/lib/chat-concurrency";
import {
  createSharedRateLimiter,
  type SharedRateLimiterDeps,
} from "@/lib/shared-rate-limiter";
import {
  HIGH_COST_TEMPORARILY_DISABLED,
  isHighCostChatEmergencyActive,
  type HighCostEmergencyControl,
} from "@/lib/chat-high-cost-emergency";
import { emitProductAlert, type AlertLocal } from "@/lib/alert-local";
import {
  addUserMessage,
  applyPersonaFromUserMessage,
  balance,
  buildStyleOverrideContext,
  buildUserMemoryContext,
  createConversation,
  deleteConversation,
  deleteMessage,
  getConversation,
  listMessages,
  settleAssistantMessage,
} from "@/lib/store";
import { buildWorkspaceBrief } from "@/lib/strategy-loop";

export const dynamic = "force-dynamic";

const DB_HISTORY_READ = 80;
const MAX_IMAGES = 3;

function normalizeImages(raw: unknown): ChatImage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatImage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const mimeType = String((item as { mimeType?: unknown }).mimeType ?? "").trim();
    let data = String((item as { data?: unknown }).data ?? "").trim();
    if (!mimeType.startsWith("image/") || !data) continue;
    const comma = data.indexOf(",");
    if (data.startsWith("data:") && comma >= 0) data = data.slice(comma + 1);
    out.push({ mimeType, data });
    if (out.length >= MAX_IMAGES) break;
  }
  return out;
}

export type ChatRouteDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  getSessionUser?: (req: Request) => Promise<User | null>;
  getOrCreateGuestIdentity?: typeof getOrCreateGuestIdentity;
  resolveGuestSource?: GuestSourceResolver;
  getFreeDailyStatus?: typeof getFreeDailyStatus;
  freeReservation?: FreeDailyReservationDeps;
  balance?: typeof balance;
  getConversation?: typeof getConversation;
  listMessages?: typeof listMessages;
  createConversation?: typeof createConversation;
  addUserMessage?: typeof addUserMessage;
  settleAssistantMessage?: typeof settleAssistantMessage;
  deleteConversation?: typeof deleteConversation;
  deleteMessage?: typeof deleteMessage;
  routeChat?: typeof routeChat;
  applyPersonaFromUserMessage?: typeof applyPersonaFromUserMessage;
  buildUserMemoryContext?: typeof buildUserMemoryContext;
  buildStyleOverrideContext?: typeof buildStyleOverrideContext;
  buildConversationStateContext?: typeof buildConversationStateContext;
  updateConversationStateAfterTurn?: typeof updateConversationStateAfterTurn;
  refineConversationStateWithFlash?: typeof refineConversationStateWithFlash;
  buildWorkspaceBrief?: typeof buildWorkspaceBrief;
  preparePlatformResearch?: typeof preparePlatformResearch;
  resolveAutoModel?: typeof resolveAutoModel;
  chatConcurrency?: ChatConcurrencyDeps;
  /** 顯式 shared 模式時走 SharedRateLimitBackend；缺失／出錯不得退回程序內額度 */
  sharedRateLimit?: SharedRateLimiterDeps;
  /** 程序內高成本緊急關閉；未注入＝不阻擋（產品預設） */
  highCostEmergency?: HighCostEmergencyControl | null;
  /** 本機／可注入告警；未注入或停用＝不送（產品預設） */
  alerts?: AlertLocal | null;
};

/**
 * 可注入依賴的 /api/chat 處理器（隔離／P-02 用）。
 * 產品 POST 走本函式；正式路徑 deps 為空＝原行為＋訪客來源不信任 XFF＋並行預留。
 */
export async function handleChatPost(req: Request, deps: ChatRouteDeps = {}): Promise<Response> {
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;

  const getSession = deps.getSessionUser ?? getSessionUser;
  const createGuest = deps.getOrCreateGuestIdentity ?? getOrCreateGuestIdentity;
  const freeDaily = deps.getFreeDailyStatus ?? getFreeDailyStatus;
  const reservationDeps = deps.freeReservation ?? {};
  const balanceOf = deps.balance ?? balance;
  const getConv = deps.getConversation ?? getConversation;
  const listMsgs = deps.listMessages ?? listMessages;
  const createConv = deps.createConversation ?? createConversation;
  const addUser = deps.addUserMessage ?? addUserMessage;
  const settle = deps.settleAssistantMessage ?? settleAssistantMessage;
  const delConv = deps.deleteConversation ?? deleteConversation;
  const delMsg = deps.deleteMessage ?? deleteMessage;
  const chatUpstream = deps.routeChat ?? routeChat;
  const applyPersona = deps.applyPersonaFromUserMessage ?? applyPersonaFromUserMessage;
  const userMemory = deps.buildUserMemoryContext ?? buildUserMemoryContext;
  const styleOverride = deps.buildStyleOverrideContext ?? buildStyleOverrideContext;
  const convStateCtx = deps.buildConversationStateContext ?? buildConversationStateContext;
  const updateConvState = deps.updateConversationStateAfterTurn ?? updateConversationStateAfterTurn;
  const refineFlash = deps.refineConversationStateWithFlash ?? refineConversationStateWithFlash;
  const workspaceBrief = deps.buildWorkspaceBrief ?? buildWorkspaceBrief;
  const prepResearch = deps.preparePlatformResearch ?? preparePlatformResearch;
  const autoResolve = deps.resolveAutoModel ?? resolveAutoModel;

  let freeSlotReserved = false;
  let reservedBucketId: string | undefined;
  let reservedViaShared = false;
  let reservedSharedWindowMs = 86_400_000;
  /** shared 模式：僅未 settle 時 release（成功扣用保留至視窗到期；對齊無預扣） */
  let freeSlotSettled = false;
  const sharedLimiter = createSharedRateLimiter(deps.sharedRateLimit ?? {});
  const releaseFreeSlotIfNeeded = () => {
    if (!freeSlotReserved || !reservedBucketId) return;
    if (reservedViaShared) {
      if (!freeSlotSettled) {
        void sharedLimiter.release({
          key: reservedBucketId,
          windowMs: reservedSharedWindowMs,
        });
      }
    } else {
      releaseFreeDailySlot(reservedBucketId, reservationDeps);
    }
    freeSlotReserved = false;
  };

  let chatSlotHeld = false;
  let chatSlotIdentity: string | undefined;
  const concurrencyDeps = deps.chatConcurrency ?? {};
  const releaseChatSlotIfNeeded = () => {
    if (chatSlotHeld && chatSlotIdentity) {
      releaseChatSlot(chatSlotIdentity, concurrencyDeps);
      chatSlotHeld = false;
    }
  };

  try {
    const sessionUser = await getSession(req);
    const guest = sessionUser
      ? null
      : createGuest(req, deps.resolveGuestSource ? { resolveSource: deps.resolveGuestSource } : undefined);
    const userId = sessionUser ? sessionUser.id : guest!.guestUserId;

    const alertSourceId = guest?.sourceId ?? `user:${userId}`;

    const acquired = tryAcquireChatSlot(userId, concurrencyDeps);
    if (!acquired.ok) {
      await emitProductAlert(deps.alerts, {
        category: "traffic",
        sourceId: alertSourceId,
        code: "CHAT_CONCURRENCY_LIMIT",
      });
      return Response.json(
        {
          error: "同時進行中的對話請求過多，請稍候再送",
          code: "CHAT_CONCURRENCY_LIMIT",
          max: acquired.max,
        },
        { status: 429 },
      );
    }
    chatSlotHeld = true;
    chatSlotIdentity = userId;

    const body = (await req.json()) as {
      conversationId?: string;
      model: string;
      content?: string;
      images?: unknown;
      /** 僅 top 模型有效：改走 medium（單次 Cap 45）；GPT 路徑優先讀 effort */
      deepThink?: boolean;
      /** GPT（chatgpt）集中深度：low｜medium｜high；不支援值具名拒絕 */
      effort?: string;
      /** Auto 專用：「改用主力模型重答」 */
      autoForce?: "main";
      /** 附加策略主體：注入主體共用記憶與各會議室摘要 */
      strategyWorkspaceId?: string;
      /** 聯網查證模式：auto（預設）／force（強制聯網）／off（關閉） */
      webSearchMode?: "auto" | "force" | "off";
    };

    const rejectBeforeStream = (res: Response) => {
      releaseChatSlotIfNeeded();
      releaseFreeSlotIfNeeded();
      return res;
    };

    const isAuto = body.model === AUTO_MODEL_ID;
    const picked = isAuto ? null : findModel(body.model);
    if (!isAuto && !picked) {
      return rejectBeforeStream(Response.json({ error: "未知的模型" }, { status: 400 }));
    }

    const trimmed = (body.content ?? "").trim();
    const images = normalizeImages(body.images);
    if (!trimmed && images.length === 0) {
      return rejectBeforeStream(Response.json({ error: "訊息不能是空的" }, { status: 400 }));
    }

    const upstreamContent = trimmed || "（見附圖）";
    const dbContent = images.length
      ? `[已上傳 ${images.length} 張圖片]\n${upstreamContent}`
      : upstreamContent;

    let convId = body.conversationId;
    // F10：先確認對話歸屬，再讀訊息（不得平行預取他人物件）；ownership miss → soft-deny 清 convId，稍後建新對話
    const userBal = sessionUser ? await balanceOf(sessionUser.id) : 0;
    let prior: Awaited<ReturnType<typeof listMsgs>> = [];
    if (convId) {
      const convRow = await getConv(userId, convId);
      if (!convRow) {
        convId = undefined;
      } else {
        prior = await listMsgs(convId);
      }
    }

    const hasPaidAccess = Boolean(sessionUser && (sessionUser.isAdmin || userBal > 0));
    const freeMode = !hasPaidAccess;

    if (freeMode) {
      if (!isAuto && picked && !isFreeTierModel(picked)) {
        return rejectBeforeStream(
          Response.json(
            {
              error: sessionUser
                ? "此為高階模型，請先開通雲端工作台服務費方案（＋擴充）以解鎖全系列模型"
                : "此為高階模型，請先登入並開通雲端工作台服務費方案；目前可免費選用各家入門模型",
              code: "MODEL_LOCKED",
            },
            { status: 402 },
          ),
        );
      }
      const freeStatus = await freeDaily({
        userId,
        isGuest: !sessionUser,
        ipBucketId: guest?.ipBucketId,
      });
      if (freeStatus.remaining <= 0) {
        await emitProductAlert(deps.alerts, {
          category: "cost",
          sourceId: alertSourceId,
          code: "FREE_QUOTA_EXHAUSTED",
        });
        return rejectBeforeStream(
          Response.json(
            {
              error: sessionUser
                ? `今日免費體驗額度（${freeStatus.limit} 則）已用完，請點左下「＋擴充」開通雲端工作台服務費方案，或明日 00:00 後再試`
                : `今日訪客免費體驗額度（${freeStatus.limit} 則）已用完，請點左下「登入」並開通雲端工作台服務費方案，或明日 00:00 後再試`,
              code: "FREE_QUOTA_EXHAUSTED",
            },
            { status: 402 },
          ),
        );
      }
      const bucketId = freeQuotaBucketId({
        isGuest: !sessionUser,
        userId,
        ipBucketId: guest?.ipBucketId,
      });
      if (sharedLimiter.mode === "shared") {
        const nowMs = deps.sharedRateLimit?.clock?.now() ?? Date.now();
        const windowMs =
          deps.sharedRateLimit?.windowMs ?? Math.max(1, freeStatus.resetAtMs - nowMs);
        // 共享後端為視窗內扣用唯一真相（不疊加 ledger used，避免雙計）
        const sharedResult = await sharedLimiter.tryConsume({
          key: bucketId,
          used: 0,
          limit: freeStatus.limit,
          windowMs,
        });
        if (!sharedResult.ok) {
          if (
            sharedResult.reason === "backend_missing" ||
            sharedResult.reason === "backend_error"
          ) {
            await emitProductAlert(deps.alerts, {
              category: "error_rate",
              sourceId: alertSourceId,
              code: "SHARED_RATE_LIMIT_UNAVAILABLE",
            });
            return rejectBeforeStream(
              Response.json(
                {
                  error: "共享額度服務暫時不可用，請稍後再試",
                  code: "SHARED_RATE_LIMIT_UNAVAILABLE",
                },
                { status: 503 },
              ),
            );
          }
          await emitProductAlert(deps.alerts, {
            category: "cost",
            sourceId: alertSourceId,
            code: "FREE_QUOTA_EXHAUSTED",
          });
          return rejectBeforeStream(
            Response.json(
              {
                error: sessionUser
                  ? `今日免費體驗額度（${freeStatus.limit} 則）已用完，請點左下「＋擴充」開通雲端工作台服務費方案，或明日 00:00 後再試`
                  : `今日訪客免費體驗額度（${freeStatus.limit} 則）已用完，請點左下「登入」並開通雲端工作台服務費方案，或明日 00:00 後再試`,
                code: "FREE_QUOTA_EXHAUSTED",
              },
              { status: 402 },
            ),
          );
        }
        freeSlotReserved = true;
        reservedBucketId = bucketId;
        reservedViaShared = true;
        reservedSharedWindowMs = windowMs;
      } else {
        const reserved = tryReserveFreeDailySlot(
          { bucketId, used: freeStatus.used, limit: freeStatus.limit },
          reservationDeps,
        );
        if (!reserved.ok) {
          await emitProductAlert(deps.alerts, {
            category: "cost",
            sourceId: alertSourceId,
            code: "FREE_QUOTA_EXHAUSTED",
          });
          return rejectBeforeStream(
            Response.json(
              {
                error: sessionUser
                  ? `今日免費體驗額度（${freeStatus.limit} 則）已用完，請點左下「＋擴充」開通雲端工作台服務費方案，或明日 00:00 後再試`
                  : `今日訪客免費體驗額度（${freeStatus.limit} 則）已用完，請點左下「登入」並開通雲端工作台服務費方案，或明日 00:00 後再試`,
                code: "FREE_QUOTA_EXHAUSTED",
              },
              { status: 402 },
            ),
          );
        }
        freeSlotReserved = true;
        reservedBucketId = bucketId;
      }
    }

    let model: ModelInfo;
    let autoDecision: AutoDecision | null = null;
    let autoInput: Parameters<typeof resolveAutoModel>[0] | null = null;
    let gptDepthSent: "low" | "medium" | "high" | null = null;
    if (isAuto) {
      const lastAssistant = [...prior].reverse().find((m) => m.role === "assistant");
      autoInput = {
        text: upstreamContent,
        hasImages: images.length > 0,
        lastAssistant: lastAssistant ? { content: lastAssistant.content, model: lastAssistant.model } : undefined,
        forceMain: body.autoForce === "main",
        freeOnly: freeMode,
      };
      autoDecision = await autoResolve(autoInput);
      if (!autoDecision) {
        return rejectBeforeStream(
          Response.json({ error: "Auto 目前沒有可用模型，請稍後再試或手動選擇模型" }, { status: 503 }),
        );
      }
      model = autoDecision.model;
      console.log("[auto-route]", {
        conv: convId?.slice(0, 8) ?? "new",
        lane: autoDecision.lane,
        model: model.id,
        freeMode,
        reason: autoDecision.reason,
      });
    } else if (isGptDepthCategory(picked!.category)) {
      // GPT3 集中深度契約：選單／序列化／adapter 同值；不支援則 400，不打上游
      const gptResolved = resolveGptDepth({
        effort: body.effort,
        deepThink: freeMode ? false : Boolean(body.deepThink),
        modelEffort: picked!.effort,
      });
      if (!gptResolved.ok) {
        return rejectBeforeStream(
          Response.json(
            { error: gptResolved.message, code: gptResolved.code ?? GPT_DEPTH_UNSUPPORTED_CODE },
            { status: 400 },
          ),
        );
      }
      const familyId = picked!.effort
        ? picked!.id.replace(/-(low|medium|high|xhigh)$/i, "")
        : picked!.id;
      const gptCatalogIds = MODELS.filter((m) => m.category === "chatgpt").map((m) => m.id);
      const wantId = resolveGptCatalogModelId(familyId, gptResolved.depth, gptCatalogIds);
      model = findModel(wantId) ?? { ...picked!, effort: gptResolved.depth };
      gptDepthSent = gptResolved.depth;
    } else {
      model = applyDeepThink(picked!, freeMode ? false : Boolean(body.deepThink));
    }
    const gptSerialized = gptDepthSent ? serializeGptDepth(gptDepthSent) : null;
    const deepThinkApplied = gptSerialized
      ? gptSerialized.deepThink
      : !freeMode && !isAuto && Boolean(body.deepThink) && model.effort === "medium";

    // 高成本緊急關閉：模型解析後、建對話／寫入／上游呼叫前；未注入控制＝不擋
    if (!isFreeTierModel(model) && isHighCostChatEmergencyActive(deps.highCostEmergency)) {
      return rejectBeforeStream(
        Response.json(
          {
            error: "高成本模型暫時關閉，請稍後再試或改用免費入門模型",
            code: HIGH_COST_TEMPORARILY_DISABLED,
          },
          { status: 503 },
        ),
      );
    }

    const userModelTag = isAuto ? AUTO_MODEL_ID : model.id;
    let createdThisTurn = false;
    if (!convId) {
      convId = await createConv(userId, dbContent.slice(0, 30), userModelTag);
      createdThisTurn = true;
    }
    const userMsgId = await addUser(convId, dbContent, userModelTag);

    // 不再重讀 DB：用先前訊息＋本輪 user 組歷史
    const fullHistory: ChatMessage[] = alignedTail(
      [
        ...prior
          .filter((m) => m.content.trim())
          .map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
        { role: "user" as const, content: dbContent },
      ],
      DB_HISTORY_READ,
    );
    // GPT4：啟用時用專屬上下文（最多 16 user-led 組／24k 字）；關閉則既有 slide
    const gptHistory = isGptDepthCategory(model.category)
      ? selectUpstreamMessagesForModel(model.category, fullHistory)
      : null;
    const history = gptHistory
      ? toChatMessages(gptHistory.messages)
      : slideMessagesForUpstream(fullHistory);
    // 視窗外的較早訊息：供本輪「同串關鍵詞回溯」使用（0 額外 DB 查詢）
    const priorOutsideWindowCount = Math.max(0, prior.length - Math.max(0, history.length - 1));
    const recallCtx =
      priorOutsideWindowCount > 0
        ? buildInThreadRecallContext({
            query: upstreamContent,
            olderMessages: prior.slice(0, priorOutsideWindowCount),
          })
        : "";

    if (images.length && history.length) {
      const lastIdx = history.length - 1;
      if (history[lastIdx]?.role === "user") {
        history[lastIdx] = {
          role: "user",
          content: upstreamContent,
          images,
        };
      }
    }

    const workspaceId = sessionUser && typeof body.strategyWorkspaceId === "string" ? body.strategyWorkspaceId : "";
    const webSearchMode =
      body.webSearchMode === "force" || body.webSearchMode === "off" ? body.webSearchMode : "auto";
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const send = (obj: unknown) => controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
        // 問話一入庫立刻通知前端置頂側欄（不必等記憶／workspace context）
        send({ type: "conversation", conversationId: convId });
        const announceAuto = () => {
          if (!autoDecision) return;
          send({
            type: "auto_route",
            modelId: model.id,
            label: model.label,
            lane: autoDecision.lane,
            reason: autoDecision.reason,
          });
        };
        announceAuto();

        // 平行執行「DB 記憶／語氣／狀態筆記」與「Google 聯網查證」（省掉 3~4 秒串行等待）
        const chatTurns = history.map((m) => ({ role: m.role, content: m.content }));
        const quickPlan =
          webSearchMode === "off"
            ? null
            : planResearch({ text: resolveResearchUserText(chatTurns) });
        const shouldRunSearch =
          webSearchMode !== "off" &&
          (webSearchMode === "force" ||
            (modelNeedsPlatformResearch(model) && Boolean(quickPlan?.requireLive)));

        send({
          type: "stage",
          label: shouldRunSearch ? "🔍 Google 檢索一手數據中" : "🧠 思考與撰寫回覆中",
        });

        const loadDbContexts = async () => {
          try {
            await applyPersona({
              userId: sessionUser ? userId : null,
              conversationId: convId,
              content: upstreamContent,
              sourceMessageId: userMsgId,
            });
          } catch (memErr) {
            console.warn("[chat] persona remember failed", memErr instanceof Error ? memErr.message : memErr);
          }
          return Promise.all([
            sessionUser ? userMemory(userId, convId).then((s) => s || "") : Promise.resolve(""),
            styleOverride(sessionUser ? userId : null, convId),
            convStateCtx(convId),
            workspaceId
              ? workspaceBrief(userId, workspaceId)
                  .then((r) =>
                    r.text
                      ? `【使用者附加的策略主體：以下是主體共用記憶與各會議室的最新摘要，回答相關問題時以此為準】\n${r.text}`
                      : "",
                  )
                  .catch((e) => {
                    console.warn("[chat] workspace brief failed", e instanceof Error ? e.message : e);
                    return "";
                  })
              : Promise.resolve(""),
          ]);
        };

        const [[userMemoryCtx, styleOverrideCtx, stateNoteCtx, workspaceCtx], preparedResearch] =
          await Promise.all([
            loadDbContexts(),
            shouldRunSearch
              ? prepResearch({
                  messages: chatTurns,
                  supplyPath: "local",
                  signal: req.signal,
                  webSearchMode,
                }).catch(() => null)
              : Promise.resolve(null),
          ]);

        if (shouldRunSearch) {
          if (preparedResearch?.status === "ok" || preparedResearch?.status === "partial") {
            send({
              type: "stage",
              label: `✅ 已取得 ${preparedResearch.sources.length} 筆來源，整理回覆中`,
            });
          } else {
            send({ type: "stage", label: "🧠 思考與撰寫回覆中" });
          }
        }

        // 事實／狀態／同串回溯 → 非當前指令；語氣 → 獨立 styleOverride 通道
        const extraSystemContext =
          [stateNoteCtx, recallCtx, userMemoryCtx, workspaceCtx].filter((s) => s.trim()).join("\n\n") || undefined;
        const styleOverrideContext = styleOverrideCtx.trim() || undefined;

        let answer = "";
        let settled = false;
        let lastSourceId = "";
        const triedAutoModels = new Set<string>();
        try {
          for (;;) {
            let streamed = false;
            try {
              for await (const ev of chatUpstream(
                model,
                history,
                userId,
                req.signal,
                extraSystemContext,
                undefined,
                styleOverrideContext,
                {
                  cacheAffinityId: convId!,
                  webSearchMode,
                  hasPreparedResearch: webSearchMode === "off" ? false : true,
                  preparedResearch,
                },
              )) {
                if (ev.type === "text" || ev.type === "thinking") streamed = true;
                if (ev.type === "text") answer += ev.text;
                if (ev.type === "source" && typeof (ev as { sourceId?: string }).sourceId === "string") {
                  lastSourceId = (ev as { sourceId: string }).sourceId;
                }
                if (ev.type !== "done") {
                  send(ev);
                  continue;
                }
                await settle({
                  userId,
                  conversationId: convId!,
                  content: answer,
                  model: model.id,
                  sourceId: ev.sourceId,
                  inputTokens: ev.usage.inputTokens,
                  cachedInputTokens: ev.usage.cachedInputTokens,
                  outputTokens: ev.usage.outputTokens,
                  officialCostPoints: ev.officialCostPoints,
                  chargedPoints: freeMode ? 0 : ev.chargedPoints,
                  quotaLabel: ev.usage.quotaLabel,
                  quotaUsedPct: ev.usage.quotaUsedPct,
                  quotaBeforePct: ev.usage.quotaRemainingBeforePct,
                  quotaAfterPct: ev.usage.quotaRemainingAfterPct,
                  upstreamModelVersion: ev.usage.upstreamModelVersion,
                  jobId: ev.jobId,
                  freeMode,
                  ipBucketId: guest?.ipBucketId,
                });
                settled = true;
                freeSlotSettled = true;
                // 本串狀態筆記：吸收本輪＋視窗外舊訊（整則邊界）；失敗不擋回答
                try {
                  const latest = await listMsgs(convId!);
                  await updateConvState({
                    conversationId: convId!,
                    messages: latest,
                  });
                  // 長對話背景 Flash 結構化摘要（不阻塞回應）
                  if (latest.length >= 6) {
                    const bgConvId = convId!;
                    const bgUserId = userId;
                    after(async () => {
                      try {
                        await refineFlash({
                          conversationId: bgConvId,
                          userId: bgUserId,
                          messages: latest,
                        });
                      } catch {
                        /* 背景摘要失敗不影響對話 */
                      }
                    });
                  }
                } catch (stateErr) {
                  console.warn(
                    "[conversation-state] update failed",
                    stateErr instanceof Error ? stateErr.message : stateErr,
                  );
                }
                const nextBal = sessionUser ? await balanceOf(userId) : undefined;
                const nextFree = await freeDaily({
                  userId,
                  isGuest: !sessionUser,
                  ipBucketId: guest?.ipBucketId,
                });
                // 現況 Codex 串流未回報 reasoning.effort → 不得標已確認生效
                const effortOut = gptDepthSent ?? model.effort ?? null;
                const effortConfirmed =
                  gptDepthSent != null
                    ? confirmGptDepthFromUpstream(gptDepthSent, undefined) === "confirmed"
                    : false;
                send({
                  ...ev,
                  chargedPoints: freeMode ? 0 : ev.chargedPoints,
                  balance: nextBal,
                  hasPaidAccess: sessionUser ? sessionUser.isAdmin || (nextBal ?? 0) > 0 : false,
                  freeQuota: nextFree,
                  freeMode,
                  modelId: model.id,
                  effort: effortOut,
                  deepThink: deepThinkApplied,
                  effortConfirmed,
                });
              }
              break;
            } catch (e) {
              if (!autoInput || streamed || !(e instanceof ModelNotInCatalogError) || triedAutoModels.size >= 2) throw e;
              triedAutoModels.add(model.id);
              const next = await autoResolve({ ...autoInput, excludeModelIds: triedAutoModels });
              if (!next) throw e;
              console.log("[auto-route] reroute", { from: model.id, to: next.model.id, reason: e.message });
              autoDecision = next;
              model = next.model;
              announceAuto();
            }
          }
        } catch (e) {
          if (!req.signal.aborted && !isAbortError(e)) {
            send({ type: "error", message: e instanceof Error ? e.message : String(e) });
          }
        } finally {
          // 連線中斷／停止：
          // - 已有半截回覆 → 寫入 DB（不扣點），讓手機等其他裝置還看得到
          // - 完全沒產出 → 回滾本輪，避免空對話／重複附件
          if (!settled && req.signal.aborted) {
            try {
              const partial = answer.trim();
              if (partial) {
                const note = `${partial}\n\n（連線中斷或已停止，回覆未完成）`;
                await settle({
                  userId,
                  conversationId: convId!,
                  content: note,
                  model: model.id,
                  sourceId: lastSourceId || "interrupted",
                  inputTokens: 0,
                  cachedInputTokens: 0,
                  outputTokens: 0,
                  officialCostPoints: 0,
                  chargedPoints: 0,
                  freeMode: true,
                  ipBucketId: guest?.ipBucketId,
                });
                settled = true;
                freeSlotSettled = true;
                try {
                  send({
                    type: "done",
                    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
                    officialCostPoints: 0,
                    chargedPoints: 0,
                    sourceId: lastSourceId || "interrupted",
                    completionStatus: "failed",
                    modelId: model.id,
                  });
                } catch {
                  /* 客戶端已斷線時 enqueue 可能失敗，忽略 */
                }
              } else if (createdThisTurn) {
                await delConv(userId, convId!);
              } else {
                await delMsg(convId!, userMsgId);
              }
            } catch (rollbackErr) {
              console.warn(
                "[chat] abort rollback/partial save failed",
                rollbackErr instanceof Error ? rollbackErr.message : rollbackErr,
              );
            }
          }
          // 預留僅防並行；永久記帳在 settle／ledger。成功或失敗皆釋放 in-flight。
          releaseFreeSlotIfNeeded();
          releaseChatSlotIfNeeded();
          controller.close();
        }
      },
    });

    const headers = new Headers({
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });
    if (guest?.setCookieHeader) headers.append("Set-Cookie", guest.setCookieHeader);
    return new Response(stream, { headers });
  } catch (e) {
    releaseFreeSlotIfNeeded();
    releaseChatSlotIfNeeded();
    return jsonError(e);
  }
}

export async function POST(req: Request) {
  return handleChatPost(req);
}
