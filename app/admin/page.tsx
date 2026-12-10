"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AdminStrategyTemplate } from "@/components/strategy-types";

/* ───────── 型別 ───────── */

interface QuotaWindow {
  label: string;
  usedPercent: number;
  remainingPercent: number;
  uiRemainingPercent?: number;
  uiUsedPercent?: number;
  resetAt: string | null;
  modelKey?: string;
  limitWindowSeconds?: number;
}

interface SourceRow {
  id: string;
  label: string;
  kind: "supplier" | "platform";
  provider: "gemini" | "openai" | "anthropic" | "xai" | "openrouter";
  authType: "oauth_sub" | "api_key";
  keyHint: string;
  priority: number;
  monthlyCapPoints: number | null;
  shareLimitPct: number;
  quota: {
    planType: string;
    email?: string;
    windows: QuotaWindow[];
    primaryRemainingPercent: number;
    fetchedAt: number;
  } | null;
  quotaUpdatedAt: number | null;
  enabled: boolean;
  fromEnv: boolean;
  delegatedToNode?: boolean;
  usedThisMonthPoints: number;
  cooldownUntil: number | null;
  lastError: string | null;
}

interface NodeRow {
  id: string;
  label: string;
  accountName: string;
  status: "active" | "paused" | "revoked";
  acceptingJobs: boolean;
  maxConcurrency: number;
  dailyJobLimit: number;
  jobsToday: number;
  lastSeenAt: number | null;
  online: boolean;
  capabilities?: { id: string }[];
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  balance: number;
  createdAt: number;
}

interface LedgerRow {
  id: string;
  userId: string;
  type: string;
  amountPoints: number;
  refId: string | null;
  note: string | null;
  createdAt: number;
}

interface Overview {
  stats: {
    totalUsers: number;
    totalPartners: number;
    oauthSupplierSources?: number;
    partnerNodes?: number;
    todayMessages: number;
    todayFreeMessages: number;
    weekTopupPoints: number;
    weekSourceCostPoints: number;
    enabledSources: number;
    totalSources: number;
    onlineNodes: number;
    totalNodes: number;
  };
  sources: SourceRow[];
  nodes: NodeRow[];
  earnings: Record<string, unknown>[];
  jobStats: { status: string; count: number }[];
  recentUsers: UserRow[];
  recentLedger: LedgerRow[];
  _fromCloud?: boolean;
  _cloudApiBase?: string;
  _partial?: boolean;
}

interface CodeRow {
  code: string;
  points: number;
  maxUses: number;
  usedCount: number;
  createdAt: number;
}

type ViewId =
  | "dashboard"
  | "reservoir"
  | "sources"
  | "nodes"
  | "traffic"
  | "members"
  | "partners"
  | "mint"
  | "ledger"
  | "strategyTemplates"
  | "compliance";

type IconName =
  | "external"
  | "grid"
  | "database"
  | "route"
  | "users"
  | "ticket"
  | "shield"
  | "chevron-right"
  | "chevron-down"
  | "menu";

/* ───────── 圖示 ───────── */

function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.7,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (name) {
    case "external":
      return (
        <svg {...common}>
          <path d="M14 4h6v6" />
          <path d="M20 4l-9 9" />
          <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
        </svg>
      );
    case "grid":
      return (
        <svg {...common}>
          <rect x="4" y="4" width="7" height="7" rx="1.2" />
          <rect x="13" y="4" width="7" height="7" rx="1.2" />
          <rect x="4" y="13" width="7" height="7" rx="1.2" />
          <rect x="13" y="13" width="7" height="7" rx="1.2" />
        </svg>
      );
    case "database":
      return (
        <svg {...common}>
          <ellipse cx="12" cy="5.5" rx="7.5" ry="2.8" />
          <path d="M4.5 5.5v6c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8v-6" />
          <path d="M4.5 11.5v6c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8v-6" />
        </svg>
      );
    case "route":
      return (
        <svg {...common}>
          <circle cx="6" cy="18" r="2.2" />
          <circle cx="18" cy="6" r="2.2" />
          <path d="M8.2 18H15a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h6.8" />
        </svg>
      );
    case "users":
      return (
        <svg {...common}>
          <circle cx="9" cy="8" r="3.2" />
          <path d="M3 19c0-3.2 2.7-5.5 6-5.5s6 2.3 6 5.5" />
          <path d="M16 5.2a3 3 0 0 1 0 5.6" />
          <path d="M18 14c1.9.7 3 2.3 3 5" />
        </svg>
      );
    case "ticket":
      return (
        <svg {...common}>
          <path d="M4 8a2 2 0 0 0 0 4v0a2 2 0 0 1 0 4v1a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-1a2 2 0 0 1 0-4v0a2 2 0 0 0 0-4V7a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v1Z" />
          <path d="M14 6v12" strokeDasharray="2 2.5" />
        </svg>
      );
    case "shield":
      return (
        <svg {...common}>
          <path d="M12 3l7 3v5.5c0 4.3-2.9 8-7 9.5-4.1-1.5-7-5.2-7-9.5V6l7-3Z" />
          <path d="M9 12l2.2 2.2L15.5 10" />
        </svg>
      );
    case "chevron-right":
      return (
        <svg {...common} strokeWidth={2}>
          <path d="M9 6l6 6-6 6" />
        </svg>
      );
    case "chevron-down":
      return (
        <svg {...common} strokeWidth={2}>
          <path d="M6 9l6 6 6-6" />
        </svg>
      );
    case "menu":
      return (
        <svg {...common}>
          <path d="M4 7h16M4 12h16M4 17h16" />
        </svg>
      );
  }
}

/* ───────── 選單設定 ───────── */

interface NavChild {
  id: ViewId;
  label: string;
}
interface NavGroup {
  key: string;
  label: string;
  icon: IconName;
  children?: NavChild[];
  view?: ViewId;
  links?: { href: string; label: string }[];
}

const NAV: NavGroup[] = [
  {
    key: "front",
    label: "查看前台",
    icon: "external",
    links: [
      { href: "/", label: "AI 雲端工作台（/）" },
      { href: "/vendor", label: "算力節點夥伴入口（/vendor）" },
    ],
  },
  { key: "dashboard", label: "Dashboard 總覽", icon: "grid", view: "dashboard" },
  {
    key: "pool",
    label: "水庫與算力池",
    icon: "database",
    children: [
      { id: "reservoir", label: "各水庫可用餘額" },
      { id: "sources", label: "節點託管貨源" },
      { id: "nodes", label: "Node Agent 節點" },
    ],
  },
  {
    key: "routing",
    label: "智慧路由與流量",
    icon: "route",
    children: [{ id: "traffic", label: "今日流量與免費層" }],
  },
  {
    key: "members",
    label: "會員與節點夥伴",
    icon: "users",
    children: [
      { id: "members", label: "雲端工作台會員" },
      { id: "partners", label: "算力節點夥伴" },
    ],
  },
  {
    key: "billing",
    label: "服務費序號與對帳",
    icon: "ticket",
    children: [
      { id: "mint", label: "產生服務費序號" },
      { id: "ledger", label: "全站帳本與分潤對帳" },
    ],
  },
  {
    key: "strategy",
    label: "策略會議室",
    icon: "route",
    children: [{ id: "strategyTemplates", label: "SOP 範本管理" }],
  },
  { key: "compliance", label: "合規與條款規範", icon: "shield", view: "compliance" },
];

const VIEW_TITLES: Record<ViewId, string> = {
  dashboard: "Dashboard 總覽",
  reservoir: "各水庫可用餘額",
  sources: "節點託管貨源",
  nodes: "Node Agent 節點",
  traffic: "今日流量與免費層",
  members: "雲端工作台會員",
  partners: "算力節點夥伴",
  mint: "產生服務費序號",
  ledger: "全站帳本與分潤對帳",
  strategyTemplates: "策略會議室 · SOP 範本管理",
  compliance: "合規與條款規範",
};

/* SOP 範本表單 */
interface TplForm {
  id: string;
  name: string;
  description: string;
  sortOrder: string;
  enabled: boolean;
  stagesText: string;
  quickPromptsText: string;
  systemPrompt: string;
  streamLeadPreface: string;
  recommendedModelsText: string;
}

const EMPTY_TPL_FORM: TplForm = {
  id: "",
  name: "",
  description: "",
  sortOrder: "100",
  enabled: true,
  stagesText: "",
  quickPromptsText: "",
  systemPrompt: "",
  streamLeadPreface: "",
  recommendedModelsText: "[]",
};

