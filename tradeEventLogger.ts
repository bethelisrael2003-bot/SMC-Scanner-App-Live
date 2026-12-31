import fs from "fs";
import path from "path";
import mongoose from "mongoose";

// ═══════════════════════════════════════════════════════════════════════
// IMMUTABLE TRADE EVENT LOGGING SYSTEM
// ═══════════════════════════════════════════════════════════════════════
// 1. Dual-Persistence: Atomic JSONL disk file + MongoDB (when connected).
// 2. High-Fidelity: Real fills, raw un-clamped R, broker cash PnL,
//    every stop amendment, MFE/MAE excursions, and exact closedBy triggers.
// 3. Absolute Non-Blocking Safety: Every operation is safely wrapped in
//    try/catch so logging NEVER delays, blocks, or crashes order execution.
// 4. Invariant Protection: MFE can never be lower than exit result or
//    the R level where a stop was moved.
// ═══════════════════════════════════════════════════════════════════════

export interface StopAmendmentRecord {
  timestamp: string;
  oldSl: number | "UNKNOWN";
  newSl: number;
  oldTp?: number | "UNKNOWN";
  newTp?: number;
  reason: string;
  amendedByRule?: string;
  brokerAck: boolean;
  error?: string;
}

export interface ExcursionRecord {
  mfePrice: number;
  maePrice: number;
  mfeR: number;
  maeR: number;
  samplingMethod: "M1_HIGH_LOW" | "1_MINUTE_SAMPLE";
  lastCheckTime: string;
}

export type DataQualityType = "real-fill" | "simulated" | "estimated" | "unknown";

export interface TradeEventLogEntry {
  tradeId: string;
  dealReference: string;
  broker: "exness" | "capital";
  pair: string;
  direction: "BUY" | "SELL";
  setupType: string;
  dataQuality: DataQualityType;
  open: {
    timestamp: string;
    entryFillPrice: number | "UNKNOWN";
    initialSl: number | "UNKNOWN";
    initialTp: number | "UNKNOWN";
    stopDistance: number | "UNKNOWN";
    size: number;
    bidAtOpen: number;
    askAtOpen: number;
  };
  stopAmendments: StopAmendmentRecord[];
  excursions: ExcursionRecord;
  close?: {
    timestamp: string;
    closedBy: string;
    exitFillPrice: number | "UNKNOWN";
    bidAtClose: number;
    askAtClose: number;
    brokerCashPnl?: number;
    rawR: number;
    clampedR?: number;
    closeReasonTag: string;
    dataQuality: DataQualityType;
  };
}

export interface TradeOpenEventInput {
  tradeId: string;
  dealReference: string;
  broker: "exness" | "capital";
  pair: string;
  direction: "BUY" | "SELL";
  setupType: string;
  entryFillPrice: number | "UNKNOWN";
  initialSl: number | "UNKNOWN";
  initialTp: number | "UNKNOWN";
  size: number;
  bidAtOpen?: number;
  askAtOpen?: number;
  dataQuality?: DataQualityType;
  timestamp?: string;
}

export interface StopAmendmentInput {
  tradeIdOrRef: string;
  oldSl: number | "UNKNOWN";
  newSl: number;
  oldTp?: number | "UNKNOWN";
  newTp?: number;
  reason: string;
  amendedByRule?: string;
  brokerAck: boolean;
  error?: string;
  timestamp?: string;
}

export interface ExcursionUpdateInput {
  tradeIdOrRef: string;
  currentPrice?: number;
  currentR?: number;
  m1High?: number;
  m1Low?: number;
  samplingMethod?: "M1_HIGH_LOW" | "1_MINUTE_SAMPLE";
  exitPrice?: number;
  exitR?: number;
  stopMovedPrice?: number;
  stopMovedR?: number;
}

export interface TradeCloseEventInput {
  tradeIdOrRef: string;
  exitFillPrice: number | "UNKNOWN";
  bidAtClose: number;
  askAtClose: number;
  brokerCashPnl?: number;
  rawR: number;
  clampedR?: number;
  closedBy: string;
  closeReasonTag: string;
  dataQuality: DataQualityType;
  timestamp?: string;
}

// In-Memory cache map
const tradeEventsMemory = new Map<string, TradeEventLogEntry>();

