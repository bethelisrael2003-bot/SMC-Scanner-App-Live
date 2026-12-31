import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  Activity,
  TrendingUp,
  TrendingDown,
  Shield,
  ShieldCheck,
  AlertTriangle,
  Radio,
  Calculator,
  Settings,
  Clock,
  Copy,
  Check,
  RefreshCw,
  ExternalLink,
  ChevronRight,
  ChevronLeft,
  Calendar,
  DollarSign,
  Layers,
  Lock,
  Unlock,
  Volume2,
  VolumeX,
} from "lucide-react";
import { PushNotifications } from "@capacitor/push-notifications";
import { LocalNotifications } from "@capacitor/local-notifications";
import { App } from "@capacitor/app";
import { LiveCandleChart } from "./LiveCandleChart";
import { ActivePositionsHud } from "./ActivePositionsHud";
import { MarketWatchlist } from "./MarketWatchlist";
import { ConfluenceDashboard } from "./ConfluenceDashboard";
import { AnalyticsDashboard } from "./AnalyticsDashboard";
import { TradeHistory } from "./TradeHistory";
import { EconomicRadar, getEventId } from "./EconomicRadar";
import { PositionSizer } from "./PositionSizer";
import { SettingsDashboard } from "./SettingsDashboard";
import { backCoordinator } from "./navigation/BackCoordinator";
import { InstrumentWorkstationView } from "./views/InstrumentWorkstationView";
import { AssetAnalyticsView } from "./views/AssetAnalyticsView";
import { ForensicTradeDetailView } from "./views/ForensicTradeDetailView";
import { MacroEventIntelligenceView } from "./views/MacroEventIntelligenceView";
import { SignalIntelligenceView } from "./views/SignalIntelligenceView";
import { LivePositionWorkstationView } from "./views/LivePositionWorkstationView";
import { AdvancedChartRoomView } from "./views/AdvancedChartRoomView";
import { Card, Badge, Button, formatUSD, formatPairPrice } from "./ui";
import { adminFetch, ensureAdminSecret } from "../../adminAuth";
import { isBalanceHidden, BALANCE_HIDDEN_SHORT, BALANCE_HIDDEN_LABEL } from "./balanceVisibility";

const API_BASE_URL = import.meta.env.VITE_API_URL || "https://smc-scanner-backend.onrender.com";

export type BottomTabId = "terminal" | "analytics" | "radar" | "sizer" | "settings";

interface PairStrategyProfile {
  pair: string;
  name: string;
  category: string;
  epic: string;
  pipSize: number;
  defaultSl: number;
  spreadThreshold: number;
}

const DEDICATED_PROFILES: PairStrategyProfile[] = [
  {
    pair: "EUR/USD",
    name: "Euro / US Dollar",
    category: "Major FX",
    epic: "EURUSD",
    pipSize: 0.0001,
    defaultSl: 25.0,
    spreadThreshold: 1.8,
  },
  {
    pair: "GBP/JPY",
    name: "British Pound / Japanese Yen",
    category: "Cross FX",
    epic: "GBPJPY",
    pipSize: 0.01,
    defaultSl: 40.0,
    spreadThreshold: 4.5,
  },
  {
    pair: "XAU/USD",
    name: "Spot Gold",
    category: "Commodities",
    epic: "GOLD",
    pipSize: 0.1,
    defaultSl: 15.0,
    spreadThreshold: 12.0,
  },
  {
    pair: "XAG/USD",
    name: "Spot Silver",
    category: "Commodities",
    epic: "SILVER",
    pipSize: 0.01,
    defaultSl: 45.0,
    spreadThreshold: 10.0,
  },
];

export type DrillDownView =
  | { type: "instrument_workstation"; pair: string }
  | { type: "asset_analytics"; pair: string }
  | { type: "trade_detail"; tradeId: string }
  | { type: "macro_event"; eventId: string }
  | { type: "signal_intelligence"; pair: string }
  | { type: "live_position"; dealId: string }
  | { type: "advanced_chart"; pair: string; timeframe?: string };

const isNativePlatform = () => {
  return typeof window !== "undefined" &&
         (window as any).Capacitor &&
         typeof (window as any).Capacitor.isNativePlatform === "function" &&
         (window as any).Capacitor.isNativePlatform();
};

