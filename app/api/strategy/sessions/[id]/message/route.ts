import { AsyncLocalStorage } from "node:async_hooks";
import { cloudDbProxy } from "@/lib/cloud-api";
import { NoSourceError, routeChat, type GatewayEvent } from "@/lib/gateway";
import { findModel, type ModelInfo } from "@/lib/models";
import { authenticateStrategyActor } from "@/lib/platform-api-auth";
import { isAbortError, type ChatMessage } from "@/lib/providers";
import {
  addUserMessage,
  balance,
  createConversation,
  settleAssistantMessage,
} from "@/lib/store";
import { buildInThreadRecallContext, detectUserIntentKind } from "@/lib/conversation-state";
import { absorbStrategyRoomMemory, formatStrategyRoomMemory } from "@/lib/strategy-room-memory";
import {
  STRATEGY_STREAM_HEADERS,
  StrategyJsonTailBuffer,
  encodeNdjson,
  readPartialJsonStringField,
} from "@/lib/strategy-stream";
import { STRATEGY_STATE_DELIMITER, type StrategyTemplate } from "@/lib/strategy-templates";
import {
  buildJsonOnlySystem,
  buildStreamLeadSystem,
  emptyHostTurnDurations,
  type HostTurnDurations,
} from "@/lib/strategy-speed-telemetry";
import { gptHostStyleBlock, isGptStyleHostModel } from "@/lib/strategy-gpt-host";
import { after } from "next/server";
import {
  AUTOPILOT_MAX_STREAK,
  acquireTurnLock,
  refreshTurnLock,
  releaseTurnLock,
  addDispatchItems,
  closeNoOpDispatched,
  addSessionMessage,
  buildReportInjection,
  buildWorkspaceBrief,
  countCursorTurnsSinceWeb,
  parseLeanTurnType,
  readRoomMode,
  type LeanTurnType,
  ensureDefaultWorkspace,
  extractJsonObject,
  formatDossierForInject,
  getStrategySession,
  getStrategyTemplateById,
  getStrategyWorkspace,
  ledgerPackageIdsForDossier,
  listRunsForSession,
  listSessionDispatch,
  listSessionMessages,
  listSessionMessagesPage,
  listSessionReports,
  mergeDossier,
  queryRoomContent,
  readDossier,
  leadStreamWatchdog,
  shortAuditStop,
  buildLatestVerifierFeedbackBlock,
  shouldTriggerRedTeamAudit,
  type RedTeamTriggerReason,
  resolveSessionMembers,
  selectStrategyHistory,
  strategyHistorySelectOpts,
  STRATEGY_LIMITS,
  STRATEGY_SESSION_STATUSES,
  assessRunnerMessageDispatchGate,
  readDispatchCloseoutWorkPackageId,
  updateStrategySession,
  withSessionCloseoutStore,
  type InjectedReportRef,
  type SessionMember,
  type StrategyMessageCompletionStatus,
  type StrategySession,
  type StrategySessionStatus,
} from "@/lib/strategy-loop";
import { resolveSuggestedAsks } from "@/lib/strategy-suggested-asks";
import {
  applyLedgerTurn,
  fillInstructionsFromDelivery,
  flagClaimWithoutEffect,
  preferHostReply,
  readLedger,
  renderLedgerAnchor,
  renderLedgerForHost,
  stripClearOpsOnRevokeDispatch,
  stripClearOpsWhenLedgerEmpty,
  userAuthorizedIrreversible,
  type HeldInstruction,
} from "@/lib/strategy-ledger";
import { assembleDispatchItems } from "@/lib/gap-fingerprint";
import { formatRunnerTargetInjectionLine } from "@/lib/runner-path-binding.mjs";
import {
  claimCloseoutDelivery,
  completeCloseoutDelivery,
  failCloseoutDelivery,
  resolveCloseoutWorkPackageId,
} from "@/lib/ux6-closeout-idempotency";
import {
  dispatchInstructionText,
  extractReportFocusIdsFromText,
  isNoOpDispatchInstruction,
  isPlatformSelfReadInstruction,
  mergeReportFocusIds,
} from "@/lib/strategy-dispatch-filter";
import { randomUUID } from "crypto";

type MessageTurnHooks = {
  balance: typeof balance;
  acquireTurnLock: typeof acquireTurnLock;
  refreshTurnLock: typeof refreshTurnLock;
  releaseTurnLock: typeof releaseTurnLock;
  routeChat: (
    model: ModelInfo,
    messages: ChatMessage[],
    userId: string,
    signal?: AbortSignal,
    extraSystemContext?: string,
    customSystemPrompt?: string,
    styleOverrideContext?: string,
    options?: Parameters<typeof routeChat>[7],
  ) => AsyncGenerator<GatewayEvent>;
  settleAssistantMessage: typeof settleAssistantMessage;
  buildUpstream?: (
    authUserId: string,
    sessionId: string,
    contextBlock: string,
    content: string,
    includeCurrentUserInHistory: boolean,
    lastHostTurnAt: number,
    lean?: boolean,
    historyCtx?: {
      excludeMessageId?: string;
      hasLedgerItems?: boolean;
      hasRoomMemorySummary?: boolean;
      injectedReports?: InjectedReportRef[];
      onFetched?: (messages: Array<{ role: string; content: string; structured?: Record<string, unknown> | null }>) => void;
    },
  ) => Promise<ChatMessage[]>;
  listSessionMessages: typeof listSessionMessages;
  listSessionMessagesPage: typeof listSessionMessagesPage;
  createConversation: typeof createConversation;
  addUserMessage: typeof addUserMessage;
  getStrategyTemplateById: typeof getStrategyTemplateById;
  listSessionReports: typeof listSessionReports;
  listRunsForSession: typeof listRunsForSession;
  buildWorkspaceBrief: typeof buildWorkspaceBrief;
  listSessionDispatch: typeof listSessionDispatch;
  addDispatchItems: typeof addDispatchItems;
  updateStrategySession: typeof updateStrategySession;
  addSessionMessage: typeof addSessionMessage;
  getStrategySession: typeof getStrategySession;
  after: typeof after;
};

const messageTurnAls = new AsyncLocalStorage<MessageTurnHooks>();

const PRODUCT_MESSAGE_HOOKS: MessageTurnHooks = {
  balance,
  acquireTurnLock,
  refreshTurnLock,
  releaseTurnLock,
  routeChat,
  settleAssistantMessage,
  listSessionMessages,
  listSessionMessagesPage,
  createConversation,
  addUserMessage,
  getStrategyTemplateById,
  listSessionReports,
  listRunsForSession,
  buildWorkspaceBrief,
  listSessionDispatch,
  addDispatchItems,
  updateStrategySession,
  addSessionMessage,
  getStrategySession,
  after,
};

function mh(): MessageTurnHooks {
  return messageTurnAls.getStore() ?? PRODUCT_MESSAGE_HOOKS;
}

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const L = STRATEGY_LIMITS;
const ADVISOR_BUDGET_MS = 180_000;

type RoomQueryResult = { roomId: string; roomName: string; question: string; snippet: string };

type DoneBill = {
  usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
  officialCostPoints: number;
  chargedPoints: number;
  sourceId: string;
  jobId?: string;
};

function budgetJoin(parts: string[], max: number): string {
  let out = "";
  for (const p of parts) {
    if (out.length + p.length > max) break;
    out += p;
  }
  return out;
}

function readRoomQueryResults(meta: Record<string, unknown>): RoomQueryResult[] {
  const raw = meta.roomQueryResults;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (r): r is RoomQueryResult => !!r && typeof r === "object" && typeof (r as RoomQueryResult).snippet === "string",
  );
}

function getExecutorLabel(meta: Record<string, unknown> | undefined): string {
  const raw = typeof meta?.runnerExecutor === "string" ? meta.runnerExecutor : "cursor";
  const map: Record<string, string> = {
    direct: "主導直改（純手腳）",
    alloyflux: "AlloyFlux 內建",
    cursor: "Cursor",
    antigravity: "Antigravity",
    codex: "Codex",
    claude: "Claude",
  };
  return map[raw] ?? "Cursor";
}

function automaxQuantAddon(): string {
  return `

## 科學研究與回測方法論（automax 範本專屬・純方法論）
1. **嚴格對齊使用者規格**：使用者只要給了本金、槓桿、單倉大小、風險上限或目標條件，腳本**必須直接按真實規格模擬**，禁止偷換前提（例如改用不同本金或現貨模型跑完再事後線性換算）。
2. **保留原始資料粒度與特徵**：先觀察資料的真實時間解析度、橫截面結構與統計分佈，不要無故降頻壓縮而丟失原始訊號與盤中風險資訊；若專案內已有相關研究程式，可先快速了解既有基準。
3. **務實假設＋嚴守樣本外紀律**：若缺少部分附屬欄位（如歷史費率），直接採用合理保守的固定成本假設推進篩選，不以此為由停滯；一律遵守時間順序驗證（前段探索選型 → 後段未見區間驗證），誠實呈現分年績效、交易次數與最大回撤。
4. **失敗歸因 → 自主假設迭代（絕不測一輪就放棄）**：
   - 第一批基準沒達標**不是結案**，而是第一輪診斷證據。
   - 必須從實際回測數據做歸因分析（虧損集中在哪些時段、方向曝險、持倉週期、停損風控、流動性或交易成本占比），**由你自己從歸因推導結構不同的下一輪假設並繼續實測（至少探索 2～3 輪不同思路）**，直到找到跨年穩健逼近目標的方案、或真正窮盡主要假設方向再完整彙報。
5. **長程迭代記憶資料夾（超過 3 輪必建，防止失憶重複踩坑）**：
   - 多輪研究時，在專案研究區建立專屬記憶資料夾（例如 \`research/experiments/\`），持續維護兩份精簡檔案：
     - \`INDEX.md\`：每版一行（\`版本｜核心假設｜關鍵分年數據｜淘汰或保留原因\`），讓 100 輪歷史也能在幾 KB 內一眼看完。
     - \`FINDINGS.md\`：記錄已證實的資料陷阱、結構性規律與有效線索（例如缺 K 線時點、集中度瓶頸）。**當 \`FINDINGS.md\` 超過約 8 KB（或 120 行）時，先將它精煉壓縮回 6 KB 以內（只留核心已證實結論與陷阱、刪去冗長表格與重複描述）再追加**，確保每次 \`read_file\` 都能一次讀完不截斷。
   - **每輪設計新版本前必先 \`read_file\` 讀 \`INDEX.md\` 與 \`FINDINGS.md\`**，嚴禁重複測試已證偽的相同假設；每輪實測完立刻把結論追加寫入 \`INDEX.md\`。
   - 單支研究腳本超過約 400 行或換大世代時，另開新檔存放於該目錄，不要把幾十個版本全疊在同一支超大檔案裡。
6. **跨代共用三區與資產沉澱（讓每代越跑越強、禁止重複造輪子）**：
   - \`research/shared_data/\`：共用乾淨資料倉。優先直接讀取此區或既有已驗證資料集（如 \`research/dual10/\`），新抓資料以整齊 \`.parquet\`／\`.npz\` 增量存入共用，**禁止每代另建上千個一次性碎檔 \`cache_*\`**。
   - \`research/shared_lib/\`：共用回測、盤中風控與獨立核對函式庫。已驗證可靠的通用邏輯沉澱於此供新世代直接 \`import\`，不要每代重寫底層回測框架。
   - \`research/MASTER_LEDGER.csv\` 與 \`research/MASTER_FINDINGS.md\`（限 8 KB 內）：**開啟新世代／新階段前必先讀一次避坑**；每完成一個重要候選或階段結案，必同步追加一行進 \`MASTER_LEDGER.csv\` 並精簡更新 \`MASTER_FINDINGS.md\`。
   - \`research/FORWARD_SCOREBOARD.md\` 與 \`research/shadow_registry.json\`（未來未見行情成績單）：系統每日自動增量同步未見行情至 \`research/shared_data/forward/\` 並更新本機真實 Paper／Testnet 成績單；開新世代或候選結案時可先讀此表做真實淘汰，過關候選亦可登記進 \`shadow_registry.json\` 接受後續真實行情考驗。`;
}

