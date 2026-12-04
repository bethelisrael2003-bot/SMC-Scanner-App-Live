import React, { useEffect, useRef, useState, useCallback, useMemo } from "react";
import {
  createChart,
  CandlestickSeries,
  ColorType,
  LineStyle,
  CrosshairMode,
  type IPriceLine,
} from "lightweight-charts";
import {
  Maximize2,
  Minimize2,
  RotateCcw,
  ZoomIn,
  ZoomOut,
  ShieldCheck,
  Activity,
} from "lucide-react";

export type CandleTimeframe = "M1" | "M5" | "M15" | "M30" | "H1" | "H4" | "D1";

interface LiveCandleChartProps {
  pair: string;
  direction?: "BUY" | "SELL";
  timeframe?: CandleTimeframe;
  onTimeframeChange?: (tf: CandleTimeframe) => void;
  entryPrice?: number | null;
  slPrice?: number | null;
  tpPrice?: number | null;
  tp2Price?: number | null;
  sweepPrice?: number | null;
  dealId?: string | null;
  defaultHeight?: number;
}

const API_BASE_URL = import.meta.env.VITE_API_URL || "https://smc-scanner-backend.onrender.com";

const AVAILABLE_TIMEFRAMES: CandleTimeframe[] = ["M1", "M5", "M15", "M30", "H1", "H4", "D1"];

const TF_SECONDS: Record<CandleTimeframe, number> = {
  M1: 60,
  M5: 300,
  M15: 900,
  M30: 1800,
  H1: 3600,
  H4: 14400,
  D1: 86400,
};