function linesToList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function tplToForm(t: AdminStrategyTemplate): TplForm {
  return {
    id: t.id,
    name: t.name ?? "",
    description: t.description ?? "",
    sortOrder: String(t.sortOrder ?? 100),
    enabled: t.enabled !== false,
    stagesText: (t.stages ?? []).join("\n"),
    quickPromptsText: (t.quickPrompts ?? []).join("\n"),
    systemPrompt: t.systemPrompt ?? "",
    streamLeadPreface: t.streamLeadPreface ?? "",
    recommendedModelsText: JSON.stringify(t.recommendedModels ?? [], null, 2),
  };
}

const COMPLIANCE_ROWS: { item: string; term: string; avoid: string }[] = [
  {
    item: "夥伴稱謂",
    term: "算力節點夥伴（Node Partner）／AI 工作流創作者",
    avoid: "帳號出租、額度賣家",
  },
  {
    item: "80% 分潤",
    term: "AI 工作流／Agent 創作者上架分潤（80% 回饋）／開源模型評測獎勵金",
    avoid: "帳號租金、點數拆帳、轉賣餘額",
  },
  {
    item: "使用者費用",
    term: "雲端工作台軟體服務費（SaaS 平台技術服務費：NT$ 199 / 299 / 399）",
    avoid: "代儲值、買官方 API 額度、API 轉售",
  },
  {
    item: "序號",
    term: "雲端工作台軟體服務費序號",
    avoid: "額度收購、共用訂閱帳號",
  },
  {
    item: "路由調度",
    term: "多節點智慧路由託管與負載平衡測試",
    avoid: "突破官方冷卻限制",
  },
  {
    item: "合作條款",
    term: "《AI 工作流託管與開源評測合作條款》",
    avoid: "（不得自行改寫條款名稱）",
  },
];

/* ───────── 小工具 ───────── */

const PROVIDER_GROUPS: { key: string; label: string }[] = [
  { key: "gemini", label: "Gemini" },
  { key: "claude_gpt", label: "Claude & GPT" },
  { key: "chatgpt", label: "ChatGPT" },
  { key: "grok", label: "Grok" },
  { key: "openrouter", label: "OpenRouter" },
];

function fmtTime(ms: number | null | undefined) {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("zh-TW", { hour12: false });
}

function fmtIso(iso: string | null | undefined) {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  return new Date(t).toLocaleString("zh-TW", { hour12: false });
}

function resetHint(iso: string | null | undefined) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  if (t <= Date.now()) return "已過重置時間（請再按同步；若仍為 0% 代表上游尚未放行）";
  return null;
}

function fmtNum(n: number) {
  return Math.round(n * 100) / 100 === Math.round(n)
    ? Math.round(n).toLocaleString("zh-TW")
    : (Math.round(n * 100) / 100).toLocaleString("zh-TW");
}

function level(pct: number): "high" | "mid" | "low" {
  if (pct >= 50) return "high";
  if (pct >= 20) return "mid";
  return "low";
}

function ledgerTypeLabel(t: string) {
  switch (t) {
    case "topup":
      return "服務費序號入帳";
    case "usage":
      return "工作台使用";
    case "source_usage":
      return "節點貨源消耗";
    case "supplier_earn":
      return "創作者分潤";
    default:
      return t;
  }
}

function jobStatusLabel(s: string) {
  const m: Record<string, string> = {
    queued: "排隊中",
    pending: "等待中",
    running: "執行中",
    assigned: "已派送",
    completed: "已完成",
    failed: "失敗",
    cancelled: "已取消",
    expired: "已逾時",
  };
  return m[s] ?? s;
}

function pick<T>(row: Record<string, unknown>, ...keys: string[]): T | undefined {
  for (const k of keys) if (row[k] !== undefined && row[k] !== null) return row[k] as T;
  return undefined;
}

function Meter({ pct }: { pct: number }) {
  const v = Math.max(0, Math.min(100, pct));
  return (
    <div className={`adm-meter adm-${level(v)}`}>
      <div className="adm-meter-fill" style={{ width: `${v}%` }} />
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="adm-stat">
      <div className="adm-stat-label">{label}</div>
      <div className="adm-stat-value">{value}</div>
      {sub && <div className="adm-stat-sub">{sub}</div>}
    </div>
  );
}

/* ───────── 主元件 ───────── */