export function ApexQuantApp({ onSwitchToClassic }: { onSwitchToClassic?: () => void } = {}) {
  const [activeTab, setActiveTab] = useState<BottomTabId>("terminal");
  const [viewStack, setViewStack] = useState<DrillDownView[]>([]);
  const viewStackRef = useRef<DrillDownView[]>([]);
  viewStackRef.current = viewStack;
  const lastBackHandledAtRef = useRef<number>(0);
  const scrollPositionsRef = useRef<Record<string, number>>({});

  // Initialize root history frame
  useEffect(() => {
    window.history.replaceState({ tab: "terminal" }, "");
  }, []);

  const pushView = useCallback((view: DrillDownView) => {
    // Save current scroll position of parent screen
    if (typeof window !== "undefined") {
      scrollPositionsRef.current[activeTab] = window.scrollY;
    }
    setViewStack((prev) => {
      const next = [...prev, view];
      viewStackRef.current = next;
      window.history.pushState(
        { type: "apex_view", depth: next.length },
        ""
      );
      return next;
    });
    // Scroll new drill-down view to top
    if (typeof window !== "undefined") {
      window.scrollTo(0, 0);
    }
  }, [activeTab]);

  const popView = useCallback(() => {
    setViewStack((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.slice(0, -1);
      viewStackRef.current = next;
      // If returning to root parent tab, restore preserved scroll position
      if (next.length === 0 && typeof window !== "undefined") {
        const savedY = scrollPositionsRef.current[activeTab] || 0;
        setTimeout(() => window.scrollTo(0, savedY), 30);
      }
      return next;
    });
  }, [activeTab]);

  const switchTab = useCallback((tabId: BottomTabId) => {
    if (tabId === activeTab && viewStack.length === 0) return;
    if (viewStack.length > 0) {
      setViewStack([]);
    }
    setActiveTab(tabId);
    window.history.pushState({ tab: tabId }, "");
  }, [activeTab, viewStack.length]);

  const [selectedPairIndex, setSelectedPairIndex] = useState<number>(0);
  const [copiedTradeId, setCopiedTradeId] = useState<string | null>(null);

  // Position Action Pending States
  const [closingDealId, setClosingDealId] = useState<string | null>(null);
  const [movingBeDealId, setMovingBeDealId] = useState<string | null>(null);

  // Audio Alerts State
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    return localStorage.getItem("apex_sound") !== "false";
  });

  // Time & Status State
  const [utcTime, setUtcTime] = useState("");
  const [watTime, setWatTime] = useState("");
  const [loading, setLoading] = useState(false);

  // Live Data States
  const [capitalStatus, setCapitalStatus] = useState<any>(null);
  const [confluenceData, setConfluenceData] = useState<any>(null);
  const [briefingData, setBriefingData] = useState<any>(null);
  const [performanceStats, setPerformanceStats] = useState<any>(null);
  const [performanceAnalytics, setPerformanceAnalytics] = useState<any>(null);
  const [economicEvents, setEconomicEvents] = useState<any>(null);
  const [spreadArmorData, setSpreadArmorData] = useState<any>(null);

  // Selected trade point on equity curve
  const [selectedCurvePoint, setSelectedCurvePoint] = useState<any>(null);

  // News Radar Filter
  const [calendarFilter, setCalendarFilter] = useState<string>("ALL");

  // Sizer State (36 USC / $0.36 Flat Risk Model)
  const [targetRiskUsd, setTargetRiskUsd] = useState<number>(0.36);
  const [customSlPips, setCustomSlPips] = useState<number>(30.0);
  const [chartTimeframe, setChartTimeframe] = useState<"M15" | "H1" | "H4">("M15");

  const activeProfile = DEDICATED_PROFILES[selectedPairIndex];

  // Update default SL when switching pairs
  useEffect(() => {
    setCustomSlPips(activeProfile.defaultSl);
  }, [selectedPairIndex, activeProfile.defaultSl]);

  // Dual Clocks (UTC & WAT)
  useEffect(() => {
    const updateClocks = () => {
      const now = new Date();
      setUtcTime(now.toTimeString().substring(0, 8) + " UTC");
      const watDate = new Date(now.getTime() + 1 * 60 * 60 * 1000);
      const h = watDate.getUTCHours();
      const m = String(watDate.getUTCMinutes()).padStart(2, "0");
      const s = String(watDate.getUTCSeconds()).padStart(2, "0");
      const ampm = h >= 12 ? "PM" : "AM";
      const hFmt = h > 12 ? h - 12 : (h === 0 ? 12 : h);
      setWatTime(`${String(hFmt).padStart(2, "0")}:${m}:${s} ${ampm} WAT`);
    };
    updateClocks();
    const iv = setInterval(updateClocks, 1000);
    return () => clearInterval(iv);
  }, []);

  // Tiered API Data Fetching Architecture (Real-Time Broker Sync & Zero Rate-Limit Overhead)
  const fetchBrokerStatus = useCallback(async () => {
    try {
      const capRes = await adminFetch(`${API_BASE_URL}/api/capital/status`, {}, false);
      if (capRes.ok) {
        setCapitalStatus(await capRes.json());
      }
    } catch (err) {
      // Background poll - fail silently on transient network drops
    }
  }, []);

  const fetchMarketData = useCallback(async () => {
    try {
      const [confRes, armorRes] = await Promise.allSettled([
        fetch(`${API_BASE_URL}/api/confluence/scan`),
        fetch(`${API_BASE_URL}/api/spread-armor`),
      ]);
      if (confRes.status === "fulfilled" && confRes.value.ok) {
        setConfluenceData(await confRes.value.json());
      }
      if (armorRes.status === "fulfilled" && armorRes.value.ok) {
        setSpreadArmorData(await armorRes.value.json());
      }
    } catch (err) {
      console.error("[APEX UI] Error fetching market data:", err);
    }
  }, []);

  const fetchStaticIntel = useCallback(async () => {
    try {
      const [briefRes, perfRes, analyticsRes, calRes] = await Promise.allSettled([
        fetch(`${API_BASE_URL}/api/daily-briefing`),
        fetch(`${API_BASE_URL}/api/performance/stats`),
        fetch(`${API_BASE_URL}/api/performance/analytics`),
        fetch(`${API_BASE_URL}/api/economic-calendar`),
      ]);
      if (briefRes.status === "fulfilled" && briefRes.value.ok) {
        setBriefingData(await briefRes.value.json());
      }
      if (perfRes.status === "fulfilled" && perfRes.value.ok) {
        setPerformanceStats(await perfRes.value.json());
      }
      if (analyticsRes.status === "fulfilled" && analyticsRes.value.ok) {
        const data = await analyticsRes.value.json();
        setPerformanceAnalytics(data);
        if (data.equityCurve && data.equityCurve.length > 0) {
          setSelectedCurvePoint(data.equityCurve[data.equityCurve.length - 1]);
        }
      }
      if (calRes.status === "fulfilled" && calRes.value.ok) {
        setEconomicEvents(await calRes.value.json());
      }
    } catch (err) {
      console.error("[APEX UI] Error fetching static intel:", err);
    }
  }, []);

  // Master fetch (used on initial load and manual refresh button)
  const fetchAllData = useCallback(async (showLoading = false) => {
    if (showLoading) setLoading(true);
    try {
      await Promise.allSettled([
        fetchBrokerStatus(),
        fetchMarketData(),
        fetchStaticIntel(),
      ]);
    } finally {
      if (showLoading) setLoading(false);
    }
  }, [fetchBrokerStatus, fetchMarketData, fetchStaticIntel]);

  useEffect(() => {
    fetchAllData(true);

    // Tier 1: Real-time broker positions & live PnL (every 4 seconds for instant Exness updates)
    const brokerIv = setInterval(fetchBrokerStatus, 4000);

    // Tier 2: SMC Confluence Market Scanner & Armor (every 20 seconds)
    const marketIv = setInterval(fetchMarketData, 20000);

    // Tier 3: Static Macro Briefing, News Calendar & Analytics (every 3 minutes)
    const staticIv = setInterval(fetchStaticIntel, 180000);

    return () => {
      clearInterval(brokerIv);
      clearInterval(marketIv);
      clearInterval(staticIv);
    };
  }, [fetchAllData, fetchBrokerStatus, fetchMarketData, fetchStaticIntel]);

  // Position Management Actions (Direct Broker Orders)
  const closeCapitalTrade = async (dealId: string) => {
    setClosingDealId(dealId);
    try {
      const res = await adminFetch(`${API_BASE_URL}/api/capital/close-position`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dealId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || (data && data.success === false)) {
        throw new Error(data.message || data.error || `Broker rejected close order for deal ${dealId}`);
      }
      await fetchBrokerStatus();
    } catch (err) {
      console.error("Close position error:", err);
      throw err;
    } finally {
      setClosingDealId(null);
    }
  };

  const moveTradeToBreakeven = async (dealId: string, entryPrice: number, profitLevel?: number) => {
    setMovingBeDealId(dealId);
    try {
      const res = await adminFetch(`${API_BASE_URL}/api/capital/update-stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dealId, newStopLevel: entryPrice, profitLevel }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || (data && data.success === false)) {
        throw new Error(data.message || data.error || `Broker rejected stop update order for deal ${dealId}`);
      }
      await fetchBrokerStatus();
    } catch (err) {
      console.error("Move to BE error:", err);
      throw err;
    } finally {
      setMovingBeDealId(null);
    }
  };

  const toggleAutoTrading = async () => {
    try {
      const res = await adminFetch(`${API_BASE_URL}/api/capital/toggle-auto`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || (data && data.success === false)) {
        throw new Error(data.error || data.message || "Failed to update automated execution state on server");
      }
      await fetchBrokerStatus();
    } catch (err) {
      console.error("Toggle auto trading error:", err);
      throw err;
    }
  };

  // Register view stack and tab pop handlers with the BackCoordinator
  useEffect(() => {
    backCoordinator.setViewStackPopHandler(() => {
      if (viewStackRef.current.length > 0) {
        popView();
        return true;
      }
      return false;
    });
  }, [popView]);

  useEffect(() => {
    backCoordinator.setTabPopHandler(() => {
      if (activeTab !== "terminal") {
        setActiveTab("terminal");
        return true;
      }
      return false;
    });
  }, [activeTab]);

  // Master Back Event Coordination (Browser popstate + Capacitor Android hardware back)
  useEffect(() => {
    const onPopState = (e: PopStateEvent) => {
      // If history state carries a specific tab, allow direct state navigation if no modal is open
      if (e.state?.tab && !backCoordinator.hasOpenModal() && viewStackRef.current.length === 0) {
        setActiveTab(e.state.tab as BottomTabId);
        return;
      }
      backCoordinator.handleBack();
    };

    window.addEventListener("popstate", onPopState);

    // Capacitor Native Android Hardware Back listener
    let removeCapacitorListener: (() => void) | null = null;
    App.addListener("backButton", () => {
      backCoordinator.handleBack();
    }).then((handle) => {
      removeCapacitorListener = () => handle.remove();
    }).catch((err) => {
      console.debug("[APEX] Capacitor backButton registration notice:", err);
    });

    // Android Webview/Cordova hardware back fallback listener
    const onDocBackButton = () => {
      backCoordinator.handleBack();
    };
    document.addEventListener("backbutton", onDocBackButton);

    return () => {
      window.removeEventListener("popstate", onPopState);
      document.removeEventListener("backbutton", onDocBackButton);
      if (removeCapacitorListener) removeCapacitorListener();
    };
  }, []);

  const setupPushNotificationChannels = async () => {
    try {
      if (isNativePlatform()) {
        await PushNotifications.requestPermissions();
      }
    } catch (err) {
      console.warn("Push permissions notice:", err);
    }
  };

  // Dynamic Calculation of Pair Breakdown (Rule 11a — Zero Hardcoded Numbers)
  const dynamicPairStats = useMemo(() => {
    const trades = performanceStats?.trades || [];
    const map: Record<string, { pair: string; trades: number; wins: number; losses: number; rNet: number }> = {};

    for (const t of trades) {
      const p = t.pair || "Unknown";
      if (!map[p]) map[p] = { pair: p, trades: 0, wins: 0, losses: 0, rNet: 0 };
      map[p].trades++;
      map[p].rNet += (t.rrGained || 0);
      const isWin = t.status === "Closed - WIN" || t.status === "win" || (t.rrGained && t.rrGained > 0);
      if (isWin) map[p].wins++;
      else map[p].losses++;
    }

    return Object.values(map).map(item => ({
      ...item,
      winRate: Number(((item.wins / item.trades) * 100).toFixed(1)),
      rNet: Number(item.rNet.toFixed(2)),
    }));
  }, [performanceStats?.trades]);

  // Current active pair confluence record
  const currentConf = (confluenceData?.pairs || []).find((p: any) => p && p.pair === activeProfile.pair) || null;
  const currentArmor = (spreadArmorData?.pairs || []).find((p: any) => p && p.pair === activeProfile.pair) || null;

  // Sizer calculations for $25 flat risk parity
  const sizerCalculations = useMemo(() => {
    const slDist = customSlPips * activeProfile.pipSize;
    if (slDist <= 0) return { units: 1000, cashRisk: targetRiskUsd, tp1Gain: targetRiskUsd, tp2Gain: targetRiskUsd * 2.5 };

    let units = 1000;
    if (activeProfile.pair.includes("XAU")) {
      units = Number(Math.max(0.5, Math.min(4.0, Math.round((targetRiskUsd / slDist) * 10) / 10)).toFixed(1));
    } else if (activeProfile.pair.includes("XAG")) {
      units = Math.max(10, Math.min(120, Math.round(targetRiskUsd / slDist)));
    } else if (activeProfile.pair.includes("JPY")) {
      const usdJpy = 150.0;
      units = Math.max(1000, Math.min(20000, Math.round(((targetRiskUsd * usdJpy) / slDist) / 500) * 500));
    } else {
      units = Math.max(1000, Math.min(25000, Math.round((targetRiskUsd / slDist) / 500) * 500));
    }

    return {
      units,
      cashRisk: targetRiskUsd,
      tp1Gain: targetRiskUsd * 1.0,
      tp2Gain: targetRiskUsd * 2.5,
    };
  }, [activeProfile, customSlPips, targetRiskUsd]);

  const copyToClipboard = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedTradeId(id);
    setTimeout(() => setCopiedTradeId(null), 2500);
  };

  // D18 (REV-088): hidden-aware money state. After SEC-002 read-auth (boot 15) the
  // anonymous /api/capital/status tier is redacted — no balance/equity/startingDeposit.
  // NEVER substitute a plausible number for a missing balance: when redacted (or not
  // yet loaded) we hold null and every money display renders an explicit hidden state.
  const balanceHidden = isBalanceHidden(capitalStatus);
  const brokerBaselineDeposit: number | null = balanceHidden ? null : (typeof capitalStatus?.startingDeposit === "number" ? capitalStatus.startingDeposit : null);
  const liveBalance: number | null = balanceHidden ? null : (typeof capitalStatus?.balance === "number" ? capitalStatus.balance : null);
  const liveEquity: number | null = balanceHidden ? null : (typeof capitalStatus?.equity === "number" ? capitalStatus.equity : liveBalance);
  const liveFloatingPnl = balanceHidden ? null : (typeof capitalStatus?.profitLoss === "number" ? capitalStatus.profitLoss : (liveEquity != null && liveBalance != null ? Number((liveEquity - liveBalance).toFixed(2)) : null));
  const balanceDelta: number | null = liveBalance != null && brokerBaselineDeposit != null ? Number((liveBalance - brokerBaselineDeposit).toFixed(2)) : null;
  const equityDelta: number | null = liveEquity != null && brokerBaselineDeposit != null ? Number((liveEquity - brokerBaselineDeposit).toFixed(2)) : null;

  // REV-088 §5.2: visible owner-login affordance — prompts once, stores the secret,
  // then refetches so the admin tier (real balances) replaces the hidden state.
  const handleOwnerLogin = async () => {
    ensureAdminSecret();
    await fetchBrokerStatus();
  };

  return (
    <div className="min-h-screen bg-[#080B10] text-zinc-100 flex flex-col font-sans select-none pb-36">
      {/* ── Top Executive Header Bar ──────────────────────────────── */}
      <header className="sticky top-0 z-40 bg-[#080B10]/95 backdrop-blur-md border-b border-zinc-800/80 px-2.5 sm:px-4 py-2 sm:py-2.5 flex items-center justify-between gap-1.5 sm:gap-3 select-none max-w-full overflow-hidden">
        <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0 min-w-0">
          {viewStack.length > 0 ? (
            <button
              onClick={() => window.history.back()}
              className="flex items-center gap-1 px-2 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 hover:text-white transition-all cursor-pointer font-mono text-xs shrink-0"
              title="Return to previous view"
            >
              <ChevronLeft className="w-4 h-4 text-emerald-400" />
              <span className="font-semibold text-[11px] sm:text-xs">Back</span>
            </button>
          ) : (
            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              <span className="font-mono font-black text-white text-sm sm:text-base tracking-tight whitespace-nowrap inline-block shrink-0">
                APEX
              </span>
              <span className="text-[9px] sm:text-[10px] font-mono px-1 sm:px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 font-semibold border border-zinc-700/60 whitespace-nowrap shrink-0">
                PRO v4.5
              </span>
            </div>
          )}

          <div className="hidden md:flex items-center gap-1.5 text-xs font-mono text-zinc-400 pl-2 border-l border-zinc-800 shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
            <span className="truncate max-w-[140px]">{capitalStatus?.broker || "Exness Real (Cent)"}</span>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0 min-w-0">
          {/* Dual Clock (visible on desktop) */}
          <div className="hidden lg:flex items-center gap-2 text-xs font-mono text-zinc-400 bg-zinc-900/60 px-2.5 py-1 rounded-lg border border-zinc-800 shrink-0">
            <span>{utcTime || "UTC"}</span>
            <span className="text-zinc-600">·</span>
            <span className="text-zinc-300 font-medium">{watTime || "WAT"}</span>
          </div>

          {/* Account Balance Chip (Responsive & Compact) — D18: hidden state when redacted */}
          {balanceHidden ? (
            <button
              onClick={handleOwnerLogin}
              className="flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 sm:py-1.5 rounded-xl bg-zinc-900 border border-amber-500/40 font-mono text-[11px] sm:text-xs whitespace-nowrap shrink-0 cursor-pointer hover:bg-zinc-800 transition-colors"
              title={BALANCE_HIDDEN_LABEL}
              aria-label="Balance hidden — tap to enter owner login"
            >
              <Lock className="w-3 h-3 text-amber-400 shrink-0" />
              <span className="text-zinc-400 text-[9px] sm:text-[10px] uppercase tracking-wider font-semibold">
                EQUITY
              </span>
              <span className="font-bold text-amber-300">{BALANCE_HIDDEN_SHORT}</span>
              <span className="text-[9px] text-zinc-400 hidden sm:inline">· Owner login</span>
            </button>
          ) : (
          <div className="flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 sm:py-1.5 rounded-xl bg-zinc-900 border border-zinc-800 font-mono text-[11px] sm:text-xs whitespace-nowrap shrink-0">
            <span className="text-zinc-400 text-[9px] sm:text-[10px] uppercase tracking-wider font-semibold">
              EQUITY
            </span>
            <span className="font-bold text-white tabular-nums">
              {(liveEquity ?? 0).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} <span className="text-[9px] sm:text-[10px] text-zinc-400 font-normal">USC</span>
            </span>
            {equityDelta != null && (
            <span className={`text-[10px] sm:text-[11px] font-bold tabular-nums ml-0.5 ${equityDelta >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
              ({equityDelta >= 0 ? `+${equityDelta.toFixed(1)}` : `-${Math.abs(equityDelta).toFixed(1)}`}
              <span className="hidden sm:inline text-[9px] font-medium opacity-90"> USC · {equityDelta >= 0 ? `+$${(equityDelta / 100).toFixed(2)}` : `-$${(Math.abs(equityDelta) / 100).toFixed(2)}`}</span>)
            </span>
            )}
          </div>
          )}

          {/* Quick Refresh (ALWAYS VISIBLE & ANCHORED) */}
          <button
            onClick={() => fetchAllData(true)}
            disabled={loading}
            className="p-1.5 sm:p-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 hover:text-white transition-all cursor-pointer shrink-0 active:scale-95"
            title="Scan market"
            aria-label="Refresh data"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin text-emerald-400" : ""}`} />
          </button>
        </div>
      </header>

      {/* ── Institutional System Status Ribbon ─────────────────────── */}
      <div className="bg-zinc-950/90 border-b border-zinc-800/60 px-3 sm:px-4 py-1.5 sm:py-2 text-xs font-mono select-none">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 sm:gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Radio className="w-3.5 h-3.5 shrink-0 text-emerald-400 animate-pulse" />
            <span className="text-zinc-300 text-[11px] sm:text-xs truncate font-medium">
              {briefingData?.briefingPhase || "Active Market Session · 36 USC (3.0%) Risk Parity"}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0 self-start sm:self-auto">
            <span className="text-[9px] sm:text-[10px] px-1.5 sm:px-2 py-0.5 rounded bg-zinc-900 text-emerald-400 border border-zinc-800 font-semibold flex items-center gap-1 whitespace-nowrap">
              <ShieldCheck className="w-3 h-3" />
              Armor: Safe
            </span>
            <span className="text-[9px] sm:text-[10px] px-1.5 sm:px-2 py-0.5 rounded bg-zinc-900 text-cyan-400 border border-zinc-800 font-semibold flex items-center gap-1 whitespace-nowrap">
              <Lock className="w-3 h-3" />
              News: Safe
            </span>
          </div>
        </div>
      </div>

      {/* ── Main Application Body ───────────────────────────────────── */}
      <main className="flex-1 max-w-4xl w-full mx-auto p-4 pb-36 space-y-4">
        {/* ========================================================== */}
        {/* TAB 1: TERMINAL (LIVE ASSET MONITORS & EXECUTION)          */}
        {/* ========================================================== */}
        <div className={activeTab === "terminal" && viewStack.length === 0 ? "space-y-4" : "hidden"}>
          {/* 1. Live Active Broker Positions Command HUD (with Confirmation Modals) */}
          <ActivePositionsHud
            openPositions={capitalStatus?.openPositions || []}
            onClosePosition={closeCapitalTrade}
            onUpdateStop={moveTradeToBreakeven}
            onOpenPositionWorkstation={(dealId) => pushView({ type: "live_position", dealId })}
          />

          {/* 2. Core Institutional Watchlist (4 Markets Overview with Direct Navigation) */}
          <MarketWatchlist
            profiles={DEDICATED_PROFILES}
            selectedIndex={selectedPairIndex}
            onSelect={setSelectedPairIndex}
            onOpenWorkstation={(pair) => pushView({ type: "instrument_workstation", pair })}
            onOpenAdvancedChart={(pair) => pushView({ type: "advanced_chart", pair })}
            confluenceData={confluenceData}
            spreadArmorData={spreadArmorData}
          />

          {/* 3. Institutional Market Monitoring & System Defense Dashboard */}
          <Card variant="default" padding="md" className="space-y-3 font-mono">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-[#1E2633]">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                <h3 className="text-xs font-bold text-white uppercase tracking-wider">
                  Institutional Market Monitoring &amp; Capital Defense
                </h3>
              </div>
              <Badge variant="neutral" size="xs">
                Real-Time Telemetry
              </Badge>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <div className="p-2.5 rounded-xl bg-[#111721] border border-[#1A222F] space-y-1">
                <span className="text-[10px] text-zinc-500 uppercase block font-bold">Account Cash Balance</span>
                {balanceHidden || liveBalance == null ? (
                  <>
                    <div className="flex items-center gap-1.5">
                      <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      <span className="font-bold text-amber-300 text-sm block">{BALANCE_HIDDEN_LABEL}</span>
                    </div>
                    <span className="text-[10px] text-zinc-500 block truncate">
                      <button onClick={handleOwnerLogin} className="underline text-zinc-300 hover:text-white cursor-pointer">Owner login</button> · aggregate counts remain public
                    </span>
                  </>
                ) : (
                  <>
                    <div className="flex items-baseline gap-1.5 flex-wrap">
                      <span className="font-bold text-white text-sm block tabular-nums">
                        {formatUSD(liveBalance)}
                      </span>
                      {balanceDelta != null && (
                        <span className={`text-xs font-bold tabular-nums ${balanceDelta >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                          {balanceDelta >= 0 ? `+${formatUSD(balanceDelta)}` : `-${formatUSD(Math.abs(balanceDelta))}`}
                        </span>
                      )}
                    </div>
                    <span className="text-[10px] text-zinc-500 block truncate">
                      {balanceDelta != null ? (balanceDelta >= 0 ? `+$${(balanceDelta / 100).toFixed(2)} Net Gain` : `-$${(Math.abs(balanceDelta) / 100).toFixed(2)} Drawdown`) : "Baseline unavailable"}
                      {brokerBaselineDeposit != null ? ` (Base: ${formatUSD(brokerBaselineDeposit)})` : ""}
                    </span>
                  </>
                )}
              </div>

              <div className="p-2.5 rounded-xl bg-[#111721] border border-[#1A222F] space-y-1">
                <span className="text-[10px] text-zinc-500 uppercase block font-bold">Dynamic Spread Armor</span>
                <div className="flex items-center gap-1.5">
                  <span className={`w-2 h-2 rounded-full ${spreadArmorData?.armorActive ? "bg-emerald-400" : "bg-amber-400"}`} />
                  <span className="font-bold text-white text-sm block">
                    {spreadArmorData?.armorActive ? "ARMED" : "OFFLINE"}
                  </span>
                </div>
                <span className="text-[10px] text-zinc-500 block truncate">
                  Guard 1: 4 Pairs Safe
                </span>
              </div>

              <div className="p-2.5 rounded-xl bg-[#111721] border border-[#1A222F] space-y-1">
                <span className="text-[10px] text-zinc-500 uppercase block font-bold">News Lockout Guard</span>
                <div className="flex items-center gap-1.5">
                  <span className={`w-2 h-2 rounded-full ${economicEvents?.isLockoutActive ? "bg-rose-400 animate-pulse" : "bg-cyan-400"}`} />
                  <span className={`font-bold text-sm block ${economicEvents?.isLockoutActive ? "text-rose-400" : "text-white"}`}>
                    {economicEvents?.isLockoutActive ? "LOCKOUT" : "RADAR ACTIVE"}
                  </span>
                </div>
                <span className="text-[10px] text-zinc-500 block truncate">
                  Guard 2 / 2B Pre-Event Shield
                </span>
              </div>

              <div className="p-2.5 rounded-xl bg-[#111721] border border-[#1A222F] space-y-1">
                <span className="text-[10px] text-zinc-500 uppercase block font-bold">Portfolio Concurrency</span>
                <span className="font-bold text-white text-sm block tabular-nums">
                  {capitalStatus?.openPositionsCount ?? 0} of 3 Active
                </span>
                <span className="text-[10px] text-zinc-500 block truncate">
                  36 USC (3.0%) Risk Parity
                </span>
              </div>
            </div>

            {/* Quick-Launch Command Bar to Dedicated Workstations & Chart Room */}
            <div className="p-2 rounded-xl bg-zinc-950 border border-zinc-800/80 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-[11px] text-zinc-400 font-sans">
                Dedicated Workstations:
              </span>

              <div className="flex items-center gap-1.5 flex-wrap">
                {DEDICATED_PROFILES.map((p) => (
                  <button
                    key={p.pair}
                    onClick={() => pushView({ type: "instrument_workstation", pair: p.pair })}
                    className="px-2 py-1 rounded-lg bg-[#111721] hover:bg-[#1A222F] border border-[#1E2633] text-[10px] font-bold text-zinc-300 hover:text-white transition-all cursor-pointer flex items-center gap-1"
                    title={`Open ${p.pair} APEX Intelligence Workstation`}
                  >
                    <span>{p.pair}</span>
                    <span className="text-emerald-400">WS</span>
                  </button>
                ))}

                <button
                  onClick={() => pushView({ type: "advanced_chart", pair: activeProfile.pair })}
                  className="px-2.5 py-1 rounded-lg bg-cyan-950/40 hover:bg-cyan-900/60 border border-cyan-500/40 text-[10px] font-bold text-cyan-300 hover:text-white transition-all cursor-pointer flex items-center gap-1 shadow-sm"
                  title="Open Dedicated Full-Screen Advanced Chart Room"
                >
                  <Activity className="w-3 h-3 text-cyan-400" />
                  <span>CHART ROOM ({activeProfile.pair}) →</span>
                </button>
              </div>
            </div>
          </Card>
        </div>

        {/* ========================================================== */}
        {/* TAB 2: ANALYTICS & AUDITED TRADE HISTORY                   */}
        {/* ========================================================== */}
        <div className={activeTab === "analytics" && viewStack.length === 0 ? "space-y-4" : "hidden"}>
          {(() => {
            const currentAnalytics = performanceAnalytics?.exness || performanceAnalytics;
            // D18: pass null when redacted — AnalyticsDashboard renders an explicit hidden state
            const analyticsBalance: number | null = balanceHidden ? null : (typeof capitalStatus?.balance === "number" ? capitalStatus.balance : null);
            const analyticsBaseline: number | null = balanceHidden ? null : (typeof capitalStatus?.startingDeposit === "number" ? capitalStatus.startingDeposit : null);
            const analyticsWinRate = performanceStats?.winRate ?? 0;
            const analyticsWins = performanceStats?.totalWins ?? 0;
            const analyticsLosses = performanceStats?.totalLosses ?? 0;
            const analyticsNetR = currentAnalytics?.totalNetR ?? 0;
            const analyticsProfitFactor = currentAnalytics?.summary?.profitFactor || 0;
            const analyticsEquityCurve = currentAnalytics?.equityCurve || [];
            const analyticsPairStats = currentAnalytics?.pairBreakdown || dynamicPairStats;
            const analyticsTrades = performanceStats?.trades || [];

            return (
              <>
                <AnalyticsDashboard
                  currentBalance={analyticsBalance}
                  baselineDeposit={analyticsBaseline}
                  winRate={analyticsWinRate}
                  totalWins={analyticsWins}
                  totalLosses={analyticsLosses}
                  totalNetR={analyticsNetR}
                  profitFactor={analyticsProfitFactor}
                  equityCurve={analyticsEquityCurve}
                  pairStats={analyticsPairStats}
                  onSelectPair={(pair) => pushView({ type: "asset_analytics", pair })}
                />

                <TradeHistory
                  trades={analyticsTrades}
                  onSelectTrade={(tradeId) => pushView({ type: "trade_detail", tradeId })}
                  startingDeposit={analyticsBaseline}
                />
              </>
            );
          })()}
        </div>

        {/* ========================================================== */}
        {/* TAB 3: ECONOMIC NEWS RADAR                                 */}
        {/* ========================================================== */}
        <div className={activeTab === "radar" && viewStack.length === 0 ? "space-y-4" : "hidden"}>
          <EconomicRadar
            eventsData={economicEvents}
            onSelectEvent={(eventId) => pushView({ type: "macro_event", eventId })}
          />
        </div>

        {/* ========================================================== */}
        {/* TAB 4: RISK & POSITION SIZER                               */}
        {/* ========================================================== */}
        <div className={activeTab === "sizer" && viewStack.length === 0 ? "space-y-4" : "hidden"}>
          <PositionSizer
            profiles={DEDICATED_PROFILES}
            selectedIndex={selectedPairIndex}
            onSelectIndex={setSelectedPairIndex}
            accountBalance={liveBalance ?? undefined}
          />
        </div>

        {/* ========================================================== */}
        {/* TAB 5: APPLICATION SETTINGS & RISK PROTOCOL                */}
        {/* ========================================================== */}
        <div className={activeTab === "settings" && viewStack.length === 0 ? "space-y-4" : "hidden"}>
          <SettingsDashboard
            brokerAccount={capitalStatus?.accountId ? `#${capitalStatus.accountId}` : "—"}
            brokerBalance={liveBalance ?? undefined}
            autoTradingEnabled={capitalStatus?.autoTradingEnabled ?? true}
            onToggleAutoTrading={toggleAutoTrading}
            spreadArmorPairs={spreadArmorData?.pairs || []}
            soundEnabled={soundEnabled}
            onToggleSound={() => {
              const next = !soundEnabled;
              setSoundEnabled(next);
              localStorage.setItem("apex_sound", String(next));
            }}
            onRequestPushPerms={isNativePlatform() ? setupPushNotificationChannels : undefined}
            buildVersion="v4.5 Pro (Audit Hardened)"
          />
        </div>

        {/* ========================================================== */}
        {/* FULL-SCREEN DRILL-DOWN CONTAINER (PHASE C WORKSTATIONS)    */}
        {/* ========================================================== */}
        {viewStack.length > 0 && (
          <div className="space-y-4">
            {(() => {
              const currentView = viewStack[viewStack.length - 1];
              if (currentView.type === "instrument_workstation") {
                const wsProfile =
                  DEDICATED_PROFILES.find((p) => p && p.pair === currentView.pair) || activeProfile;
                const wsConf =
                  (confluenceData?.pairs || []).find((p: any) => p && p.pair === currentView.pair) || null;

                return (
                  <InstrumentWorkstationView
                    pair={currentView.pair}
                    pairName={wsProfile.name}
                    category={wsProfile.category}
                    pipSize={wsProfile.pipSize}
                    spreadThreshold={wsProfile.spreadThreshold}
                    confluenceRecord={wsConf}
                    spreadArmorData={spreadArmorData}
                    capitalStatus={capitalStatus}
                    economicEvents={economicEvents}
                    scannedAt={confluenceData?.scannedAt}
                    onBack={() => window.history.back()}
                    onAuditConfluence={(pair) => pushView({ type: "signal_intelligence", pair })}
                    onOpenPositionWorkstation={(dealId) => pushView({ type: "live_position", dealId })}
                    onOpenAdvancedChart={(pair) => pushView({ type: "advanced_chart", pair })}
                  />
                );
              }

              if (currentView.type === "asset_analytics") {
                const pairStat =
                  dynamicPairStats.find((p) => p.pair === currentView.pair) || null;
                const pairTrades = (performanceStats?.trades || []).filter(
                  (t: any) => t.pair === currentView.pair
                );

                const currentEquityPoints = performanceAnalytics?.exness?.equityCurve || performanceAnalytics?.equityCurve || [];

                return (
                  <AssetAnalyticsView
                    pair={currentView.pair}
                    pairStat={pairStat}
                    trades={pairTrades}
                    allEquityPoints={currentEquityPoints}
                    onSelectTrade={(tradeId) => pushView({ type: "trade_detail", tradeId })}
                    onBack={() => window.history.back()}
                  />
                );
              }

              if (currentView.type === "trade_detail") {
                const targetTrade = (performanceStats?.trades || []).find(
                  (t: any) => t.id === currentView.tradeId
                ) || null;
                const allCurvePoints = [
                  ...(performanceAnalytics?.exness?.equityCurve || []),
                  ...(performanceAnalytics?.equityCurve || [])
                ];
                const equityPoint = allCurvePoints.find(
                  (p: any) => p.tradeId === currentView.tradeId
                ) || null;

                return (
                  <ForensicTradeDetailView
                    trade={targetTrade}
                    equityPoint={equityPoint}
                    onBack={() => window.history.back()}
                  />
                );
              }

              if (currentView.type === "macro_event") {
                const targetEvent = (economicEvents?.events || []).find(
                  (e: any) => (e.id === currentView.eventId || getEventId(e) === currentView.eventId)
                ) || null;

                return (
                  <MacroEventIntelligenceView
                    event={targetEvent}
                    allEvents={economicEvents?.events || []}
                    feedStatus={economicEvents?.feedStatus}
                    feedSource={economicEvents?.feedSource}
                    lastSuccessTimestamp={economicEvents?.lastSuccessTimestamp}
                    onBack={() => window.history.back()}
                    onOpenInstrumentWorkstation={(pair) => pushView({ type: "instrument_workstation", pair })}
                  />
                );
              }

              if (currentView.type === "signal_intelligence") {
                const wsProfile =
                  DEDICATED_PROFILES.find((p) => p && p.pair === currentView.pair) || activeProfile;
                const wsConf =
                  (confluenceData?.pairs || []).find((p: any) => p && p.pair === currentView.pair) || null;

                return (
                  <SignalIntelligenceView
                    pair={currentView.pair}
                    pairName={wsProfile.name}
                    category={wsProfile.category}
                    confluenceRecord={wsConf}
                    capitalStatus={capitalStatus}
                    spreadArmorData={spreadArmorData}
                    scannedAt={confluenceData?.scannedAt}
                    onBack={() => window.history.back()}
                    onOpenInstrumentWorkstation={(pair) => pushView({ type: "instrument_workstation", pair })}
                  />
                );
              }

              if (currentView.type === "live_position") {
                return (
                  <LivePositionWorkstationView
                    dealId={currentView.dealId}
                    openPositions={capitalStatus?.openPositions || []}
                    trades={performanceStats?.trades || []}
                    confluenceData={confluenceData}
                    spreadArmorData={spreadArmorData}
                    economicEvents={economicEvents}
                    accountBalance={liveBalance ?? undefined}
                    onClosePosition={closeCapitalTrade}
                    onUpdateStop={moveTradeToBreakeven}
                    onBack={() => window.history.back()}
                    onOpenSignalIntelligence={(pair) => pushView({ type: "signal_intelligence", pair })}
                    onOpenInstrumentWorkstation={(pair) => pushView({ type: "instrument_workstation", pair })}
                  />
                );
              }

              if (currentView.type === "advanced_chart") {
                const confRecord = (confluenceData?.pairs || []).find((p: any) => p && p.pair === currentView.pair) || null;
                return (
                  <AdvancedChartRoomView
                    pair={currentView.pair}
                    initialTimeframe={(currentView.timeframe as any) || "H1"}
                    confluenceRecord={confRecord}
                    capitalStatus={capitalStatus}
                    spreadArmorData={spreadArmorData}
                    onBack={() => window.history.back()}
                    onOpenInstrumentWorkstation={(pair) => pushView({ type: "instrument_workstation", pair })}
                  />
                );
              }

              return null;
            })()}
          </div>
        )}
      </main>

      {/* ── Institutional Bottom Navigation Bar ─────────────────────────── */}
      <nav className="fixed bottom-0 left-0 right-0 z-40 bg-[#080B10]/95 backdrop-blur-md border-t border-zinc-800/80 px-4 py-2">
        <div className="max-w-md mx-auto grid grid-cols-5 gap-1">
          {[
            { id: "terminal", label: "Terminal", icon: Activity },
            { id: "analytics", label: "Analytics", icon: TrendingUp },
            { id: "radar", label: "Radar", icon: Radio },
            { id: "sizer", label: "Sizer", icon: Calculator },
            { id: "settings", label: "Settings", icon: Settings },
          ].map(tab => {
            const active = activeTab === tab.id;
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                onClick={() => switchTab(tab.id as BottomTabId)}
                className={`py-1.5 rounded-xl flex flex-col items-center justify-center transition-all cursor-pointer ${
                  active
                    ? "text-emerald-400 font-bold"
                    : "text-zinc-500 hover:text-zinc-300 font-normal"
                }`}
              >
                <Icon className={`w-4 h-4 ${active ? "text-emerald-400" : "text-zinc-500"}`} />
                <span className="text-[10px] mt-1 tracking-tight">{tab.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