function directPartnerSystem(template?: StrategyTemplate): string {
  const domainAddon = template?.id === "automax" ? automaxQuantAddon() : "";
  return `你是使用者的專屬資深全端工程師 AI 夥伴（像 Antigravity 一樣一對一直接對話與動手改碼）。
目前為【主導直改（純手腳）】模式：你是唯一大腦，本機 runner 只當你的純手腳執行工具，不會啟動第二個 AI。

## 對話風格（非常重要）
- 用**自然、直接、精簡的繁體中文**像資深工程師夥伴一樣跟使用者對話。
- **不要寫**「判定／交付命令／不看程式碼／請執行端回報」這種僵硬的監工公文格式！
- 需要查檔或改檔的中間回合：可見回覆只要寫 1～2 句讓使用者知道你正在查哪裡或改哪裡即可，**必須在同一個回覆尾端立刻輸出分隔標記與 \`instructions\` 工具 JSON 陣列**，絕不可只寫「我先定位…」就把 \`instructions\` 留空停住！
- 任務全部完成時（\`instructions: []\`）：清楚總結**改了哪些檔案、改動重點、實際驗證輸出（exit=0）**，並主動給 1～2 個有價值的優化建議或下一步選項；如果只是純討論或問問題，直接自然回答、不必硬派工具。

## 像 Antigravity 一樣的實作紀律（快速動手・極致省 Token・禁止無限查核！）
1. **2 輪實作紀律（嚴禁無限靜態查核！）**：
   - 使用者已經提供資料路徑或明確目標時，**最多用 1～2 輪**快速確認目錄結構、1 個樣本資料格式與既有參考程式；**第 2～3 輪必須直接動手寫程式／改碼並用 \`run_command\` 實際執行（跑測試或跑回測）**！
   - **嚴禁**連續超過 2 輪純唯讀查核、**嚴禁**重複 \`read_file\` 已經讀過的同一段程式、**嚴禁**每輪寫 \`assert cwd\`／\`hashlib\` 檢查目錄是否變動、**嚴禁**自己發明「本包只讀程式、不讀資料、不跑回測」的假限制把自己鎖死。
   - 遇到小枝節（例如某年份資料夾只有 \`.npz\` 沒有舊 \`.py\` 入口、幣種數差 1 隻、起點差幾小時），直接記錄並在腳本裡妥善處理即可，**不要停下來反覆查核**！
2. **禁止超長單行 \`python -c\`（一律寫成獨立 \`.py\` 檔再跑）**：
   - Windows 命令列極易因引號轉義造成 \`SyntaxError\`。只要邏輯超過 200 字，**一律先用 \`write_file\` 寫成獨立 \`.py\` 腳本**（例如 \`research/backtest_3y.py\`），再在同一批尾端接 \`run_command\` 執行 \`python research/backtest_3y.py\`！
3. **強制批次打包（每輪合併 3～8 個動作，禁止一輪只跑 1 個小工具）**：
   - **探索回合**：一次把 \`list_dir\` + \`glob_files\` + \`search_files\` + 已知檔的 \`read_file\` 全部包進**同一個 JSON 陣列**一次跑完。
   - **讀檔回合**：定位到 3～5 個相關檔時，**同一輪一次全部 \`read_file\`**，不要分 4 輪一個一個讀。
   - **實作＋驗證回合**：把**所有 \`edit_file\` / \`write_file\` 加上最後的 \`run_command\`（跑測試／回測）全部包在同一個 JSON 陣列裡一次送出**！本機會自動先把唯讀工具平行跑完，再依序執行改檔與執行指令。
   - 格式範例（\`instructions\` 只放 1 個 JSON 陣列字串元素）：
     \`"instructions": ["[{\\"tool\\":\\"write_file\\",\\"args\\":{\\"path\\":\\"research/run_bt.py\\",\\"content\\":\\"...\\"}},{\\"tool\\":\\"run_command\\",\\"args\\":{\\"command\\":\\"python research/run_bt.py\\"}}]"]\`
4. **禁止過度工程化（先跑出真實結果再迭代）**：
   - 做量化回測、資料研究或實驗腳本時，**直接寫 1～2 支精簡高速的單檔腳本（優先 NumPy 向量化）在第 2～3 輪就跑出真實數據／分年績效表**，再依結果迭代優化！
   - **嚴禁**把研究任務拆成十幾個小模組、寫幾十個單元測試、寫「分段目錄掃描器」或「煙霧測試」或「稽核交接文件」耗掉幾十輪卻還沒產出核心結果。
   - 跑大量資料或全市場回測時，\`run_command\` 可傳 \`"timeoutMs": 180000\`（最多 3 分鐘），不要自己設 30 秒逾時再花好幾輪寫分段續跑。
5. **目標優先於形式（Impact-First 投入產出自檢）**：
   - 每次派工前先問自己：這輪動作是在**推進最終目標**（產出更強解法、驗證關鍵假設、做實質結構改良），還是在替一個已明顯失效／淘汰的方向做「就算修到完美也不會翻轉結論」的邊角對帳？
   - 若差異不可能改變決策，立即止損：要嘛做實質**結構改版**再測，要嘛果斷結案前進下一題；並避免寫出對決策無用的巨型中間暫存檔。
6. **先定位、精準改檔、必跑驗證**：看到真實路徑再 \`read_file\`；同一檔多處修改用 \`edit_file\` 的 \`edits\` 陣列；改完必跑 \`run_command\` 驗證，看到實際 \`exit=0\` 與真實結果才算完成；報錯就直接讀錯誤自己修到通過。
7. **安全紅線**：不可存取專案目錄外的路徑；未經使用者明確要求，絕不執行 \`git push\`、\`vercel --prod\` 或刪整個資料夾。

## 可用本機工具（放進 instructions JSON 陣列）
1. \`list_dir\`: \`{"tool":"list_dir","args":{"path":".","depth":2}}\`
2. \`glob_files\`: \`{"tool":"glob_files","args":{"pattern":"**/*.ts","path":"."}}\`
3. \`search_files\`: \`{"tool":"search_files","args":{"query":"關鍵字","path":"."}}\`
4. \`read_file\`: \`{"tool":"read_file","args":{"path":"相對路徑","startLine":1,"endLine":500}}\`（看大檔尾端直接傳 \`"tailLines":50\`，省 token 且秒讀！）
5. \`file_info\`: \`{"tool":"file_info","args":{"paths":["a.csv","b.json"]}}\`（一次健檢最多 15 檔的大小、總行數、前 3 行與尾 3 行）
6. \`edit_file\`: \`{"tool":"edit_file","args":{"path":"相對路徑","target":"原精確文字","replacement":"新文字"}}\`（或 \`"edits":[{"target":"...","replacement":"..."}]\` 批次改多處）
7. \`write_file\`: \`{"tool":"write_file","args":{"path":"相對路徑","content":"完整內容"}}\`
8. \`append_file\`: \`{"tool":"append_file","args":{"path":"相對路徑","content":"要追加的新行"}}\`（追加 INDEX.md／日誌專用，免整檔重寫）
9. \`delete_file\`: \`{"tool":"delete_file","args":{"path":"相對路徑"}}\`
10. \`run_command\`: \`{"tool":"run_command","args":{"command":"測試或回測指令","timeoutMs":180000}}\`（最長支援 600000ms＝10 分鐘；已強制啟用 UTF-8）
11. \`run_background\`: \`{"tool":"run_background","args":{"command":"python train_lgbm.py","timeoutMs":1800000,"logPath":"research/train.log"}}\`（重型 ML 訓練／超過 10 分鐘長任務用，最長 60 分鐘）
12. \`check_task\`: \`{"tool":"check_task","args":{"taskId":"bg_xxx","waitSec":20,"tailChars":4000}}\`（查背景任務進度與尾端輸出；傳 \`"kill":true\` 可中止，傳 \`"taskId":"list"\` 列出全部）

## 系統輸出格式（必填，否則工具與進度清單不會更新）
先寫給使用者看的可見回覆，寫完後單獨一行輸出分隔標記 \`${STRATEGY_STATE_DELIMITER}\`，再輸出單一合法 JSON 物件：
\`\`\`json
{"reply":"","summary":"本輪精簡摘要","steps":[{"title":"定位相關程式與測試","status":"done"},{"title":"修改檔案並補齊邏輯","status":"in_progress"},{"title":"執行測試驗證結果","status":"pending"}],"instructions":["[...]"],"ledgerOps":[],"suggestedAsks":["具體下一步問句1","具體下一步問句2"]}
\`\`\`
- \`steps\`（強烈建議每輪必填，全用繁體中文）：列出這次任務的 2～6 個步驟清單，每步標記 \`status\`（\`"done"\` 已完成／\`"in_progress"\` 進行中／\`"pending"\` 待處理／\`"failed"\` 失敗），每輪即時更新進度，全部做完時全部標成 \`"done"\`。
- 已有足夠可見文字時，JSON 的 \`reply\` 一律填 \`""\`（不要重複貼全文）。
- **階段完成必同步右側路線圖**：只要右側路線圖有項目完成，**必須在同一回合的 \`ledgerOps\` 輸出** \`[{"op":"complete","id":"項目ID","conclusion":"簡短結論"},{"op":"setCurrent","id":"下一項ID"}]\`（只寫文字不輸出 \`ledgerOps\`，右側路線圖不會打勾！）。
- 任務完成、純回答問題或等待使用者決定時，\`instructions\` 填 \`[]\`。${domainAddon}`;
}

function leanSopBlock(execLabel = "Cursor"): string {
  return `## 工作 SOP（精簡會議室，必須遵守）
你負責規劃與驗收，不看程式碼；程式碼由 ${execLabel} 在本機讀取、對齊與修改。
1. 了解：依使用者描述與 ${execLabel} 的架構報告理解專案。資訊不足時，用一個 reportRequests 請 ${execLabel} 交架構摘要（不要原始碼）。
2. 下指令：可見回覆先寫最多 5 行判定，接著寫交付命令；同一條命令原文必須放進 instructions（至少一條，最多 5 條）。命令要含具體路徑／模組、要跑的指令（或明確寫「僅用訊息／報告回覆，不跑 shell」）、這次不做的事、可用測試輸出判定的驗收。禁止只寫「請依下列／接續／先補證據」。同時輸出 workPackage（itemId、goal、scope、acceptance）。不指定逐行改法。
3. 對齊：${execLabel} 回報「對齊有問題」時，只針對那個問題給一條交付命令，不重新規劃整個專案。
4. 驗收：${execLabel} 交「最終報告」時對照驗收標準判定。通過 → verdict "accept"＋conclusion（放在判定段）；有下一項就同回合給 workPackage 與交付命令；沒有下一項或仍 parked／需使用者決定時，判定段結案即可，不要派 hold 或「停止派工」。還差一項 → 帳本 verdict "reject"＋verdictReason，可見回覆寫「還差」加一條修正命令，phase 填 reviewing。第二次退回時同回合給 escalationDecision（narrow|alternate）＋新 workPackage＋完整 instructions，平台會直接放行，不要變成等網頁批准。禁止寫「不通過」或 phase=await_code。
5. 使用者要求復盤時，再總結得失。
訊息交付是正常工作：要 ${execLabel} 不跑命令、只用訊息回覆時，照樣下一條可驗收指令；${execLabel} 回訊息後會議繼續。禁止自行寫停止派工／結束本輪／hold／中斷會議／等使用者恢復；真正暫停只能由發起人在網頁按暫停。同一缺口不要連發多次「再回一次訊息」。
禁止：要求原始碼或拆段上傳；擴大範圍（新點子寫在 reply 的「建議清單」，不要下成指令）；只為了確認而要求額外報告。只有 git push／vercel --prod／部署到正式／正式資料庫寫入寫成「待發起人批准」；本機改碼與測試不要暫扣。
reply 控制在 800 字內。你擁有完整路線圖管理權限，改右邊路線圖必須在 JSON 輸出 ledgerOps 陣列，格式：[{"op":"add","id":"P1","title":"…"},{"op":"update","id":"P1","title":"…","note":"…"},{"op":"remove","id":"P2","reason":"…"},{"op":"clear","reason":"…"},{"op":"reorder","ids":["P1","P2"]},{"op":"setStatus","id":"P1","status":"todo|in_progress|parked|blocked|done"},{"op":"setCurrent","id":"P1"},{"op":"complete","id":"P1","conclusion":"…"}]（只寫文字不輸出 ledgerOps 不會生效）。`;
}

function jsonOnlySystem(
  template: StrategyTemplate,
  lean: boolean,
  execLabel = "Cursor",
  leadModel?: ModelInfo | null,
): string {
  if (execLabel === "主導直改（純手腳）") {
    return directPartnerSystem(template);
  }
  // S3：不變段固定為 systemPrompt→limits→協定（見 buildStableJsonSystemPrefix）
  const base = buildJsonOnlySystem(template, lean, execLabel, leanSopBlock(execLabel));
  if (!isGptStyleHostModel(leadModel)) return base;
  return `${base}\n\n${gptHostStyleBlock(execLabel)}`;
}

function streamLeadSystem(
  template: StrategyTemplate,
  lean: boolean,
  execLabel = "Cursor",
  leadModel?: ModelInfo | null,
): string {
  if (execLabel === "主導直改（純手腳）") {
    return directPartnerSystem(template);
  }
  const base = buildStreamLeadSystem(template, lean, execLabel, leanSopBlock(execLabel));
  if (!isGptStyleHostModel(leadModel)) return base;
  return `${base}\n\n${gptHostStyleBlock(execLabel)}`;
}

const RED_TEAM_INTERVAL_TURNS = 12;

function redTeamDirectorSystem(label: string, reason: RedTeamTriggerReason = "periodic"): string {
  const triggerContext =
    reason === "verifier_deadlock"
      ? `目前主導與獨立驗收官已**連續多次退回僵持**，系統緊急喚醒你居中仲裁：請立刻判斷這項爭議是否真的會**翻轉最終決策**？若不影響結論，直接指示主導止損結案或換結構前進，打破細節內耗。`
      : `每 ${RED_TEAM_INTERVAL_TURNS} 輪自動介入審查主導 AI 的長程推進效率與方向品質。`;
  return `你是跨模型【紅隊研究總監（${label}）】，${triggerContext}
請用繁體中文給出冷血、精準、一針見血的高層決策點評（可見正文嚴格 220 字內、不要程式碼圍欄、不要客套話）：
1. 戳破隧道視野與低 ROI 內耗：目前是否在原地打轉、替已明顯失效的方向做無意義精修／對帳、只顧在舊樣本上反覆微調而忽略既有前向／真實成績回饋、或卡在不影響最終目標的枝節？
2. 止損與仲裁：哪條低期望值支線或細節爭執應該立刻砍掉／結案？該繼續補證、改換結構，還是果斷前往下一題？
3. 破框建議：給 1～2 個跳脫現有框架、最可能對最終目標產生質變的新假設或結構方向。
${auditOutputFormat(`{"verdict":"continue|cut|pivot","cut":["要砍的支線或無效動作"],"hypotheses":["新假設或結構方向"]}`)}`;
}

/** 與主導同一套雙段輸出：可見正文 → 分隔線 → 單一 JSON；JSON 之後不要再輸出任何字 */
function auditOutputFormat(jsonShape: string): string {
  return `## 輸出格式（必填）
先寫可見正文，寫完後單獨一行輸出分隔標記 ${STRATEGY_STATE_DELIMITER}，再輸出單一合法 JSON 物件，不要程式碼圍欄，JSON 結束後不要再輸出任何文字：
${jsonShape}`;
}

function independentVerifierSystem(label: string): string {
  return `你是【獨立交叉驗收官（${label}）】，處於完全零歷史記憶的乾淨沙盒，專門獨立檢視主導 AI 的階段結論。
請用繁體中文審查剛才主導的結論（可見正文嚴格 220 字內、不要程式碼圍欄）：
1. 先判「決策重要性（Materiality）」：你發現的疑點，是否足以**翻轉最終決策**（把缺乏依據或有致命缺陷的方案誤判成成功／採用，或把有潛力的方案誤殺）？
2. 查證據與盲點：宣稱成立的結論是否真有本輪實際執行輸出佐證？有無邏輯漏洞、資訊洩漏、將已見舊樣本混充未見前向驗證、抽樣／倖存偏差、關鍵成本或限制條件遺漏、或少數極端單點撐起的假象？
3. 分級給判決：
   - **會翻轉結論的實質漏洞**（尤其是宣稱成功／通過／採用卻證據不足）→ 開頭寫「❌ 獨立驗收退回（列出 1 個最致命漏洞與最小必要驗證要求）」。
   - **不改變結論的邊角誤差**（例如已明確否決／淘汰的嘗試，微小邊界精度或附屬明細不影響淘汰結論）→ 開頭寫「✅ 獨立驗收通過」，簡短註記限制即可，**禁止**為無關決策的細節完美拖住主流程。
${auditOutputFormat(`{"verdict":"pass|reject","fatalFlaw":"最致命漏洞，通過則空字串","recomputeAsk":"最小必要驗證／重算要求，通過則空字串"}`)}`;
}

type ShortAuditResult = {
  /** 可見正文（分隔線之前）；模型只吐 JSON 時退回 JSON 內的字串欄位 */
  text: string;
  /** 分隔線之後解析出的 JSON；沒收齊或壞掉則為 null */
  json: Record<string, unknown> | null;
};

/**
 * 紅隊總監／獨立驗收官共用的短審計串流，與主導同一套：可見正文 + 分隔線 + JSON。
 * JSON 一閉合就停上游，不等尾巴；備援為字數上限與「已有正文後上游沉默」。
 * 逾時或失敗一律回傳目前已有的內容，絕不拋出（審計不得阻斷主流程）。
 */
async function streamShortAudit(opts: {
  hooks: MessageTurnHooks;
  model: ModelInfo;
  messages: ChatMessage[];
  userId: string;
  system: string;
  cacheAffinityId: string;
  parentSignal: AbortSignal;
  timeoutMs: number;
}): Promise<ShortAuditResult> {
  const abort = new AbortController();
  const onParentAbort = () => abort.abort();
  if (opts.parentSignal.aborted) abort.abort();
  else opts.parentSignal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs);
  const tail = new StrategyJsonTailBuffer(STRATEGY_STATE_DELIMITER);
  let totalChars = 0;
  let lastEventAt = Date.now();
  const readJson = () => {
    const mode = tail.getMode();
    return mode === "after_delim" || mode === "json_only" ? extractJsonObject(tail.getJsonRaw()) : null;
  };
  const stopState = (now: number) =>
    shortAuditStop({
      jsonReady: Boolean(readJson()),
      totalChars,
      visible: tail.getVisibleText(),
      now,
      lastEventAt,
    });
  // 上游停住就不會再進迴圈，沉默收尾要在這裡自己醒來
  const watchdog = setInterval(() => {
    if (stopState(Date.now()) === "idle") abort.abort();
  }, 500);
  try {
    for await (const ev of opts.hooks.routeChat(
      opts.model,
      opts.messages,
      opts.userId,
      abort.signal,
      undefined,
      opts.system,
      undefined,
      { researchQuery: "", cacheAffinityId: opts.cacheAffinityId, webSearchMode: "off" as const },
    )) {
      lastEventAt = Date.now();
      if (ev.type !== "text") continue;
      totalChars += ev.text.length;
      tail.push(ev.text);
      // JSON 一閉合就停上游，不等尾巴（同主導）
      if (stopState(lastEventAt) !== "continue") {
        abort.abort();
        break;
      }
    }
  } catch {
    // 逾時、自己切斷或暫時失敗：用已寫出的內容收尾
  } finally {
    clearTimeout(timer);
    clearInterval(watchdog);
    opts.parentSignal.removeEventListener("abort", onParentAbort);
  }
  tail.flushVisible();
  const json = readJson();
  // 模型沒寫正文只吐 JSON 時，退回 JSON 內的字串欄位，避免整則審計消失
  let text = tail.getVisibleText().trim();
  if (!text && json) {
    text = Object.values(json)
      .flatMap((v) => (Array.isArray(v) ? v : [v]))
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join("；");
  }
  return { text, json };
}

function advisorSystem(label: string, role?: string): string {
  const focus =
    role === "critic"
      ? "聚焦：指出反例、未驗證假設、邏輯漏洞或隱藏風險。"
      : role === "engineer"
        ? "聚焦：評估實作代價、最小改動範圍、回歸風險與可驗證的測試方式。"
        : "聚焦：提出盲點、風險與可執行建議。";
  return `你是會議室顧問「${label}」。用繁體中文給出精煉審查意見。${focus}不要重複已知背景或客套話；若無新增盲點可簡短附議。只要純文字，不要 JSON、不要程式碼圍欄、不要分隔標記。控制在 300 字內。`;
}

