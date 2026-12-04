import React, { useEffect, useRef, useState, useCallback } from "react";
import {
  createChart,
  CandlestickSeries,
  ColorType,
  LineStyle,
  type IPriceLine,
} from "lightweight-charts";

interface LiveCandleChartProps {
  pair: string;
  timeframe?: "M15" | "H1" | "H4";
  onTimeframeChange?: (tf: "M15" | "H1" | "H4") => void;
  entryPrice?: number | null;
  slPrice?: number | null;
  tpPrice?: number | null;
  tp2Price?: number | null;
  sweepPrice?: number | null;
  dealId?: string | null;
}

const API_BASE_URL = import.meta.env.VITE_API_URL || "https://smc-scanner-backend.onrender.com";

export function LiveCandleChart({
  pair,
  timeframe = "M15",
  onTimeframeChange,
  entryPrice,
  slPrice,
  tpPrice,
  tp2Price,
  sweepPrice,
  dealId,
}: LiveCandleChartProps) {
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<any>(null);
  const seriesRef = useRef<any>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const hasFittedRef = useRef<boolean>(false);
  const [candlesLoading, setCandlesLoading] = useState(true);
  const [candleCount, setCandleCount] = useState(0);

  // Synchronize price lines cleanly without duplicates
  const syncPriceLines = useCallback(() => {
    if (!seriesRef.current) return;

    // Clean up existing price lines first
    for (const pl of priceLinesRef.current) {
      try {
        seriesRef.current.removePriceLine(pl);
      } catch {
        // Safe ignore
      }
    }
    priceLinesRef.current = [];

    // Create fresh price lines
    if (entryPrice && entryPrice > 0) {
      const pl = seriesRef.current.createPriceLine({
        price: entryPrice,
        color: "#38BDF8",
        lineWidth: 2,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: "ENTRY",
      });
      priceLinesRef.current.push(pl);
    }
    if (slPrice && slPrice > 0) {
      const pl = seriesRef.current.createPriceLine({
        price: slPrice,
        color: "#F43F5E",
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: "STOP LOSS",
      });
      priceLinesRef.current.push(pl);
    }
    if (tpPrice && tpPrice > 0) {
      const pl = seriesRef.current.createPriceLine({
        price: tpPrice,
        color: "#10B981",
        lineWidth: 1.5,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: "TP1 (50% BE)",
      });
      priceLinesRef.current.push(pl);
    }
    if (tp2Price && tp2Price > 0) {
      const pl = seriesRef.current.createPriceLine({
        price: tp2Price,
        color: "#059669",
        lineWidth: 2,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: "TP2 (RUNNER)",
      });
      priceLinesRef.current.push(pl);
    }
    if (sweepPrice && sweepPrice > 0) {
      const pl = seriesRef.current.createPriceLine({
        price: sweepPrice,
        color: "#F59E0B",
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: "SWEEP",
      });
      priceLinesRef.current.push(pl);
    }
  }, [entryPrice, slPrice, tpPrice, tp2Price, sweepPrice]);

  // Initialize Lightweight-Chart container
  useEffect(() => {
    if (!chartContainerRef.current) return;

    // Clean up previous chart instance
    if (chartRef.current) {
      chartRef.current.remove();
      chartRef.current = null;
    }

    const container = chartContainerRef.current;
    const width = container.clientWidth || 600;
    const height = 300;

    const chart = createChart(container, {
      width,
      height,
      layout: {
        background: { type: ColorType.Solid, color: "#0B0E14" },
        textColor: "#71717A",
        fontSize: 11,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: "rgba(39, 39, 42, 0.4)", style: LineStyle.Dotted },
        horzLines: { color: "rgba(39, 39, 42, 0.4)", style: LineStyle.Dotted },
      },
      crosshair: {
        vertLine: { color: "#10B981", width: 1, style: LineStyle.Dashed, labelBackgroundColor: "#10B981" },
        horzLine: { color: "#10B981", width: 1, style: LineStyle.Dashed, labelBackgroundColor: "#10B981" },
      },
      timeScale: {
        borderColor: "rgba(39, 39, 42, 0.8)",
        timeVisible: true,
        secondsVisible: false,
      },
      rightPriceScale: {
        borderColor: "rgba(39, 39, 42, 0.8)",
        scaleMargins: {
          top: 0.1,
          bottom: 0.1,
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

    // Handle responsive resize
    const handleResize = () => {
      if (chartContainerRef.current && chartRef.current) {
        chartRef.current.applyOptions({ width: chartContainerRef.current.clientWidth });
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
      if (chartRef.current) {
        chartRef.current.remove();
        chartRef.current = null;
      }
    };
  }, []);

  // Reset fitted state when pair or timeframe changes
  useEffect(() => {
    hasFittedRef.current = false;
  }, [pair, timeframe]);

  // Update price lines when levels change
  useEffect(() => {
    syncPriceLines();
  }, [syncPriceLines]);

  // Fetch candles when pair or timeframe changes
  useEffect(() => {
    let isCancelled = false;
    setCandlesLoading(true);

    async function fetchCandleData() {
      try {
        const tfParam = timeframe === "H1" ? "H1" : timeframe === "H4" ? "H4" : "M15";
        const encodedPair = encodeURIComponent(pair);
        const res = await fetch(`${API_BASE_URL}/api/candles/${encodedPair}/${tfParam}`);
        if (!res.ok) throw new Error("Candle fetch failed");
        const data = await res.json();

        if (!isCancelled && Array.isArray(data) && data.length > 0 && seriesRef.current) {
          // Format into lightweight-charts candlestick format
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
        if (!isCancelled) setCandlesLoading(false);
      }
    }

    fetchCandleData();
    const iv = setInterval(fetchCandleData, 15000); // 15s refresh for live candle updates

    return () => {
      isCancelled = true;
      clearInterval(iv);
    };
  }, [pair, timeframe, syncPriceLines]);

  return (
    <div className="w-full bg-[#0B0E14] rounded-2xl border border-zinc-800/80 p-3 sm:p-4 space-y-3 font-mono">
      {/* Chart Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-2.5">
        <div className="flex items-center gap-2 min-w-0 shrink-0">
          <span className="font-bold text-white text-xs sm:text-sm whitespace-nowrap shrink-0">{pair}</span>
          <span className="text-[10px] text-emerald-400 font-semibold uppercase tracking-wider flex items-center gap-1.5 whitespace-nowrap px-2 py-0.5 rounded-full bg-emerald-950/40 border border-emerald-800/40 shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0"></span>
            Direct Feed
          </span>
          {dealId && (
            <span className="text-[10px] text-sky-400 font-mono font-medium px-2 py-0.5 rounded-full bg-sky-950/40 border border-sky-800/40 whitespace-nowrap shrink-0 hidden xs:inline-flex">
              Deal #{dealId.slice(0, 8)}
            </span>
          )}
          {candlesLoading && (
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping shrink-0"></span>
          )}
        </div>

        {/* Timeframe Selector Pills */}
        <div className="flex items-center gap-1 bg-zinc-950 p-1 rounded-xl border border-zinc-800 shrink-0">
          {(["M15", "H1", "H4"] as const).map((tf) => (
            <button
              key={tf}
              type="button"
              onClick={() => onTimeframeChange && onTimeframeChange(tf)}
              className={`px-2.5 py-0.5 rounded-lg text-[10px] font-bold whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                timeframe === tf
                  ? "bg-zinc-800 text-emerald-400 border border-zinc-700/60 shadow-sm"
                  : "text-zinc-500 hover:text-zinc-300"
              }`}
            >
              {tf}
            </button>
          ))}
        </div>
      </div>

      {/* Chart Canvas Container */}
      <div className="relative w-full h-[300px] overflow-hidden rounded-xl">
        <div ref={chartContainerRef} className="w-full h-full" />
        {candlesLoading && candleCount === 0 && (
          <div className="absolute inset-0 bg-zinc-950/80 backdrop-blur-xs flex items-center justify-center text-xs text-zinc-400 gap-2">
            <span className="w-4 h-4 rounded-full border-2 border-emerald-400 border-t-transparent animate-spin"></span>
            <span className="whitespace-nowrap">Streaming Live Price Action...</span>
          </div>
        )}
      </div>

      {/* Chart Bottom Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-zinc-400 pt-1">
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <span className="flex items-center gap-1 whitespace-nowrap shrink-0">
            <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0"></span> Bull Candle
          </span>
          <span className="flex items-center gap-1 whitespace-nowrap shrink-0">
            <span className="w-2 h-2 rounded-full bg-rose-400 shrink-0"></span> Bear Candle
          </span>
          {sweepPrice && (
            <span className="flex items-center gap-1 text-amber-400 whitespace-nowrap shrink-0">
              <span className="w-2 h-0.5 bg-amber-400 shrink-0"></span> Sweep Level ({sweepPrice})
            </span>
          )}
        </div>
        <span className="whitespace-nowrap shrink-0 text-zinc-500">{candleCount} Live Bars</span>
      </div>
    </div>
  );
}