export function LiveCandleChart({
  pair,
  direction = "BUY",
  timeframe = "M15",
  onTimeframeChange,
  entryPrice,
  slPrice,
  tpPrice,
  tp2Price,
  sweepPrice,
  dealId,
  defaultHeight = 340,
}: LiveCandleChartProps) {
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<any>(null);
  const seriesRef = useRef<any>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const livePriceLineRef = useRef<IPriceLine | null>(null);
  const lastCandleRef = useRef<any>(null);
  const prevPriceRef = useRef<number | null>(null);
  const hasFittedRef = useRef<boolean>(false);

  const [candlesLoading, setCandlesLoading] = useState(true);
  const [candleCount, setCandleCount] = useState(0);
  const [isExpanded, setIsExpanded] = useState(false);
  const [liveTick, setLiveTick] = useState<{
    price: number;
    direction: "up" | "down" | "flat";
    time?: number;
  } | null>(null);

  const [latestOhlc, setLatestOhlc] = useState<{
    open: number;
    high: number;
    low: number;
    close: number;
    time?: number;
  } | null>(null);

  const [hoveredOhlc, setHoveredOhlc] = useState<{
    open: number;
    high: number;
    low: number;
    close: number;
    time?: number;
  } | null>(null);

  // Determine if Stop Loss is moved to Break-Even at entry
  const isBreakevenLocked = useMemo(() => {
    if (!entryPrice || !slPrice) return false;
    const diff = Math.abs(entryPrice - slPrice);
    const threshold = pair.includes("JPY")
      ? 0.05
      : pair.includes("XAG")
      ? 0.05
      : pair.includes("XAU")
      ? 0.5
      : 0.0005;
    return diff <= threshold;
  }, [entryPrice, slPrice, pair]);

  // Synchronize price lines cleanly without duplicates or conflicting overlaps
  const syncPriceLines = useCallback(() => {
    if (!seriesRef.current) return;

    // Clean up any existing price lines first
    for (const pl of priceLinesRef.current) {
      try {
        seriesRef.current.removePriceLine(pl);
      } catch {
        // Safe ignore
      }
    }
    priceLinesRef.current = [];

    // Case 1: Stop Loss moved to Break-Even (Overlap Protection)
    if (isBreakevenLocked && entryPrice && entryPrice > 0) {
      const beTitle = direction === "SELL" ? "BE SHORT (SL @ ENTRY)" : "BE LONG (SL @ ENTRY)";
      const beLine = seriesRef.current.createPriceLine({
        price: entryPrice,
        color: "#38BDF8", // Cyan
        lineWidth: 2,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: beTitle,
      });
      priceLinesRef.current.push(beLine);
    } else {
      // Case 2: Normal Distinct Entry and Stop Loss
      if (entryPrice && entryPrice > 0) {
        const entryTitle = direction === "SELL" ? "SHORT ENTRY" : "LONG ENTRY";
        const entryLine = seriesRef.current.createPriceLine({
          price: entryPrice,
          color: "#38BDF8",
          lineWidth: 2,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: entryTitle,
        });
        priceLinesRef.current.push(entryLine);
      }
      if (slPrice && slPrice > 0) {
        const slLine = seriesRef.current.createPriceLine({
          price: slPrice,
          color: "#F43F5E",
          lineWidth: 2,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: "STOP LOSS",
        });
        priceLinesRef.current.push(slLine);
      }
    }

    // Take Profit 1 (Target)
    if (tpPrice && tpPrice > 0) {
      const tpLine = seriesRef.current.createPriceLine({
        price: tpPrice,
        color: "#10B981",
        lineWidth: 1.5,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: "TP1 (50% BE)",
      });
      priceLinesRef.current.push(tpLine);
    }

    // Take Profit 2 (Runner Target)
    if (tp2Price && tp2Price > 0) {
      const tp2Line = seriesRef.current.createPriceLine({
        price: tp2Price,
        color: "#059669",
        lineWidth: 2,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: "TP2 (RUNNER)",
      });
      priceLinesRef.current.push(tp2Line);
    }

    // Key SMC Liquidity Sweep Level
    if (sweepPrice && sweepPrice > 0) {
      const sweepLine = seriesRef.current.createPriceLine({
        price: sweepPrice,
        color: "#F59E0B",
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: "SWEEP",
      });
      priceLinesRef.current.push(sweepLine);
    }
  }, [entryPrice, slPrice, tpPrice, tp2Price, sweepPrice, isBreakevenLocked, direction]);

  // Height state: Standard vs Expanded
  const currentChartHeight = isExpanded ? 520 : defaultHeight;

  // Initialize Lightweight-Chart with full Exness gesture & scaling support
  useEffect(() => {
    if (!chartContainerRef.current) return;

    if (chartRef.current) {
      chartRef.current.remove();
      chartRef.current = null;
    }

    const container = chartContainerRef.current;
    const width = container.clientWidth || 600;

    const chart = createChart(container, {
      width,
      height: currentChartHeight,
      layout: {
        background: { type: ColorType.Solid, color: "#080B11" },
        textColor: "#94A3B8",
        fontSize: 11,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
        attributionLogo: false, // Turns off TradingView canvas watermark
      },
      grid: {
        vertLines: { color: "rgba(39, 39, 42, 0.35)", style: LineStyle.Dotted },
        horzLines: { color: "rgba(39, 39, 42, 0.35)", style: LineStyle.Dotted },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: "#38BDF8",
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: "#0284C7",
        },
        horzLine: {
          color: "#38BDF8",
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: "#0284C7",
        },
      },
      // Exness-grade touch, drag, and scale flexibility:
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true,
      },
      handleScale: {
        axisPressedMouseMove: {
          time: true,
          price: true, // Enables vertical price scale stretching/squashing
        },
        mouseWheel: true,
        pinch: true, // Two-finger pinch to zoom on touchscreens
      },
      timeScale: {
        rightOffset: 12, // Breathing room forward from current bar (Exness style)
        barSpacing: 8,
        minBarSpacing: 1.5,
        fixLeftEdge: false,
        lockVisibleTimeRangeOnResize: false,
        borderColor: "rgba(39, 39, 42, 0.8)",
        timeVisible: true,
        secondsVisible: false,
      },
      rightPriceScale: {
        autoScale: true,
        borderVisible: true,
        borderColor: "rgba(39, 39, 42, 0.8)",
        scaleMargins: {
          top: 0.15,
          bottom: 0.15,
        },
      },
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: "#10B981",
      downColor: "#F43F5E",
      borderVisible: false,
      wickUpColor: "#10B981",
      wickDownColor: "#F43F5E",
    });

    chartRef.current = chart;
    seriesRef.current = candleSeries;
    hasFittedRef.current = false;

    // Crosshair inspection for live OHLC legend
    chart.subscribeCrosshairMove((param) => {
      if (!param || !param.time || !param.seriesData) {
        setHoveredOhlc(null);
        return;
      }
      const data = param.seriesData.get(candleSeries) as any;
      if (data && data.open !== undefined) {
        setHoveredOhlc({
          open: data.open,
          high: data.high,
          low: data.low,
          close: data.close,
          time: Number(param.time),
        });
      } else {
        setHoveredOhlc(null);
      }
    });

    // Handle responsive resize
    const handleResize = () => {
      if (chartContainerRef.current && chartRef.current) {
        chartRef.current.applyOptions({
          width: chartContainerRef.current.clientWidth,
          height: currentChartHeight,
        });
      }
    };
    window.addEventListener("resize", handleResize);

    return () => {
      window.removeEventListener("resize", handleResize);
      for (const pl of priceLinesRef.current) {
        try {
          if (seriesRef.current) seriesRef.current.removePriceLine(pl);
        } catch {
          // ignore
        }
      }
      priceLinesRef.current = [];
      if (livePriceLineRef.current && seriesRef.current) {
        try {
          seriesRef.current.removePriceLine(livePriceLineRef.current);
        } catch {}
        livePriceLineRef.current = null;
      }
      if (chartRef.current) {
        chartRef.current.remove();
        chartRef.current = null;
      }
    };
  }, [currentChartHeight]);

  // Reset fitted state when pair or timeframe changes
  useEffect(() => {
    hasFittedRef.current = false;
    lastCandleRef.current = null;
  }, [pair, timeframe]);

  // Update price lines when levels or direction change
  useEffect(() => {
    syncPriceLines();
  }, [syncPriceLines]);

  // Quick Action: Auto-Fit / Reset Scale to current prices
  const handleResetScale = useCallback(() => {
    if (chartRef.current) {
      chartRef.current.timeScale().resetTimeScale();
      chartRef.current.timeScale().fitContent();
      chartRef.current.priceScale("right").applyOptions({ autoScale: true });
    }
  }, []);

  // Quick Action: Zoom In / Zoom Out
  const handleZoom = useCallback((dir: "in" | "out") => {
    if (!chartRef.current) return;
    const timeScale = chartRef.current.timeScale();
    const currentSpacing = timeScale.options().barSpacing || 8;
    const newSpacing = dir === "in" ? currentSpacing * 1.3 : currentSpacing * 0.75;
    timeScale.applyOptions({ barSpacing: Math.max(2, Math.min(50, newSpacing)) });
  }, []);

  // Primary Candle Fetch (loads base history from broker)
  const fetchCandleData = useCallback(async () => {
    try {
      const encodedPair = encodeURIComponent(pair);
      const res = await fetch(`${API_BASE_URL}/api/candles/${encodedPair}/${timeframe}`);
      if (!res.ok) return;
      const data = await res.json();

      if (Array.isArray(data) && data.length > 0 && seriesRef.current) {
        const formatted = data
          .map((c: any) => ({
            time: Number(c.time),
            open: Number(c.open),
            high: Number(c.high),
            low: Number(c.low),
            close: Number(c.close),
          }))
          .sort((a, b) => a.time - b.time);

        // Deduplicate timestamps
        const unique: any[] = [];
        const seen = new Set();
        for (const item of formatted) {
          if (!seen.has(item.time)) {
            seen.add(item.time);
            unique.push(item);
          }
        }

        seriesRef.current.setData(unique);
        setCandleCount(unique.length);

        if (unique.length > 0) {
          const last = unique[unique.length - 1];
          lastCandleRef.current = { ...last };
          setLatestOhlc(last);
        }

        // Only fit on initial load/timeframe change to avoid resetting user's manual pan/zoom
        if (!hasFittedRef.current && chartRef.current) {
          chartRef.current.timeScale().fitContent();
          hasFittedRef.current = true;
        }

        // Re-sync price lines cleanly
        syncPriceLines();
      }
    } catch (err) {
      console.error("[CANDLE CHART] Error loading candles:", err);
    } finally {
      setCandlesLoading(false);
    }
  }, [pair, timeframe, syncPriceLines]);

  // Initial fetch and 20s background candle synchronization
  useEffect(() => {
    setCandlesLoading(true);
    fetchCandleData();

    // 20s sync to reconcile closed candle bodies with Exness official bar aggregates
    const syncIv = setInterval(fetchCandleData, 20000);
    return () => clearInterval(syncIv);
  }, [fetchCandleData]);

  // ═══════════════════════════════════════════════════════════════════════════
  // HIGH-FREQUENCY REAL-TIME BROKER TICK ENGINE (1.5s HEARTBEAT)
  // Powers live moving candles, dynamic wicks, and real-time tick pulsation
  // ═══════════════════════════════════════════════════════════════════════════
  useEffect(() => {
    let isCancelled = false;

    async function pollLiveTick() {
      if (isCancelled || !seriesRef.current) return;

      try {
        const encodedPair = encodeURIComponent(pair);
        const res = await fetch(`${API_BASE_URL}/api/tick/${encodedPair}`);
        if (!res.ok) return;
        const tickData = await res.json();
        if (isCancelled || !seriesRef.current) return;

        const currentPrice = Number(tickData.bid ?? tickData.mid);
        if (!currentPrice || Number.isNaN(currentPrice)) return;

        // Calculate tick direction for UI pulsation
        let tickDir: "up" | "down" | "flat" = "flat";
        if (prevPriceRef.current !== null) {
          if (currentPrice > prevPriceRef.current) tickDir = "up";
          else if (currentPrice < prevPriceRef.current) tickDir = "down";
        }
        prevPriceRef.current = currentPrice;

        setLiveTick({
          price: currentPrice,
          direction: tickDir,
          time: tickData.time,
        });

        // Update / create live price line on chart axis
        if (!livePriceLineRef.current && seriesRef.current) {
          livePriceLineRef.current = seriesRef.current.createPriceLine({
            price: currentPrice,
            color: "#38BDF8",
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: "LIVE BID",
          });
        } else if (livePriceLineRef.current) {
          livePriceLineRef.current.applyOptions({
            price: currentPrice,
            color: tickDir === "up" ? "#10B981" : tickDir === "down" ? "#F43F5E" : "#38BDF8",
            title: `BID ${currentPrice}`,
          });
        }

        // Live in-progress candle formation & real-time movement
        const tfDuration = TF_SECONDS[timeframe] || 900;
        const tickTime = Number(tickData.time) || Math.floor(Date.now() / 1000);
        const candleSlotTime = Math.floor(tickTime / tfDuration) * tfDuration;

        if (lastCandleRef.current) {
          if (lastCandleRef.current.time === candleSlotTime) {
            // Update current active candle in real time (moves body & wicks continuously)
            const updatedCandle = {
              time: candleSlotTime,
              open: lastCandleRef.current.open,
              high: Math.max(lastCandleRef.current.high, currentPrice),
              low: Math.min(lastCandleRef.current.low, currentPrice),
              close: currentPrice,
            };
            lastCandleRef.current = updatedCandle;
            seriesRef.current.update(updatedCandle);
            setLatestOhlc(updatedCandle);
          } else if (candleSlotTime > lastCandleRef.current.time) {
            // New candle period has opened! Spawn next candle seamlessly
            const newCandle = {
              time: candleSlotTime,
              open: currentPrice,
              high: currentPrice,
              low: currentPrice,
              close: currentPrice,
            };
            lastCandleRef.current = newCandle;
            seriesRef.current.update(newCandle);
            setLatestOhlc(newCandle);
            setCandleCount((prev) => prev + 1);
          }
        }
      } catch {
        // Safe ignore non-blocking network tick hiccups
      }
    }

    pollLiveTick();
    const tickInterval = setInterval(pollLiveTick, 1500); // 1.5s high-frequency tick pulse

    return () => {
      isCancelled = true;
      clearInterval(tickInterval);
    };
  }, [pair, timeframe]);

  const activeOhlc = hoveredOhlc || latestOhlc;
  const priceChange = activeOhlc ? activeOhlc.close - activeOhlc.open : 0;
  const priceChangePct = activeOhlc && activeOhlc.open > 0 ? (priceChange / activeOhlc.open) * 100 : 0;
  const isUp = priceChange >= 0;

  return (
    <div className="w-full bg-[#080B11] rounded-2xl border border-zinc-800/80 p-3 sm:p-4 space-y-2.5 font-mono shadow-xl select-none">
      {/* ── Top Header: Instrument & Status ── */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-2.5">
        <div className="flex items-center gap-2 min-w-0 shrink-0">
          <span className="font-black text-white text-sm sm:text-base tracking-tight whitespace-nowrap shrink-0">
            {pair}
          </span>
          <span
            className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-md whitespace-nowrap shrink-0 ${
              direction === "BUY"
                ? "bg-emerald-950/60 text-emerald-400 border border-emerald-800/40"
                : "bg-rose-950/60 text-rose-400 border border-rose-800/40"
            }`}
          >
            {direction}
          </span>

          {/* Real-time Ticking Indicator */}
          <span className="text-[10px] text-emerald-400 font-semibold uppercase tracking-wider flex items-center gap-1.5 whitespace-nowrap px-2 py-0.5 rounded-full bg-emerald-950/40 border border-emerald-800/40 shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0 animate-ping"></span>
            Live Exness Feed
          </span>

          {/* Live Price Pulsation Badge */}
          {liveTick && (
            <span
              className={`text-[11px] font-black font-mono px-2 py-0.5 rounded border whitespace-nowrap shrink-0 transition-colors duration-200 ${
                liveTick.direction === "up"
                  ? "bg-emerald-500/20 text-emerald-400 border-emerald-500/40 shadow-xs shadow-emerald-500/20"
                  : liveTick.direction === "down"
                  ? "bg-rose-500/20 text-rose-400 border-rose-500/40 shadow-xs shadow-rose-500/20"
                  : "bg-zinc-900 text-zinc-200 border-zinc-700"
              }`}
            >
              {liveTick.price.toFixed(pair.includes("JPY") ? 3 : pair.includes("XAG") || pair.includes("XAU") ? 2 : 5)}{" "}
              {liveTick.direction === "up" ? "▲" : liveTick.direction === "down" ? "▼" : ""}
            </span>
          )}

          {isBreakevenLocked && (
            <span className="text-[10px] text-sky-400 font-semibold flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-950/40 border border-sky-800/40 whitespace-nowrap shrink-0">
              <ShieldCheck className="w-3 h-3 text-sky-400 shrink-0" />
              BE Protected
            </span>
          )}
        </div>

        {/* Viewport Control Tools: Expand Height & Auto-Scale */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={handleResetScale}
            title="Auto Fit Scale / Reset View"
            className="flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-medium bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800 transition-all cursor-pointer whitespace-nowrap"
          >
            <RotateCcw className="w-3 h-3 text-zinc-400" />
            <span className="hidden sm:inline">Fit</span>
          </button>
          <button
            type="button"
            onClick={() => handleZoom("in")}
            title="Zoom In"
            className="p-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800 transition-all cursor-pointer"
          >
            <ZoomIn className="w-3 h-3 text-zinc-400" />
          </button>
          <button
            type="button"
            onClick={() => handleZoom("out")}
            title="Zoom Out"
            className="p-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800 transition-all cursor-pointer"
          >
            <ZoomOut className="w-3 h-3 text-zinc-400" />
          </button>
          <button
            type="button"
            onClick={() => setIsExpanded(!isExpanded)}
            title={isExpanded ? "Collapse Height" : "Expand to Full Height"}
            className={`flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-bold transition-all cursor-pointer whitespace-nowrap ${
              isExpanded
                ? "bg-cyan-950 text-cyan-300 border border-cyan-700/60"
                : "bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800"
            }`}
          >
            {isExpanded ? (
              <>
                <Minimize2 className="w-3 h-3 text-cyan-400" />
                <span className="hidden sm:inline">Compact</span>
              </>
            ) : (
              <>
                <Maximize2 className="w-3 h-3 text-zinc-400" />
                <span className="hidden sm:inline">Expand</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* ── Sub-Bar: Exness Timeframe Switcher & Live OHLC HUD ── */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
        {/* Full Suite Exness Timeframe Pills */}
        <div className="flex items-center gap-1 bg-zinc-950/80 p-0.5 rounded-xl border border-zinc-800/80 overflow-x-auto shrink-0 max-w-full">
          {AVAILABLE_TIMEFRAMES.map((tf) => (
            <button
              key={tf}
              type="button"
              onClick={() => onTimeframeChange && onTimeframeChange(tf)}
              className={`px-2.5 py-0.5 rounded-lg font-bold whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                timeframe === tf
                  ? "bg-zinc-800 text-emerald-400 border border-zinc-700 shadow-sm"
                  : "text-zinc-500 hover:text-zinc-300"
              }`}
            >
              {tf}
            </button>
          ))}
        </div>

        {/* Live OHLC Tooltip Inspector (Exness Style) */}
        {activeOhlc && (
          <div className="flex items-center gap-2 text-[10px] bg-zinc-950/60 px-2 py-0.5 rounded-lg border border-zinc-800/50 shrink-0">
            <span className="text-zinc-500">O: <strong className="text-zinc-300">{activeOhlc.open}</strong></span>
            <span className="text-zinc-500">H: <strong className="text-zinc-300">{activeOhlc.high}</strong></span>
            <span className="text-zinc-500">L: <strong className="text-zinc-300">{activeOhlc.low}</strong></span>
            <span className="text-zinc-500">C: <strong className={isUp ? "text-emerald-400" : "text-rose-400"}>{activeOhlc.close}</strong></span>
            <span className={`font-bold ${isUp ? "text-emerald-400" : "text-rose-400"}`}>
              {isUp ? "+" : ""}{priceChange.toFixed(pair.includes("JPY") ? 2 : 4)} ({priceChangePct.toFixed(2)}%)
            </span>
          </div>
        )}
      </div>

      {/* ── Chart Canvas Container ── */}
      <div
        className="relative w-full overflow-hidden rounded-xl bg-[#050810] border border-zinc-900 transition-all duration-200"
        style={{ height: `${currentChartHeight}px` }}
      >
        <div ref={chartContainerRef} className="w-full h-full" />

        {candlesLoading && candleCount === 0 && (
          <div className="absolute inset-0 bg-[#050810]/85 backdrop-blur-xs flex items-center justify-center text-xs text-zinc-400 gap-2.5 z-10">
            <span className="w-4 h-4 rounded-full border-2 border-emerald-400 border-t-transparent animate-spin"></span>
            <span className="whitespace-nowrap font-mono text-zinc-300">
              Connecting Direct Exness Market Feed ({timeframe})...
            </span>
          </div>
        )}

        {/* Real-time Ticking Watermark Badge */}
        <div className="absolute top-2 left-2 flex items-center gap-1.5 pointer-events-none z-10 opacity-70">
          <span className="text-[9px] text-emerald-400/80 bg-black/60 px-2 py-0.5 rounded-full border border-emerald-500/20 flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span>
            Tick Engine Active
          </span>
        </div>

        {/* Gesture & Nav Hint Overlay for Mobile */}
        <div className="absolute bottom-2 right-2 flex items-center gap-1.5 pointer-events-none z-10 opacity-70 hover:opacity-100 transition-opacity">
          <span className="text-[9px] text-zinc-500 bg-black/60 px-1.5 py-0.5 rounded border border-zinc-800/60 hidden sm:inline-block">
            Pinch to Zoom · Drag Scale Vertically
          </span>
        </div>
      </div>

      {/* ── Chart Bottom Legend & Active Deal Status ── */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-zinc-400 pt-0.5">
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <span className="flex items-center gap-1 whitespace-nowrap shrink-0">
            <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0"></span> Bull Candle
          </span>
          <span className="flex items-center gap-1 whitespace-nowrap shrink-0">
            <span className="w-2 h-2 rounded-full bg-rose-400 shrink-0"></span> Bear Candle
          </span>
          {isBreakevenLocked ? (
            <span className="flex items-center gap-1 text-sky-400 whitespace-nowrap shrink-0 font-medium">
              <span className="w-2 h-0.5 bg-sky-400 shrink-0"></span> Breakeven Locked ({entryPrice})
            </span>
          ) : (
            <>
              {entryPrice && (
                <span className="flex items-center gap-1 text-sky-400 whitespace-nowrap shrink-0">
                  <span className="w-2 h-0.5 bg-sky-400 shrink-0"></span> Entry ({entryPrice})
                </span>
              )}
              {slPrice && (
                <span className="flex items-center gap-1 text-rose-400 whitespace-nowrap shrink-0">
                  <span className="w-2 h-0.5 bg-rose-400 shrink-0"></span> SL ({slPrice})
                </span>
              )}
            </>
          )}
          {tpPrice && (
            <span className="flex items-center gap-1 text-emerald-400 whitespace-nowrap shrink-0">
              <span className="w-2 h-0.5 bg-emerald-400 shrink-0"></span> TP1 ({tpPrice})
            </span>
          )}
          {tp2Price && (
            <span className="flex items-center gap-1 text-emerald-600 whitespace-nowrap shrink-0">
              <span className="w-2 h-0.5 bg-emerald-600 shrink-0"></span> TP2 ({tp2Price})
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 text-zinc-500 shrink-0">
          {dealId && <span className="font-mono text-zinc-400">Deal #{dealId.slice(0, 8)}</span>}
          <span>•</span>
          <span>{candleCount} Live Bars</span>
        </div>
      </div>
    </div>
  );
}