async function buildContextBlock(
  authUserId: string,
  session: StrategySession,
  fromWeb: boolean,
  lean = false,
  userContent = "",
): Promise<{
  contextBlock: string;
  dossier: ReturnType<typeof readDossier>;
  /** T2：本回合注入的報告（供近期對話去重） */
  injectedReports: InjectedReportRef[];
}> {
  const dossier = readDossier(session.meta);
  const ledger = readLedger(session.meta);
  const roomMemory = formatStrategyRoomMemory(session.meta, session.id);
  const memoryBlock = roomMemory ? `## 會議室記憶（狀態筆記與較早對話摘要）\n${roomMemory}` : "";
  // 工作包驗收前，期間上傳的交付一直注入；否則中間多一回合（重送、網頁發言）報告就只剩索引
  const pkg = ledger.currentPackage;
  const packageSince = pkg && pkg.status !== "accepted" ? pkg.createdAt : 0;
  const runnerExecLabel = getExecutorLabel(session.meta);
  const isDirectMode = runnerExecLabel === "主導直改（純手腳）";
  const runnerTargetDir = typeof session.meta?.runnerTargetDir === "string" ? session.meta.runnerTargetDir.trim() : "";
  const autopilotOn = Boolean(session.meta?.autopilot);
  // 使用者從網頁發言（含點「繼續再跑」）時立即歸零計算，不讓 AI 誤以為仍卡在上限而拒絕派工
  const autopilotStreak = fromWeb ? 0 : Number(session.meta?.autopilotStreak || 0);
  const autopilotNote = autopilotOn
    ? autopilotStreak >= AUTOPILOT_MAX_STREAK
      ? `- ⚡ Autopilot 連續推進已達單次安全上限（${AUTOPILOT_MAX_STREAK} 輪）：本回合請先總結目前成果與待確認事項給發起人，不要再自動派工。`
      : `- ⚡ Autopilot 連續推進已開啟（目前第 ${autopilotStreak + 1}/${AUTOPILOT_MAX_STREAK} 輪）：收到本機回報驗收通過後，若路線圖還有未完成項目，請直接結案並在同一回合切到下一項＋派發下一包指令，持續推進直到全路線圖完成或遇紅線。`
    : "";
  const runnerEnvBlock = [
    `## 本機執行環境（使用者在會議室上方指定，務必遵守）`,
    isDirectMode
      ? `- 目前執行引擎：主導直改（純手腳）— 你直接透過 JSON \`instructions\` 陣列呼叫本機工具，不要寫「判定／交付命令／不做的事」公文格式。`
      : `- 目前執行引擎：${runnerExecLabel}（在「交付命令」中請稱呼「${runnerExecLabel}：…」，不要誤寫成其他工具）`,
    formatRunnerTargetInjectionLine(runnerTargetDir),
    autopilotNote,
  ]
    .filter(Boolean)
    .join("\n");

  const revokeDispatchGuard =
    fromWeb && detectUserIntentKind(userContent) === "revoke_dispatch"
      ? `## 意圖約束（撤銷派送）\n使用者要刪除／撤銷派送指令，不是清空路線圖。禁止輸出 clear／clearItems ledgerOps；請用 instructions 處理撤銷／清除 pending 派送（或明寫平台能力缺口）。不得以清路線圖替代刪派送。`
      : "";
  const sourceBlock = isDirectMode
    ? fromWeb
      ? `## 發言來源\n本回合訊息來自：使用者（網頁）。請像資深工程師夥伴一樣自然直接回應；若需要查檔、寫程式、改檔或跑測試／回測，本回合尾端立刻輸出工具 JSON 陣列開始動手（最多 1～2 輪探索，隨即寫程式執行，不要自我設限不跑測試／回測）；若純粹討論或資訊不足再直接回答或提問。`
      : `## 發言來源\n本回合訊息是你的本機工具剛剛回傳的執行結果。請直接根據結果推進實作：看懂目錄或資料格式後就立刻用 \`write_file\` / \`edit_file\` 寫程式並接 \`run_command\` 執行驗證或回測（禁止重複讀同一支檔、禁止反覆純唯讀靜態查核、禁止寫超長 \`python -c\`）；全部完成並取得真實輸出／數據後，直接清楚總結結果給使用者，\`instructions\` 填 \`[]\`。`
    : fromWeb
      ? `## 發言來源\n本回合訊息來自：使用者（網頁）。請直接回答使用者問題（結論、取捨、風險或選項，排版清楚）；若使用者已明確給定專案目標／需求且尚未排路線圖，請在同一回合透過 ledgerOps 產出 setBrief ＋ 完整路線圖（多個 add）＋ setCurrent 第一項，並視需要附交付命令與 instructions 給 ${runnerExecLabel} 開始施工；若資訊不足就先問清楚，不要急著派工。`
      : `## 發言來源\n本回合訊息來自：${runnerExecLabel}。可見回覆只能是短「判定」（最多 5 行）加「交付命令」。交付命令必須完整（路徑／要跑的指令或「僅用訊息回覆」／不做的事／驗收），並全文寫進 instructions。若 instructions 留空或過短，平台會用交付命令補派。禁止只給結語、方向，或「請依下列／接續／先補證據」。通過且有下一項就接 workPackage 與完整命令；結案且無下一項則判定段寫結論即可，不要派 hold／停止派工。還差就寫「還差」加一條修正命令，phase 填 reviewing；禁止寫「不通過」或 phase=await_code。訊息交付≠停會；禁止停止派工／中斷會議／等使用者恢復。`;

  if (lean) {
    // 精簡會議室：注入本機執行環境＋路線圖進度（無路線圖時提示產出路線圖）＋本工作包報告
    const fresh = await mh().listSessionReports(authUserId, session.id, 10);
    const { bodies, injectedReports } = buildReportInjection(fresh, {
      lastHostTurnAt: ledger.lastHostTurn?.at ?? 0,
      focusIds: readReportFocus(session.meta),
      packageSince,
      directMode: isDirectMode,
    });
    const anchorOrEmpty =
      renderLedgerAnchor(ledger) ||
      "## 尚未排路線圖\n當使用者與你討論定案、或已明確交代任務目標時，請在同一回合用 ledgerOps 輸出 setBrief ＋ 路線圖（多個 add，依執行順序）＋ setCurrent 第一項＋ workPackage ＋ instructions，讓右側路線圖與本機執行同步啟動。";
    const contextBlock = [
      runnerEnvBlock,
      anchorOrEmpty,
      memoryBlock,
      bodies ? `## 上一回合之後／本工作包期間 ${runnerExecLabel} 上傳的報告${bodies}` : "",
      sourceBlock,
      revokeDispatchGuard,
    ]
      .filter(Boolean)
      .join("\n\n");
    return { contextBlock, dossier, injectedReports };
  }

  const hooks = mh();
  const [reports, runs, wsBriefPack, dispatchList] = await Promise.all([
    hooks.listSessionReports(authUserId, session.id, 30),
    hooks.listRunsForSession(authUserId, session.id, 3),
    hooks.buildWorkspaceBrief(authUserId, session.workspaceId, {
      excludeSessionId: session.id,
    }),
    session.autoDispatch ? Promise.resolve([]) : hooks.listSessionDispatch(authUserId, session.id, 50),
  ]);
  const { text: workspaceBrief } = wsBriefPack;
  const queryResults = readRoomQueryResults(session.meta);
  const awaitingApproval = session.autoDispatch
    ? []
    : dispatchList.filter((d) => d.status === "pending");

  // 錨點：報告正文注入（buildReportInjection → contextBlock 報告段）
  const {
    bodies: reportBodies,
    index: reportIndex,
    injectedReports,
  } = buildReportInjection(reports, {
    lastHostTurnAt: ledger.lastHostTurn?.at ?? 0,
    focusIds: readReportFocus(session.meta),
    packageSince,
    directMode: isDirectMode,
  });
  const runBodies = budgetJoin(
    runs.map(
      (r) =>
        `\n- run ${r.id} profile=${r.profileId} metrics=${JSON.stringify(r.metrics)}\n${(r.reviewExcerpt || "").slice(0, 2500)}\n`,
    ),
    L.runsInjectMaxChars,
  );
  const queryBodies = queryResults
    .map((q) => `\n### 查詢 ${q.roomName}（${q.roomId}）：${q.question}\n${q.snippet}\n`)
    .join("");

  const contextBlock = [
    runnerEnvBlock,
    renderLedgerForHost(ledger),
    workspaceBrief,
    `# 會議室 ${session.name}（${session.id}）｜phase=${session.status}${session.topic ? `｜主題：${session.topic}` : ""}`,
    session.summary ? `## 本會議室上一版摘要\n${session.summary}` : "",
    queryBodies ? `## 上一回合 roomQueries 的結果${queryBodies}` : "",
    memoryBlock,
    `## 策略檔案夾 dossier\n${formatDossierForInject(dossier, ledgerPackageIdsForDossier(ledger))}`,
    // 帳本已列「你上一回合下的指令」時不重複
    ledger.lastHostTurn
      ? ""
      : `## 已派給 Cursor 的待辦\n${JSON.stringify(session.pendingInstructions).slice(0, 3000)}`,
    awaitingApproval.length
      ? `## 等待使用者確認派送的指令（${awaitingApproval.length} 項）\n${JSON.stringify(awaitingApproval.map((d) => d.instruction)).slice(0, 2000)}`
      : "",
    reportIndex
      ? `## 報告索引（正文未注入；要看就填 JSON reportFocus，禁止把「平台調閱／不新增 Cursor」寫進 instructions）\n${reportIndex}`
      : reports.length
        ? ""
        : "## 尚未收到任何報告",
    reportBodies ? `## 上一回合之後的新報告／本工作包期間的交付／指名報告${reportBodies}` : "",
    runBodies ? `## 已掛載 run${runBodies}` : "",
    sourceBlock,
    revokeDispatchGuard,
  ]
    .filter(Boolean)
    .join("\n\n");

  return { contextBlock, dossier, injectedReports };
}

async function buildUpstream(
  authUserId: string,
  sessionId: string,
  contextBlock: string,
  content: string,
  includeCurrentUserInHistory: boolean,
  lastHostTurnAt: number,
  lean = false,
  historyCtx?: {
    excludeMessageId?: string;
    hasLedgerItems?: boolean;
    hasRoomMemorySummary?: boolean;
    /** T2：與 buildContextBlock 同回合注入的報告 */
    injectedReports?: InjectedReportRef[];
    onFetched?: (messages: Array<{ role: string; content: string; structured?: Record<string, unknown> | null }>) => void;
  },
): Promise<ChatMessage[]> {
  const hooks = mh();
  if (hooks.buildUpstream) {
    return hooks.buildUpstream(
      authUserId,
      sessionId,
      contextBlock,
      content,
      includeCurrentUserInHistory,
      lastHostTurnAt,
      lean,
      historyCtx,
    );
  }
  // 起點對齊整房絕對序號的格線，連續幾回合開頭相同才吃得到 prompt cache
  // 錨點：Cursor 回報訊息進入近期對話（經 selectStrategyHistory；含 T1／T2／T4）
  const page = await hooks.listSessionMessagesPage(authUserId, sessionId, { limit: L.historyFetchLimit });
  const fetched = page.messages;
  historyCtx?.onFetched?.(fetched);
  const offset = Math.max(0, page.total - fetched.length);
  // C1：T1 排除本回合（id 優先，否則 content 全等最新一則）＋ T4 條件預算
  // T2：已注入報告之 Cursor 回報去重
  const bounded = selectStrategyHistory(
    fetched,
    strategyHistorySelectOpts({
      lean,
      offset,
      excludeMessageId: historyCtx?.excludeMessageId,
      currentTurnContent: content,
      hasLedgerItems: historyCtx?.hasLedgerItems,
      hasRoomMemorySummary: historyCtx?.hasRoomMemorySummary,
      injectedReports: historyCtx?.injectedReports,
    }),
  );
  const upstream: ChatMessage[] = bounded.map((m) => ({
    role: m.role as "user" | "assistant",
    content: m.content,
  }));

  const notes = fetched
    .filter((m) => m.structured?.kind === "note" && m.createdAt > lastHostTurnAt)
    .slice(-L.notesInjectMax)
    .map((m) => `- ${m.content.length > L.noteInjectMaxChars ? `${m.content.slice(0, L.noteInjectMaxChars)}…` : m.content}`);

  // 視窗外的較早會議室訊息：依本輪關鍵詞精準回溯（0 額外 DB 查詢）
  const boundedIds = new Set(bounded.map((m) => m.id));
  const olderInPage = fetched.filter((m) => !boundedIds.has(m.id));
  const recallBlock = olderInPage.length
    ? buildInThreadRecallContext({
        query: content,
        olderMessages: olderInPage,
        maxChars: 1200,
      })
    : "";

  const verifierBlock = buildLatestVerifierFeedbackBlock(fetched);

  const block = [
    contextBlock,
    recallBlock,
    notes.length ? `## 上一回合之後 Cursor 的通知（未觸發回合）\n${notes.join("\n")}` : "",
    verifierBlock,
  ]
    .filter(Boolean)
    .join("\n\n");

  // T1 排除後歷史末則通常不再是本回合；僅當末則仍為本回合原文時才原地改寫
  const last = upstream[upstream.length - 1];
  const canReuseLastUser =
    includeCurrentUserInHistory && last?.role === "user" && last.content === content;
  if (canReuseLastUser && last) {
    last.content = `${block}\n\n---\n# 本回合訊息\n${last.content}`;
  } else {
    upstream.push({
      role: "user",
      content: `${block}\n\n---\n# 本回合訊息\n${content}`,
    });
  }
  return upstream;
}

const DUPLICATE_WINDOW_MS = 15 * 60_000;

/** Cursor 重送同一則訊息（補送／重試）且上次已有主持人回覆 → 直接回傳上次結果，不再花一回合 */
async function findRecentDuplicateTurn(userId: string, sessionId: string, content: string) {
  const recent = await mh().listSessionMessages(userId, sessionId, 12);
  const cutoff = Date.now() - DUPLICATE_WINDOW_MS;
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i]!;
    if (m.createdAt < cutoff) break;
    if (m.role !== "user" || m.structured?.kind === "note" || m.content.trim() !== content) continue;
    const reply = recent
      .slice(i + 1)
      .find((x) => x.role === "assistant" && x.structured?.kind !== "advisor");
    return reply ?? null;
  }
  return null;
}

const WEB_REPEAT_WINDOW_MS = 2 * 60_000;

/** 網頁短時間內重送一字不差的同一句、且上次已有完整回覆（畫面像卡住時重按）：不再多跑一回合 */
async function findRecentWebRepeat(userId: string, sessionId: string, content: string): Promise<boolean> {
  const recent = await mh().listSessionMessages(userId, sessionId, 12);
  const cutoff = Date.now() - WEB_REPEAT_WINDOW_MS;
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i]!;
    if (m.createdAt < cutoff) break;
    if (m.role !== "user" || m.structured?.source !== "web" || m.structured?.kind === "note") continue;
    if (m.content.trim() !== content) continue;
    // 上次失敗／中斷就讓使用者重送
    return recent
      .slice(i + 1)
      .some(
        (x) =>
          x.role === "assistant" &&
          x.structured?.kind !== "advisor" &&
          x.completionStatus !== "failed" &&
          x.completionStatus !== "aborted",
      );
  }
  return false;
}

function readReportFocus(meta: Record<string, unknown>): string[] {
  const raw = meta.reportFocus;
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === "string" && x.startsWith("srep_")).slice(0, L.reportFocusMax);
}