export default function AdminPage() {
  const [email, setEmail] = useState("");
  const [isAdminSession, setIsAdminSession] = useState(false);
  const [active, setActive] = useState<ViewId>("reservoir");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ pool: true, billing: true });
  const [navOpen, setNavOpen] = useState(false);

  const [ov, setOv] = useState<Overview | null>(null);
  const [ovErr, setOvErr] = useState<string | null>(null);
  const [loadingOv, setLoadingOv] = useState(false);

  const [codes, setCodes] = useState<CodeRow[]>([]);
  const [mintedCode, setMintedCode] = useState<string | null>(null);
  const [customPoints, setCustomPoints] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [catalogReport, setCatalogReport] = useState<{
    fetchedAt: number;
    summary: { discovered: number; newUpstream: number; matched: number; missing: number };
    families: {
      family: string;
      ok: boolean;
      error?: string;
      newUpstreamIds: string[];
      missingUpstreamIds: string[];
      matchedCatalogIds: string[];
      discovered: { id: string; displayName?: string }[];
    }[];
  } | null>(null);

  const refreshCodes = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/redeem-codes");
      const data = await res.json();
      if (res.ok) setCodes(data.codes ?? []);
    } catch {
      /* ignore */
    }
  }, []);

  const overviewInFlight = useRef(false);
  const refreshOverview = useCallback(async () => {
    // 上一輪未回來就不疊加請求，否則慢回應會在單一 DB 連線上越排越長
    if (overviewInFlight.current) return;
    overviewInFlight.current = true;
    setLoadingOv(true);
    try {
      const res = await fetch("/api/admin/overview", {
        cache: "no-store",
        signal: AbortSignal.timeout(20_000),
      });
      const data = await res.json();
      if (res.ok) {
        setOv(data as Overview);
        setOvErr(null);
        return;
      }
      // overview 失敗時仍嘗試直接拉貨源，避免後台整頁空白
      const sRes = await fetch("/api/sources", { cache: "no-store" });
      const sData = await sRes.json();
      if (sRes.ok && Array.isArray(sData)) {
        setOv({
          stats: {
            totalUsers: 0,
            totalPartners: 0,
            oauthSupplierSources: sData.filter((s: SourceRow) => s.kind === "supplier").length,
            partnerNodes: sData.filter((s: SourceRow) => s.kind === "supplier").length,
            todayMessages: 0,
            todayFreeMessages: 0,
            weekTopupPoints: 0,
            weekSourceCostPoints: 0,
            enabledSources: sData.filter((s: SourceRow) => s.enabled).length,
            totalSources: sData.length,
            onlineNodes: 0,
            totalNodes: 0,
          },
          sources: sData as SourceRow[],
          nodes: [],
          earnings: [],
          jobStats: [],
          recentUsers: [],
          recentLedger: [],
        });
        setOvErr(`總覽部分失敗（${data.error || res.status}），已改顯示貨源列表`);
        return;
      }
      setOvErr(data.error || "載入總覽失敗");
    } catch {
      try {
        const sRes = await fetch("/api/sources", { cache: "no-store", signal: AbortSignal.timeout(15_000) });
        const sData = await sRes.json();
        if (sRes.ok && Array.isArray(sData)) {
          setOv({
            stats: {
              totalUsers: 0,
              totalPartners: 0,
              oauthSupplierSources: sData.filter((s: SourceRow) => s.kind === "supplier").length,
              partnerNodes: sData.filter((s: SourceRow) => s.kind === "supplier").length,
              todayMessages: 0,
              todayFreeMessages: 0,
              weekTopupPoints: 0,
              weekSourceCostPoints: 0,
              enabledSources: sData.filter((s: SourceRow) => s.enabled).length,
              totalSources: sData.length,
              onlineNodes: 0,
              totalNodes: 0,
            },
            sources: sData as SourceRow[],
            nodes: [],
            earnings: [],
            jobStats: [],
            recentUsers: [],
            recentLedger: [],
          });
          setOvErr("總覽逾時，已改顯示貨源列表");
          return;
        }
      } catch {
        /* ignore */
      }
      setOvErr("網路錯誤，無法載入總覽");
    } finally {
      overviewInFlight.current = false;
      setLoadingOv(false);
    }
  }, []);

  useEffect(() => {
    void refreshOverview();
    void refreshCodes();
    fetch("/api/auth/me")
      .then((r) => r.json())
      .then((d) => {
        const u = d.user as { email?: string; isAdmin?: boolean } | null;
        setIsAdminSession(Boolean(u?.isAdmin));
        setEmail(
          u?.email
            ? `${u.email}${u.isAdmin ? "（管理員）" : "（非 ADMIN_EMAILS；同步僅限自己的貨源）"}`
            : "免驗證模式（開放預覽）",
        );
      })
      .catch(() => {
        setIsAdminSession(false);
        setEmail("免驗證模式（開放預覽）");
      });
  }, [refreshOverview, refreshCodes]);

  useEffect(() => {
    const t = setInterval(() => void refreshOverview(), 30_000);
    return () => clearInterval(t);
  }, [refreshOverview]);

  /* 水庫分組 */
  const reservoirGroups = useMemo(() => {
    const map: Record<string, { source: SourceRow; windows: QuotaWindow[] }[]> = {};
    for (const g of PROVIDER_GROUPS) map[g.key] = [];
    for (const s of ov?.sources ?? []) {
      const wins = s.quota?.windows ?? [];
      if (s.provider === "gemini") {
        const third = wins.filter((w) => w.modelKey === "third_party");
        const rest = wins.filter((w) => w.modelKey !== "third_party");
        map.gemini.push({ source: s, windows: rest });
        if (third.length) map.claude_gpt.push({ source: s, windows: third });
      } else if (s.provider === "anthropic") {
        map.claude_gpt.push({ source: s, windows: wins });
      } else if (s.provider === "openai") {
        map.chatgpt.push({ source: s, windows: wins });
      } else if (s.provider === "xai") {
        map.grok.push({ source: s, windows: wins });
      } else {
        map.openrouter.push({ source: s, windows: wins });
      }
    }
    return map;
  }, [ov]);

  async function syncQuotas() {
    setSyncing(true);
    setMsg(null);
    try {
      const res = await fetch("/api/oauth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "sync_quota" }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMsg(
          data.error ||
            (res.status === 401
              ? "請先登入後再同步"
              : "同步失敗"),
        );
      } else if (typeof data.failed === "number" && data.failed > 0) {
        const reasons = Array.isArray(data.results)
          ? data.results
              .filter((r: { ok?: boolean }) => !r.ok)
              .map((r: { reason?: string }) => r.reason)
              .filter(Boolean)
              .slice(0, 3)
              .join("；")
          : "";
        setMsg(
          `同步完成：成功 ${data.synced ?? 0}、失敗 ${data.failed}${reasons ? `（${reasons}）` : ""}。失敗者保留舊容量，請確認已登入且 OAuth 未過期。`,
        );
      } else {
        setMsg("已同步各水庫剩餘容量");
      }
      await refreshOverview();
    } catch {
      setMsg("同步失敗：網路錯誤");
    } finally {
      setSyncing(false);
    }
  }

  async function refreshModelCatalog() {
    setRefreshingModels(true);
    setMsg(null);
    try {
      const res = await fetch("/api/admin/models/refresh", { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        setMsg(data.error || "模型目錄更新失敗");
        return;
      }
      const report = data.report as NonNullable<typeof catalogReport>;
      setCatalogReport(report);
      const newN = report.summary.newUpstream;
      const scope = data.viewerIsAdmin ? "全站水庫" : "自己的水庫";
      setMsg(
        newN > 0
          ? `已探測四大訂閱池（${scope}）：發現 ${newN} 個上游新模型（尚未寫入平台 MODELS，見下方清單）`
          : `已探測四大訂閱池（${scope}）：與平台清單對齊（發現 ${report.summary.discovered}、匹配 ${report.summary.matched}）`,
      );
    } catch {
      setMsg("模型目錄更新失敗：網路錯誤");
    } finally {
      setRefreshingModels(false);
    }
  }

  async function toggleSource(s: SourceRow) {
    const nextEnabled = !s.enabled;
    setBusyId(s.id);
    setMsg(null);
    // 樂觀更新：開關立刻翻轉，避免以為沒反應
    setOv((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        sources: prev.sources.map((x) => (x.id === s.id ? { ...x, enabled: nextEnabled } : x)),
      };
    });
    try {
      const res = await fetch(`/api/sources/${encodeURIComponent(s.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err =
          data.error ||
          (res.status === 401
            ? "請先登入後再啟停貨源"
            : res.status === 403
              ? "無權啟停此貨源"
              : "更新失敗");
        setMsg(err);
        // 回滾樂觀更新
        setOv((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            sources: prev.sources.map((x) => (x.id === s.id ? { ...x, enabled: s.enabled } : x)),
          };
        });
      } else {
        setMsg(`${s.label} 已${nextEnabled ? "啟用" : "停用"}`);
      }
      await refreshOverview();
    } catch {
      setMsg("更新失敗：網路錯誤");
      setOv((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          sources: prev.sources.map((x) => (x.id === s.id ? { ...x, enabled: s.enabled } : x)),
        };
      });
    } finally {
      setBusyId(null);
    }
  }

  async function mint(points: number, planLabel: string) {
    setMsg(null);
    setMintedCode(null);
    if (!Number.isFinite(points) || points <= 0) {
      setMsg("請輸入有效的額度數字");
      return;
    }
    const res = await fetch("/api/admin/redeem-codes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        points,
        maxUses: 1,
        note: `admin mint · 雲端工作台軟體服務費序號 · ${planLabel} · ${points} 額度`,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setMsg(data.error || "產生序號失敗");
      return;
    }
    setMintedCode(data.code);
    setMsg(`已產生雲端工作台軟體服務費序號：${planLabel}（${points.toLocaleString("zh-TW")} 額度）`);
    void refreshCodes();
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMsg("已複製");
    } catch {
      setMsg("複製失敗，請手動選取");
    }
  }

  async function logout() {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    window.location.href = "/";
  }

  /* ───── SOP 範本管理 ───── */
  const [tplList, setTplList] = useState<AdminStrategyTemplate[]>([]);
  const [tplLoading, setTplLoading] = useState(false);
  const [tplErr, setTplErr] = useState<string | null>(null);
  const [tplForm, setTplForm] = useState<TplForm | null>(null);
  const [tplEditingId, setTplEditingId] = useState<string | null>(null);
  const [tplSaving, setTplSaving] = useState(false);
  const [tplFormErr, setTplFormErr] = useState<string | null>(null);
  const [tplBusyId, setTplBusyId] = useState<string | null>(null);

  const loadTemplates = useCallback(async () => {
    setTplLoading(true);
    setTplErr(null);
    try {
      const res = await fetch("/api/admin/strategy-templates", { cache: "no-store" });
      const data = (await res.json().catch(() => ({}))) as {
        templates?: AdminStrategyTemplate[];
        error?: string;
      };
      if (!res.ok) {
        setTplErr(data.error || (res.status === 401 || res.status === 403 ? "需要管理員權限" : "載入範本失敗"));
        return;
      }
      const list = Array.isArray(data.templates) ? data.templates : [];
      setTplList(
        [...list].sort(
          (a, b) => (a.sortOrder ?? 100) - (b.sortOrder ?? 100) || a.id.localeCompare(b.id),
        ),
      );
    } catch {
      setTplErr("載入範本失敗：網路錯誤");
    } finally {
      setTplLoading(false);
    }
  }, []);

  useEffect(() => {
    if (active === "strategyTemplates") void loadTemplates();
  }, [active, loadTemplates]);

  function startCreateTemplate() {
    setTplEditingId(null);
    setTplForm({ ...EMPTY_TPL_FORM });
    setTplFormErr(null);
  }

  function startEditTemplate(t: AdminStrategyTemplate) {
    setTplEditingId(t.id);
    setTplForm(tplToForm(t));
    setTplFormErr(null);
  }

  function closeTemplateForm() {
    setTplForm(null);
    setTplEditingId(null);
    setTplFormErr(null);
  }

  function patchTplForm(patch: Partial<TplForm>) {
    setTplForm((f) => (f ? { ...f, ...patch } : f));
  }

  async function saveTemplate() {
    if (!tplForm || tplSaving) return;
    const isEdit = tplEditingId !== null;
    const id = tplForm.id.trim();
    const name = tplForm.name.trim();
    if (!isEdit && !/^[A-Za-z0-9_-]+$/.test(id)) {
      setTplFormErr("id 必填，且僅限英數、底線與連字號");
      return;
    }
    if (!name) {
      setTplFormErr("名稱必填");
      return;
    }
    const sortOrder = Number(tplForm.sortOrder);
    if (!Number.isFinite(sortOrder)) {
      setTplFormErr("排序必須為數字");
      return;
    }
    let recommendedModels: { role: string; modelId: string; label: string }[] = [];
    const rmText = tplForm.recommendedModelsText.trim();
    if (rmText) {
      try {
        const parsed: unknown = JSON.parse(rmText);
        if (!Array.isArray(parsed)) throw new Error("須為陣列");
        recommendedModels = parsed.map((row, i) => {
          const r = row as { role?: unknown; modelId?: unknown; label?: unknown };
          if (!r || typeof r.role !== "string" || !r.role.trim() || typeof r.modelId !== "string" || !r.modelId.trim()) {
            throw new Error(`第 ${i + 1} 筆需有 role 與 modelId 字串`);
          }
          return {
            role: r.role.trim(),
            modelId: r.modelId.trim(),
            label: typeof r.label === "string" && r.label.trim() ? r.label.trim() : r.role.trim(),
          };
        });
      } catch (e) {
        setTplFormErr(`recommendedModels JSON 無效：${e instanceof Error ? e.message : String(e)}`);
        return;
      }
    }
    const fields = {
      name,
      description: tplForm.description,
      stages: linesToList(tplForm.stagesText),
      quickPrompts: linesToList(tplForm.quickPromptsText),
      recommendedModels,
      systemPrompt: tplForm.systemPrompt,
      streamLeadPreface: tplForm.streamLeadPreface,
      enabled: tplForm.enabled,
      sortOrder,
    };
    setTplSaving(true);
    setTplFormErr(null);
    try {
      const res = await fetch(
        isEdit
          ? `/api/admin/strategy-templates/${encodeURIComponent(tplEditingId!)}`
          : "/api/admin/strategy-templates",
        {
          method: isEdit ? "PATCH" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(isEdit ? fields : { id, ...fields }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || data.error) {
        setTplFormErr(data.error || "儲存失敗");
        return;
      }
      setMsg(isEdit ? `已更新範本 ${tplEditingId}` : `已建立範本 ${id}`);
      closeTemplateForm();
      await loadTemplates();
    } catch {
      setTplFormErr("儲存失敗：網路錯誤");
    } finally {
      setTplSaving(false);
    }
  }

  async function toggleTemplateEnabled(t: AdminStrategyTemplate) {
    setTplBusyId(t.id);
    setMsg(null);
    try {
      const res = await fetch(`/api/admin/strategy-templates/${encodeURIComponent(t.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: t.enabled === false }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok || data.error) setMsg(data.error || "更新失敗");
      else setMsg(`${t.name} 已${t.enabled === false ? "啟用" : "停用"}`);
      await loadTemplates();
    } catch {
      setMsg("更新失敗：網路錯誤");
    } finally {
      setTplBusyId(null);
    }
  }

  async function deleteTemplate(t: AdminStrategyTemplate) {
    if (t.isBuiltin) return;
    if (!confirm(`確定刪除範本「${t.name}」（${t.id}）？此動作無法復原。`)) return;
    setTplBusyId(t.id);
    setMsg(null);
    try {
      const res = await fetch(`/api/admin/strategy-templates/${encodeURIComponent(t.id)}`, {
        method: "DELETE",
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || data.error) setMsg(data.error || "刪除失敗");
      else {
        setMsg(`已刪除範本 ${t.id}`);
        if (tplEditingId === t.id) closeTemplateForm();
      }
      await loadTemplates();
    } catch {
      setMsg("刪除失敗：網路錯誤");
    } finally {
      setTplBusyId(null);
    }
  }

  function go(id: ViewId) {
    setActive(id);
    setNavOpen(false);
    setMsg(null);
  }

  function toggleGroup(key: string) {
    setExpanded((p) => ({ ...p, [key]: !p[key] }));
  }

  /* ───── 各視圖 ───── */

  const stats = ov?.stats;

  function renderReservoir() {
    const allSuppliers = (ov?.sources ?? []).filter((s) => s.kind === "supplier");
    return (
      <>
        <div className="adm-toolbar">
          <button
            type="button"
            className="adm-btn adm-btn-primary"
            onClick={() => void syncQuotas()}
            disabled={syncing}
            title={
              isAdminSession
                ? "已登入管理員：同步全站訂閱用量"
                : "需登入。非 ADMIN_EMAILS 時只同步自己的貨源；重置已過仍顯示 0% 請按此刷新"
            }
          >
            {syncing ? "同步中…" : "同步各水庫容量（sync_quotas）"}
          </button>
          <button
            type="button"
            className="adm-btn adm-btn-primary"
            onClick={() => void refreshModelCatalog()}
            disabled={refreshingModels}
            title={
              isAdminSession
                ? "管理員：探測全站 Gemini／ChatGPT／Grok／Claude 上游目錄並與平台 MODELS 對照"
                : "已登入即可。非管理員只探測自己綁定的訂閱水庫，並與平台 MODELS 對照"
            }
          >
            {refreshingModels ? "探測中…" : "一鍵更新模型（四大）"}
          </button>
          <button type="button" className="adm-btn" onClick={() => void refreshOverview()} disabled={loadingOv}>
            {loadingOv ? "更新中…" : "重新整理"}
          </button>
          <Link href="/sources" className="adm-btn">
            前往 /sources 綁定授權
          </Link>
          <span className="adm-pill adm-pill-ok">資料來源：雲端 Supabase（本機無 DB 時自動代理）</span>
        </div>

        {catalogReport ? (
          <section className="adm-section">
            <h3 className="adm-section-title">
              模型目錄探測結果
              <span className="adm-count">
                {new Date(catalogReport.fetchedAt).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" })}
              </span>
            </h3>
            <p className="adm-note" style={{ marginBottom: 12 }}>
              發現 {catalogReport.summary.discovered}｜匹配 {catalogReport.summary.matched}｜上游新模型{" "}
              {catalogReport.summary.newUpstream}｜平台有但上游未見 {catalogReport.summary.missing}
              。已登入即可探測（非管理員僅自己的水庫）；管理員才會寫入站級快照。要把新 id
              上架到買家選單仍需把 MODELS 寫進程式碼再部署。Grok 官方無公開 models
              list，該欄只能確認帳號可用並對照既有清單，無法自動發現全新 id。
            </p>
            <div className="adm-table-wrap">
              <table className="adm-table">
                <thead>
                  <tr>
                    <th>家族</th>
                    <th>狀態</th>
                    <th>匹配</th>
                    <th>上游新模型</th>
                    <th>平台缺席</th>
                    <th>備註</th>
                  </tr>
                </thead>
                <tbody>
                  {catalogReport.families.map((f) => (
                    <tr key={f.family}>
                      <td>{f.family}</td>
                      <td>{f.ok ? "OK" : "失敗"}</td>
                      <td>{f.matchedCatalogIds.length}</td>
                      <td style={{ maxWidth: 280, wordBreak: "break-all" }}>
                        {f.newUpstreamIds.length ? f.newUpstreamIds.join(", ") : "—"}
                      </td>
                      <td style={{ maxWidth: 280, wordBreak: "break-all" }}>
                        {f.missingUpstreamIds.length ? f.missingUpstreamIds.join(", ") : "—"}
                      </td>
                      <td>{f.error || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}

        <section className="adm-section">
          <h3 className="adm-section-title">
            全站供給者用量總覽
            <span className="adm-count">{allSuppliers.length}</span>
          </h3>
          <div className="adm-table-wrap">
            <table className="adm-table">
              <thead>
                <tr>
                  <th>節點</th>
                  <th>供應商</th>
                  <th>Email／識別</th>
                  <th>主池剩餘</th>
                  <th>各視窗</th>
                  <th>分配上限</th>
                  <th>本月已用點</th>
                  <th>狀態</th>
                </tr>
              </thead>
              <tbody>
                {allSuppliers.map((s) => {
                  const wins = s.quota?.windows ?? [];
                  const remain = s.quota?.primaryRemainingPercent;
                  return (
                    <tr key={s.id}>
                      <td>
                        <strong>{s.label}</strong>
                        <div className="adm-sub">{s.authType === "oauth_sub" ? "OAuth 訂閱" : "API Key"}</div>
                      </td>
                      <td>{s.provider}</td>
                      <td className="adm-sub">{s.quota?.email || s.keyHint || "—"}</td>
                      <td>
                        {typeof remain === "number" ? (
                          <span className={`adm-text-${level(remain)}`}>{Math.round(remain)}%</span>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="adm-sub">
                        {wins.length
                          ? wins
                              .map((w) => {
                                const rem = Math.round(w.uiRemainingPercent ?? w.remainingPercent);
                                const used = Math.round(w.uiUsedPercent ?? w.usedPercent);
                                return `${w.label} 剩餘${rem}%／已用${used}%`;
                              })
                              .join(" · ")
                          : "尚無視窗資料"}
                      </td>
                      <td>{s.shareLimitPct}%</td>
                      <td>{fmtNum(s.usedThisMonthPoints)}</td>
                      <td>
                        <span className={`adm-pill ${s.enabled ? "adm-pill-ok" : "adm-pill-off"}`}>
                          {s.enabled ? "啟用" : "停用"}
                        </span>
                      </td>
                    </tr>
                  );
                })}
                {allSuppliers.length === 0 && (
                  <tr>
                    <td colSpan={8} className="adm-empty-cell">
                      尚無供給節點。請確認雲端已綁定，或按重新整理。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {PROVIDER_GROUPS.map((g) => {
          const entries = reservoirGroups[g.key] ?? [];
          return (
            <section key={g.key} className="adm-section">
              <h3 className="adm-section-title">
                {g.label}
                <span className="adm-count">{entries.length}</span>
              </h3>
              {entries.length === 0 ? (
                <div className="adm-empty">尚無 {g.label} 水庫</div>
              ) : (
                <div className="adm-reservoir-grid">
                  {entries.map(({ source: s, windows }) => {
                    const remain =
                      windows.length > 0
                        ? Math.min(...windows.map((w) => w.remainingPercent))
                        : (s.quota?.primaryRemainingPercent ?? null);
                    const cooling = s.cooldownUntil && s.cooldownUntil > Date.now();
                    return (
                      <article key={`${g.key}-${s.id}`} className={`adm-res-card ${s.enabled ? "" : "is-off"}`}>
                        <div className="adm-res-head">
                          <div className="adm-res-title">
                            <strong>{s.label}</strong>
                            <span className="adm-sub">
                              {s.quota?.planType ?? (s.authType === "api_key" ? "API 直連" : "訂閱授權")}
                              {s.quota?.email ? ` · ${s.quota.email}` : ""}
                            </span>
                          </div>
                          <span className={`adm-pill ${s.enabled ? "adm-pill-ok" : "adm-pill-off"}`}>
                            {s.enabled ? "啟用" : "停用"}
                          </span>
                        </div>

                        {remain !== null ? (
                          <div className="adm-res-main">
                            <div className={`adm-res-pct adm-text-${level(remain)}`}>{Math.round(remain)}%</div>
                            <div className="adm-res-bar">
                              <div className="adm-sub">剩餘可用</div>
                              <Meter pct={remain} />
                            </div>
                          </div>
                        ) : (
                          <div className="adm-sub">尚無容量資料（可按「同步各水庫容量」）</div>
                        )}

                        {windows.length > 0 && (
                          <ul className="adm-win-list">
                            {windows.map((w, i) => {
                              const overdue = resetHint(w.resetAt);
                              const used = Math.round(w.uiUsedPercent ?? w.usedPercent);
                              const rem = Math.round(w.uiRemainingPercent ?? w.remainingPercent);
                              return (
                                <li key={`${w.label}-${i}`}>
                                  <div className="adm-win-row">
                                    <span>{w.label}</span>
                                    <span className={`adm-text-${level(w.remainingPercent)}`}>
                                      剩餘 {rem}%
                                    </span>
                                  </div>
                                  <Meter pct={w.remainingPercent} />
                                  <div className="adm-sub">
                                    已用 {used}% · 重置：{fmtIso(w.resetAt)}
                                    {overdue ? ` · ${overdue}` : ""}
                                  </div>
                                </li>
                              );
                            })}
                          </ul>
                        )}

                        <dl className="adm-kv">
                          <div>
                            <dt>分享上限</dt>
                            <dd>{s.shareLimitPct}%</dd>
                          </div>
                          <div>
                            <dt>本月已用</dt>
                            <dd>{fmtNum(s.usedThisMonthPoints)}</dd>
                          </div>
                          <div>
                            <dt>容量更新</dt>
                            <dd>{fmtTime(s.quotaUpdatedAt)}</dd>
                          </div>
                        </dl>

                        {(() => {
                          const overdueStuck = windows.some((w) => {
                            if (!w.resetAt) return false;
                            const t = Date.parse(w.resetAt);
                            return Number.isFinite(t) && t <= Date.now() && w.usedPercent >= s.shareLimitPct;
                          });
                          if (!cooling && !s.lastError && !overdueStuck && s.enabled) return null;
                          return (
                            <div className="adm-alert">
                              {cooling && <div>冷卻中，至 {fmtTime(s.cooldownUntil)}</div>}
                              {s.lastError && <div>最近錯誤：{s.lastError}</div>}
                              {overdueStuck && (
                                <div>
                                  重置時間已過仍達分享上限（快取可能卡住）。請按上方「同步各水庫容量」；
                                  {!s.enabled ? "此水庫目前停用，同步後請一併啟用。" : "若仍異常可先停用再啟用觸發刷新。"}
                                </div>
                              )}
                              {!s.enabled && (
                                <div style={{ marginTop: 8 }}>
                                  <button
                                    type="button"
                                    className="adm-btn adm-btn-primary"
                                    disabled={busyId === s.id}
                                    onClick={() => void toggleSource(s)}
                                  >
                                    {busyId === s.id ? "處理中…" : "啟用此水庫"}
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
      </>
    );
  }

  function renderSources() {
    const list = ov?.sources ?? [];
    return (
      <>
        <div className="adm-toolbar">
          <Link href="/sources" className="adm-btn adm-btn-primary">
            前往 /sources 進行 OAuth 綁定
          </Link>
          <button type="button" className="adm-btn" onClick={() => void refreshOverview()} disabled={loadingOv}>
            重新整理
          </button>
        </div>
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>名稱</th>
                <th>類型</th>
                <th>剩餘</th>
                <th>分享上限</th>
                <th>本月已用</th>
                <th>狀態</th>
                <th>啟用</th>
              </tr>
            </thead>
            <tbody>
              {list.map((s) => {
                const remain = s.quota?.primaryRemainingPercent;
                const cooling = s.cooldownUntil && s.cooldownUntil > Date.now();
                return (
                  <tr key={s.id}>
                    <td>
                      <strong>{s.label}</strong>
                      <div className="adm-sub">
                        {s.provider} · {s.keyHint || "—"}
                      </div>
                    </td>
                    <td>
                      <span className="adm-pill">{s.kind === "platform" ? "平台直連" : "節點託管"}</span>
                    </td>
                    <td>{typeof remain === "number" ? `${Math.round(remain)}%` : "—"}</td>
                    <td>{s.shareLimitPct}%</td>
                    <td>{fmtNum(s.usedThisMonthPoints)}</td>
                    <td>
                      {cooling ? (
                        <span className="adm-pill adm-pill-warn">冷卻中</span>
                      ) : s.lastError ? (
                        <span className="adm-pill adm-pill-err" title={s.lastError}>
                          異常
                        </span>
                      ) : (
                        <span className="adm-pill adm-pill-ok">正常</span>
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        className={`adm-switch ${s.enabled ? "is-on" : ""}`}
                        onClick={() => void toggleSource(s)}
                        disabled={busyId === s.id}
                        aria-pressed={s.enabled}
                        aria-label={`${s.enabled ? "停用" : "啟用"} ${s.label}`}
                      >
                        <span />
                      </button>
                    </td>
                  </tr>
                );
              })}
              {list.length === 0 && (
                <tr>
                  <td colSpan={7} className="adm-empty-cell">
                    尚無貨源
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </>
    );
  }

  function renderNodes() {
    const list = ov?.nodes ?? [];
    return (
      <>
        <div className="adm-stat-grid">
          <Stat label="線上節點" value={`${stats?.onlineNodes ?? 0} / ${stats?.totalNodes ?? 0}`} />
          <Stat label="今日完成任務" value={list.reduce((a, n) => a + (n.jobsToday ?? 0), 0)} />
        </div>
        <div className="adm-toolbar">
          <Link href="/nodes" className="adm-btn adm-btn-primary">
            前往 /nodes 查看詳細連線
          </Link>
        </div>
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>節點</th>
                <th>夥伴</th>
                <th>連線</th>
                <th>派送</th>
                <th>同時處理上限</th>
                <th>今日任務 / 上限</th>
                <th>最後心跳</th>
              </tr>
            </thead>
            <tbody>
              {list.map((n) => (
                <tr key={n.id}>
                  <td>
                    <strong>{n.label}</strong>
                    <div className="adm-sub">{n.capabilities?.length ?? 0} 項能力</div>
                  </td>
                  <td>{n.accountName}</td>
                  <td>
                    <span className={`adm-pill ${n.online ? "adm-pill-ok" : "adm-pill-off"}`}>
                      {n.status === "revoked" ? "已撤銷" : n.online ? "線上" : "離線"}
                    </span>
                  </td>
                  <td>
                    <span className="adm-pill">
                      {n.status === "paused" ? "已暫停" : n.acceptingJobs ? "接收中" : "不接收"}
                    </span>
                  </td>
                  <td>{n.maxConcurrency}</td>
                  <td>
                    {n.jobsToday} / {n.dailyJobLimit}
                  </td>
                  <td className="adm-sub">{fmtTime(n.lastSeenAt)}</td>
                </tr>
              ))}
              {list.length === 0 && (
                <tr>
                  <td colSpan={7} className="adm-empty-cell">
                    尚無 Node Agent 節點
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </>
    );
  }

  function renderTraffic() {
    const total = stats?.todayMessages ?? 0;
    const free = stats?.todayFreeMessages ?? 0;
    const freePct = total > 0 ? Math.round((free / total) * 100) : 0;
    const jobs = ov?.jobStats ?? [];
    const jobTotal = jobs.reduce((a, j) => a + j.count, 0);
    return (
      <>
        <div className="adm-stat-grid">
          <Stat label="今日訊息總數" value={total.toLocaleString("zh-TW")} />
          <Stat label="免費層訊息" value={free.toLocaleString("zh-TW")} sub={`佔 ${freePct}%`} />
          <Stat label="付費工作台訊息" value={Math.max(0, total - free).toLocaleString("zh-TW")} />
          <Stat label="今日路由任務" value={jobTotal.toLocaleString("zh-TW")} />
        </div>
        <section className="adm-section">
          <h3 className="adm-section-title">多節點智慧路由託管與負載平衡測試 · 今日任務狀態</h3>
          {jobs.length === 0 ? (
            <div className="adm-empty">今日尚無路由任務</div>
          ) : (
            <div className="adm-table-wrap">
              <table className="adm-table">
                <thead>
                  <tr>
                    <th>狀態</th>
                    <th>任務數</th>
                    <th>占比</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((j) => (
                    <tr key={j.status}>
                      <td>{jobStatusLabel(j.status)}</td>
                      <td>{j.count}</td>
                      <td>
                        <div className="adm-inline-meter">
                          <Meter pct={jobTotal ? (j.count / jobTotal) * 100 : 0} />
                          <span className="adm-sub">{jobTotal ? Math.round((j.count / jobTotal) * 100) : 0}%</span>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </>
    );
  }

  function renderMembers() {
    const list = ov?.recentUsers ?? [];
    return (
      <>
        <div className="adm-stat-grid">
          <Stat label="會員總數" value={(stats?.totalUsers ?? 0).toLocaleString("zh-TW")} />
          <Stat
            label="OAuth 供給節點"
            value={(stats?.oauthSupplierSources ?? stats?.partnerNodes ?? 0).toLocaleString("zh-TW")}
            sub={`role=supplier ${stats?.totalPartners ?? 0}`}
          />
        </div>
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>Email</th>
                <th>名稱</th>
                <th>身分</th>
                <th>工作台額度餘額</th>
                <th>建立時間</th>
              </tr>
            </thead>
            <tbody>
              {list.map((u) => (
                <tr key={u.id}>
                  <td>{u.email}</td>
                  <td>{u.name}</td>
                  <td>
                    <span className={`adm-pill ${u.role === "supplier" ? "adm-pill-ok" : ""}`}>
                      {u.role === "supplier" ? "節點夥伴" : "會員"}
                    </span>
                  </td>
                  <td>{fmtNum(u.balance)}</td>
                  <td className="adm-sub">{fmtTime(u.createdAt)}</td>
                </tr>
              ))}
              {list.length === 0 && (
                <tr>
                  <td colSpan={5} className="adm-empty-cell">
                    尚無會員
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </>
    );
  }

  function renderPartners() {
    // 模組 OAuth（/vendor、/sources）寫入 sources，不會建立 users.role=supplier
    const oauthNodes = (ov?.sources ?? []).filter((s) => s.kind === "supplier");
    const rolePartners = (ov?.recentUsers ?? []).filter((u) => u.role === "supplier");
    return (
      <>
        <div className="adm-stat-grid">
          <Stat
            label="OAuth 模組節點"
            value={(stats?.oauthSupplierSources ?? stats?.partnerNodes ?? oauthNodes.length).toLocaleString("zh-TW")}
          />
          <Stat label="網站帳號夥伴（role=supplier）" value={(stats?.totalPartners ?? 0).toLocaleString("zh-TW")} />
          <Stat label="線上 Node Agent" value={`${stats?.onlineNodes ?? 0} / ${stats?.totalNodes ?? 0}`} />
        </div>

        <h3 className="adm-section-title" style={{ marginTop: 8 }}>
          已授權模組節點（來自 /vendor・/sources）
          <span className="adm-count">{oauthNodes.length}</span>
        </h3>
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>節點名稱</th>
                <th>供應商</th>
                <th>識別／Email</th>
                <th>剩餘</th>
                <th>分配上限</th>
                <th>狀態</th>
              </tr>
            </thead>
            <tbody>
              {oauthNodes.map((s) => {
                const remain = s.quota?.primaryRemainingPercent;
                return (
                  <tr key={s.id}>
                    <td>
                      <strong>{s.label}</strong>
                      <div className="adm-sub">{s.authType === "oauth_sub" ? "OAuth 訂閱" : "API Key"}</div>
                    </td>
                    <td>{s.provider}</td>
                    <td className="adm-sub">{s.quota?.email || s.keyHint || "—"}</td>
                    <td>{typeof remain === "number" ? `${Math.round(remain)}%` : "—"}</td>
                    <td>{s.shareLimitPct}%</td>
                    <td>
                      <span className={`adm-pill ${s.enabled ? "adm-pill-ok" : "adm-pill-off"}`}>
                        {s.enabled ? "啟用" : "停用"}
                      </span>
                    </td>
                  </tr>
                );
              })}
              {oauthNodes.length === 0 && (
                <tr>
                  <td colSpan={6} className="adm-empty-cell">
                    尚無 OAuth／API 供給節點。請至 /vendor 或 /sources 完成模組授權。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <h3 className="adm-section-title" style={{ marginTop: 20 }}>
          網站帳號標記為節點夥伴
          <span className="adm-count">{rolePartners.length}</span>
        </h3>
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>Email</th>
                <th>名稱</th>
                <th>名下 Node Agent</th>
                <th>建立時間</th>
              </tr>
            </thead>
            <tbody>
              {rolePartners.map((u) => {
                const own = (ov?.nodes ?? []).filter((n) => n.accountName === u.name || n.accountName === u.email);
                return (
                  <tr key={u.id}>
                    <td>{u.email}</td>
                    <td>{u.name}</td>
                    <td>{own.length ? `${own.length}（線上 ${own.filter((n) => n.online).length}）` : "—"}</td>
                    <td className="adm-sub">{fmtTime(u.createdAt)}</td>
                  </tr>
                );
              })}
              {rolePartners.length === 0 && (
                <tr>
                  <td colSpan={4} className="adm-empty-cell">
                    尚無 users.role=supplier 帳號（模組 OAuth 不會自動建立此角色）
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="adm-sub adm-note">
          ChatGPT／Gemini／Grok 模組授權會出現在上方「已授權模組節點」與「節點託管貨源／各水庫可用餘額」，不會出現在網站帳號夥伴列表。
        </p>
      </>
    );
  }

  function renderMint() {
    return (
      <>
        <section className="adm-section">
          <p className="adm-sub">
            雲端工作台軟體服務費序號（單次使用）。對應 SaaS 平台技術服務費 NT$ 199／299／399 之工作台額度階梯。
          </p>
          <div className="adm-toolbar">
            <button type="button" className="adm-btn adm-btn-primary" onClick={() => void mint(1000, "NT$ 199 輕量")}>
              1,000 額度（199）
            </button>
            <button type="button" className="adm-btn" onClick={() => void mint(1800, "NT$ 299 進階")}>
              1,800 額度（299）
            </button>
            <button type="button" className="adm-btn" onClick={() => void mint(2800, "NT$ 399 旗艦")}>
              2,800 額度（399）
            </button>
          </div>
          <div className="adm-toolbar">
            <input
              className="adm-input"
              type="number"
              min={1}
              placeholder="自訂工作台額度"
              value={customPoints}
              onChange={(e) => setCustomPoints(e.target.value)}
            />
            <button
              type="button"
              className="adm-btn"
              onClick={() => void mint(Number(customPoints), "自訂")}
              disabled={!customPoints}
            >
              產生自訂序號
            </button>
          </div>
          {mintedCode && (
            <div className="adm-minted">
              <code>{mintedCode}</code>
              <button type="button" className="adm-btn" onClick={() => void copy(mintedCode)}>
                複製
              </button>
            </div>
          )}
        </section>

        <section className="adm-section">
          <h3 className="adm-section-title">最近產生的服務費序號</h3>
          <div className="adm-table-wrap">
            <table className="adm-table">
              <thead>
                <tr>
                  <th>序號</th>
                  <th>工作台額度</th>
                  <th>使用</th>
                  <th>建立</th>
                </tr>
              </thead>
              <tbody>
                {codes.map((c) => (
                  <tr key={c.code}>
                    <td>
                      <code>{c.code}</code>
                    </td>
                    <td>{c.points.toLocaleString("zh-TW")}</td>
                    <td>
                      {c.usedCount}/{c.maxUses}
                    </td>
                    <td className="adm-sub">{fmtTime(c.createdAt)}</td>
                  </tr>
                ))}
                {codes.length === 0 && (
                  <tr>
                    <td colSpan={4} className="adm-empty-cell">
                      尚無服務費序號
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </>
    );
  }

  function renderLedger() {
    const earnings = ov?.earnings ?? [];
    const rewardOf = (e: Record<string, unknown>) => Number(pick<number>(e, "reward_points", "rewardPoints") ?? 0);
    const statusOf = (e: Record<string, unknown>) => String(pick<string>(e, "status") ?? "pending");
    const totalReward = earnings.reduce((a, e) => a + rewardOf(e), 0);
    const pendingReward = earnings.filter((e) => statusOf(e) !== "paid").reduce((a, e) => a + rewardOf(e), 0);
    const paidReward = totalReward - pendingReward;
    const ledger = ov?.recentLedger ?? [];
    return (
      <>
        <div className="adm-stat-grid">
          <Stat label="近 7 日服務費序號入帳" value={fmtNum(stats?.weekTopupPoints ?? 0)} sub="工作台額度" />
          <Stat label="近 7 日節點貨源消耗" value={fmtNum(Math.abs(stats?.weekSourceCostPoints ?? 0))} sub="工作台額度" />
          <Stat label="創作者分潤（待結算）" value={fmtNum(pendingReward)} sub={`共 ${earnings.length} 筆紀錄`} />
          <Stat label="創作者分潤（已結算）" value={fmtNum(paidReward)} />
        </div>

        <section className="adm-section">
          <h3 className="adm-section-title">AI 工作流／Agent 創作者上架分潤（近 {Math.min(earnings.length, 20)} 筆）</h3>
          <div className="adm-table-wrap">
            <table className="adm-table">
              <thead>
                <tr>
                  <th>時間</th>
                  <th>夥伴帳號</th>
                  <th>節點</th>
                  <th>分潤</th>
                  <th>狀態</th>
                </tr>
              </thead>
              <tbody>
                {earnings.slice(0, 20).map((e, i) => (
                  <tr key={String(pick(e, "id") ?? i)}>
                    <td className="adm-sub">{fmtTime(Number(pick<number>(e, "created_at", "createdAt") ?? 0))}</td>
                    <td className="adm-mono">{String(pick(e, "account_id", "accountId") ?? "—").slice(0, 10)}</td>
                    <td className="adm-mono">{String(pick(e, "node_id", "nodeId") ?? "—").slice(0, 10)}</td>
                    <td>{fmtNum(rewardOf(e))}</td>
                    <td>
                      <span className={`adm-pill ${statusOf(e) === "paid" ? "adm-pill-ok" : "adm-pill-warn"}`}>
                        {statusOf(e) === "paid" ? "已結算" : "待結算"}
                      </span>
                    </td>
                  </tr>
                ))}
                {earnings.length === 0 && (
                  <tr>
                    <td colSpan={5} className="adm-empty-cell">
                      尚無分潤紀錄
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="adm-section">
          <h3 className="adm-section-title">全站最近帳本</h3>
          <div className="adm-table-wrap">
            <table className="adm-table">
              <thead>
                <tr>
                  <th>時間</th>
                  <th>類型</th>
                  <th>用戶</th>
                  <th>額度變動</th>
                  <th>備註</th>
                </tr>
              </thead>
              <tbody>
                {ledger.map((l) => (
                  <tr key={l.id}>
                    <td className="adm-sub">{fmtTime(l.createdAt)}</td>
                    <td>
                      <span className="adm-pill">{ledgerTypeLabel(l.type)}</span>
                    </td>
                    <td className="adm-mono">{l.userId.slice(0, 10)}</td>
                    <td className={l.amountPoints >= 0 ? "adm-text-high" : "adm-text-low"}>
                      {l.amountPoints >= 0 ? "+" : ""}
                      {fmtNum(l.amountPoints)}
                    </td>
                    <td className="adm-sub">{l.note ?? "—"}</td>
                  </tr>
                ))}
                {ledger.length === 0 && (
                  <tr>
                    <td colSpan={5} className="adm-empty-cell">
                      尚無帳本紀錄
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </>
    );
  }

  function renderCompliance() {
    return (
      <>
        <p className="adm-sub">
          營運、客服與公告一律使用下列官方名詞。右欄為內部提醒，僅供管理後台參考，請勿對外公開或用於行銷文案。
        </p>
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>項目</th>
                <th>官方合規名詞</th>
                <th>內部：避免使用</th>
              </tr>
            </thead>
            <tbody>
              {COMPLIANCE_ROWS.map((r) => (
                <tr key={r.item}>
                  <td>
                    <span className="adm-pill adm-pill-ok">{r.item}</span>
                  </td>
                  <td>
                    <strong>{r.term}</strong>
                  </td>
                  <td className="adm-sub">{r.avoid}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </>
    );
  }

  function renderDashboard() {
    return (
      <>
        <div className="adm-stat-grid">
          <Stat label="會員總數" value={(stats?.totalUsers ?? 0).toLocaleString("zh-TW")} />
          <Stat
            label="OAuth 供給節點"
            value={(stats?.oauthSupplierSources ?? stats?.partnerNodes ?? stats?.totalSources ?? 0).toLocaleString("zh-TW")}
            sub={`網站帳號夥伴 ${stats?.totalPartners ?? 0}`}
          />
          <Stat label="今日訊息" value={(stats?.todayMessages ?? 0).toLocaleString("zh-TW")} sub={`免費層 ${stats?.todayFreeMessages ?? 0}`} />
          <Stat label="啟用貨源" value={`${stats?.enabledSources ?? 0} / ${stats?.totalSources ?? 0}`} />
          <Stat label="線上節點" value={`${stats?.onlineNodes ?? 0} / ${stats?.totalNodes ?? 0}`} />
          <Stat label="近 7 日序號入帳" value={fmtNum(stats?.weekTopupPoints ?? 0)} sub={`貨源消耗 ${fmtNum(Math.abs(stats?.weekSourceCostPoints ?? 0))}`} />
        </div>
        <section className="adm-section">
          <h3 className="adm-section-title">快速前往</h3>
          <div className="adm-toolbar">
            <button type="button" className="adm-btn" onClick={() => go("reservoir")}>
              各水庫可用餘額
            </button>
            <button type="button" className="adm-btn" onClick={() => go("mint")}>
              產生服務費序號
            </button>
            <button type="button" className="adm-btn" onClick={() => go("ledger")}>
              全站帳本與分潤對帳
            </button>
            <Link href="/sources" className="adm-btn">
              /sources
            </Link>
            <Link href="/nodes" className="adm-btn">
              /nodes
            </Link>
          </div>
        </section>
      </>
    );
  }

  function renderStrategyTemplates() {
    const isEdit = tplEditingId !== null;
    const editingBuiltin = isEdit && tplList.find((t) => t.id === tplEditingId)?.isBuiltin;
    return (
      <>
        <section className="adm-section">
          <p className="adm-sub">
            管理策略會議室的 SOP 範本（階段、快捷引導、推薦成員、system prompt）。內建範本可編輯但不可刪除。
          </p>
          <div className="adm-toolbar">
            <button type="button" className="adm-btn adm-btn-primary" onClick={startCreateTemplate} disabled={tplSaving}>
              新增範本
            </button>
            <button type="button" className="adm-btn" onClick={() => void loadTemplates()} disabled={tplLoading}>
              {tplLoading ? "載入中…" : "重新整理"}
            </button>
          </div>
          {tplErr && <div className="adm-alert">{tplErr}</div>}
        </section>

        {tplForm && (
          <section className="adm-section">
            <h3 className="adm-section-title">
              {isEdit ? `編輯範本：${tplEditingId}` : "新增範本"}
              {editingBuiltin && <span className="adm-pill" style={{ marginLeft: 8 }}>內建</span>}
            </h3>
            <div className="adm-form">
              <label className="adm-field">
                id{isEdit ? "（不可修改）" : "（必填，英數／_／-）"}
                <input
                  className="adm-input"
                  value={tplForm.id}
                  readOnly={isEdit}
                  disabled={isEdit}
                  placeholder="例如 my-sop"
                  onChange={(e) => patchTplForm({ id: e.target.value })}
                />
              </label>
              <label className="adm-field">
                名稱（必填）
                <input
                  className="adm-input"
                  value={tplForm.name}
                  onChange={(e) => patchTplForm({ name: e.target.value })}
                />
              </label>
              <label className="adm-field is-wide">
                描述
                <input
                  className="adm-input"
                  value={tplForm.description}
                  onChange={(e) => patchTplForm({ description: e.target.value })}
                />
              </label>
              <label className="adm-field">
                排序（小的在前）
                <input
                  className="adm-input"
                  type="number"
                  value={tplForm.sortOrder}
                  onChange={(e) => patchTplForm({ sortOrder: e.target.value })}
                />
              </label>
              <label className="adm-field">
                啟用
                <span>
                  <button
                    type="button"
                    className={`adm-switch ${tplForm.enabled ? "is-on" : ""}`}
                    aria-pressed={tplForm.enabled}
                    aria-label={tplForm.enabled ? "停用" : "啟用"}
                    onClick={() => patchTplForm({ enabled: !tplForm.enabled })}
                  >
                    <span />
                  </button>
                </span>
              </label>
              <label className="adm-field">
                階段 stages（一行一個）
                <textarea
                  className="adm-textarea"
                  rows={5}
                  value={tplForm.stagesText}
                  onChange={(e) => patchTplForm({ stagesText: e.target.value })}
                />
              </label>
              <label className="adm-field">
                快捷引導 quickPrompts（一行一個）
                <textarea
                  className="adm-textarea"
                  rows={5}
                  value={tplForm.quickPromptsText}
                  onChange={(e) => patchTplForm({ quickPromptsText: e.target.value })}
                />
              </label>
              <label className="adm-field is-wide">
                systemPrompt
                <textarea
                  className="adm-textarea"
                  rows={6}
                  value={tplForm.systemPrompt}
                  onChange={(e) => patchTplForm({ systemPrompt: e.target.value })}
                />
              </label>
              <label className="adm-field is-wide">
                streamLeadPreface
                <textarea
                  className="adm-textarea"
                  rows={3}
                  value={tplForm.streamLeadPreface}
                  onChange={(e) => patchTplForm({ streamLeadPreface: e.target.value })}
                />
              </label>
              <label className="adm-field is-wide">
                recommendedModels（JSON 陣列：{`[{ "role": "lead", "modelId": "...", "label": "..." }]`}）
                <textarea
                  className="adm-textarea is-mono"
                  rows={6}
                  value={tplForm.recommendedModelsText}
                  onChange={(e) => patchTplForm({ recommendedModelsText: e.target.value })}
                />
              </label>
            </div>
            {tplFormErr && <div className="adm-alert">{tplFormErr}</div>}
            <div className="adm-toolbar">
              <button
                type="button"
                className="adm-btn adm-btn-primary"
                onClick={() => void saveTemplate()}
                disabled={tplSaving}
              >
                {tplSaving ? "儲存中…" : isEdit ? "儲存變更" : "建立範本"}
              </button>
              <button type="button" className="adm-btn" onClick={closeTemplateForm} disabled={tplSaving}>
                取消
              </button>
            </div>
          </section>
        )}

        <section className="adm-section">
          <h3 className="adm-section-title">
            範本列表 <span className="adm-count">{tplList.length}</span>
          </h3>
          <div className="adm-table-wrap">
            <table className="adm-table">
              <thead>
                <tr>
                  <th>排序</th>
                  <th>範本</th>
                  <th>階段／引導／成員</th>
                  <th>啟用</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {tplList.map((t) => {
                  const on = t.enabled !== false;
                  return (
                    <tr key={t.id}>
                      <td>{t.sortOrder ?? "—"}</td>
                      <td>
                        <strong>{t.name}</strong>{" "}
                        {t.isBuiltin && <span className="adm-pill">內建</span>}
                        <div className="adm-sub">
                          <code>{t.id}</code>
                          {t.description ? ` · ${t.description}` : ""}
                        </div>
                      </td>
                      <td className="adm-sub">
                        {t.stages?.length ?? 0} 階段 · {t.quickPrompts?.length ?? 0} 引導 ·{" "}
                        {t.recommendedModels?.length ?? 0} 成員
                      </td>
                      <td>
                        <button
                          type="button"
                          className={`adm-switch ${on ? "is-on" : ""}`}
                          onClick={() => void toggleTemplateEnabled(t)}
                          disabled={tplBusyId === t.id}
                          aria-pressed={on}
                          aria-label={`${on ? "停用" : "啟用"} ${t.name}`}
                        >
                          <span />
                        </button>
                      </td>
                      <td>
                        <div className="adm-toolbar" style={{ marginBottom: 0 }}>
                          <button
                            type="button"
                            className="adm-btn"
                            onClick={() => startEditTemplate(t)}
                            disabled={tplBusyId === t.id}
                          >
                            編輯
                          </button>
                          {t.isBuiltin ? (
                            <button type="button" className="adm-btn" disabled title="內建範本不可刪除">
                              刪除
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="adm-btn"
                              onClick={() => void deleteTemplate(t)}
                              disabled={tplBusyId === t.id}
                            >
                              刪除
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {tplList.length === 0 && (
                  <tr>
                    <td colSpan={5} className="adm-empty-cell">
                      {tplLoading ? "載入中…" : "尚無範本"}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </>
    );
  }

  const views: Record<ViewId, () => ReactNode> = {
    dashboard: renderDashboard,
    reservoir: renderReservoir,
    sources: renderSources,
    nodes: renderNodes,
    traffic: renderTraffic,
    members: renderMembers,
    partners: renderPartners,
    mint: renderMint,
    ledger: renderLedger,
    strategyTemplates: renderStrategyTemplates,
    compliance: renderCompliance,
  };

  const activeGroupKey = NAV.find((g) => g.view === active || g.children?.some((c) => c.id === active))?.key;

  return (
    <div className={`adm-shell ${navOpen ? "is-nav-open" : ""}`}>
      <aside className="adm-side">
        <div className="adm-side-head">
          <div className="adm-side-title">總站管理後台</div>
          <div className="adm-side-sub" title={email}>
            {email}
          </div>
        </div>

        <nav className="adm-nav">
          {NAV.map((g) => {
            const hasSub = Boolean(g.children || g.links);
            const isOpen = Boolean(expanded[g.key]);
            const isActiveTop = g.view === active;
            return (
              <div key={g.key} className="adm-nav-group">
                <button
                  type="button"
                  className={`adm-nav-item ${isActiveTop ? "active" : ""} ${
                    !isOpen && activeGroupKey === g.key && hasSub ? "has-active" : ""
                  }`}
                  onClick={() => (hasSub ? toggleGroup(g.key) : go(g.view!))}
                  aria-expanded={hasSub ? isOpen : undefined}
                >
                  <Icon name={g.icon} />
                  <span className="adm-nav-label">{g.label}</span>
                  {hasSub && <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={14} />}
                </button>
                {hasSub && isOpen && (
                  <div className="adm-nav-sub">
                    {g.children?.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className={`adm-nav-subitem ${active === c.id ? "active" : ""}`}
                        onClick={() => go(c.id)}
                      >
                        {c.label}
                      </button>
                    ))}
                    {g.links?.map((l) => (
                      <Link key={l.href} href={l.href} className="adm-nav-subitem">
                        {l.label}
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        <div className="adm-side-foot">
          <button type="button" className="adm-nav-item" onClick={() => void logout()}>
            <span className="adm-nav-label">登出</span>
          </button>
        </div>
      </aside>

      {navOpen && <button type="button" className="adm-backdrop" aria-label="關閉選單" onClick={() => setNavOpen(false)} />}

      <section className="adm-content">
        <header className="adm-topbar">
          <button type="button" className="adm-menu-btn" onClick={() => setNavOpen(true)} aria-label="開啟選單">
            <Icon name="menu" />
          </button>
          <h1>{VIEW_TITLES[active]}</h1>
          <span className="adm-topbar-spacer" />
          {loadingOv && <span className="adm-sub">更新中…</span>}
        </header>
        <div className="adm-body">
          {ovErr && <div className="adm-alert">{ovErr}</div>}
          {msg && <div className="adm-toast">{msg}</div>}
          {!ov && !ovErr && active !== "mint" && active !== "compliance" && active !== "strategyTemplates" ? (
            <div className="adm-empty">載入中…</div>
          ) : (
            views[active]()
          )}
        </div>
      </section>
    </div>
  );
}