// Map to capture "closedBy" intent at the EXACT MOMENT the bot initiates an action with TTL
interface PendingAction {
  action: string;
  timestampMs: number;
  isoTime: string;
  reason?: string;
}
const pendingActionMap = new Map<string, PendingAction>();
const PENDING_ACTION_TTL_MS = 15000; // 15 seconds TTL

/**
 * QA D7 (truth-of-record — stopDistance float artifact): 1.10000 - 1.09000 recorded
 * 0.010000000000000009, and every derived R inherited the noise. Round the recorded
 * distance to the instrument's point size at recording time (never to a fixed 5dp:
 * JPY crosses tick at 0.001, metals at 0.01/0.001). Pure, exported for tests.
 */
export function roundStopDistance(entryFillPrice: number, initialSl: number, pair?: string): number {
  const raw = Math.abs(entryFillPrice - initialSl);
  const p = (pair || "").toUpperCase();
  // point size: JPY pairs 3dp, metals 2dp for XAU, 3dp for XAG (conservative: use max decimals)
  let decimals = 5;
  if (p.includes("JPY")) decimals = 3;
  else if (p.includes("XAU")) decimals = 2;
  else if (p.includes("XAG")) decimals = 3;
  const factor = Math.pow(10, decimals);
  return Math.round(raw * factor) / factor;
}

// JSONL Storage path
const DATA_DIR = path.join(process.cwd(), "data");
const EVENTS_FILE = path.join(DATA_DIR, "trade_events.jsonl");

// Ensure data directory exists
try {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
} catch (err) {
  console.warn("[EVENT LOGGER] Could not create data directory:", err);
}

// Mongoose Schema for MongoDB Atlas persistence (survives restarts & redeploys)
const TradeEventMongooseSchema = new mongoose.Schema(
  {
    tradeId: { type: String, required: true, unique: true, index: true },
    dealReference: { type: String, index: true },
    broker: { type: String, required: true },
    pair: { type: String, required: true },
    direction: { type: String, required: true },
    setupType: { type: String },
    dataQuality: { type: String, default: "real-fill" },
    open: {
      timestamp: { type: String },
      entryFillPrice: { type: mongoose.Schema.Types.Mixed },
      initialSl: { type: mongoose.Schema.Types.Mixed },
      initialTp: { type: mongoose.Schema.Types.Mixed },
      stopDistance: { type: mongoose.Schema.Types.Mixed },
      size: { type: Number },
      bidAtOpen: { type: Number },
      askAtOpen: { type: Number },
    },
    stopAmendments: [
      {
        timestamp: { type: String },
        oldSl: { type: mongoose.Schema.Types.Mixed },
        newSl: { type: Number },
        oldTp: { type: mongoose.Schema.Types.Mixed },
        newTp: { type: Number },
        reason: { type: String },
        amendedByRule: { type: String },
        brokerAck: { type: Boolean },
        error: { type: String },
      },
    ],
    excursions: {
      mfePrice: { type: Number },
      maePrice: { type: Number },
      mfeR: { type: Number },
      maeR: { type: Number },
      samplingMethod: { type: String },
      lastCheckTime: { type: String },
    },
    close: {
      timestamp: { type: String },
      closedBy: { type: String },
      exitFillPrice: { type: mongoose.Schema.Types.Mixed },
      bidAtClose: { type: Number },
      askAtClose: { type: Number },
      brokerCashPnl: { type: Number },
      rawR: { type: Number },
      clampedR: { type: Number },
      closeReasonTag: { type: String },
      dataQuality: { type: String },
    },
  },
  { timestamps: true }
);

let TradeEventModel: mongoose.Model<any> | null = null;
try {
  TradeEventModel = mongoose.models.TradeEventRecord || mongoose.model("TradeEventRecord", TradeEventMongooseSchema);
} catch {
  // Model will be attached when mongoose connects
}

/**
 * Hydrates in-memory map from persistent JSONL file upon startup
 */
function hydrateFromJsonl(): void {
  try {
    if (!fs.existsSync(EVENTS_FILE)) return;
    const content = fs.readFileSync(EVENTS_FILE, "utf-8");
    const lines = content.split("\n").filter(Boolean);
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as TradeEventLogEntry;
        if (entry.tradeId) {
          tradeEventsMemory.set(entry.tradeId, entry);
          if (entry.dealReference) {
            tradeEventsMemory.set(entry.dealReference, entry);
          }
        }
      } catch {
        // Skip corrupt line
      }
    }
  } catch (err) {
    console.warn("[EVENT LOGGER] Hydration from JSONL skipped:", err);
  }
}