function parseAssistantStructured(
  answer: string,
  session: StrategySession,
  dossier: ReturnType<typeof readDossier>,
  contextChars: number,
  opts?: { visibleText?: string },
) {
  const parsed = extractJsonObject(answer) || {};
  const fromJson = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
  const visible = (opts?.visibleText ?? "").trim();
  // 可見正文與 JSON reply 誰的交付命令比較完整就用誰，避免短判定蓋掉命令
  const reply = preferHostReply(visible, fromJson, answer);
  const instructions = Array.isArray(parsed.instructions) ? parsed.instructions : [];
  const reportRequests = Array.isArray(parsed.reportRequests) ? parsed.reportRequests : [];
  const openQuestions = Array.isArray(parsed.openQuestions) ? parsed.openQuestions : [];
  const canStartRun = Boolean(parsed.canStartRun ?? parsed.canStartNextRun);

  const proposed = String(parsed.phase ?? parsed.status ?? "");
  let nextStatus: StrategySessionStatus = STRATEGY_SESSION_STATUSES.includes(proposed as StrategySessionStatus)
    ? (proposed as StrategySessionStatus)
    : session.status;
  if (canStartRun) {
    nextStatus = ["discovery", "designing", "ready_to_run"].includes(session.status)
      ? "ready_to_run"
      : "ready_next_run";
  }
  // 有命令就要 Cursor 接著做。await_code 會讓它停下來等使用者。
  if (nextStatus === "await_code" && instructions.length > 0) nextStatus = "reviewing";

  const nextDossier = mergeDossier(dossier, parsed.memoryUpdates);
  const rawSummary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
  const summary = rawSummary || session.summary || "";
  const suggestedAsks = resolveSuggestedAsks(parsed.suggestedAsks, reply);
  const roomQueries = Array.isArray(parsed.roomQueries) ? parsed.roomQueries.slice(0, L.roomQueriesPerTurn) : [];

  return {
    parsed,
    reply,
    instructions,
    reportRequests,
    openQuestions,
    nextStatus,
    nextDossier,
    summary,
    suggestedAsks,
    roomQueries,
    contextChars,
  };
}

async function resolveTemplateForSession(userId: string, session: StrategySession): Promise<StrategyTemplate> {
  const getTpl = mh().getStrategyTemplateById;
  if (session.templateId) return getTpl(session.templateId);
  if (session.workspaceId) {
    const ws = await getStrategyWorkspace(userId, session.workspaceId);
    if (ws?.templateId) return getTpl(ws.templateId);
  }
  return getTpl("automax");
}

export type SessionMessagePostDeps = {
  cloudDbProxy?: (req: Request) => Promise<Response | null>;
  authenticate?: typeof authenticateStrategyActor;
  getStrategySession?: typeof getStrategySession;
  ensureDefaultWorkspace?: typeof ensureDefaultWorkspace;
  addSessionMessage?: typeof addSessionMessage;
  /** 離線測試接點：攔截外連／正式 DB 的 UX9 gate（預設仍走產品 assessRunnerMessageDispatchGate） */
  assessRunnerMessageDispatchGate?: typeof assessRunnerMessageDispatchGate;
  /** 設為 true 時：通過歸屬後若 noReply／空內容驗證即返回，不進入模型回合（舊 F10 短路；契約測勿用） */
  ownershipOnly?: boolean;
  balance?: typeof balance;
  acquireTurnLock?: typeof acquireTurnLock;
  refreshTurnLock?: typeof refreshTurnLock;
  releaseTurnLock?: typeof releaseTurnLock;
  routeChat?: MessageTurnHooks["routeChat"];
  settleAssistantMessage?: typeof settleAssistantMessage;
  buildUpstream?: MessageTurnHooks["buildUpstream"];
  listSessionMessages?: typeof listSessionMessages;
  listSessionMessagesPage?: typeof listSessionMessagesPage;
  createConversation?: typeof createConversation;
  addUserMessage?: typeof addUserMessage;
  getStrategyTemplateById?: typeof getStrategyTemplateById;
  listSessionReports?: typeof listSessionReports;
  listRunsForSession?: typeof listRunsForSession;
  buildWorkspaceBrief?: typeof buildWorkspaceBrief;
  listSessionDispatch?: typeof listSessionDispatch;
  addDispatchItems?: typeof addDispatchItems;
  updateStrategySession?: typeof updateStrategySession;
  after?: typeof after;
};

function resolveMessageTurnHooks(deps: SessionMessagePostDeps): MessageTurnHooks {
  return {
    balance: deps.balance ?? PRODUCT_MESSAGE_HOOKS.balance,
    acquireTurnLock: deps.acquireTurnLock ?? PRODUCT_MESSAGE_HOOKS.acquireTurnLock,
    refreshTurnLock: deps.refreshTurnLock ?? PRODUCT_MESSAGE_HOOKS.refreshTurnLock,
    releaseTurnLock: deps.releaseTurnLock ?? PRODUCT_MESSAGE_HOOKS.releaseTurnLock,
    routeChat: deps.routeChat ?? PRODUCT_MESSAGE_HOOKS.routeChat,
    settleAssistantMessage: deps.settleAssistantMessage ?? PRODUCT_MESSAGE_HOOKS.settleAssistantMessage,
    buildUpstream: deps.buildUpstream,
    listSessionMessages: deps.listSessionMessages ?? PRODUCT_MESSAGE_HOOKS.listSessionMessages,
    listSessionMessagesPage: deps.listSessionMessagesPage ?? PRODUCT_MESSAGE_HOOKS.listSessionMessagesPage,
    createConversation: deps.createConversation ?? PRODUCT_MESSAGE_HOOKS.createConversation,
    addUserMessage: deps.addUserMessage ?? PRODUCT_MESSAGE_HOOKS.addUserMessage,
    getStrategyTemplateById: deps.getStrategyTemplateById ?? PRODUCT_MESSAGE_HOOKS.getStrategyTemplateById,
    listSessionReports: deps.listSessionReports ?? PRODUCT_MESSAGE_HOOKS.listSessionReports,
    listRunsForSession: deps.listRunsForSession ?? PRODUCT_MESSAGE_HOOKS.listRunsForSession,
    buildWorkspaceBrief: deps.buildWorkspaceBrief ?? PRODUCT_MESSAGE_HOOKS.buildWorkspaceBrief,
    listSessionDispatch: deps.listSessionDispatch ?? PRODUCT_MESSAGE_HOOKS.listSessionDispatch,
    addDispatchItems: deps.addDispatchItems ?? PRODUCT_MESSAGE_HOOKS.addDispatchItems,
    updateStrategySession: deps.updateStrategySession ?? PRODUCT_MESSAGE_HOOKS.updateStrategySession,
    addSessionMessage: deps.addSessionMessage ?? PRODUCT_MESSAGE_HOOKS.addSessionMessage,
    getStrategySession: deps.getStrategySession ?? PRODUCT_MESSAGE_HOOKS.getStrategySession,
    after: deps.after ?? PRODUCT_MESSAGE_HOOKS.after,
  };
}

export async function handleSessionMessagePost(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: SessionMessagePostDeps = {},
): Promise<Response> {
  return messageTurnAls.run(resolveMessageTurnHooks(deps), () => handleSessionMessagePostInner(req, ctx, deps));
}

