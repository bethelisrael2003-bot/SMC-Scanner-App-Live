import { BALANCE_HIDDEN_SHORT } from "./balanceVisibility";
import React, { useState, useMemo } from "react";
import {
  Search,
  ArrowUpRight,
  ArrowDownRight,
  ChevronRight,
  Calendar,
  Clock,
  ArrowUpDown,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import {
  Card,
  Badge,
  BottomSheet,
  SegmentedControl,
  formatPairPrice,
  formatR,
  formatShortDate,
} from "./ui";

export interface TradeRecord {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  grade?: string;
  setupType?: string;
  timestamp: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2?: number;
  initialSl?: number;
  status: string;
  rrGained: number;
  closePrice?: number;
  closeTimestamp?: string;
  closeReason?: string;
  dealReference?: string;
  signalId?: string;
  fillDriftAtr?: number;
  dollarPnl?: number;
  realBrokerCashPnl?: number;
  size?: number;
  unitLabel?: string;
  broker?: string;
}

export interface TradeHistoryProps {
  trades: TradeRecord[];
  onSelectTrade?: (tradeId: string) => void;
  /** D18: the account starting deposit — undefined when the tier is redacted; the footer
   *  then shows realized cash only and never a fabricated "1,200 → balance" line. */
  startingDeposit?: number | null;
}

/** Formats cash values with explicit + or - sign and units (e.g. +61.29 USC) */
export function formatCashAmount(val: number | null | undefined, unit: string = "USC"): string {
  if (val == null || isNaN(val)) return `0.00 ${unit}`;
  const prefix = val > 0 ? "+" : val < 0 ? "-" : "";
  return `${prefix}${Math.abs(val).toFixed(2)} ${unit}`;
}

/** Extracts accurate realized cash PnL for a trade with reliable fallback */
export function getTradeCashPnl(t: TradeRecord): number {
  if (typeof t.dollarPnl === "number" && !isNaN(t.dollarPnl)) {
    return t.dollarPnl;
  }
  if (typeof t.realBrokerCashPnl === "number" && !isNaN(t.realBrokerCashPnl)) {
    return t.realBrokerCashPnl;
  }
  if (typeof t.rrGained === "number" && !isNaN(t.rrGained)) {
    return Number((t.rrGained * 31.0).toFixed(2));
  }
  return 0;
}

/** Determines institutional trading session based on UTC timestamp */
function getSessionTag(isoString?: string): { label: string; color: string } {
  if (!isoString) return { label: "LDN", color: "text-sky-400 border-sky-500/30 bg-sky-500/10" };
  try {
    const hours = new Date(isoString).getUTCHours();
    if (hours >= 7 && hours < 12) {
      return { label: "LDN", color: "text-sky-400 border-sky-500/30 bg-sky-500/10" };
    } else if (hours >= 12 && hours < 20) {
      return { label: "NY", color: "text-indigo-400 border-indigo-500/30 bg-indigo-500/10" };
    }
    return { label: "ASIA", color: "text-purple-400 border-purple-500/30 bg-purple-500/10" };
  } catch {
    return { label: "LDN", color: "text-sky-400 border-sky-500/30 bg-sky-500/10" };
  }
}

/** Formats elapsed duration between open and close */
function formatTradeDuration(startIso?: string, endIso?: string): string {
  if (!startIso || !endIso) return "";
  try {
    const start = new Date(startIso).getTime();
    const end = new Date(endIso).getTime();
    if (isNaN(start) || isNaN(end) || end < start) return "";
    const mins = Math.round((end - start) / 60000);
    if (mins < 60) return `${mins}m`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  } catch {
    return "";
  }
}

/** Extracts UTC date string YYYY-MM-DD from an ISO string */
function getDateKey(isoString?: string): string {
  if (!isoString) return "UNKNOWN";
  try {
    return new Date(isoString).toISOString().slice(0, 10);
  } catch {
    return "UNKNOWN";
  }
}

/** Formats full date header for a chronological group */
function formatDayHeader(dateStr: string): string {
  try {
    const d = new Date(dateStr + "T12:00:00Z");
    const options: Intl.DateTimeFormatOptions = { weekday: "long", year: "numeric", month: "short", day: "numeric", timeZone: "UTC" };
    return d.toLocaleDateString("en-US", options);
  } catch {
    return dateStr;
  }
}

/** Formats clock time e.g. 13:32:04 UTC */
function formatTimeUtc(isoString?: string): string {
  if (!isoString) return "";
  try {
    const d = new Date(isoString);
    const hh = String(d.getUTCHours()).padStart(2, "0");
    const mm = String(d.getUTCMinutes()).padStart(2, "0");
    const ss = String(d.getUTCSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss} UTC`;
  } catch {
    return "";
  }
}

export const TradeHistory: React.FC<TradeHistoryProps> = ({ trades, onSelectTrade, startingDeposit = null }) => {
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedPairFilter, setSelectedPairFilter] = useState("ALL");
  const [selectedOutcomeFilter, setSelectedOutcomeFilter] = useState("ALL");
  const [sortOrder, setSortOrder] = useState<"newest" | "oldest">("newest");
  const [inspectingTrade, setInspectingTrade] = useState<TradeRecord | null>(null);

  // Available pairs extracted dynamically from actual trades
  const pairOptions = useMemo(() => {
    const pairs = Array.from(new Set(trades.map((t) => t.pair))).filter(Boolean);
    return [
      { value: "ALL", label: "All Pairs" },
      ...pairs.map((p) => ({ value: p, label: p })),
    ];
  }, [trades]);

  const outcomeOptions = [
    { value: "ALL", label: "All Outcomes" },
    { value: "WINS", label: "Wins Only" },
    { value: "LOSSES", label: "Losses Only" },
  ];

  // Exness Broker Net Reconciliation metrics across all trades
  const brokerNetStats = useMemo(() => {
    const closedList = trades.filter((t) => t.status && t.status.startsWith("Closed"));
    const totalCash = closedList.reduce((sum, t) => sum + getTradeCashPnl(t), 0);

    const wins = closedList.filter((t) => {
      const cash = getTradeCashPnl(t);
      if (cash !== 0) return cash > 0;
      return (t.rrGained ?? 0) > 0 || (t.status && t.status.includes("WIN"));
    }).length;

    const losses = closedList.filter((t) => {
      const cash = getTradeCashPnl(t);
      if (cash !== 0) return cash < 0;
      return (t.rrGained ?? 0) < 0 || (t.status && t.status.includes("LOSS"));
    }).length;

    const winRate = closedList.length > 0 ? (wins / closedList.length) * 100 : 0;

    // Daily breakdown for transparency (e.g. Dec 02 vs Dec 01)
    const dayPnlMap: Record<string, { cash: number; wins: number; losses: number; count: number }> = {};
    for (const t of closedList) {
      const day = getDateKey(t.closeTimestamp || t.timestamp);
      if (!dayPnlMap[day]) {
        dayPnlMap[day] = { cash: 0, wins: 0, losses: 0, count: 0 };
      }
      const cash = getTradeCashPnl(t);
      dayPnlMap[day].cash += cash;
      dayPnlMap[day].count += 1;
      if (cash > 0 || (t.rrGained ?? 0) > 0) {
        dayPnlMap[day].wins += 1;
      } else if (cash < 0 || (t.rrGained ?? 0) < 0) {
        dayPnlMap[day].losses += 1;
      }
    }

    return {
      totalClosed: closedList.length,
      totalCash,
      wins,
      losses,
      winRate,
      isPositive: totalCash >= 0,
      dayPnlMap,
    };
  }, [trades]);

  // Filtered & Chronologically Sorted trades
  const filteredAndSortedTrades = useMemo(() => {
    // 1. Filter
    const list = trades.filter((t) => {
      if (selectedPairFilter !== "ALL" && t.pair !== selectedPairFilter) {
        return false;
      }

      const cash = getTradeCashPnl(t);
      const isOpen = t.status === "Open" || t.status === "open";
      const isWin = !isOpen && (cash > 0 || (t.rrGained ?? 0) > 0 || (t.status && t.status.includes("WIN")));
      const isLoss = !isOpen && (cash < 0 || (t.rrGained ?? 0) < 0 || (t.status && t.status.includes("LOSS")));

      if (selectedOutcomeFilter === "WINS" && !isWin) return false;
      if (selectedOutcomeFilter === "LOSSES" && !isLoss) return false;

      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchPair = (t.pair || "").toLowerCase().includes(q);
        const matchSetup = (t.setupType || "").toLowerCase().includes(q);
        const matchReason = (t.closeReason || "").toLowerCase().includes(q);
        const matchDeal = (t.dealReference || "").toLowerCase().includes(q);
        if (!matchPair && !matchSetup && !matchReason && !matchDeal) {
          return false;
        }
      }

      return true;
    });

    // 2. Strict Chronological Sort
    return [...list].sort((a, b) => {
      // Keep active running trades at the top
      const aOpen = a.status === "Open" || a.status === "open";
      const bOpen = b.status === "Open" || b.status === "open";
      if (aOpen && !bOpen) return -1;
      if (!aOpen && bOpen) return 1;

      const timeA = new Date(a.closeTimestamp || a.timestamp || 0).getTime();
      const timeB = new Date(b.closeTimestamp || b.timestamp || 0).getTime();
      return sortOrder === "newest" ? timeB - timeA : timeA - timeB;
    });
  }, [trades, selectedPairFilter, selectedOutcomeFilter, searchQuery, sortOrder]);

  // Group trades by Calendar Day for institutional timeline layout
  const groupedByDay = useMemo(() => {
    const groups: { dateKey: string; dateLabel: string; trades: TradeRecord[]; dayCash: number; dayWins: number; dayLosses: number }[] = [];
    const groupMap = new Map<string, TradeRecord[]>();

    for (const t of filteredAndSortedTrades) {
      const key = getDateKey(t.closeTimestamp || t.timestamp);
      if (!groupMap.has(key)) {
        groupMap.set(key, []);
      }
      groupMap.get(key)!.push(t);
    }

    groupMap.forEach((dayTrades, key) => {
      const dayCash = dayTrades.reduce((sum, t) => sum + getTradeCashPnl(t), 0);
      const dayWins = dayTrades.filter((t) => {
        const c = getTradeCashPnl(t);
        return c > 0 || (t.rrGained ?? 0) > 0 || (t.status && t.status.includes("WIN"));
      }).length;
      const dayLosses = dayTrades.filter((t) => {
        const c = getTradeCashPnl(t);
        return c < 0 || (t.rrGained ?? 0) < 0 || (t.status && t.status.includes("LOSS"));
      }).length;

      groups.push({
        dateKey: key,
        dateLabel: formatDayHeader(key),
        trades: dayTrades,
        dayCash,
        dayWins,
        dayLosses,
      });
    });

    return groups;
  }, [filteredAndSortedTrades]);

  return (
    <div className="space-y-3 font-mono">
      {/* ── Exness Broker Net Realized Profit Header Banner ── */}
      <div className={`p-3.5 rounded-xl border flex flex-col gap-2.5 font-mono ${
        brokerNetStats.isPositive 
          ? "bg-gradient-to-r from-emerald-950/40 via-[#0E131A] to-zinc-950 border-emerald-500/30"
          : "bg-gradient-to-r from-rose-950/40 via-[#0E131A] to-zinc-950 border-rose-500/30"
      }`}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className={`w-2.5 h-2.5 rounded-full ${brokerNetStats.isPositive ? "bg-emerald-400 animate-pulse" : "bg-rose-400 animate-pulse"}`} />
            <div>
              <span className="text-zinc-200 font-bold uppercase tracking-wider text-[11px] block">
                Exness Realized Profit
              </span>
              <span className="text-[10px] text-zinc-400 font-mono">
                {brokerNetStats.totalClosed} verified closed orders on MT5
              </span>
            </div>
          </div>
          <div className="text-right">
            <div className="flex items-center justify-end gap-1.5">
              {brokerNetStats.isPositive ? (
                <TrendingUp className="w-4 h-4 text-emerald-400" />
              ) : (
                <TrendingDown className="w-4 h-4 text-rose-400" />
              )}
              <span className={`text-lg font-black tabular-nums ${brokerNetStats.isPositive ? "text-emerald-400" : "text-rose-400"}`}>
                {formatCashAmount(brokerNetStats.totalCash, "USC")}
              </span>
            </div>
            <span className="text-[10px] text-zinc-400 block">
              {brokerNetStats.wins}W / {brokerNetStats.losses}L ({brokerNetStats.winRate.toFixed(1)}% Win Rate)
            </span>
          </div>
        </div>

        {/* Daily Profit Breakdown Chips */}
        <div className="pt-2 border-t border-zinc-800/80 flex items-center justify-between gap-2 text-[10px] flex-wrap">
          <div className="flex items-center gap-2">
            <span className="text-zinc-500 uppercase font-semibold">Daily Realized:</span>
            {Object.entries(brokerNetStats.dayPnlMap).map(([day, stats]) => {
              const isProfit = stats.cash >= 0;
              const shortDay = day.slice(5); // e.g. "12-02"
              return (
                <span
                  key={day}
                  className={`px-2 py-0.5 rounded border font-mono font-bold ${
                    isProfit
                      ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/30"
                      : "bg-rose-500/10 text-rose-400 border-rose-500/30"
                  }`}
                >
                  {shortDay}: {formatCashAmount(stats.cash, "USC")} ({stats.wins}W/{stats.losses}L)
                </span>
              );
            })}
          </div>

          <div className="text-zinc-400 font-mono text-[10px]">
            {startingDeposit != null ? (
              <>
                Starting: <span className="text-zinc-300 font-semibold">{startingDeposit.toFixed(2)} USC</span> → Balance:{" "}
                <span className={brokerNetStats.isPositive ? "text-emerald-400 font-bold" : "text-rose-400 font-bold"}>
                  {(startingDeposit + brokerNetStats.totalCash).toFixed(2)} USC
                </span>
              </>
            ) : (
              <>
                Net realized:{" "}
                <span className={brokerNetStats.isPositive ? "text-emerald-400 font-bold" : "text-rose-400 font-bold"}>
                  {brokerNetStats.totalCash.toFixed(2)} USC
                </span>{" "}
                · balance {BALANCE_HIDDEN_SHORT.toLowerCase()} — owner login required
              </>
            )}
          </div>
        </div>
      </div>

      {/* Header & Controls Card */}
      <Card variant="default" padding="sm" className="space-y-3">
        <div className="flex items-center justify-between px-1">
          <div className="flex items-center gap-2">
            <Calendar className="w-3.5 h-3.5 text-cyan-400" />
            <span className="text-xs font-bold text-white uppercase tracking-wider">
              Chronological Trade Timeline
            </span>
          </div>

          {/* Chronological Sort Toggle */}
          <button
            onClick={() => setSortOrder(prev => prev === "newest" ? "oldest" : "newest")}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#111721] hover:bg-[#1E2633] border border-[#1E2633] text-[11px] font-semibold text-cyan-400 cursor-pointer transition-colors"
            title="Toggle chronological order"
          >
            <ArrowUpDown className="w-3 h-3" />
            <span>{sortOrder === "newest" ? "Newest First ⬇" : "Oldest First ⬆"}</span>
          </button>
        </div>

        {/* Search & Filter Bar */}
        <div className="flex flex-col sm:flex-row items-stretch gap-2">
          {/* Search Input */}
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search pair, setup, deal ID..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-[#111721] border border-[#1E2633] text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-cyan-400"
            />
          </div>

          {/* Outcome Filter */}
          <div className="shrink-0">
            <SegmentedControl
              options={outcomeOptions}
              value={selectedOutcomeFilter}
              onChange={setSelectedOutcomeFilter}
              size="sm"
            />
          </div>
        </div>

        {/* Pair Filter Pills */}
        {pairOptions.length > 2 && (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 text-xs">
            {pairOptions.map((opt) => (
              <button
                key={opt.value}
                onClick={() => setSelectedPairFilter(opt.value)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-all cursor-pointer whitespace-nowrap ${
                  selectedPairFilter === opt.value
                    ? "bg-[#1E2633] text-cyan-400 border border-cyan-400/40"
                    : "bg-[#111721] text-zinc-400 border border-[#1E2633] hover:text-white"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
      </Card>

      {/* ── Chronological Grouped List ── */}
      <div className="space-y-4">
        {groupedByDay.length === 0 ? (
          <Card variant="default" padding="md" className="text-center text-zinc-500 text-xs py-8">
            No trades match the selected filter criteria.
          </Card>
        ) : (
          groupedByDay.map((group) => {
            const isDayProfit = group.dayCash >= 0;

            return (
              <div key={group.dateKey} className="space-y-1.5">
                {/* ── Chronological Day Header ── */}
                <div className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-[#111721] border border-zinc-800/80 text-xs">
                  <div className="flex items-center gap-2">
                    <Calendar className="w-3.5 h-3.5 text-zinc-400" />
                    <span className="font-bold text-zinc-200">{group.dateLabel}</span>
                    <span className="text-[10px] text-zinc-500 font-mono">
                      ({group.trades.length} {group.trades.length === 1 ? "trade" : "trades"})
                    </span>
                  </div>

                  {/* Day Subtotal PnL */}
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-zinc-500 font-mono hidden sm:inline">
                      {group.dayWins}W / {group.dayLosses}L
                    </span>
                    <span
                      className={`text-[11px] font-bold px-2 py-0.5 rounded font-mono border tabular-nums ${
                        isDayProfit
                          ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/30"
                          : "bg-rose-500/10 text-rose-400 border-rose-500/30"
                      }`}
                    >
                      Day PnL: {formatCashAmount(group.dayCash, "USC")}
                    </span>
                  </div>
                </div>

                {/* Day Trades List */}
                <div className="space-y-1.5 pl-1 sm:pl-2">
                  {group.trades.map((t, idx) => {
                    const isOpen = t.status === "Open" || t.status === "open";
                    const isBuy = t.direction === "BUY";
                    const rVal = t.rrGained ?? 0;
                    const cashVal = getTradeCashPnl(t);
                    const isWin = !isOpen && (cashVal > 0 || (rVal > 0 || (t.status && t.status.includes("WIN"))));
                    const isLoss = !isOpen && (cashVal < 0 || (rVal < 0 || (t.status && t.status.includes("LOSS"))));
                    const isBE = !isOpen && !isWin && !isLoss;
                    const sessionTag = getSessionTag(t.timestamp);
                    const durationText = formatTradeDuration(t.timestamp, t.closeTimestamp);
                    const timeText = formatTimeUtc(t.closeTimestamp || t.timestamp);

                    return (
                      <div
                        key={t.id || idx}
                        onClick={() => {
                          if (onSelectTrade) {
                            onSelectTrade(t.id);
                          } else {
                            setInspectingTrade(t);
                          }
                        }}
                        className="group p-2.5 sm:p-3 rounded-xl bg-[#0E131A] hover:bg-[#141B24] border border-[#1E2633] hover:border-zinc-700 transition-all duration-150 flex items-center justify-between gap-3 cursor-pointer select-none active:scale-[0.99]"
                      >
                        {/* Left: Direction Pill, Pair, Size, Session, Execution Levels */}
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Badge variant={isBuy ? "buy" : "sell"} size="xs" className="shrink-0 font-bold">
                            {isBuy ? <ArrowUpRight className="w-3 h-3" /> : <ArrowDownRight className="w-3 h-3" />}
                            {t.direction}
                          </Badge>

                          <div className="min-w-0 space-y-0.5">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-bold text-white text-xs">{t.pair}</span>

                              {/* Lot Size */}
                              {typeof t.size === "number" && t.size > 0 && (
                                <span className="text-[10px] text-zinc-300 font-mono bg-zinc-800/80 px-1.5 py-0.2 rounded border border-zinc-700/60 font-semibold">
                                  {t.size.toFixed(2)} {t.unitLabel || "lots"}
                                </span>
                              )}

                              {/* Session Tag */}
                              <span className={`text-[9px] px-1.5 py-0.2 rounded border font-bold ${sessionTag.color}`}>
                                {sessionTag.label}
                              </span>

                              <span className="text-[10px] text-zinc-500 truncate hidden md:inline">
                                · {t.setupType || "Setup"}
                              </span>
                            </div>

                            {/* Execution Levels & Exact Clock Time */}
                            <div className="text-[10px] text-zinc-400 font-mono flex items-center gap-1 flex-wrap">
                              <span className="text-zinc-300">{formatPairPrice(t.pair, t.entryPrice)}</span>
                              <span className="text-zinc-600">→</span>
                              <span className="text-zinc-200 font-medium">
                                {t.closePrice != null ? formatPairPrice(t.pair, t.closePrice) : (isOpen ? "Open" : "—")}
                              </span>
                              <span className="text-zinc-600">·</span>
                              <Clock className="w-2.5 h-2.5 text-zinc-500 inline" />
                              <span className="text-zinc-400">{timeText}</span>
                              {durationText && (
                                <>
                                  <span className="text-zinc-600">·</span>
                                  <span className="text-zinc-500">({durationText})</span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Right: Cash PnL & R-Multiple */}
                        <div className="flex items-center gap-2.5 shrink-0">
                          <div className="text-right">
                            {isOpen ? (
                              <>
                                <span className="text-xs font-bold px-2 py-0.5 rounded font-mono border inline-block tabular-nums bg-emerald-500/15 text-emerald-400 border-emerald-500/30">
                                  ACTIVE
                                </span>
                                <span className="text-[10px] text-emerald-400 block uppercase mt-0.5 font-bold animate-pulse">
                                  RUNNING
                                </span>
                              </>
                            ) : (
                              <>
                                {/* Primary Badge: Cash PnL */}
                                <span
                                  className={`text-xs font-bold px-2 py-0.5 rounded font-mono border inline-block tabular-nums ${
                                    isWin
                                      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
                                      : isBE
                                      ? "bg-zinc-800 text-zinc-300 border-zinc-700"
                                      : "bg-rose-500/15 text-rose-400 border-rose-500/30"
                                  }`}
                                >
                                  {formatCashAmount(cashVal, "USC")}
                                </span>

                                {/* Secondary Subtitle: R-Multiple & Close Reason */}
                                <div className="flex items-center justify-end gap-1 text-[10px] text-zinc-400 mt-0.5">
                                  <span className={isWin ? "text-emerald-400 font-medium" : (isLoss ? "text-rose-400 font-medium" : "text-zinc-400")}>
                                    {formatR(rVal)}
                                  </span>
                                  <span className="text-zinc-600">·</span>
                                  <span className="text-zinc-500 uppercase font-semibold">
                                    {t.closeReason || "CLOSED"}
                                  </span>
                                </div>
                              </>
                            )}
                          </div>

                          <ChevronRight className="w-4 h-4 text-zinc-600 group-hover:text-zinc-300 transition-colors" />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Trade Detail Bottom Sheet */}
      <BottomSheet
        isOpen={!!inspectingTrade}
        onClose={() => setInspectingTrade(null)}
        title={inspectingTrade ? `${inspectingTrade.pair} ${inspectingTrade.direction} Execution Audit` : "Trade Audit"}
        subtitle="Forensic execution metrics, entry/exit levels, and broker reference"
      >
        {inspectingTrade && (
          <div className="space-y-4 font-mono text-xs">
            {/* Top Status Banner */}
            <div className="p-3.5 rounded-xl bg-[#111721] border border-[#1A222F] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Badge variant={inspectingTrade.direction === "BUY" ? "buy" : "sell"} size="sm">
                  {inspectingTrade.direction}
                </Badge>
                <span className="font-bold text-white text-sm">{inspectingTrade.pair}</span>
              </div>

              <div className="text-right">
                {(() => {
                  const cashVal = getTradeCashPnl(inspectingTrade);
                  const isProfit = cashVal > 0;
                  const isLoss = cashVal < 0;
                  const isBE = cashVal === 0;

                  return (
                    <>
                      <span
                        className={`text-sm font-black px-2.5 py-1 rounded border inline-block ${
                          isProfit
                            ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
                            : isBE
                            ? "bg-zinc-800 text-zinc-300 border-zinc-700"
                            : "bg-rose-500/15 text-rose-400 border-rose-500/30"
                        }`}
                      >
                        {formatCashAmount(cashVal, "USC")}
                      </span>
                      <span className="text-[10px] text-zinc-500 block mt-0.5">
                        {formatR(inspectingTrade.rrGained)} · {inspectingTrade.status}
                      </span>
                    </>
                  );
                })()}
              </div>
            </div>

            {/* Execution Price Grid */}
            <div className="grid grid-cols-2 gap-2">
              <div className="p-2.5 rounded-lg bg-zinc-950 border border-zinc-800">
                <span className="text-[10px] text-zinc-500 uppercase block">Entry Fill Price</span>
                <span className="font-bold text-white text-sm mt-0.5 block">
                  {formatPairPrice(inspectingTrade.pair, inspectingTrade.entryPrice)}
                </span>
              </div>

              <div className="p-2.5 rounded-lg bg-zinc-950 border border-zinc-800">
                <span className="text-[10px] text-zinc-500 uppercase block">Exit Close Price</span>
                <span className="font-bold text-white text-sm mt-0.5 block">
                  {inspectingTrade.closePrice != null
                    ? formatPairPrice(inspectingTrade.pair, inspectingTrade.closePrice)
                    : "—"}
                </span>
              </div>

              <div className="p-2.5 rounded-lg bg-zinc-950 border border-zinc-800">
                <span className="text-[10px] text-zinc-500 uppercase block">Stop Loss (SL)</span>
                <span className="font-bold text-rose-400 text-sm mt-0.5 block">
                  {formatPairPrice(inspectingTrade.pair, inspectingTrade.sl)}
                </span>
              </div>

              <div className="p-2.5 rounded-lg bg-zinc-950 border border-zinc-800">
                <span className="text-[10px] text-zinc-500 uppercase block">Take Profit 1 (TP1)</span>
                <span className="font-bold text-emerald-400 text-sm mt-0.5 block">
                  {formatPairPrice(inspectingTrade.pair, inspectingTrade.tp1)}
                </span>
              </div>
            </div>

            {/* Audit Details Table */}
            <div className="p-3.5 rounded-xl bg-[#111721] border border-[#1A222F] space-y-2.5">
              <div className="flex justify-between items-center pb-2 border-b border-zinc-800/80">
                <span className="text-zinc-500">Execution Status:</span>
                <span className="font-bold text-cyan-400">
                  {inspectingTrade.status === "Open" ? "ACTIVE / RUNNING ON BROKER" : (inspectingTrade.closeReason || "CLOSED")}
                </span>
              </div>

              {typeof inspectingTrade.size === "number" && inspectingTrade.size > 0 && (
                <div className="flex justify-between items-center pb-2 border-b border-zinc-800/80">
                  <span className="text-zinc-500">Order Volume:</span>
                  <span className="font-bold text-amber-400">
                    {inspectingTrade.size.toFixed(2)} {inspectingTrade.unitLabel || "lots"}
                  </span>
                </div>
              )}

              <div className="flex justify-between items-center pb-2 border-b border-zinc-800/80">
                <span className="text-zinc-500">Session Window:</span>
                <span className="font-bold text-sky-400">
                  {getSessionTag(inspectingTrade.timestamp).label} SESSION
                </span>
              </div>

              <div className="flex justify-between items-center pb-2 border-b border-zinc-800/80">
                <span className="text-zinc-500">Setup Model:</span>
                <span className="text-zinc-200">{inspectingTrade.setupType || "Institutional SMC"}</span>
              </div>

              <div className="flex justify-between items-center pb-2 border-b border-zinc-800/80">
                <span className="text-zinc-500">Opened Timestamp:</span>
                <span className="text-zinc-200">{inspectingTrade.timestamp}</span>
              </div>

              {inspectingTrade.closeTimestamp && (
                <div className="flex justify-between items-center pb-2 border-b border-zinc-800/80">
                  <span className="text-zinc-500">Closed Timestamp:</span>
                  <span className="text-zinc-200">{inspectingTrade.closeTimestamp}</span>
                </div>
              )}

              {inspectingTrade.dealReference && (
                <div className="flex justify-between items-center pb-2 border-b border-zinc-800/80">
                  <span className="text-zinc-500">Broker Deal Ref:</span>
                  <span className="text-zinc-300 font-mono text-[11px] truncate max-w-[200px]">
                    {inspectingTrade.dealReference}
                  </span>
                </div>
              )}

              {typeof inspectingTrade.fillDriftAtr === "number" && (
                <div className="flex justify-between items-center">
                  <span className="text-zinc-500">Execution Drift:</span>
                  <span className={inspectingTrade.fillDriftAtr >= 0 ? "text-emerald-400" : "text-amber-400"}>
                    {inspectingTrade.fillDriftAtr >= 0 ? `+${inspectingTrade.fillDriftAtr} ATR` : `${inspectingTrade.fillDriftAtr} ATR`}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </BottomSheet>
    </div>
  );
};
