import React, { useState } from "react";
import { ShieldCheck, AlertTriangle, Lock, XCircle, ArrowUpRight, ArrowDownRight } from "lucide-react";
import { Card, Badge, Button, Modal, formatUSD } from "./ui";

export interface ActivePosition {
  dealId: string;
  pair: string;
  direction: "BUY" | "SELL";
  size: number;
  entryPrice: number;
  stopLevel?: number;
  profitLevel?: number;
  upl: number;
  createdDateUTC?: string;
  broker?: string;
  unitLabel?: string;
}

export interface ActivePositionsHudProps {
  openPositions: ActivePosition[];
  onClosePosition: (dealId: string) => Promise<void>;
  onUpdateStop: (dealId: string, entryPrice: number, profitLevel?: number) => Promise<void>;
  isClosing?: boolean;
  isUpdatingBe?: boolean;
  onOpenPositionWorkstation?: (dealId: string) => void;
}

export const ActivePositionsHud: React.FC<ActivePositionsHudProps> = ({
  openPositions,
  onClosePosition,
  onUpdateStop,
  onOpenPositionWorkstation,
}) => {
  const [confirmClosePos, setConfirmClosePos] = useState<ActivePosition | null>(null);
  const [confirmBePos, setConfirmBePos] = useState<ActivePosition | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  if (!openPositions || openPositions.length === 0) {
    return null;
  }

  const handleCloseModal = () => {
    if (actionLoading) return;
    setConfirmClosePos(null);
    setConfirmBePos(null);
    setActionError(null);
  };

  const handleConfirmClose = async () => {
    if (!confirmClosePos) return;
    setActionLoading(true);
    setActionError(null);
    try {
      await onClosePosition(confirmClosePos.dealId);
      setConfirmClosePos(null);
    } catch (err: any) {
      console.error("[HUD] Error closing position:", err);
      setActionError(err.message || "Failed to close position at broker. Please retry.");
    } finally {
      setActionLoading(false);
    }
  };

  const handleConfirmBe = async () => {
    if (!confirmBePos) return;
    setActionLoading(true);
    setActionError(null);
    try {
      await onUpdateStop(confirmBePos.dealId, confirmBePos.entryPrice, confirmBePos.profitLevel);
      setConfirmBePos(null);
    } catch (err: any) {
      console.error("[HUD] Error moving stop to BE:", err);
      setActionError(err.message || "Failed to update stop on broker. Please retry.");
    } finally {
      setActionLoading(false);
    }
  };

  const totalFloatingPnl = openPositions.reduce((acc, p) => acc + (Number(p.upl) || 0), 0);

  return (
    <>
      <div className="space-y-3 font-mono">
        <div className="flex items-center justify-between text-xs px-1">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
            <span className="font-bold text-white uppercase tracking-wider">
              Live Broker Positions ({openPositions.length}/3 Concurrency)
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className={`text-xs font-bold font-mono ${totalFloatingPnl >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
              {totalFloatingPnl >= 0 ? `+${totalFloatingPnl.toFixed(2)}` : totalFloatingPnl.toFixed(2)} USC
            </span>
            <Badge variant="success" size="xs">{openPositions[0]?.broker || "Exness Real Cent"}</Badge>
          </div>
        </div>

        {openPositions.map((pos) => {
          const isProfit = Number(pos.upl) >= 0;
          const isBuy = pos.direction === "BUY";
          const unitLabel = pos.unitLabel || (pos.pair.includes("XAU") || pos.pair.includes("XAG") ? "Oz" : (pos.broker?.includes("Exness") ? "Lots" : "Units"));

          return (
            <Card
              key={pos.dealId}
              variant="highlight"
              padding="sm"
              interactive={!!onOpenPositionWorkstation}
              onClick={() => onOpenPositionWorkstation && onOpenPositionWorkstation(pos.dealId)}
              className="border-emerald-500/40 bg-gradient-to-r from-emerald-950/20 via-[#0E131A] to-emerald-950/20 cursor-pointer group"
              title="Inspect Live Deal Forensics"
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-1">
                {/* Left: Direction & Pair Info */}
                <div className="flex items-start sm:items-center gap-3">
                  <Badge variant={isBuy ? "buy" : "sell"} size="md" className="shrink-0 text-xs">
                    {isBuy ? <ArrowUpRight className="w-3.5 h-3.5" /> : <ArrowDownRight className="w-3.5 h-3.5" />}
                    {pos.direction}
                  </Badge>

                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-bold text-white tracking-tight group-hover:text-emerald-300 transition-colors">
                        {pos.pair}
                      </span>
                      <span className="text-xs text-zinc-400">
                        {pos.size} {unitLabel}
                      </span>
                      <span className="text-[10px] text-emerald-400/80 font-sans hidden sm:inline group-hover:underline">
                        Inspect Telemetry →
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-400 flex flex-wrap items-center gap-2 mt-0.5">
                      <span>Entry: <strong className="text-zinc-200">{pos.entryPrice}</strong></span>
                      <span>·</span>
                      <span>SL: <strong className="text-rose-400">{pos.stopLevel ?? "None"}</strong></span>
                      <span>·</span>
                      <span>TP: <strong className="text-emerald-400">{pos.profitLevel ?? "None"}</strong></span>
                    </div>
                  </div>
                </div>

                {/* Right: Floating PnL & Protected Action Controls */}
                <div className="flex items-center justify-between sm:justify-end gap-3 pt-2 sm:pt-0 border-t sm:border-t-0 border-[#1E2633]">
                  <div className="text-left sm:text-right">
                    <span className={`text-base font-black tabular-nums tracking-tight ${isProfit ? "text-emerald-400" : "text-rose-400"}`}>
                      {isProfit ? `+${Number(pos.upl).toFixed(2)} USC` : `${Number(pos.upl).toFixed(2)} USC`}
                    </span>
                    <span className="text-[10px] text-zinc-400 block uppercase tracking-wider font-mono">
                      {isProfit ? `+$${(Number(pos.upl) / 100).toFixed(2)} USD` : `-$${(Math.abs(Number(pos.upl)) / 100).toFixed(2)} USD`} · Floating P&amp;L
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {pos.entryPrice && pos.stopLevel !== pos.entryPrice && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmBePos(pos);
                        }}
                        icon={<Lock className="w-3 h-3 text-cyan-400" />}
                        title="Move Stop Loss to Entry Price"
                      >
                        Lock BE
                      </Button>
                    )}

                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmClosePos(pos);
                      }}
                      icon={<XCircle className="w-3 h-3" />}
                    >
                      Close at Market
                    </Button>
                  </div>
                </div>
              </div>
            </Card>
          );
        })}
      </div>

      {/* Confirmation Modal: Close at Market */}
      <Modal
        isOpen={!!confirmClosePos}
        onClose={handleCloseModal}
        onConfirm={handleConfirmClose}
        variant="destructive"
        isLoading={actionLoading}
        title="Close Position at Market?"
        confirmText="Confirm Market Close"
        cancelText="Keep Position Open"
        description={
          confirmClosePos && (
            <div className="space-y-2.5 mt-1 font-sans">
              <p className="text-zinc-200">
                You are about to close your active <strong>{confirmClosePos.pair} {confirmClosePos.direction}</strong> position at market price on Exness Real Account.
              </p>
              <div className="p-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-xs font-mono space-y-1.5">
                <div className="flex justify-between items-center">
                  <span className="text-zinc-500">Position Size:</span>
                  <span className="text-white font-semibold">
                    {confirmClosePos.size} {confirmClosePos.pair.includes("XAU") || confirmClosePos.pair.includes("XAG") ? "Oz" : "Units"}
                  </span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-zinc-500">Entry Fill:</span>
                  <span className="text-white font-mono">{confirmClosePos.entryPrice}</span>
                </div>
                <div className="flex justify-between items-center pt-1 border-t border-zinc-800/80">
                  <span className="text-zinc-500">Floating P&amp;L:</span>
                  <span className={`font-bold tabular-nums ${Number(confirmClosePos.upl) >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                    {Number(confirmClosePos.upl) >= 0
                      ? `+${Number(confirmClosePos.upl).toFixed(2)} USC (+$${(Number(confirmClosePos.upl) / 100).toFixed(2)})`
                      : `${Number(confirmClosePos.upl).toFixed(2)} USC (-$${(Math.abs(Number(confirmClosePos.upl)) / 100).toFixed(2)})`}
                  </span>
                </div>
              </div>

              {actionError && (
                <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-400 text-xs flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{actionError}</span>
                </div>
              )}

              <p className="text-[11px] text-zinc-400 leading-tight">
                This trade will close immediately at current broker market liquidity. This action cannot be reversed.
              </p>
            </div>
          )
        }
      />

      {/* Confirmation Modal: Lock Breakeven */}
      <Modal
        isOpen={!!confirmBePos}
        onClose={handleCloseModal}
        onConfirm={handleConfirmBe}
        variant="primary"
        isLoading={actionLoading}
        title="Lock Stop Loss at Breakeven?"
        confirmText="Confirm Lock Breakeven"
        cancelText="Keep Current Stop"
        description={
          confirmBePos && (
            <div className="space-y-2.5 mt-1 font-sans">
              <p className="text-zinc-200">
                Move Stop Loss to your entry fill price (<strong>{confirmBePos.entryPrice}</strong>) on Exness Real Account?
              </p>
              <div className="p-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-xs font-mono space-y-1.5">
                <div className="flex justify-between items-center">
                  <span className="text-zinc-500">Target Instrument:</span>
                  <span className="text-white font-bold">{confirmBePos.pair} ({confirmBePos.direction})</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-zinc-500">New Protected Stop:</span>
                  <span className="text-emerald-400 font-bold">{confirmBePos.entryPrice} (0.00 Risk)</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-zinc-500">Take Profit Target:</span>
                  <span className="text-emerald-400 font-mono">{confirmBePos.profitLevel ?? "Preserved"}</span>
                </div>
              </div>

              {actionError && (
                <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-400 text-xs flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{actionError}</span>
                </div>
              )}

              <p className="text-[11px] text-zinc-400 leading-tight">
                This guarantees zero downside loss on this trade. Your Take Profit level will remain strictly preserved.
              </p>
            </div>
          )
        }
      />
    </>
  );
};