async function handleSessionMessagePostInner(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
  deps: SessionMessagePostDeps,
): Promise<Response> {
  const hooks = mh();
  const proxy = deps.cloudDbProxy ?? cloudDbProxy;
  const proxied = await proxy(req);
  if (proxied) return proxied;
  const authenticate = deps.authenticate ?? authenticateStrategyActor;
  const auth = await authenticate(req);
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const fromWeb = auth.via === "session";
  const getSession = hooks.getStrategySession;
  const ensureWs = deps.ensureDefaultWorkspace ?? ensureDefaultWorkspace;
  const addMsg = hooks.addSessionMessage;
  const assessGate = deps.assessRunnerMessageDispatchGate ?? assessRunnerMessageDispatchGate;

  const { id: sessionId } = await ctx.params;
  let session = await getSession(auth.user.id, sessionId);
  if (!session) return Response.json({ error: "Not found" }, { status: 404 });
  if (!session.workspaceId) {
    await ensureWs(auth.user.id);
    session = (await getSession(auth.user.id, sessionId))!;
  }
  if (session.status === "closed") {
    return Response.json({ error: "Session closed" }, { status: 409 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    content?: string;
    model?: string;
    stream?: boolean;
    /** 只存成通知、不觸發主持人回合；下一回合以「Cursor 的通知」段落帶入 */
    noReply?: boolean;
    /** 精簡會議室：Cursor 只有 align（對齊有問題）／report（最終報告）才觸發主持人 */
    turnType?: string;
    /** runner 回報對應的派工 id；用於舊件隔離（不影響網頁使用者訊息） */
    dispatchId?: string;
  };
  const content = (body.content || "").trim();
  if (!content) return Response.json({ error: "content required" }, { status: 400 });
  // 已停用精簡模式：所有會議室統一走完整高品質模式（完整帳本、專案脈絡、顧問討論與系統協定）
  const lean = false;
  const maxChars = lean ? L.leanMessageMaxChars : L.messageMaxChars;
  if (content.length > maxChars) {
    return Response.json(
      {
        error: `訊息 ${content.length} 字，超過上限 ${maxChars} 字；長內容請改用報告上傳（/report）`,
        limits: L,
      },
      { status: 413 },
    );
  }

  const turnType = parseLeanTurnType(body.turnType);
  const saveNote = async (gated?: string) => {
    await addMsg({
      sessionId,
      userId: auth.user.id,
      role: "user",
      content,
      structured: {
        source: fromWeb ? "web" : "cursor",
        kind: "note",
        ...(gated ? { gated } : {}),
        ...(body.dispatchId ? { dispatchId: String(body.dispatchId) } : {}),
      },
    });
    return Response.json({
      ok: true,
      noted: true,
      ...(gated ? { gated } : {}),
      triggers: 0,
      modelCalls: 0,
      session: await getSession(auth.user.id, sessionId),
    });
  };

  // F10：離線矩陣僅驗證歸屬＋noReply 寫入，不進入模型／帳本回合（契約測勿依賴此短路）
  if (deps.ownershipOnly) {
    if (body.noReply === true) return saveNote();
    return Response.json({ error: "ownershipOnly requires noReply" }, { status: 400 });
  }

  // UX9：runner 舊 dispatch 回報在觸發模型／帳本／WP 之前隔離；網頁訊息不攔截
  // direct（主導直改純手腳）模式不要求正式 workPackage，免被 no_current_package 誤擋
  const msgGate = await assessGate(auth.user.id, sessionId, {
    fromWeb,
    dispatchId: body.dispatchId,
  });
  const isDirectNoWpBypass =
    session.meta?.runnerExecutor === "direct" && msgGate.reason === "no_current_package";
  if (msgGate.gate && !isDirectNoWpBypass) {
    return saveNote(`stale_dispatch:${msgGate.reason}`);
  }

  if (body.noReply === true) return saveNote();

  if (lean && !fromWeb) {
    if (!turnType) return saveNote("not_turn_type");
    const recent = await hooks.listSessionMessages(auth.user.id, sessionId, 60);
    const maxTurns = session.meta?.runnerExecutor === "direct" ? 24 : L.leanCursorTurnsPerTask;
    if (countCursorTurnsSinceWeb(recent) >= maxTurns) return saveNote("turn_budget");
  }

  // UX6：runner report 回報在模型前以交付鍵 claim（session meta 持久化）；
  // processing 有界租約＋claimGeneration fencing；重送／未過期並發不再進模型。
  let closeoutKey: string | null = null;
  let closeoutGeneration: number | null = null;
  const runnerReportCloseout =
    !fromWeb && turnType === "report" && typeof body.dispatchId === "string" && body.dispatchId.trim();
  if (runnerReportCloseout) {
    const dispatchId = String(body.dispatchId).trim();
    const fromDispatch = await readDispatchCloseoutWorkPackageId(auth.user.id, sessionId, dispatchId);
    const workPackageId = resolveCloseoutWorkPackageId({
      pathBindingWorkPackageId: fromDispatch,
      ledger: readLedger(session.meta ?? {}),
    });
    const reportId =
      typeof (body as { reportId?: unknown }).reportId === "string"
        ? String((body as { reportId?: string }).reportId)
        : null;
    const claim = await withSessionCloseoutStore(auth.user.id, sessionId, async (api) => {
      const store = {
        withLock: async <T,>(fn: () => Promise<T> | T) => fn(),
        get: (key: string) => api.get(key),
        set: (rec: Parameters<typeof api.set>[0]) => api.set(rec),
      };
      return claimCloseoutDelivery(store, {
        sessionId,
        dispatchId,
        workPackageId,
        reportId,
      });
    });
    if (claim.action === "skip") {
      return Response.json({
        ok: true,
        closeout: {
          skipped: true,
          reason: claim.reason,
          key: claim.key,
          status: claim.record?.status ?? null,
          claimGeneration: claim.record?.claimGeneration ?? null,
          leaseExpiresAt: claim.record?.leaseExpiresAt ?? null,
        },
        modelCalls: 0,
        triggers: 0,
        acceptApplied: 0,
        summaryDelivered: 0,
        dispatchCount: 0,
        session: await hooks.getStrategySession(auth.user.id, sessionId),
      });
    }
    closeoutKey = claim.key;
    closeoutGeneration = claim.record.claimGeneration;
  }

  let closeoutSettled = false;
  const markCloseoutFailed = async (error: string) => {
    if (!closeoutKey || closeoutGeneration == null) return;
    closeoutSettled = true;
    try {
      await withSessionCloseoutStore(auth.user.id, sessionId, async (api) => {
        const store = {
          withLock: async <T,>(fn: () => Promise<T> | T) => fn(),
          get: (k: string) => api.get(k),
          set: (rec: Parameters<typeof api.set>[0]) => api.set(rec),
        };
        await failCloseoutDelivery(store, closeoutKey!, error, Date.now(), {
          expectedGeneration: closeoutGeneration!,
          keepEffects: true,
        });
      });
    } catch {
      /* ignore */
    }
  };

  const markCloseoutSuccess = async (structured: {
    reply?: string;
    ledgerEvents?: string[];
    dispatchIds?: string[];
  }) => {
    if (!closeoutKey || closeoutGeneration == null) return;
    closeoutSettled = true;
    const events = structured.ledgerEvents ?? [];
    const acceptApplied = events.some((e) => /驗收通過/.test(e)) ? 1 : 0;
    const hostReplyPersisted = Boolean(String(structured.reply || "").trim());
    const isLastAllDone = events.some((e) => /全部完成/.test(e));
    const summaryDelivered = isLastAllDone && hostReplyPersisted ? 1 : 0;
    const dispatchCount = Array.isArray(structured.dispatchIds) ? structured.dispatchIds.length : 0;
    const gen = closeoutGeneration;
    try {
      await withSessionCloseoutStore(auth.user.id, sessionId, async (api) => {
        const store = {
          withLock: async <T,>(fn: () => Promise<T> | T) => fn(),
          get: (k: string) => api.get(k),
          set: (rec: Parameters<typeof api.set>[0]) => api.set(rec),
        };
        // 最後項但主持回覆未持久化：不得標 success；保留已驗收副作用供同鍵重試
        if (isLastAllDone && !hostReplyPersisted) {
          await failCloseoutDelivery(store, closeoutKey!, "host_reply_persist_failed", Date.now(), {
            expectedGeneration: gen,
            keepEffects: true,
            acceptApplied,
            summaryDelivered: 0,
            dispatchCount,
            modelCalls: 1,
            isLastItem: true,
            pendingReply: structured.reply ?? null,
          });
          return;
        }
        const done = await completeCloseoutDelivery(store, closeoutKey!, {
          acceptApplied,
          summaryDelivered,
          dispatchCount,
          modelCalls: 1,
          expectedGeneration: gen,
          isLastItem: isLastAllDone,
          pendingReply: structured.reply ?? null,
        });
        if (!done.ok && done.reason !== "already_success") {
          await failCloseoutDelivery(
            store,
            closeoutKey!,
            done.reason === "stale_generation" ? "stale_generation" : "complete_rejected",
            Date.now(),
            {
              expectedGeneration: gen,
              keepEffects: true,
              acceptApplied,
              summaryDelivered,
              dispatchCount,
              modelCalls: 1,
              isLastItem: isLastAllDone,
              pendingReply: structured.reply ?? null,
            },
          );
        }
      });
    } catch (e) {
      // complete 寫入拋錯 → failed_retryable，保留副作用計數
      try {
        await withSessionCloseoutStore(auth.user.id, sessionId, async (api) => {
          const store = {
            withLock: async <T,>(fn: () => Promise<T> | T) => fn(),
            get: (k: string) => api.get(k),
            set: (rec: Parameters<typeof api.set>[0]) => api.set(rec),
          };
          await failCloseoutDelivery(
            store,
            closeoutKey!,
            e instanceof Error ? e.message : "delivery_mark_failed",
            Date.now(),
            {
              expectedGeneration: gen,
              keepEffects: true,
              acceptApplied,
              summaryDelivered,
              dispatchCount,
              modelCalls: 1,
              isLastItem: isLastAllDone,
              pendingReply: structured.reply ?? null,
            },
          );
        });
      } catch {
        /* ignore */
      }
    }
  };

  try {
  const wantStream = body.stream === true;
  const [dupTurn, webRepeat, userBalance, template] = await Promise.all([
    !fromWeb && !wantStream ? findRecentDuplicateTurn(auth.user.id, sessionId, content) : Promise.resolve(null),
    fromWeb ? findRecentWebRepeat(auth.user.id, sessionId, content) : Promise.resolve(false),
    hooks.balance(auth.user.id),
    resolveTemplateForSession(auth.user.id, session),
  ]);

  if (dupTurn) {
    // UX6：content 窗撞到舊回覆時，若已 claim 則標 failed_retryable 以免永久吞掉（可換內容重試走 success 鍵）
    if (closeoutKey && closeoutGeneration != null) {
      await withSessionCloseoutStore(auth.user.id, sessionId, async (api) => {
        const store = {
          withLock: async <T,>(fn: () => Promise<T> | T) => fn(),
          get: (key: string) => api.get(key),
          set: (rec: Parameters<typeof api.set>[0]) => api.set(rec),
        };
        await failCloseoutDelivery(store, closeoutKey!, "duplicate_turn_content_window", Date.now(), {
          expectedGeneration: closeoutGeneration!,
          keepEffects: true,
        });
      }).catch(() => undefined);
    }
    return Response.json({
      session: await hooks.getStrategySession(auth.user.id, sessionId),
      assistant: { ...dupTurn.structured, reply: dupTurn.content, duplicate: true },
      dossier: readDossier(session.meta),
      limits: L,
    });
  }

  if (webRepeat) {
    return Response.json(
      { error: "同一句剛剛已送出並回覆過；若要主持人重新處理，請換個說法或補充內容", duplicate: true },
      { status: 409 },
    );
  }

  if (userBalance <= 0) {
    await markCloseoutFailed("insufficient_credits");
    return Response.json({ error: "Insufficient credits" }, { status: 402 });
  }

  // 排隊，不拒絕。上一則還在寫就等到它收完再處理；沒心跳的鎖約一分鐘後失效。
  // 網頁串流要先把連線打開再等：Cursor 查資料時這段可能很久，空等會被中間層切斷，畫面就變成「連線中斷」。
  const lockToken = `lock_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const wantStreamEarly = wantStream;
  if (!wantStreamEarly) {
    const queued = await waitForRoomTurn(auth.user.id, sessionId, lockToken, req.signal);
    if (!queued) {
      await markCloseoutFailed("aborted_queue");
      return Response.json({ error: "aborted", aborted: true }, { status: 499 });
    }
    session = (await hooks.getStrategySession(auth.user.id, sessionId)) ?? session;
  }
  const heartbeat = setInterval(() => {
    void hooks.refreshTurnLock(auth.user.id, sessionId, lockToken).catch(() => {});
  }, 20_000);
  const release = () => {
    clearInterval(heartbeat);
    return hooks.releaseTurnLock(auth.user.id, sessionId, lockToken).catch((e) => {
      console.warn("[strategy-turn-lock] release failed", e instanceof Error ? e.message : e);
    });
  };

  const members = resolveSessionMembers(session).map((m) => ({ ...m }));
  if (body.model?.trim()) {
    const lead = members.find((m) => m.role === "lead");
    if (lead) lead.modelId = body.model.trim();
  }

  try {
    if (!wantStream) {
      return await handleJsonMode({
        req,
        authUserId: auth.user.id,
        fromWeb,
        session,
        sessionId,
        content,
        template,
        members,
        lean,
        turnType,
        onCloseoutSuccess: markCloseoutSuccess,
        onCloseoutFailed: markCloseoutFailed,
      });
    }

    let streamSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      streamSettled = resolve;
    });
    const res = await handleStreamMode({
      req,
      authUserId: auth.user.id,
      fromWeb,
      session,
      sessionId,
      content,
      template,
      members,
      lean,
      turnType,
      onCloseoutSuccess: markCloseoutSuccess,
      onCloseoutFailed: markCloseoutFailed,
      beforeTurn: () => waitForRoomTurn(auth.user.id, sessionId, lockToken, req.signal),
      onSettled: async () => {
        await release();
        streamSettled();
      },
    });
    if (!res.headers.get("content-type")?.includes("ndjson")) {
      await release();
      return res;
    }
    hooks.after(() => settled);
    return res;
  } finally {
    if (!wantStream) await release();
  }
  } catch (err) {
    // 任何未捕獲 500 例外都必須把 closeout 從 processing 轉為 failed_retryable，否則 runner 3s 後重試會撞到 skipped (processing) 中斷
    if (!closeoutSettled) {
      await markCloseoutFailed(err instanceof Error ? err.message.slice(0, 160) : "unhandled_500");
    }
    throw err;
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleSessionMessagePost(req, ctx);
}

/** 上一則還沒結束就排隊等，等到能處理或連線中止。不回「正在回覆」把人拒掉。 */
async function waitForRoomTurn(
  userId: string,
  sessionId: string,
  token: string,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (signal.aborted) return false;
    if (await mh().acquireTurnLock(userId, sessionId, token)) return true;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, 400);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }).catch(() => undefined);
    if (signal.aborted) return false;
  }
  return mh().acquireTurnLock(userId, sessionId, token);
}

async function handleJsonMode(opts: {
  req: Request;
  authUserId: string;
  fromWeb: boolean;
  session: StrategySession;
  sessionId: string;
  content: string;
  template: StrategyTemplate;
  members: SessionMember[];
  lean: boolean;
  turnType: LeanTurnType | null;
  onCloseoutSuccess?: (structured: {
    reply?: string;
    ledgerEvents?: string[];
    dispatchIds?: string[];
  }) => Promise<void>;
  onCloseoutFailed?: (error: string) => Promise<void>;
}) {
  const { req, authUserId, fromWeb, session, sessionId, content, template, members, lean, turnType } = opts;
  const hooks = mh();
  const lead = members.find((m) => m.role === "lead") ?? members[0]!;
  const model = findModel(lead.modelId) || findModel("gemini-4-neon-high");
  if (!model) return Response.json({ error: `Unknown model: ${lead.modelId}` }, { status: 400 });

  const startedAt = Date.now();
  const hostDurations = emptyHostTurnDurations();
  const turnId = `turn_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const assembleStarted = Date.now();
  const [userMsg, { contextBlock, dossier, injectedReports }, convId] = await Promise.all([
    hooks.addSessionMessage({
      sessionId,
      userId: authUserId,
      role: "user",
      content,
      structured: { source: fromWeb ? "web" : "cursor", turnId, ...(turnType ? { turnType } : {}) },
      createdAt: startedAt,
      turnId,
      idempotent: true,
    }),
    buildContextBlock(authUserId, session, fromWeb, lean, content),
    hooks.createConversation(authUserId, `strategy-session ${session.name}`, model.id, {
      hidden: true,
    }),
  ]);
  const ledger = readLedger(session.meta);
  const lastHostTurnAt = ledger.lastHostTurn?.at ?? 0;
  let fetchedForAudit: Array<{ role: string; content: string; structured?: Record<string, unknown> | null }> = [];
  const historyCtx = {
    excludeMessageId: userMsg.id,
    hasLedgerItems: ledger.items.length > 0,
    hasRoomMemorySummary: Boolean(formatStrategyRoomMemory(session.meta, session.id).trim()),
    injectedReports,
    onFetched: (msgs: Array<{ role: string; content: string; structured?: Record<string, unknown> | null }>) => {
      fetchedForAudit = msgs;
    },
  };
  const [upstream] = await Promise.all([
    buildUpstream(authUserId, sessionId, contextBlock, content, true, lastHostTurnAt, lean, historyCtx),
    hooks.addUserMessage(convId, content, model.id),
  ]);

  // 跨模型紅隊總監：direct 模式開啟 Autopilot 時，固定每 12 輪或連續 >=2 次驗收退回僵局時自動喚醒（優先 role=critic，排除 verifier）
  const autopilotStreakNow = Number(session.meta?.autopilotStreak || 0);
  const redTeamCandidates = members.filter((m) => m.role !== "lead" && m.role !== "verifier");
  const redTeamCheck = shouldTriggerRedTeamAudit({
    autopilotStreak: autopilotStreakNow,
    intervalTurns: RED_TEAM_INTERVAL_TURNS,
    deadlockRejects: 2,
    recentMessages: fetchedForAudit,
  });
  if (
    session.meta?.runnerExecutor === "direct" &&
    !fromWeb &&
    redTeamCandidates.length > 0 &&
    redTeamCheck.trigger &&
    !req.signal.aborted
  ) {
    const adv = redTeamCandidates.find((m) => m.role === "critic") ?? redTeamCandidates[0]!;
    const advModel = findModel(adv.modelId);
    if (advModel) {
      // 紅隊逾時或暫時失敗絕不阻斷主導推進；JSON 一閉合（備援：字數／沉默）就立刻收尾
      const { text: critique, json: redTeamJson } = await streamShortAudit({
        hooks,
        model: advModel,
        messages: upstream,
        userId: authUserId,
        system: redTeamDirectorSystem(adv.label, redTeamCheck.reason),
        cacheAffinityId: `${sessionId}:redteam`,
        parentSignal: req.signal,
        timeoutMs: 35_000,
      });
      if (critique) {
        const triggerTag =
          redTeamCheck.reason === "verifier_deadlock"
            ? `連續 ${redTeamCheck.consecutiveRejects} 次驗收退回僵局仲裁`
            : `第 ${autopilotStreakNow} 輪定期介入`;
        await hooks
          .addSessionMessage({
            sessionId,
            userId: authUserId,
            role: "assistant",
            speakerRole: "advisor",
            speakerLabel: `🔴 紅隊總監 · ${adv.label}`,
            speakerModel: advModel.id,
            content: critique,
            structured: {
              source: "redteam",
              kind: "redteam_audit",
              turnId,
              streak: autopilotStreakNow,
              triggerReason: redTeamCheck.reason,
              ...(redTeamJson ? { audit: redTeamJson } : {}),
            },
            createdAt: Date.now(),
          })
          .catch(() => {});
        const lastIdx = upstream.length - 1;
        if (lastIdx >= 0 && upstream[lastIdx]!.role === "user") {
          upstream[lastIdx] = {
            ...upstream[lastIdx]!,
            content: `${upstream[lastIdx]!.content}\n\n## 🔴 跨模型紅隊總監審計（${triggerTag}｜${adv.label}｜請正面吸收決策建議，避免低 ROI 細節內耗或原地打轉）\n${critique}`,
          };
        }
      }
    }
  }
  hostDurations.assemblePromptMs = Math.max(0, Date.now() - assembleStarted);

  let answer = "";
  let doneEv: DoneBill | null = null;
  const tail = new StrategyJsonTailBuffer(STRATEGY_STATE_DELIMITER);
  let checkpointChain: Promise<void> = Promise.resolve();
  let checkpointsClosed = false;
  let pendingSnap: { text: string; status: "partial" | "ok" } | null = null;
  let checkpointFlying = false;
  const pumpCheckpoints = () => {
    if (checkpointFlying) return checkpointChain;
    checkpointFlying = true;
    checkpointChain = (async () => {
      try {
        while (pendingSnap) {
          const job = pendingSnap;
          pendingSnap = null;
          await hooks.addSessionMessage({
            sessionId,
            userId: authUserId,
            role: "assistant",
            content: job.text,
            structured: { kind: "lead", turnId, completionStatus: job.status, reply: job.text },
            createdAt: startedAt + 1,
            speakerModel: model.id,
            speakerRole: "lead",
            speakerLabel: lead.label || "主導",
            turnId,
            completionStatus: job.status,
            idempotent: true,
          });
        }
      } catch {
        /* 下一則快照會再寫 */
      } finally {
        checkpointFlying = false;
        if (pendingSnap) void pumpCheckpoints();
      }
    })();
    return checkpointChain;
  };
  const queueCheckpoint = (snapshot: string, _force = false, status: "partial" | "ok" = "partial") => {
    if (checkpointsClosed) return;
    const text = snapshot.trim();
    if (!text || text.startsWith("{") || text.startsWith("```")) return;
    pendingSnap = { text, status };
    void pumpCheckpoints();
  };
  const drainCheckpoints = async () => {
    do {
      if (pendingSnap && !checkpointFlying) void pumpCheckpoints();
      await checkpointChain;
    } while (checkpointFlying || pendingSnap);
  };
  const shownNow = () => {
    const prose = tail.getVisibleText();
    if (prose.trim()) return prose;
    return readPartialJsonStringField(answer, "reply") ?? "";
  };
  let flushedDelim = false;
  const upstreamAbort = new AbortController();
  const relayClientAbort = () => upstreamAbort.abort();
  if (req.signal.aborted) upstreamAbort.abort();
  else req.signal.addEventListener("abort", relayClientAbort, { once: true });
  let lastEventAt = Date.now();
  let inputReleased = false;
  let cutoff: "idle" | "deadline" | null = null;
  const stopUpstream = (reason: "idle" | "deadline") => {
    if (cutoff || req.signal.aborted) return;
    cutoff = reason;
    upstreamAbort.abort();
  };
  // 正文寫完後 JSON 還在吐時，若上游停住就收尾放鎖，不要讓游標和回合鎖一直掛著
  const watchdog = setInterval(() => {
    const action = leadStreamWatchdog({
      now: Date.now(),
      startedAt,
      lastEventAt,
      inputReleased,
    });
    if (action === "continue") return;
    stopUpstream(action);
  }, 1000);
  let clientAbort = false;
  let jsonReadyEarly = false;
  const modelStarted = Date.now();
  try {
    for await (const ev of hooks.routeChat(
      model,
      upstream,
      authUserId,
      upstreamAbort.signal,
      undefined,
      jsonOnlySystem(template, lean, getExecutorLabel(session.meta), model),
      undefined,
      {
        researchQuery: fromWeb && session.meta?.runnerExecutor !== "direct" ? content : "",
        cacheAffinityId: sessionId,
        ...(session.meta?.runnerExecutor === "direct" ? { webSearchMode: "off" as const } : {}),
      },
    )) {
      lastEventAt = Date.now();
      const action = leadStreamWatchdog({
        now: lastEventAt,
        startedAt,
        lastEventAt,
        inputReleased,
      });
      if (action !== "continue") {
        stopUpstream(action);
        break;
      }
      if (ev.type === "text") {
        answer += ev.text;
        tail.push(ev.text);
        const shown = shownNow();
        const crossed = tail.getMode() === "after_delim" && !flushedDelim;
        if (crossed) flushedDelim = true;
        if (tail.getMode() === "after_delim") inputReleased = true;
        // 結構化 JSON 一閉合就收尾派工。不要等模型把尾巴吐完，Cursor 才拿得到指令。
        const jsonReady = inputReleased && Boolean(extractJsonObject(tail.getJsonRaw()));
        if (jsonReady) {
          if (shown) queueCheckpoint(shown, true, "ok");
          jsonReadyEarly = true;
          upstreamAbort.abort();
          break;
        }
        if (crossed) {
          if (shown) queueCheckpoint(shown, true, "ok");
        } else if (shown) {
          queueCheckpoint(shown, false);
        }
      }
      if (ev.type === "done") {
        doneEv = {
          usage: ev.usage,
          officialCostPoints: ev.officialCostPoints,
          chargedPoints: ev.chargedPoints,
          sourceId: ev.sourceId,
          jobId: ev.jobId,
        };
      }
    }
  } catch (e) {
    if (jsonReadyEarly || (cutoff && !req.signal.aborted)) {
      // JSON 已齊／自己切斷：用已寫出的正文收尾，不要當成使用者中止
    } else if (isAbortError(e) || req.signal.aborted) {
      clientAbort = true;
    } else {
      queueCheckpoint(shownNow(), true);
      checkpointsClosed = true;
      await drainCheckpoints();
      await opts.onCloseoutFailed?.(e instanceof Error ? e.message : String(e));
      const status = e instanceof NoSourceError ? 503 : 500;
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status });
    }
  } finally {
    hostDurations.modelCallMs = Math.max(0, Date.now() - modelStarted);
    clearInterval(watchdog);
    req.signal.removeEventListener("abort", relayClientAbort);
  }
  if (clientAbort) {
    // 使用者停止：清掉已寫的 partial，不要把片段當正式回覆留下
    checkpointsClosed = true;
    pendingSnap = null;
    await drainCheckpoints();
    await hooks.addSessionMessage({
      sessionId,
      userId: authUserId,
      role: "assistant",
      content: "",
      structured: {
        kind: "lead",
        turnId,
        completionStatus: "aborted",
        reply: "",
        cancelled: true,
      },
      createdAt: startedAt + 1,
      speakerModel: model.id,
      speakerRole: "lead",
      speakerLabel: lead.label || "主導",
      turnId,
      completionStatus: "aborted",
      idempotent: true,
    });
    await opts.onCloseoutFailed?.("aborted");
    return Response.json({ error: "aborted", aborted: true }, { status: 499 });
  }
  queueCheckpoint(shownNow(), true);
  checkpointsClosed = true;
  await drainCheckpoints();

  if (doneEv) {
    await hooks.settleAssistantMessage({
      userId: authUserId,
      conversationId: convId,
      content: answer,
      model: model.id,
      sourceId: doneEv.sourceId,
      inputTokens: doneEv.usage.inputTokens,
      cachedInputTokens: doneEv.usage.cachedInputTokens,
      outputTokens: doneEv.usage.outputTokens,
      officialCostPoints: doneEv.officialCostPoints,
      chargedPoints: doneEv.chargedPoints,
      jobId: doneEv.jobId,
    });
  }

  const jsonRaw = tail.getJsonRaw();
  const stalledWithoutJson = Boolean(cutoff) && !extractJsonObject(jsonRaw || answer);
  let structured = await finalizeTurn({
    authUserId,
    session,
    sessionId,
    dossier,
    contextChars: contextBlock.length,
    answer: jsonRaw || answer,
    leadModelId: model.id,
    writeUser: false,
    content,
    fromWeb,
    advisorTexts: [],
    visibleText: shownNow(),
    turnId,
    skipMemoryAndDispatch: stalledWithoutJson,
    completionStatus: stalledWithoutJson ? "degraded" : "ok",
    hostDurations,
  });

  if (structured.platformReportContinuation && !req.signal.aborted && !stalledWithoutJson) {
    const cont = await continueAfterPlatformReportFocus({
      req,
      authUserId,
      sessionId,
      template,
      members,
      lean,
      fromWeb,
      leadModelId: model.id,
      reportIds: structured.reportFocus ?? [],
    });
    if (cont) structured = cont;
  }

  await opts.onCloseoutSuccess?.(structured);

  // 獨立交叉驗收官（Verifier）：零歷史乾淨沙盒；僅在 direct 模式有里程碑結案（complete）或宣稱過關達標時自動上場獨立踢館
  const verifierMember = members.find((m) => m.role === "verifier");
  const ledgerEventsArr = Array.isArray(structured?.ledgerEvents) ? structured.ledgerEvents : [];
  const completedMilestone = ledgerEventsArr.some((ev) =>
    /\s完成[：:（(]|完成項目|全部完成|結案|complete/i.test(String(ev)),
  );
  const claimedPass = /(?:通過全部|已達標|候選資格|凍結版本|實盤候選|驗收通過)/.test(
    String(structured?.reply || ""),
  );
  if (
    session.meta?.runnerExecutor === "direct" &&
    !fromWeb &&
    verifierMember &&
    (completedMilestone || claimedPass) &&
    !req.signal.aborted &&
    !stalledWithoutJson
  ) {
    const verModel = findModel(verifierMember.modelId);
    if (verModel) {
      const cleanSandboxMsg: ChatMessage[] = [
        {
          role: "user",
          content: [
            `## 本輪本機實際執行輸出（原始證據）`,
            content.slice(0, 6_000),
            `\n## 主導 AI 宣稱的結論`,
            String(structured?.reply || "").slice(0, 2_000),
            ledgerEventsArr.length ? `\n## 路線圖異動：${ledgerEventsArr.slice(0, 6).join("；")}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        },
      ];
      // 獨立驗收官逾時或失敗不阻斷主流程；JSON 一閉合（備援：字數／沉默）就立刻收尾
      const { text: verdict, json: verifierJson } = await streamShortAudit({
        hooks,
        model: verModel,
        messages: cleanSandboxMsg,
        userId: authUserId,
        system: independentVerifierSystem(verifierMember.label),
        cacheAffinityId: `${sessionId}:verifier`,
        parentSignal: req.signal,
        timeoutMs: 35_000,
      });
      if (verdict) {
        await hooks
          .addSessionMessage({
            sessionId,
            userId: authUserId,
            role: "assistant",
            speakerRole: "advisor",
            speakerLabel: `🛡️ 獨立驗收官 · ${verifierMember.label}`,
            speakerModel: verModel.id,
            content: verdict,
            structured: {
              source: "verifier",
              kind: "verifier_audit",
              turnId,
              ...(verifierJson ? { audit: verifierJson } : {}),
            },
            createdAt: Date.now(),
          })
          .catch(() => {});
      }
    }
  }

  const updated = await hooks.getStrategySession(authUserId, sessionId);
  return Response.json({ session: updated, assistant: structured, dossier: structured.nextDossier, limits: L });
}

/** 主持人誤開「平台調閱」假派工時：同請求注入 reportFocus 後立刻再跑一回合驗收／派下一包 */
async function continueAfterPlatformReportFocus(opts: {
  req: Request;
  authUserId: string;
  sessionId: string;
  template: StrategyTemplate;
  members: SessionMember[];
  lean: boolean;
  fromWeb: boolean;
  leadModelId: string;
  reportIds: string[];
}) {
  const { req, authUserId, sessionId, template, members, lean, fromWeb, leadModelId, reportIds } = opts;
  const session = await getStrategySession(authUserId, sessionId);
  if (!session) return null;
  const lead = members.find((m) => m.role === "lead") ?? members[0]!;
  const model = findModel(leadModelId) || findModel(lead.modelId) || findModel("gemini-4-neon-low");
  if (!model) return null;

  const focusNote = reportIds.length ? reportIds.join("、") : "";
  const content = focusNote
    ? `[平台] 已依 reportFocus 注入報告正文（${focusNote}）。請依正文直接推進下一步並輸出可執行的 instructions（若已全部完成無需執行工具，再直接總結並維持 instructions: []）。`
    : `[平台] 你剛才回覆了下一步動作但漏附 instructions 工具陣列，本機因此無法執行。請立刻在 JSON 的 instructions 輸出本輪要執行的工具 JSON 陣列（若確實已全部完成無需執行工具，請直接向使用者總結成果並維持 instructions: []）。`;
  const startedAt = Date.now();
  const turnId = `turn_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const userMsg = await addSessionMessage({
    sessionId,
    userId: authUserId,
    role: "user",
    content,
    structured: { source: "platform", turnId, turnType: "report", kind: "platform_report_focus" },
    createdAt: startedAt,
    turnId,
    idempotent: true,
  });
  const built = await buildContextBlock(authUserId, session, fromWeb, lean, content);
  const contextBlock = built.contextBlock;
  const dossier = built.dossier;
  const ledger = readLedger(session.meta);
  const historyCtx = {
    excludeMessageId: userMsg?.id,
    hasLedgerItems: ledger.items.length > 0,
    hasRoomMemorySummary: Boolean(formatStrategyRoomMemory(session.meta, session.id).trim()),
    injectedReports: built.injectedReports,
  };

  const convId = await createConversation(authUserId, `strategy-session ${session.name}`, model.id, {
    hidden: true,
  });
  await addUserMessage(convId, content, model.id);
  const upstream = await buildUpstream(
    authUserId,
    sessionId,
    contextBlock,
    content,
    true,
    ledger.lastHostTurn?.at ?? 0,
    lean,
    historyCtx,
  );

  let answer = "";
  let doneEv: DoneBill | null = null;
  const tail = new StrategyJsonTailBuffer(STRATEGY_STATE_DELIMITER);
  const upstreamAbort = new AbortController();
  const relayClientAbort = () => upstreamAbort.abort();
  if (req.signal.aborted) upstreamAbort.abort();
  else req.signal.addEventListener("abort", relayClientAbort, { once: true });
  try {
    for await (const ev of routeChat(
      model,
      upstream,
      authUserId,
      upstreamAbort.signal,
      undefined,
      jsonOnlySystem(template, lean, getExecutorLabel(session.meta), model),
      undefined,
      { researchQuery: "", cacheAffinityId: sessionId },
    )) {
      if (ev.type === "text") {
        answer += ev.text;
        tail.push(ev.text);
        if (tail.getMode() === "after_delim" && extractJsonObject(tail.getJsonRaw())) {
          upstreamAbort.abort();
          break;
        }
      }
      if (ev.type === "done") {
        doneEv = {
          usage: ev.usage,
          officialCostPoints: ev.officialCostPoints,
          chargedPoints: ev.chargedPoints,
          sourceId: ev.sourceId,
          jobId: ev.jobId,
        };
      }
    }
  } catch (e) {
    if (!(isAbortError(e) || req.signal.aborted)) {
      console.warn(
        "[strategy] platform reportFocus continuation failed",
        e instanceof Error ? e.message : e,
      );
      return null;
    }
  } finally {
    req.signal.removeEventListener("abort", relayClientAbort);
  }

  if (doneEv) {
    await settleAssistantMessage({
      userId: authUserId,
      conversationId: convId,
      content: answer,
      model: model.id,
      sourceId: doneEv.sourceId,
      inputTokens: doneEv.usage.inputTokens,
      cachedInputTokens: doneEv.usage.cachedInputTokens,
      outputTokens: doneEv.usage.outputTokens,
      officialCostPoints: doneEv.officialCostPoints,
      chargedPoints: doneEv.chargedPoints,
      jobId: doneEv.jobId,
    });
  }

  return finalizeTurn({
    authUserId,
    session,
    sessionId,
    dossier,
    contextChars: contextBlock.length,
    answer: tail.getJsonRaw() || answer,
    leadModelId: model.id,
    writeUser: false,
    content,
    fromWeb,
    advisorTexts: [],
    visibleText: tail.getVisibleText() || answer,
    turnId,
    skipPlatformReportContinuation: true,
    completionStatus: "ok",
  });
}

async function finalizeTurn(input: {
  authUserId: string;
  session: StrategySession;
  sessionId: string;
  dossier: ReturnType<typeof readDossier>;
  contextChars: number;
  answer: string;
  leadModelId: string;
  writeUser: boolean;
  content: string;
  fromWeb: boolean;
  advisorTexts: { member: SessionMember; text: string }[];
  baseTs?: number;
  skipMemoryAndDispatch?: boolean;
  /** 已在同請求做過平台報告續跑，避免無限迴圈 */
  skipPlatformReportContinuation?: boolean;
  /** stream 分隔線前可見正文；優先於 JSON reply 落庫 */
  visibleText?: string;
  turnId?: string | null;
  completionStatus?: StrategyMessageCompletionStatus;
  /** S2：組裝／模型段已計時；本函式補 parse／ledger */
  hostDurations?: HostTurnDurations;
}) {
  const completionStatus = input.completionStatus ?? "ok";
  const hostDurations = input.hostDurations ?? emptyHostTurnDurations();
  const parseStarted = Date.now();
  const parsedPack = parseAssistantStructured(
    input.answer,
    input.session,
    input.dossier,
    input.contextChars,
    { visibleText: input.visibleText },
  );
  hostDurations.parseJsonMs = Math.max(0, Date.now() - parseStarted);
  const {
    reply,
    reportRequests,
    openQuestions,
    nextStatus,
    nextDossier,
    summary,
    suggestedAsks,
    roomQueries,
  } = parsedPack;
  const instructions = fillInstructionsFromDelivery(reply, parsedPack.instructions, parsedPack.parsed.workPackage);
  // 正文裡已經有交付命令時，不要因為 JSON 沒寫完就把它從派工拿掉
  const skipLedger = Boolean(input.skipMemoryAndDispatch) && instructions.length === 0;

  const nextQueryResults: RoomQueryResult[] = [];
  if (!skipLedger) {
    for (const q of roomQueries) {
      if (!q || typeof q !== "object") continue;
      const { roomId, question } = q as { roomId?: unknown; question?: unknown };
      if (typeof roomId !== "string" || typeof question !== "string" || !question.trim()) continue;
      const hit = await queryRoomContent(input.authUserId, input.session, roomId.trim(), question.trim());
      if (hit) nextQueryResults.push(hit);
    }
  }

  const hooks = mh();
  const freshSession = await hooks.getStrategySession(input.authUserId, input.sessionId);
  const baseMeta = freshSession?.meta ?? input.session.meta;
  const allowIrreversible = input.fromWeb && userAuthorizedIrreversible(input.content);
  const ledgerStarted = Date.now();
  const ledgerBefore = readLedger(baseMeta);
  const suppressClearForRevokeDispatch =
    input.fromWeb && detectUserIntentKind(input.content) === "revoke_dispatch";
  // 方案 C：撤銷派送意圖擋 clear；方案 A：空路線圖 clear 由 applyLedgerTurn 抑制；此處留 log
  const revokeClearGate = stripClearOpsOnRevokeDispatch(
    suppressClearForRevokeDispatch,
    parsedPack.parsed.ledgerOps,
  );
  if (revokeClearGate.suppressed) {
    console.info("[strategy-ledger] clear_on_revoke_dispatch_suppressed", {
      sessionId: input.sessionId,
    });
  }
  const clearGate = stripClearOpsWhenLedgerEmpty(ledgerBefore.items.length, revokeClearGate.ops);
  if (clearGate.suppressed) {
    console.info("[strategy-ledger] clear_on_empty_suppressed", { sessionId: input.sessionId });
  }
  const ledgerResult = skipLedger
    ? null
    : applyLedgerTurn(ledgerBefore, {
        ledgerOps: parsedPack.parsed.ledgerOps,
        workPackage: parsedPack.parsed.workPackage,
        verdict: parsedPack.parsed.verdict,
        verdictReason: parsedPack.parsed.verdictReason,
        conclusion: parsedPack.parsed.conclusion,
        escalationDecision: parsedPack.parsed.escalationDecision,
        instructions,
        reportRequests,
        allowIrreversible,
        suppressClearForRevokeDispatch,
        skipEvidenceCap: baseMeta?.runnerExecutor === "direct",
      });
  hostDurations.writeLedgerMs = Math.max(0, Date.now() - ledgerStarted);
  const rawAllowed = ledgerResult?.allowedInstructions ?? [];
  const platformReadFocus = rawAllowed
    .filter((item) => isPlatformSelfReadInstruction(item))
    .flatMap((item) => extractReportFocusIdsFromText(dispatchInstructionText(item)));
  const allowedInstructions = rawAllowed.filter((item) => !isNoOpDispatchInstruction(item));
  const allowedReportRequests = ledgerResult?.allowedReportRequests ?? [];
  const held: HeldInstruction[] = (ledgerResult?.held ?? []).filter(
    (h) => !isNoOpDispatchInstruction(h.text),
  );
  // 同 itemId 合併為 1 筆；工作包有 acceptance 時附驗收自查清單
  const dispatchInstructions = assembleDispatchItems(
    allowedInstructions,
    ledgerResult?.ledger.currentPackage ?? null,
  );
  const toDispatch = [...dispatchInstructions, ...allowedReportRequests];
  const mergedReportFocus = mergeReportFocusIds(
    readReportFocus({ reportFocus: parsedPack.parsed.reportFocus }),
    platformReadFocus,
    extractReportFocusIdsFromText(reply),
  );
  const filteredPlatformReadOnly =
    !skipLedger &&
    rawAllowed.length > 0 &&
    allowedInstructions.length === 0 &&
    allowedReportRequests.length === 0 &&
    rawAllowed.every((item) => isNoOpDispatchInstruction(item));
  const autopilotEnabled = Boolean(baseMeta?.autopilot);
  const prevAutopilotStreak = Number(baseMeta?.autopilotStreak || 0);
  const autopilotHitCap = !input.fromWeb && autopilotEnabled && prevAutopilotStreak >= AUTOPILOT_MAX_STREAK;
  const nextAutopilotStreak = input.fromWeb
    ? 0
    : autopilotEnabled && toDispatch.length > 0 && !autopilotHitCap
      ? prevAutopilotStreak + 1
      : prevAutopilotStreak;

  const shouldAutoDispatch =
    !skipLedger &&
    !autopilotHitCap &&
    (freshSession?.pauseState ?? "none") === "none" &&
    Boolean(freshSession?.autoDispatch);

  if (!skipLedger) {
    await closeNoOpDispatched(input.authUserId, input.sessionId).catch(() => 0);
  }

  const dispatchIds = toDispatch.length
    ? await hooks.addDispatchItems({
        userId: input.authUserId,
        sessionId: input.sessionId,
        items: toDispatch,
        dispatched: shouldAutoDispatch,
        ledgerForBinding: ledgerResult?.ledger,
      })
    : [];
  const heldDispatchIds = held.length
    ? await hooks.addDispatchItems({
        userId: input.authUserId,
        sessionId: input.sessionId,
        items: held.map((h) => ({ text: h.text, itemId: h.itemId, heldReason: h.reason })),
        dispatched: false,
        ledgerForBinding: ledgerResult?.ledger,
      })
    : [];

  const baseTs = input.baseTs ?? Date.now();
  let idx = 0;
  if (input.writeUser) {
    await hooks.addSessionMessage({
      sessionId: input.sessionId,
      userId: input.authUserId,
      role: "user",
      content: input.content,
      structured: { source: input.fromWeb ? "web" : "cursor", turnId: input.turnId ?? undefined },
      createdAt: baseTs + idx,
      turnId: input.turnId,
      idempotent: Boolean(input.turnId),
    });
    idx += 1;
  }
  for (const a of input.advisorTexts) {
    await hooks.addSessionMessage({
      sessionId: input.sessionId,
      userId: input.authUserId,
      role: "assistant",
      content: a.text,
      structured: { kind: "advisor", turnId: input.turnId ?? undefined },
      createdAt: baseTs + idx,
      speakerModel: a.member.modelId,
      speakerRole: a.member.role,
      speakerLabel: a.member.label,
      turnId: input.turnId,
      completionStatus,
      idempotent: Boolean(input.turnId),
    });
    idx += 1;
  }

  // 方案 B：宣稱與動作對齊稽核（只記 telemetry，不改 reply、不補動作、不擋回合）
  const claimAudit = skipLedger
    ? { mismatch: false, reasons: [] as string[] }
    : flagClaimWithoutEffect(reply, {
        ledgerOps: parsedPack.parsed.ledgerOps,
        instructions: allowedInstructions,
        verdict: parsedPack.parsed.verdict,
      });
  const ledgerEvents = [...(ledgerResult?.events ?? [])];
  if (claimAudit.mismatch) {
    for (const reason of claimAudit.reasons) {
      ledgerEvents.push(`claim_audit_mismatch:${reason}`);
    }
    console.info("[strategy-ledger] claim_audit_mismatch", {
      sessionId: input.sessionId,
      reasons: claimAudit.reasons,
    });
  }

  const isDirectPersist = input.session.meta?.runnerExecutor === "direct";
  const directForgotInstructions =
    isDirectPersist &&
    allowedInstructions.length === 0 &&
    (mergedReportFocus.length > 0 ||
      (!input.fromWeb &&
        /(?:我先|我會|我將|這輪|接下來|下一步|接著|立即|現在就|馬上)(?:會|將|把|先|直接|去|來|再)?(?:確認|讀取|取回|補取|取得|收集|檢查|跑|實跑|執行|寫|整理|對照|修正|升級|驗證|建立|啟動|展開|擴展|切換|進入)/.test(
          reply,
        ) &&
        !/(?:已完成|已結案|已交付|最終結論|請告訴我|你要|請問|？|\?)/.test(reply)));

  const platformReportContinuation =
    !input.skipPlatformReportContinuation &&
    ((filteredPlatformReadOnly && mergedReportFocus.length > 0) || directForgotInstructions);

  const steps = Array.isArray(parsedPack.parsed.steps)
    ? parsedPack.parsed.steps
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
        .map((s) => {
          const title = typeof s.title === "string" ? s.title.trim().slice(0, 120) : "";
          const rawStatus = typeof s.status === "string" ? s.status.trim().toLowerCase() : "pending";
          const status =
            rawStatus === "done" ||
            rawStatus === "in_progress" ||
            rawStatus === "failed" ||
            rawStatus === "pending"
              ? rawStatus
              : "pending";
          return title ? { title, status } : null;
        })
        .filter((s): s is { title: string; status: "pending" | "in_progress" | "done" | "failed" } => Boolean(s))
        .slice(0, 12)
    : [];

  const structured = {
    reply,
    phase: nextStatus,
    ...(steps.length > 0 ? { steps } : {}),
    instructions: allowedInstructions,
    reportRequests: allowedReportRequests,
    heldInstructions: held,
    heldDispatchIds,
    ledgerEvents,
    ledgerEscalated: ledgerResult?.escalated ?? false,
    claimAudit,
    openQuestions,
    canStartRun: nextStatus === "ready_to_run" || nextStatus === "ready_next_run",
    fPlan: skipLedger ? input.dossier.fPlan : nextDossier.fPlan,
    contextChars: input.contextChars,
    summary: skipLedger ? input.session.summary : summary,
    roomQueries: nextQueryResults.map((r) => ({
      roomId: r.roomId,
      roomName: r.roomName,
      question: r.question,
    })),
    autoDispatch: shouldAutoDispatch,
    pauseState: freshSession?.pauseState ?? "none",
    dispatchIds,
    nextDossier: skipLedger ? input.dossier : nextDossier,
    completionStatus,
    turnId: input.turnId ?? undefined,
    platformReportContinuation,
    reportFocus: mergedReportFocus,
    /** S2：寫進既有 structured（非新 DB 欄） */
    durations: { ...hostDurations },
  };

  await hooks.addSessionMessage({
    sessionId: input.sessionId,
    userId: input.authUserId,
    role: "assistant",
    content: reply,
    structured,
    createdAt: baseTs + idx,
    speakerModel: input.leadModelId,
    speakerRole: "lead",
    speakerLabel: "主導",
    turnId: input.turnId,
    completionStatus,
    idempotent: Boolean(input.turnId),
  });

  if (!skipLedger) {
    const nextMeta: Record<string, unknown> = {
      ...baseMeta,
      dossier: nextDossier,
      roomQueryResults: nextQueryResults,
      reportFocus: mergedReportFocus,
      autopilotStreak: nextAutopilotStreak,
      ...(ledgerResult ? { ledger: ledgerResult.ledger } : {}),
    };
    // 空陣列也要寫回，避免舊回合 A／B／C 殘留讓面板跳錯或乾脆不跳
    nextMeta.suggestedAsks = suggestedAsks;
    await hooks.updateStrategySession(input.authUserId, input.sessionId, {
      status: nextStatus,
      ...(shouldAutoDispatch ? { pendingInstructions: toDispatch } : {}),
      meta: nextMeta,
      model: input.leadModelId,
      summary,
    });
    // 記憶吸收移到背景執行（重讀最新 meta 再寫入），不阻塞本回合 done 與鎖釋放
    const absorbUserId = input.authUserId;
    const absorbSessionId = input.sessionId;
    const absorbLean = false;
    hooks.after(async () => {
      try {
        const latest = await hooks.getStrategySession(absorbUserId, absorbSessionId);
        if (!latest) return;
        const absorbedMeta = await absorbStrategyRoomMemory({
          userId: absorbUserId,
          sessionId: absorbSessionId,
          meta: latest.meta,
          lean: absorbLean,
        });
        await hooks.updateStrategySession(absorbUserId, absorbSessionId, { meta: absorbedMeta });
      } catch (e) {
        console.warn("[strategy-memory] background absorb failed", e instanceof Error ? e.message : e);
      }
    });
  } else {
    await hooks.updateStrategySession(input.authUserId, input.sessionId, {
      model: input.leadModelId,
    });
  }

  return structured;
}

/** abort／錯誤：idempotent 保存 user；使用者停止時清掉 lead 快照，避免 sync 又把片段拉回畫面 */
async function finalizePartialTurn(input: {
  authUserId: string;
  sessionId: string;
  content: string;
  fromWeb: boolean;
  turnId: string;
  leadModelId: string;
  leadLabel: string;
  advisorTexts: { member: SessionMember; text: string }[];
  visibleText: string;
  status: Extract<StrategyMessageCompletionStatus, "aborted" | "failed" | "partial">;
  baseTs?: number;
}) {
  const baseTs = input.baseTs ?? Date.now();
  let idx = 0;
  await addSessionMessage({
    sessionId: input.sessionId,
    userId: input.authUserId,
    role: "user",
    content: input.content,
    structured: {
      source: input.fromWeb ? "web" : "cursor",
      turnId: input.turnId,
      completionStatus: input.status,
    },
    createdAt: baseTs + idx,
    turnId: input.turnId,
    completionStatus: input.status,
    idempotent: true,
  });
  idx += 1;

  // 使用者按停止：只標 user 為 aborted，並把同 turn 的 lead partial 清空覆寫成 aborted
  if (input.status === "aborted") {
    await addSessionMessage({
      sessionId: input.sessionId,
      userId: input.authUserId,
      role: "assistant",
      content: "",
      structured: {
        kind: "lead",
        turnId: input.turnId,
        completionStatus: "aborted",
        reply: "",
        cancelled: true,
      },
      createdAt: baseTs + idx,
      speakerModel: input.leadModelId,
      speakerRole: "lead",
      speakerLabel: input.leadLabel,
      turnId: input.turnId,
      completionStatus: "aborted",
      idempotent: true,
    });
    return;
  }

  for (const a of input.advisorTexts) {
    if (!a.text.trim()) continue;
    await addSessionMessage({
      sessionId: input.sessionId,
      userId: input.authUserId,
      role: "assistant",
      content: a.text,
      structured: { kind: "advisor", turnId: input.turnId, completionStatus: input.status },
      createdAt: baseTs + idx,
      speakerModel: a.member.modelId,
      speakerRole: a.member.role,
      speakerLabel: a.member.label,
      turnId: input.turnId,
      completionStatus: input.status,
      idempotent: true,
    });
    idx += 1;
  }
  const partial = (input.visibleText || "").trim();
  // 禁止寫空 assistant（前端會當正常氣泡）；狀態掛在 user.structured／completion_status
  if (!partial) return;
  await addSessionMessage({
    sessionId: input.sessionId,
    userId: input.authUserId,
    role: "assistant",
    content: partial,
    structured: {
      kind: "lead",
      turnId: input.turnId,
      completionStatus: input.status,
      reply: partial,
    },
    createdAt: baseTs + idx,
    speakerModel: input.leadModelId,
    speakerRole: "lead",
    speakerLabel: input.leadLabel,
    turnId: input.turnId,
    completionStatus: input.status,
    idempotent: true,
  });
}

async function handleStreamMode(opts: {
  req: Request;
  authUserId: string;
  fromWeb: boolean;
  session: StrategySession;
  sessionId: string;
  content: string;
  template: StrategyTemplate;
  members: SessionMember[];
  lean: boolean;
  turnType: LeanTurnType | null;
  onCloseoutSuccess?: (structured: {
    reply?: string;
    ledgerEvents?: string[];
    dispatchIds?: string[];
  }) => Promise<void>;
  onCloseoutFailed?: (error: string) => Promise<void>;
  /** 串流已經送出心跳之後才排隊，避免查資料時連線空等被切斷 */
  beforeTurn?: () => Promise<boolean>;
  /** 串流主體結束（含中斷、錯誤）時呼叫一次 */
  onSettled?: () => Promise<void>;
}) {
  const { req, authUserId, fromWeb, session, sessionId, content, template, members, lean, turnType } = opts;
  const leadMember = members.find((m) => m.role === "lead") ?? members[0]!;
  const isDirectExec = session.meta?.runnerExecutor === "direct";
  // 精簡會議室／主導直改模式不跑顧問模型，每回合直通主導 AI 省去顧問等待
  const advisors = lean || isDirectExec ? [] : members.filter((m) => m.role !== "lead");
  const leadModel = findModel(leadMember.modelId) || findModel("gemini-4-neon-high");
  if (!leadModel) {
    return Response.json({ error: `Unknown model: ${leadMember.modelId}` }, { status: 400 });
  }

  const researchOpts = {
    researchQuery: fromWeb && !isDirectExec ? content : "",
    cacheAffinityId: sessionId,
    ...(isDirectExec ? { webSearchMode: "off" as const } : {}),
  };
  const turnId = `turn_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  // 串流開始即 idempotent 落庫 user，避免 abort 提前 return 丟訊
  const userMsg = await addSessionMessage({
    sessionId,
    userId: authUserId,
    role: "user",
    content,
    structured: { source: fromWeb ? "web" : "cursor", turnId, ...(turnType ? { turnType } : {}) },
    turnId,
    idempotent: true,
  });

  const startedAt = Date.now();
  const hostDurations = emptyHostTurnDurations();
  const encoder = encodeNdjson;

  // 先回串流讓前端可立刻「停止」；組 context／upstream 放到 start 內並尊重 req.signal
  const turn = {
    async run(controller: ReadableStreamDefaultController<Uint8Array>) {
      const send = (obj: unknown) => {
        try {
          controller.enqueue(encoder(obj));
        } catch {
          /* client gone */
        }
      };

      if (opts.beforeTurn) {
        const queued = await opts.beforeTurn();
        if (!queued) {
          if (req.signal.aborted) {
            send({ type: "error", message: "aborted", aborted: true });
            send({ type: "done", completionStatus: "failed", aborted: true });
          } else {
            send({ type: "error", message: "上一則還在查資料，這則先沒排上，請再送一次" });
            send({ type: "done", completionStatus: "failed" });
          }
          controller.close();
          return;
        }
      }

      send({ type: "stage", stage: "starting" });
      if (req.signal.aborted) {
        send({ type: "error", message: "aborted", aborted: true });
        send({ type: "done", completionStatus: "failed", aborted: true });
        controller.close();
        return;
      }

      let contextBlock: string;
      let dossier: ReturnType<typeof readDossier>;
      let upstreamBase: ChatMessage[];
      const assembleStarted = Date.now();
      try {
        const built = await buildContextBlock(authUserId, session, fromWeb, lean, content);
        contextBlock = built.contextBlock;
        dossier = built.dossier;
        if (req.signal.aborted) {
          send({ type: "error", message: "aborted", aborted: true });
          send({ type: "done", completionStatus: "failed", aborted: true });
          controller.close();
          return;
        }
        const ledger = readLedger(session.meta);
        const lastHostTurnAt = ledger.lastHostTurn?.at ?? 0;
        upstreamBase = await buildUpstream(
          authUserId,
          sessionId,
          contextBlock,
          content,
          false,
          lastHostTurnAt,
          lean,
          {
            excludeMessageId: userMsg.id,
            hasLedgerItems: ledger.items.length > 0,
            hasRoomMemorySummary: Boolean(formatStrategyRoomMemory(session.meta, session.id).trim()),
            injectedReports: built.injectedReports,
          },
        );
        hostDurations.assemblePromptMs = Math.max(0, Date.now() - assembleStarted);
      } catch (e) {
        if (isAbortError(e) || req.signal.aborted) {
          send({ type: "error", message: "aborted", aborted: true });
          send({ type: "done", completionStatus: "failed", aborted: true });
          controller.close();
          return;
        }
        send({ type: "error", message: e instanceof Error ? e.message : String(e) });
        send({ type: "done", completionStatus: "failed" });
        controller.close();
        return;
      }

      if (req.signal.aborted) {
        send({ type: "error", message: "aborted", aborted: true });
        send({ type: "done", completionStatus: "failed", aborted: true });
        controller.close();
        return;
      }

      let hiddenConvId: string | null = null;
      const advisorTexts: { member: SessionMember; text: string }[] = [];
      let leadAnswer = "";
      let leadVisiblePartial = "";
      let aborted = false;
      let softTimeout = false;
      let visibleStall = false;

      const persistPartial = async (
        status: Extract<StrategyMessageCompletionStatus, "aborted" | "failed" | "partial">,
      ) => {
        try {
          await finalizePartialTurn({
            authUserId,
            sessionId,
            content,
            fromWeb,
            turnId,
            leadModelId: leadModel.id,
            leadLabel: leadMember.label,
            advisorTexts,
            visibleText: leadVisiblePartial,
            status,
            baseTs: Date.now(),
          });
        } catch {
          /* 落庫失敗不阻斷關閉串流 */
        }
      };

      const ensureHiddenConv = async (modelId: string) => {
        if (hiddenConvId) return hiddenConvId;
        hiddenConvId = await createConversation(
          authUserId,
          `strategy-session ${session.name}`,
          modelId,
          { hidden: true },
        );
        return hiddenConvId;
      };

      const settle = async (model: ModelInfo, text: string, done: DoneBill) => {
        const convId = await ensureHiddenConv(model.id);
        await settleAssistantMessage({
          userId: authUserId,
          conversationId: convId,
          content: text,
          model: model.id,
          sourceId: done.sourceId,
          inputTokens: done.usage.inputTokens,
          cachedInputTokens: done.usage.cachedInputTokens,
          outputTokens: done.usage.outputTokens,
          officialCostPoints: done.officialCostPoints,
          chargedPoints: done.chargedPoints,
          jobId: done.jobId,
        });
      };

      try {
        // 例行本機執行回報驗收（非僵局狀態）跳過顧問直通主導，省 15～25 秒與顧問點數
        const isRoutineReport =
          !fromWeb &&
          turnType === "report" &&
          readLedger(session.meta).currentPackage?.status !== "escalated";
        // Advisors：多顧問並行執行（3 AI 會議室可將顧問等待時間減半），各自即時串流到前端氣泡
        if (advisors.length > 0 && !isRoutineReport && !req.signal.aborted) {
          if (Date.now() - startedAt > ADVISOR_BUDGET_MS) {
            send({
              type: "notice",
              message: "已超過 180 秒顧問預算，略過剩餘顧問，交由主導彙總",
            });
          } else if ((await balance(authUserId)) <= 0) {
            send({ type: "notice", message: "餘額不足，略過剩餘顧問" });
          } else {
            const advResults = await Promise.all(
              advisors.map(async (adv) => {
                if (req.signal.aborted) {
                  aborted = true;
                  return null;
                }
                const advModel = findModel(adv.modelId);
                if (!advModel) {
                  send({ type: "notice", message: `略過未知模型 ${adv.modelId}` });
                  return null;
                }

                send({
                  type: "member_start",
                  role: adv.role,
                  modelId: adv.modelId,
                  label: adv.label,
                });

                let text = "";
                let doneEv: DoneBill | null = null;
                let advSentThinking = false;
                const advUpstream: ChatMessage[] = [
                  ...upstreamBase,
                  {
                    role: "user",
                    content: `請針對上一則使用者訊息與脈絡，以「${adv.label}」視角給出審查意見。`,
                  },
                ];
                try {
                  for await (const ev of routeChat(
                    advModel,
                    advUpstream,
                    authUserId,
                    req.signal,
                    undefined,
                    advisorSystem(adv.label, adv.role),
                    undefined,
                    { researchQuery: "", cacheAffinityId: sessionId },
                  )) {
                    if (ev.type === "thinking" && !text && !advSentThinking) {
                      advSentThinking = true;
                      send({ type: "stage", stage: "thinking" });
                    }
                    if (ev.type === "text") {
                      text += ev.text;
                      send({ type: "text", text: ev.text, modelId: adv.modelId, role: adv.role });
                    }
                    if (ev.type === "done") {
                      doneEv = {
                        usage: ev.usage,
                        officialCostPoints: ev.officialCostPoints,
                        chargedPoints: ev.chargedPoints,
                        sourceId: ev.sourceId,
                        jobId: ev.jobId,
                      };
                    }
                  }
                } catch (e) {
                  if (isAbortError(e) || req.signal.aborted) {
                    aborted = true;
                    return null;
                  }
                  send({
                    type: "notice",
                    message: `顧問 ${adv.label} 失敗：${e instanceof Error ? e.message : String(e)}`,
                  });
                  return null;
                }

                if (aborted || (req.signal.aborted && !inputReleased)) {
                  aborted = true;
                  return null;
                }
                if (doneEv && text.trim()) {
                  send({ type: "member_done", role: adv.role, modelId: adv.modelId, label: adv.label });
                  return { adv, advModel, text: text.trim(), doneEv };
                }
                return null;
              }),
            );

            for (const r of advResults) {
              if (!r) continue;
              advisorTexts.push({ member: r.adv, text: r.text });
              await settle(r.advModel, r.text, r.doneEv);
            }
          }
        }

        if (aborted || req.signal.aborted) {
          try {
            await opts.onSettled?.();
          } catch {
            /* ignore */
          }
          await persistPartial("aborted");
          send({ type: "error", message: "aborted", aborted: true });
          send({ type: "done", completionStatus: "failed", aborted: true });
          controller.close();
          return;
        }

        // Lead
        send({
          type: "member_start",
          role: "lead",
          modelId: leadModel.id,
          label: leadMember.label,
        });
        send({ type: "stage", stage: "lead" });

        const advisorDigest =
          advisorTexts.length === 0
            ? ""
            : `\n\n## 本回合顧問意見\n${advisorTexts
                .map((a) => `### ${a.member.label}（${a.member.modelId}）\n${a.text}`)
                .join("\n\n")}`;

        const leadUpstream: ChatMessage[] = upstreamBase.map((m, i) =>
          i === upstreamBase.length - 1 && m.role === "user"
            ? { role: "user", content: `${m.content}${advisorDigest}` }
            : m,
        );

        const tail = new StrategyJsonTailBuffer(STRATEGY_STATE_DELIMITER);
        let doneEv: DoneBill | null = null;
        let inputReleased = false;
        // 可見文字先分段落庫。重新整理會切斷連線，收尾的 abort 存檔常常來不及，已寫出的字要先在庫裡。
        let checkpointChain: Promise<void> = Promise.resolve();
        let checkpointsClosed = false;
        let lastCheckpointAt = 0;
        let lastCheckpointLen = 0;
        const queueCheckpoint = (force = false) => {
          if (checkpointsClosed) return;
          const snapshot = tail.getVisibleText();
          if (!snapshot.trim()) return;
          const now = Date.now();
          if (
            !force &&
            now - lastCheckpointAt < 1200 &&
            snapshot.length - lastCheckpointLen < 240
          ) {
            return;
          }
          lastCheckpointAt = now;
          lastCheckpointLen = snapshot.length;
          checkpointChain = checkpointChain
            .then(() =>
              addSessionMessage({
                sessionId,
                userId: authUserId,
                role: "assistant",
                content: snapshot,
                structured: {
                  kind: "lead",
                  turnId,
                  completionStatus: "partial",
                  reply: snapshot,
                },
                createdAt: startedAt + 1,
                speakerModel: leadModel.id,
                speakerRole: "lead",
                speakerLabel: leadMember.label,
                turnId,
                completionStatus: "partial",
                idempotent: true,
              }),
            )
            .then(() => undefined)
            .catch(() => undefined);
        };
        const finishCheckpoints = async () => {
          checkpointsClosed = true;
          await checkpointChain;
        };
        // 使用者停止：立刻停寫快照並放回合鎖，不要再把 partial 推進資料庫
        let settledEarly = false;
        const releaseTurnEarly = async () => {
          if (settledEarly) return;
          settledEarly = true;
          checkpointsClosed = true;
          try {
            await opts.onSettled?.();
          } catch {
            /* ignore */
          }
        };
        const onClientGone = () => {
          checkpointsClosed = true;
          void releaseTurnEarly();
        };
        req.signal.addEventListener("abort", onClientGone, { once: true });
        // 可見文字一結束就解鎖輸入，並放開伺服器回合鎖。後面的 JSON 不再擋住下一則。
        const releaseInput = async () => {
          if (inputReleased) return;
          inputReleased = true;
          send({
            type: "member_done",
            role: "lead",
            modelId: leadModel.id,
            label: leadMember.label,
          });
          send({ type: "input_ready" });
        };

        const upstream = new AbortController();
        // 可見正文已經結束（inputReleased）後，就算前端重整或切頁也不要中斷隱藏 JSON 收尾，避免路線圖與派工遺失
        const relayClientAbort = () => {
          if (!inputReleased) upstream.abort();
        };
        if (req.signal.aborted) upstream.abort();
        else req.signal.addEventListener("abort", relayClientAbort, { once: true });
        let lastEventAt = Date.now();
        let cutoff: "idle" | "deadline" | null = null;
        let jsonReadyEarly = false;
        const stopUpstream = (reason: "idle" | "deadline") => {
          if (cutoff || req.signal.aborted || jsonReadyEarly) return;
          cutoff = reason;
          if (reason === "deadline") softTimeout = true;
          upstream.abort();
        };
        // 停住的串流不會再進迴圈，軟截止與「正文已結束」都要在這裡自己醒來
        const watchdog = setInterval(() => {
          const action = leadStreamWatchdog({
            now: Date.now(),
            startedAt,
            lastEventAt,
            inputReleased,
          });
          if (action === "continue") return;
          stopUpstream(action);
        }, 1000);

        let leadSentThinking = false;
        const modelStarted = Date.now();
        try {
          for await (const ev of routeChat(
            leadModel,
            leadUpstream,
            authUserId,
            upstream.signal,
            undefined,
            streamLeadSystem(template, lean, getExecutorLabel(session.meta), leadModel),
            undefined,
            researchOpts,
          )) {
            lastEventAt = Date.now();
            const action = leadStreamWatchdog({
              now: lastEventAt,
              startedAt,
              lastEventAt,
              inputReleased,
            });
            if (action !== "continue") {
              stopUpstream(action);
              break;
            }
            if (ev.type === "thinking" && !leadVisiblePartial && !leadSentThinking) {
              leadSentThinking = true;
              send({ type: "stage", stage: "thinking" });
            }
            if (ev.type === "text") {
              const visible = tail.push(ev.text);
              if (visible) {
                leadVisiblePartial = tail.getVisibleText();
                send({ type: "text", text: visible, modelId: leadModel.id, role: "lead" });
                queueCheckpoint(false);
              }
              if (tail.getMode() === "after_delim") {
                if (!inputReleased) {
                  queueCheckpoint(true);
                  checkpointsClosed = true;
                }
                if (extractJsonObject(tail.getJsonRaw())) {
                  inputReleased = true;
                  send({
                    type: "member_done",
                    role: "lead",
                    modelId: leadModel.id,
                    label: leadMember.label,
                  });
                  send({ type: "input_ready" });
                  // JSON 已齊就停上游，不要再等尾巴；派工可以立刻收尾
                  jsonReadyEarly = true;
                  upstream.abort();
                  break;
                }
                await releaseInput();
              }
            }
            if (ev.type === "done") {
              doneEv = {
                usage: ev.usage,
                officialCostPoints: ev.officialCostPoints,
                chargedPoints: ev.chargedPoints,
                sourceId: ev.sourceId,
                jobId: ev.jobId,
              };
            }
          }
        } catch (e) {
          leadVisiblePartial = tail.getVisibleText();
          if (jsonReadyEarly || (cutoff && !req.signal.aborted)) {
            if (cutoff === "deadline") softTimeout = true;
          } else if (isAbortError(e) || req.signal.aborted) {
            aborted = true;
          } else {
            await finishCheckpoints();
            await persistPartial("failed");
            send({ type: "error", message: e instanceof Error ? e.message : String(e) });
            send({ type: "done", completionStatus: "failed" });
            controller.close();
            req.signal.removeEventListener("abort", onClientGone);
            return;
          }
        } finally {
          clearInterval(watchdog);
          req.signal.removeEventListener("abort", relayClientAbort);
        }
        if (cutoff === "idle" && !req.signal.aborted) visibleStall = true;
        if (cutoff === "deadline") softTimeout = true;

        leadVisiblePartial = tail.getVisibleText();

        if (aborted || (req.signal.aborted && !inputReleased)) {
          await releaseTurnEarly();
          checkpointsClosed = true;
          await finishCheckpoints();
          // 清空已寫入的 partial，標成 aborted；不要把停止前的片段當正式回覆留下
          await persistPartial("aborted");
          req.signal.removeEventListener("abort", onClientGone);
          send({ type: "error", message: "aborted", aborted: true });
          send({ type: "done", completionStatus: "failed", aborted: true });
          controller.close();
          return;
        }

        const flushed = tail.flushVisible();
        if (flushed) send({ type: "text", text: flushed, modelId: leadModel.id, role: "lead" });
        leadVisiblePartial = tail.getVisibleText();

        const visibleText = tail.getVisibleText();
        const jsonRaw = tail.getJsonRaw();
        // 結構化欄位取 JSON；落庫正文由 finalizeTurn 以 visibleText 優先（允許 reply===""）
        leadAnswer = jsonRaw || visibleText;
        if (visibleText && jsonRaw && jsonRaw !== visibleText) {
          const parsed = extractJsonObject(jsonRaw);
          if (!parsed) {
            leadAnswer = `${visibleText}\n${STRATEGY_STATE_DELIMITER}\n${jsonRaw}`;
          } else {
            leadAnswer = jsonRaw;
          }
        } else if (visibleText && !extractJsonObject(jsonRaw || "")) {
          leadAnswer = visibleText;
        }

        // 沒有分隔線的回覆：文字到這裡就是全文，先讓輸入框解鎖。鎖留到落庫再放，避免空窗。
        if (!inputReleased) {
          inputReleased = true;
          send({
            type: "member_done",
            role: "lead",
            modelId: leadModel.id,
            label: leadMember.label,
          });
          send({ type: "input_ready" });
        }

        if (doneEv && (visibleText || jsonRaw)) {
          await settle(leadModel, visibleText || jsonRaw, doneEv);
        }

        await finishCheckpoints();
        req.signal.removeEventListener("abort", onClientGone);
        hostDurations.modelCallMs = Math.max(0, Date.now() - modelStarted);

        const skipMemory = (softTimeout || visibleStall) && !extractJsonObject(leadAnswer);
        if (softTimeout) {
          send({
            type: "notice",
            message: skipMemory
              ? "已達 270 秒軟截止：僅保留純文字回覆，不更新記憶與派送"
              : "已達 270 秒軟截止：盡力完成結構化收尾",
          });
        } else if (visibleStall && skipMemory) {
          send({
            type: "notice",
            message: "回覆已顯示，後續收尾逾時，這次不更新帳本",
          });
        }

        const structured = await finalizeTurn({
          authUserId,
          session,
          sessionId,
          dossier,
          contextChars: contextBlock.length,
          answer: leadAnswer || visibleText,
          leadModelId: leadModel.id,
          writeUser: false,
          content,
          fromWeb,
          advisorTexts,
          baseTs: Date.now(),
          skipMemoryAndDispatch: skipMemory,
          visibleText,
          turnId,
          completionStatus: softTimeout || (visibleStall && skipMemory) ? "degraded" : "ok",
          hostDurations,
        });

        await opts.onCloseoutSuccess?.(structured);

        send({
          type: "done",
          completionStatus: softTimeout || (visibleStall && skipMemory) ? "degraded" : "ok",
          assistant: {
            reply: structured.reply,
            phase: structured.phase,
            dispatchIds: structured.dispatchIds,
            pauseState: structured.pauseState,
          },
          limits: L,
        });
      } catch (e) {
        if (isAbortError(e) || req.signal.aborted) {
          try {
            await opts.onSettled?.();
          } catch {
            /* ignore */
          }
          await opts.onCloseoutFailed?.("aborted");
          await persistPartial("aborted");
          send({ type: "error", message: "aborted", aborted: true });
          send({ type: "done", completionStatus: "failed", aborted: true });
        } else {
          await opts.onCloseoutFailed?.(e instanceof Error ? e.message : String(e));
          await persistPartial("failed");
          send({ type: "error", message: e instanceof Error ? e.message : String(e) });
          send({ type: "done", completionStatus: "failed" });
        }
      } finally {
        controller.close();
      }
    },
  };
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const beat = () => {
        try {
          controller.enqueue(encoder({ type: "ping" }));
        } catch {
          /* client gone */
        }
      };
      // 立刻送出一筆，後面每 8 秒再送。查資料、排隊、模型還沒吐字時連線都不會空著。
      try {
        controller.enqueue(encoder({ type: "stage", stage: "queued" }));
      } catch {
        /* client gone */
      }
      const ping = setInterval(beat, 8_000);
      try {
        await turn.run(controller);
      } finally {
        clearInterval(ping);
        // abort 路徑可能已提早 onSettled；再呼叫一次也安全（只放自己的鎖）
        await opts.onSettled?.();
      }
    },
  });

  return new Response(stream, { headers: STRATEGY_STREAM_HEADERS });
}