// Hydrate on module load
hydrateFromJsonl();

/**
 * Appends a record to local persistent JSONL file (non-blocking, safe)
 */
function appendToJsonl(entry: TradeEventLogEntry): void {
  try {
    const line = JSON.stringify(entry) + "\n";
    fs.appendFileSync(EVENTS_FILE, line, "utf-8");
  } catch (err) {
    console.warn("[EVENT LOGGER] JSONL append failed:", err);
  }
}

/**
 * Synchronizes a record to MongoDB Atlas if connected (survives restarts/redeploys)
 */
async function syncToMongo(entry: TradeEventLogEntry): Promise<void> {
  try {
    if (mongoose.connection.readyState !== 1) return;
    if (!TradeEventModel) {
      TradeEventModel = mongoose.models.TradeEventRecord || mongoose.model("TradeEventRecord", TradeEventMongooseSchema);
    }
    await TradeEventModel.findOneAndUpdate(
      { tradeId: entry.tradeId },
      entry,
      { upsert: true, new: true }
    );
  } catch (err) {
    console.warn("[EVENT LOGGER] MongoDB sync failed:", err);
  }
}

/**
 * Global kill-switch flag: defaults to true.
 * Set TRADE_LOG_ENABLED=false in environment to switch off all trade logging without redeployment.
 */
export const isTradeLogEnabled = (): boolean => process.env.TRADE_LOG_ENABLED !== "false";

export const tradeEventLogger = {
  /**
   * Records "closedBy" intent at the EXACT MOMENT the bot initiates a close or stop change.
   * Includes TTL expiration (15 seconds) so it can never mislabel a later closure.
   */
  recordPendingClose(dealReferenceOrTradeId: string, closedBy: string, reason?: string): void {
    try {
      if (!isTradeLogEnabled()) return;
      if (!dealReferenceOrTradeId) return;
      pendingActionMap.set(String(dealReferenceOrTradeId), {
        action: closedBy,
        timestampMs: Date.now(),
        isoTime: new Date().toISOString(),
        reason,
      });
    } catch (err) {
      console.warn("[EVENT LOGGER] recordPendingClose error:", err);
    }
  },

  /**
   * Clears the pending-close marker if the close request fails, is rejected, or errors out.
   */
  clearPendingClose(dealReferenceOrTradeId: string): void {
    try {
      if (!isTradeLogEnabled()) return;
      if (!dealReferenceOrTradeId) return;
      pendingActionMap.delete(String(dealReferenceOrTradeId));
    } catch {}
  },

  /**
   * Retrieves any recorded pending close rule for this position if within TTL.
   */
  getPendingClose(dealReferenceOrTradeId: string): string | null {
    try {
      if (!dealReferenceOrTradeId) return null;
      const rec = pendingActionMap.get(String(dealReferenceOrTradeId));
      if (!rec) return null;

      // Check TTL (15s). If expired, discard and return null
      if (Date.now() - rec.timestampMs > PENDING_ACTION_TTL_MS) {
        pendingActionMap.delete(String(dealReferenceOrTradeId));
        return null;
      }

      return rec.action;
    } catch {
      return null;
    }
  },

  /**
   * Logs a real Trade Open event with verified execution parameters.
   */
  logTradeOpen(input: TradeOpenEventInput): void {
    try {
      if (!isTradeLogEnabled()) return;
      const now = input.timestamp || new Date().toISOString();
      let stopDistance: number | "UNKNOWN" = "UNKNOWN";

      if (typeof input.entryFillPrice === "number" && typeof input.initialSl === "number") {
        // QA D7: round to the instrument point size so derived R never inherits float noise
        stopDistance = roundStopDistance(input.entryFillPrice, input.initialSl, input.pair);
      }

      const entry: TradeEventLogEntry = {
        tradeId: input.tradeId,
        dealReference: input.dealReference,
        broker: input.broker,
        pair: input.pair,
        direction: input.direction,
        setupType: input.setupType,
        dataQuality: input.dataQuality || "real-fill",
        open: {
          timestamp: now,
          entryFillPrice: input.entryFillPrice,
          initialSl: input.initialSl,
          initialTp: input.initialTp,
          stopDistance,
          size: input.size,
          bidAtOpen: input.bidAtOpen ?? (typeof input.entryFillPrice === "number" ? input.entryFillPrice : 0),
          askAtOpen: input.askAtOpen ?? (typeof input.entryFillPrice === "number" ? input.entryFillPrice : 0),
        },
        stopAmendments: [],
        excursions: {
          mfePrice: typeof input.entryFillPrice === "number" ? input.entryFillPrice : 0,
          maePrice: typeof input.entryFillPrice === "number" ? input.entryFillPrice : 0,
          mfeR: 0,
          maeR: 0,
          samplingMethod: "1_MINUTE_SAMPLE",
          lastCheckTime: now,
        },
      };

      tradeEventsMemory.set(input.tradeId, entry);
      if (input.dealReference) {
        tradeEventsMemory.set(input.dealReference, entry);
      }

      appendToJsonl(entry);
      syncToMongo(entry).catch(() => {});
    } catch (err) {
      console.error("[EVENT LOGGER] Safe error in logTradeOpen:", err);
    }
  },

  /**
   * Logs a stop-loss or take-profit amendment event and ensures MFE reflects the stop advancement.
   */
  logStopAmendment(input: StopAmendmentInput): void {
    try {
      if (!isTradeLogEnabled()) return;
      const entry = tradeEventsMemory.get(String(input.tradeIdOrRef));
      if (!entry) return;

      const now = input.timestamp || new Date().toISOString();
      const record: StopAmendmentRecord = {
        timestamp: now,
        oldSl: input.oldSl,
        newSl: input.newSl,
        oldTp: input.oldTp,
        newTp: input.newTp,
        reason: input.reason,
        amendedByRule: input.amendedByRule,
        brokerAck: input.brokerAck,
        error: input.error,
      };

      entry.stopAmendments.push(record);

      // Invariant: MFE can never be lower than the level where a stop was moved
      if (typeof entry.open.entryFillPrice === "number" && typeof entry.open.stopDistance === "number" && entry.open.stopDistance > 0) {
        const slDist = entry.open.stopDistance;
        const entryPrice = entry.open.entryFillPrice;
        const stopR = entry.direction === "BUY"
          ? (input.newSl - entryPrice) / slDist
          : (entryPrice - input.newSl) / slDist;

        if (stopR > entry.excursions.mfeR) {
          entry.excursions.mfeR = Number(stopR.toFixed(2));
        }

        if (entry.direction === "BUY") {
          if (input.newSl > entry.excursions.mfePrice) entry.excursions.mfePrice = input.newSl;
        } else {
          if (input.newSl < entry.excursions.mfePrice || entry.excursions.mfePrice === 0) entry.excursions.mfePrice = input.newSl;
        }
      }

      appendToJsonl(entry);
      syncToMongo(entry).catch(() => {});
    } catch (err) {
      console.error("[EVENT LOGGER] Safe error in logStopAmendment:", err);
    }
  },

  /**
   * Updates Maximum Favorable Excursion (MFE) and Maximum Adverse Excursion (MAE).
   * Enforces mathematical invariants: MFE can never be lower than exit result or stop-move levels.
   */
  logExcursionUpdate(input: ExcursionUpdateInput): void {
    try {
      if (!isTradeLogEnabled()) return;
      const entry = tradeEventsMemory.get(String(input.tradeIdOrRef));
      if (!entry) return;

      const now = new Date().toISOString();
      entry.excursions.samplingMethod = input.samplingMethod || "1_MINUTE_SAMPLE";
      entry.excursions.lastCheckTime = now;

      // Prices to evaluate
      const highCheck = input.m1High ?? input.currentPrice ?? input.exitPrice;
      const lowCheck = input.m1Low ?? input.currentPrice ?? input.exitPrice;
      const rCheck = input.currentR ?? input.exitR ?? input.stopMovedR;

      if (entry.direction === "BUY") {
        if (highCheck !== undefined && highCheck > entry.excursions.mfePrice) {
          entry.excursions.mfePrice = highCheck;
        }
        if (lowCheck !== undefined && (lowCheck < entry.excursions.maePrice || entry.excursions.maePrice === 0)) {
          entry.excursions.maePrice = lowCheck;
        }
      } else {
        // SELL direction
        if (lowCheck !== undefined && (lowCheck < entry.excursions.mfePrice || entry.excursions.mfePrice === 0)) {
          entry.excursions.mfePrice = lowCheck;
        }
        if (highCheck !== undefined && highCheck > entry.excursions.maePrice) {
          entry.excursions.maePrice = highCheck;
        }
      }

      if (rCheck !== undefined) {
        if (rCheck > entry.excursions.mfeR) {
          entry.excursions.mfeR = Number(rCheck.toFixed(2));
        }
        if (rCheck < entry.excursions.maeR) {
          entry.excursions.maeR = Number(rCheck.toFixed(2));
        }
      }
    } catch (err) {
      console.error("[EVENT LOGGER] Safe error in logExcursionUpdate:", err);
    }
  },

  /**
   * Completes a trade event record with verified execution fills and closedBy origin.
   * Guarantees MFE is never lower than exit price or realized R.
   */
  logTradeClose(input: TradeCloseEventInput): TradeEventLogEntry | null {
    try {
      if (!isTradeLogEnabled()) return null;
      const entry = tradeEventsMemory.get(String(input.tradeIdOrRef));
      if (!entry) return null;

      const now = input.timestamp || new Date().toISOString();
      // QA D6 (truth-of-record): this read skipped the 15s TTL that getPendingClose()
      // enforces — a stale pending rule (e.g. a close attempt that never executed) could
      // be stamped as the closedBy of an unrelated later close. One TTL-checked getter
      // is now the only reader.
      const pendingRuleAction = this.getPendingClose(String(input.tradeIdOrRef));
      const effectiveClosedBy = input.closedBy || pendingRuleAction || "BROKER_EXECUTION:UNKNOWN";

      // Enforce excursion invariant at close: MFE can never be lower than exit fill / rawR
      if (typeof input.exitFillPrice === "number") {
        if (entry.direction === "BUY") {
          if (input.exitFillPrice > entry.excursions.mfePrice) entry.excursions.mfePrice = input.exitFillPrice;
        } else {
          if (input.exitFillPrice < entry.excursions.mfePrice || entry.excursions.mfePrice === 0) entry.excursions.mfePrice = input.exitFillPrice;
        }
      }
      if (input.rawR > entry.excursions.mfeR) {
        entry.excursions.mfeR = Number(input.rawR.toFixed(2));
      }

      entry.close = {
        timestamp: now,
        closedBy: effectiveClosedBy,
        exitFillPrice: input.exitFillPrice,
        bidAtClose: input.bidAtClose,
        askAtClose: input.askAtClose,
        brokerCashPnl: input.brokerCashPnl,
        rawR: input.rawR,
        clampedR: input.clampedR,
        closeReasonTag: input.closeReasonTag,
        dataQuality: input.dataQuality,
      };

      entry.dataQuality = input.dataQuality;

      // Clean up pending action
      pendingActionMap.delete(String(input.tradeIdOrRef));

      appendToJsonl(entry);
      syncToMongo(entry).catch(() => {});
      return entry;
    } catch (err) {
      console.error("[EVENT LOGGER] Safe error in logTradeClose:", err);
      return null;
    }
  },

  /**
   * Retrieves a trade event by tradeId or broker dealReference.
   */
  getTradeEvent(tradeIdOrRef: string): TradeEventLogEntry | undefined {
    try {
      return tradeEventsMemory.get(String(tradeIdOrRef));
    } catch {
      return undefined;
    }
  },

  /**
   * Returns all stored trade event records.
   */
  getAllTradeEvents(): TradeEventLogEntry[] {
    try {
      const unique = new Map<string, TradeEventLogEntry>();
      for (const entry of tradeEventsMemory.values()) {
        unique.set(entry.tradeId, entry);
      }
      return Array.from(unique.values());
    } catch {
      return [];
    }
  },

  /**
   * Clears all trade event logs in memory, on disk, and in MongoDB (for fresh real trading).
   */
  async clearAllTradeEvents(): Promise<void> {
    try {
      tradeEventsMemory.clear();
      pendingActionMap.clear();
      if (fs.existsSync(EVENTS_FILE)) {
        fs.writeFileSync(EVENTS_FILE, "", "utf-8");
      }
      if (mongoose.connection.readyState === 1 && TradeEventModel) {
        await TradeEventModel.deleteMany({});
      }
      console.log("[EVENT LOGGER] All trade events wiped to zero.");
    } catch (err) {
      console.error("[EVENT LOGGER] Error clearing trade events:", err);
    }
  },
};
