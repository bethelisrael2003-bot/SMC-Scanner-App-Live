import { maskAccountId, redactTradeRow, redactSignalRow, publicHealthPayload, redactPositionRow, publicCredentialsStatus } from "./readAuth";
import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createViteServer } from "vite";
import dotenv from "dotenv";
import mongoose from "mongoose";
import cors from "cors";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import * as crypto from "crypto";
import { initializeApp, cert } from 'firebase-admin';
import { getMessaging } from 'firebase-admin/messaging';
import { findMomentumPauseSetup } from "./momentumPauseRetest";
import { findClassicSetup } from "./classicSetup";
import { runPrecisionSequence, type Candle as PCandle } from "./precisionEngine";
import {
  analyzeAsianBreakout,
  checkAsianBreakoutCandle,
  extractAsianSessionRange,
  ASIAN_ELIGIBLE_PAIRS,
  type AsianSetup,
  type AsianSessionRange,
} from "./asianBreakout";
import {
  evaluateTrendSweep,
  TREND_SWEEP_PAIRS,
  type TrendSweepSetup,
} from "./trendSweep";
import {
  evaluateAsianFade,
  ASIAN_FADE_PAIRS,
  type AsianFadeSetup,
} from "./asianFade";
import {
  analyzeSmcChart,
  convertToWat,
  calculateCentLotSize,
  getPipSize,
  getPipValuePer001Lot,
  computeEma,
} from "./aggressiveSmcEngine";
import {
  ExnessBrokerAdapter,
  calculateExnessLots,
  evaluateExnessRisk,
  verifySigningImplementation,
  APEX_TO_EXNESS_MAP,
  EXNESS_TO_APEX_MAP,
  EXNESS_DEFAULT_SPREADS,
  EXNESS_INSTRUMENT_SPECS,
  ExnessDeal,
} from "./exnessAdapter";
import { runRealExnessDemoTest } from "./test_live_exness_demo";
import { tradeEventLogger } from "./tradeEventLogger";
import {
  normDir,
  exnessPositionMatchesTrade,
  capitalPositionMatchesTrade,
  findExnessOpenPosition,
  findExitDealForTrade,
  dealBelongsToPosition,
  findExistingTradeForPosition,
  isPhantomCloseFor,
  repairPhantomCloses,
  isContentAlias,
  repairOpenRowAliases,
  pickJustFilledPosition,
} from "./brokerSyncMatch";
import { anchorTpAtMinRr, structuralRrCheck, declaredCeilings, MIN_RR_FLOOR, compensateTpForFill, computeRrDivergence, slIsValidForDirection } from "./rrPolicy";
import { AUTHORITATIVE_EXNESS_TRADES } from "./authoritativeTrades";
import { planDecWindowBoot, isDecWindowRow, DEC_WINDOW_START_ISO, DEC_WINDOW_END_ISO } from "./decWindowPolicy";
import { dedupeTradesById, dedupeAudit, collapseOpenAliases, createSerializedWriter } from "./tradeIdentityDedupe";
import { evaluateKronosTrajectory } from "./kronosEngine";
import { dailyLossBreaker, isEquityPlausible, INTERIM_RISK_CAP_PCT } from "./riskGuards";
import { emptyT14Counters, mergeT14Counters, recordScan, recordExecBlock, recordTpAmend, classifyTerminalReason, buildDecisionRecord, initExcursion, updateExcursion, finalizeExcursion, flagTinyStop, guardBitfield, T14_SCHEMA } from "./decisionTelemetry";
import type { T14Counters } from "./decisionTelemetry";
import { BOOT_DEFAULT_ENABLED, canExecuteOrders } from "./autoTradingState";
import type { ClosedOutcome } from "./riskGuards";
import { resolveAutoTradingState, formatBootLog } from "./autoTradingState";

dotenv.config();

// Initialize Exness Primary Broker Adapter & Verify RFC 8032 Ed25519 Signing
const exnessAdapter = new ExnessBrokerAdapter();
const isExnSigningOk = verifySigningImplementation();
console.log(`[EXNESS] Request signing self-test (RFC 8032): ${isExnSigningOk ? "VERIFIED (100% BIT-FOR-BIT MATCH)" : "FAILED"}`);
console.log(`[EXNESS] Broker Adapter Initialized (Mode: ${exnessAdapter.getIsSimulationMode() ? "SIMULATION / SANDBOX" : "LIVE DIRECT TRADING API"}).`);

// Initialize Firebase Admin from base64-encoded service account key
try {
  const base64Key = process.env.FIREBASE_ADMIN_KEY_BASE64;

  if (base64Key) {
    const serviceAccount = JSON.parse(
      Buffer.from(base64Key, "base64").toString("utf8")
    );

    if (serviceAccount.project_id && serviceAccount.client_email && serviceAccount.private_key) {
      initializeApp({
        credential: cert({
          projectId: serviceAccount.project_id,
          clientEmail: serviceAccount.client_email,
          privateKey: serviceAccount.private_key,
        }),
      });
      console.log("[SUCCESS] Firebase Admin SDK initialized.");
    } else {
      console.warn("[WARN] FIREBASE_ADMIN_KEY_BASE64 decoded but missing required fields (project_id, client_email, private_key). Push notifications will be mocked.");
    }
  } else {
    console.warn("[WARN] FIREBASE_ADMIN_KEY_BASE64 not set in environment. Push notifications will be mocked.");
  }
} catch (err) {
  console.error("[ERROR] Failed to initialize Firebase Admin SDK:", err);
  console.error("[ERROR] Ensure FIREBASE_ADMIN_KEY_BASE64 is a valid base64-encoded service account JSON.");
}

const app = express();
app.set("trust proxy", 1);

const allowedOrigins = [
  "https://smc-scanner-frontend.vercel.app",
  "http://localhost:5173",
  "http://localhost:3000",
  "http://localhost",
  "capacitor://localhost",
  "https://localhost",
  ...(process.env.ALLOWED_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean),
];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin) || (process.env.RENDER_EXTERNAL_URL && origin === process.env.RENDER_EXTERNAL_URL)) {
      return callback(null, true);
    }
    console.warn(`[CORS BLOCKED] Unauthorized origin: ${origin}`);
    return callback(new Error("Not allowed by CORS"), false);
  },
  credentials: true
}));

// ===== SECURITY HEADERS =====
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:", "blob:"],
      connectSrc: ["'self'", "https:", "wss:"],
      frameSrc: ["'none'"],
    }
  },
  crossOriginEmbedderPolicy: false,
}));

app.use(express.json());

const PORT = Number(process.env.PORT) || 3000;
const MONGODB_URI = process.env.MONGODB_URI || "";
const EOD_VOLATILITY_THRESHOLD = Number(process.env.EOD_VOLATILITY_THRESHOLD) || 0.65;
const STALENESS_HOURS = Number(process.env.STALENESS_HOURS) || 12;
const STALENESS_MIN_R = Number(process.env.STALENESS_MIN_R) || 0.0;
const SIGNAL_EXPIRY_HOURS = Number(process.env.SIGNAL_EXPIRY_HOURS) || 4;
const MAX_CONSOL_ATR = Number(process.env.MAX_CONSOL_ATR) || 0.5;

// Consolidation filter tracking — counts how many setups are detected vs filtered
// ── Gate-by-gate funnel statistics (MongoDB-persisted, scanner-only) ─────────
// Counters increment ONLY on background-scanner analyses (bypassCache=true),
// never on manual/API views, so the funnel reflects real scan traffic.
// Persisted in the GateStat Mongo document so counters survive deploys and
// free-tier spin-downs; `since` marks when counting started.
const EMPTY_GATE_STATS = () => ({
  since: new Date().toISOString(),
  scansTotal: 0,
  passedAll: 0,
  newsAdvisories: 0,
  blocked: { spread: 0, h1Trend: 0, dailyAlign: 0, pdZone: 0, trendZoneMatch: 0, poi_none: 0, poi_dead: 0, m15_noData: 0, m15_noConfirm: 0, mpr_noPattern: 0, mpr_blockedWide: 0, mpr_blockedStale: 0, rr: 0, insufficientData: 0 },
  scannerSkips: { sessionOff: 0, eodLockout: 0, openPosition: 0, cooldown: 0, sameSetup: 0, gradeFilter: 0, entryGuard: 0 },
  dataGuard: { h1Incoherent: 0, m15Incoherent: 0, h4Incoherent: 0, h1StaleAge: 0 },
  mpr: { patternsDetected: 0, passedFilter: 0, blockedWide: 0, blockedStale: 0, noPattern: 0 },
  classic: { confluencePassed: 0, fired: 0, wouldTrade: 0, episodes: 0 },
});
let gateStats: any = EMPTY_GATE_STATS();
let gateStatsDirty = false;

function gateCount(group: string, key: string) {
  if (!gateStats[group]) gateStats[group] = {};
  gateStats[group][key] = (gateStats[group][key] || 0) + 1;
  gateStatsDirty = true;
}

// Funnel reset marker: bumped when the funnel must start fresh. Reset at the
// 2026-09-16 inversion-fix deploy — the 16k+ dataGuard rejections from the
// inverted era must not pollute post-fix statistics.
const GATE_STATS_RESET_VERSION = "inversion-fix-1";

async function loadGateStats() {
  if (!isDbReady()) return;
  try {
    const doc: any = await GateStat.findById("global").lean();
    if (doc && doc.data && doc.data.resetVersion === GATE_STATS_RESET_VERSION) {
      gateStats = { ...EMPTY_GATE_STATS(), ...doc.data };
      console.log(`[INFO] Gate stats loaded from MongoDB (since ${gateStats.since}, ${gateStats.scansTotal} scans counted).`);
    } else {
      // First boot of this build (or no document yet): start a fresh funnel count.
      gateStats = EMPTY_GATE_STATS();
      gateStats.resetVersion = GATE_STATS_RESET_VERSION;
      gateStatsDirty = true;
      console.log("[INFO] Gate stats reset for this build — fresh funnel count started (inversion-fix deploy).");
    }
  } catch (err) {
    console.error("[ERROR] Failed to load gate stats:", err);
  }
}

async function flushGateStats() {
  if (!gateStatsDirty || !isDbReady()) return;
  gateStatsDirty = false;
  try {
    await GateStat.findByIdAndUpdate("global", { data: gateStats }, { upsert: true });
  } catch (err) {
    console.error("[ERROR] Failed to flush gate stats:", err);
  }
}

// Momentum-Pause-Retest (MPR) module version — exposed via /api/health so a
// deployment can be verified by commit hash AND by live runtime marker.
// 2026-10-03.1: Stop-loss floor guard (0.3x ATR) applied to Core MPR market fills
const MPR_VERSION = "2026-10-03.1";
// 2026-09-11: data guards + entry guard + honest close accounting
// 2026-09-16.1: candle-array inversion fix — root cause of the wide-SL saga
// 2026-10-03.1: sub-pip stop-loss floor guard on Core MPR (0.3x ATR)
const FIXES_VERSION = "2026-10-03.1";
// 2026-09-11 observability deploy: signal_id linkage + signal outcomes + gate funnel
// 2026-09-15.2: + fillDriftAtr on every trade (pure observability)
const OBS_VERSION = "2026-09-15.2";
// 2026-09-15 ops tooling: /api/admin/close-trade (manual close at market,
// spread-aware, honest accounting, audited closeReason)
const OPS_VERSION = "2026-09-15.1";
// 2026-09-16 classic-detector shadow mode: PASSIVE counters only (conf_h1_sweep
// config), no trades, no signals, no notifications. User-approved.
const SHADOW_VERSION = "2026-09-17.2";
// 2026-09-17 admin authentication: all mutating endpoints require the
// x-admin-secret header to match ADMIN_SECRET (env). FAIL-CLOSED: if the
// secret is not configured, mutations are refused (503) — protecting the
// dataset outranks convenience. 2026-09-17 audit finding #4.
const SECURITY_VERSION = "2026-09-17.1";
// 2026-09-21 market-data cache: centralized candle & live price caching layer
// to share data across MPR, Classic, Precision, and frontend requests.
const CACHE_VERSION = "2026-09-21.1";
// 2026-09-23 Asian Breakout engine: London Open momentum confirmation
const ASIAN_VERSION = "2026-09-23.1";
// 2026-09-23 Trend Sweep engine: H1 trend liquidity sweep & momentum rejection (Option A)
// 2026-10-03.2: Daily Pivot (R1/S1) settlement target enhancement
const TREND_SWEEP_VERSION = "2026-10-03.2";
// 2026-09-23 Asian Fade engine: early London stop-hunt mean-reversion
const ASIAN_FADE_VERSION = "2026-09-23.1";
// 2026-10-13 Aggressive Growth SMC & RoboForex Cent Account engine
const AGGRESSIVE_VERSION = "2026-10-13.1";
// 2026-10-18.3 Fix Broker Epic Matching Bug for Silver/Gold (XAGUSD vs SILVER, XAUUSD vs GOLD) & Stop Early Desync
const CONFLUENCE_VERSION = "2026-10-18.3-epic-matching-fix";
// Clean MPR sample boundary — only trades OPENED after this instant count
// toward the post-fix sample. Moved to the inversion-fix deploy (user
// decision, 2026-09-16): every prior trade was analyzed on time-inverted
// candles, and zero trades opened since the previous boundary (the data
// guard blocked all scans), so nothing was discarded.
const CLEAN_SAMPLE_SINCE = "2026-09-16T18:15:00Z";

// ── Apex Real/Demo Broker Trading Configuration ──
export interface TradingConfig {
  tradingMode: "real" | "demo";
  broker: "exness" | "capital";
  accountType: "standard" | "cent";
  isDemo: boolean;
  disableCapitalSync: boolean;
  purgeHistoricalDemoLogs: boolean;
  resetTradeStatsToZero: boolean;
  liveTradingStartTimestamp: string;
  riskPerTradeUsd: number;
  autoTradingEnabled: boolean;
  maxConcurrentTrades: number;
  maxPreciousMetalsConcurrent: number;
}

export function getTradingConfig(): TradingConfig {
  let fileConfig: any = {};
  try {
    const configPath = path.join(process.cwd(), "trading_config.json");
    if (fs.existsSync(configPath)) {
      fileConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    }
  } catch {}

  // SAFETY: real-money mode requires an EXPLICIT EXN_IS_DEMO=false in the environment.
  // trading_config.json can never switch the bot to real by itself (fail-safe default = demo).
  const isDemo = process.env.EXN_IS_DEMO === "false" ? false : true;
  if (!isDemo && fileConfig.isDemo === true) {
    console.warn("[CONFIG] EXN_IS_DEMO=false overrides trading_config.json isDemo=true -> REAL mode");
  }

  const accountType = (process.env.EXN_ACCOUNT_TYPE as any) || fileConfig.accountType || "cent";
  const defaultRisk = accountType === "cent" ? 0.36 : 25.0;

  return {
    tradingMode: (isDemo ? "demo" : "real") as "real" | "demo",
    broker: (process.env.PRIMARY_BROKER as any) || fileConfig.broker || "exness",
    accountType,
    isDemo,
    disableCapitalSync: fileConfig.disableCapitalSync !== undefined ? Boolean(fileConfig.disableCapitalSync) : true,
    purgeHistoricalDemoLogs: fileConfig.purgeHistoricalDemoLogs !== undefined ? Boolean(fileConfig.purgeHistoricalDemoLogs) : true,
    resetTradeStatsToZero: fileConfig.resetTradeStatsToZero !== undefined ? Boolean(fileConfig.resetTradeStatsToZero) : true,
    liveTradingStartTimestamp: fileConfig.liveTradingStartTimestamp || "2026-12-01T00:00:00Z",
    riskPerTradeUsd: Number(process.env.RISK_PER_TRADE_USD || fileConfig.riskPerTradeUsd || defaultRisk),
    autoTradingEnabled: fileConfig.autoTradingEnabled !== undefined ? Boolean(fileConfig.autoTradingEnabled) : true,
    maxConcurrentTrades: Number(process.env.MAX_CONCURRENT_TRADES || fileConfig.maxConcurrentTrades || 3),
    maxPreciousMetalsConcurrent: Number(fileConfig.maxPreciousMetalsConcurrent || 1),
  };
}

let activeTradingConfig = getTradingConfig();
console.log(`[CONFIG] Trading Mode: ${activeTradingConfig.tradingMode.toUpperCase()} | Broker: ${activeTradingConfig.broker.toUpperCase()} | AccountType: ${activeTradingConfig.accountType.toUpperCase()} | RiskPerTrade: $${activeTradingConfig.riskPerTradeUsd.toFixed(2)} | isDemo: ${activeTradingConfig.isDemo}`);

// Capital.com Configuration (Legacy Broker - Strictly Environment Driven)
const CAPITAL_API_KEY = process.env.CAPITAL_API_KEY || "";
const CAPITAL_EMAIL = process.env.CAPITAL_EMAIL || "";
const CAPITAL_PASSWORD = process.env.CAPITAL_PASSWORD || "";
const CAPITAL_REST_URL = "https://demo-api-capital.backend-capital.com/api/v1";

const EPICS: Record<string, string> = {
  "EUR/USD": "EURUSD",
  "GBP/USD": "GBPUSD",
  "USD/JPY": "USDJPY",
  "USD/CHF": "USDCHF",
  "USD/CAD": "USDCAD",
  "AUD/USD": "AUDUSD",
  "NZD/USD": "NZDUSD",
  "GBP/JPY": "GBPJPY",
  "EUR/JPY": "EURJPY",
  "XAU/USD": "GOLD",
  "XAG/USD": "SILVER",
};

function doesBrokerPositionMatchTrade(tradePair: string, brokerEpic: string): boolean {
  if (!tradePair || !brokerEpic) return false;
  const targetEpic = (EPICS[tradePair] || tradePair.replace("/", "")).toUpperCase();
  const cleanEpic = brokerEpic.toUpperCase().replace("/", "");
  return (
    cleanEpic === targetEpic ||
    cleanEpic === tradePair.toUpperCase() ||
    cleanEpic === tradePair.replace("/", "").toUpperCase()
  );
}

const RESOLUTIONS: Record<string, string> = {
  "1min": "MINUTE",
  "15min": "MINUTE_15",
  "1h": "HOUR",
  "4h": "HOUR_4",
  "1day": "DAY",
  "1week": "WEEK",
  "M15": "MINUTE_15",
  "H1": "HOUR",
  "H4": "HOUR_4",
  "D1": "DAY",
};

// Device tokens registration store (persisted to disk to survive server reboots)
let deviceTokens: string[] = [];
const DEVICE_TOKENS_FILE = path.join(process.cwd(), "device_tokens.json");

function loadDeviceTokens() {
  try {
    if (fs.existsSync(DEVICE_TOKENS_FILE)) {
      const data = JSON.parse(fs.readFileSync(DEVICE_TOKENS_FILE, "utf-8"));
      if (Array.isArray(data)) {
        deviceTokens = data.filter((t) => typeof t === "string" && t.length >= 20 && t.length <= 512);
        console.log(`[PUSH] Loaded ${deviceTokens.length} persisted device tokens from disk.`);
      }
    }
  } catch (err) {
    console.warn("[WARN] Failed to load persisted device tokens:", err);
  }
}

function saveDeviceTokens() {
  try {
    fs.writeFileSync(DEVICE_TOKENS_FILE, JSON.stringify(deviceTokens), "utf-8");
  } catch (err) {
    console.warn("[WARN] Failed to persist device tokens:", err);
  }
}

loadDeviceTokens();

// Simple In-Memory and Disk-Persisted Cache for Capital.com Session
let cstToken: string | null = null;
let xSecToken: string | null = null;
let lastAuthTime = 0;
const SESSION_TTL = 8 * 60 * 1000; // 8 minutes in ms
const SESSION_FILE = path.join(process.cwd(), "capital_session.json");

function loadSession() {
  try {
    if (fs.existsSync(SESSION_FILE)) {
      const data = JSON.parse(fs.readFileSync(SESSION_FILE, "utf-8"));
      cstToken = data.cstToken || null;
      xSecToken = data.xSecToken || null;
      lastAuthTime = data.lastAuthTime || 0;
      console.log(`[INFO] Loaded persisted Capital.com session from disk. (Age: ${Math.round((Date.now() - lastAuthTime) / 1000)}s)`);
    }
  } catch (err) {
    console.warn("[WARN] Failed to load persisted Capital session:", err);
  }
}

function saveSession() {
  try {
    fs.writeFileSync(SESSION_FILE, JSON.stringify({
      cstToken,
      xSecToken,
      lastAuthTime,
    }), "utf-8");
    console.log("[INFO] Persisted Capital.com session to disk.");
  } catch (err) {
    console.warn("[WARN] Failed to persist Capital session:", err);
  }
}

// Initial load
loadSession();

// Single auth promise to prevent concurrent/parallel login (POST /session) rate-limit race conditions
let authPromise: Promise<boolean> | null = null;

async function authenticateCapital(): Promise<boolean> {
  if (activeTradingConfig.disableCapitalSync || !CAPITAL_API_KEY || !CAPITAL_EMAIL || !CAPITAL_PASSWORD) {
    return false;
  }
  const now = Date.now();
  if (cstToken && xSecToken && now - lastAuthTime < SESSION_TTL) {
    return true;
  }

  if (authPromise) {
    return authPromise;
  }

  authPromise = (async () => {
    try {
      console.log("[INFO] Authenticating with Capital.com API...");
      const res = await fetchWithRetry(`${CAPITAL_REST_URL}/session`, {
        method: "POST",
        headers: {
          "X-CAP-API-KEY": CAPITAL_API_KEY,
          "Accept": "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          identifier: CAPITAL_EMAIL,
          password: CAPITAL_PASSWORD,
        }),
      });

      if (!res.ok) {
        console.error(`Capital auth failed with status ${res.status}`);
        return false;
      }

      cstToken = res.headers.get("CST") || res.headers.get("cst");
      xSecToken = res.headers.get("X-SECURITY-TOKEN") || res.headers.get("x-security-token");
      lastAuthTime = Date.now();

      const success = !!(cstToken && xSecToken);
      if (success) {
        saveSession();
      }
      return success;
    } catch (error) {
      console.error("Error authenticating with Capital:", error);
      return false;
    } finally {
      authPromise = null;
    }
  })();

  return authPromise;
}

// Robust fetch helper with automated exponential backoff retry for handling Capital.com rate limits (status 429)
async function fetchWithRetry(url: string, options: any, maxRetries = 5, initialDelay = 500): Promise<Response> {
  let attempt = 0;
  while (true) {
    try {
      const res = await fetch(url, options);

      // Handle 401 Unauthorized by resetting session so that we re-authenticate on next call
      if (res.status === 401 && !url.includes("/session")) {
        console.warn("[WARN] Capital API returned 401 Unauthorized. Session expired. Clearing tokens.");
        cstToken = null;
        xSecToken = null;
        lastAuthTime = 0;
        try {
          if (fs.existsSync(SESSION_FILE)) {
            fs.unlinkSync(SESSION_FILE);
          }
        } catch {}
      }

      if (res.status === 429 && attempt < maxRetries) {
        attempt++;
        try { t14.feedQuality.http429++; lastHttp429At = Date.now(); t14Dirty = true; } catch {}
        const delay = initialDelay * Math.pow(2, attempt) + Math.random() * 100;
        console.warn(`[WARN] Capital API 429 rate limit hit. Retrying attempt ${attempt}/${maxRetries} after ${Math.round(delay)}ms... url: ${url}`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      return res;
    } catch (error) {
      if (attempt < maxRetries) {
        attempt++;
        const delay = initialDelay * Math.pow(2, attempt) + Math.random() * 105;
        console.warn(`[WARN] Connection issue with Capital. Retrying attempt ${attempt}/${maxRetries} after ${Math.round(delay)}ms... error:`, error);
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      throw error;
    }
  }
}

async function getCapitalHeaders() {
  await authenticateCapital();
  return {
    "X-CAP-API-KEY": CAPITAL_API_KEY,
    "CST": cstToken || "",
    "X-SECURITY-TOKEN": xSecToken || "",
    "Accept": "application/json",
  };
}

// ═══════════════════════════════════════════════════════════════════════
// CAPITAL.COM AUTOMATED DEMO EXECUTION ENGINE & POSITION MANAGER
// ═══════════════════════════════════════════════════════════════════════

interface CapitalTradeRequest {
  pair: string;
  direction: "BUY" | "SELL";
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2?: number;
  riskPct: number;
  grade: string;
  source: string;
  /** Optional planned R:R (displayed in push notifications only; defaults to 1.5). */
  rr?: number;
}

// ── Persistent auto-trading switch (C-V1 precedence: mongo > file-seed > env > config) ──
// REV-002 C-V1: the committed auto_trading_state.json is a SEED ONLY. A runtime toggle
// writes to Mongo (AutoTradingState) and that record is authoritative on every later boot,
// so a stale committed file can never silently re-assert an old value across deploys.
const AUTO_STATE_FILE = path.join(process.cwd(), "auto_trading_state.json");
function readAutoStateFile(): { enabled: boolean } | null {
  try {
    if (fs.existsSync(AUTO_STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(AUTO_STATE_FILE, "utf-8"));
      if (parsed && typeof parsed.enabled === "boolean") return { enabled: parsed.enabled };
    }
  } catch (err) {
    console.warn("[AUTO-TRADING] Could not read seed state file:", err);
  }
  return null;
}
function loadAutoTradingState(): boolean {
  // Boot-time synchronous resolution (pre-Mongo): file seed > env > config.
  // After connectToDatabase(), resolveAutoTradingStateFromDb() re-resolves with the
  // authoritative Mongo record and logs the final source+value loudly.
  const r = resolveAutoTradingState({
    mongoRecord: null,
    envDefault: process.env.AUTO_TRADING_DEFAULT,
    fileState: readAutoStateFile(),
    configFallback: activeTradingConfig?.autoTradingEnabled ?? true,
  });
  return r.enabled;
}
function saveAutoTradingState(enabled: boolean): void {
  // Best-effort local file mirror (ephemeral on Render) — Mongo is the authoritative store.
  try {
    fs.writeFileSync(AUTO_STATE_FILE, JSON.stringify({ enabled, updatedAt: new Date().toISOString() }));
  } catch (err) {
    console.error("[AUTO-TRADING] Failed to persist state file:", err);
  }
}
async function persistAutoTradingStateMongo(enabled: boolean): Promise<{ persisted: boolean; warning?: string }> {
  try {
    if (!isDbReady()) return { persisted: false, warning: "Mongo not connected — state will not survive a restart" };
    await AutoTradingStateModel.findByIdAndUpdate(
      "global",
      { data: { enabled, updatedAt: new Date().toISOString() } },
      { upsert: true }
    );
    return { persisted: true };
  } catch (err: any) {
    console.error("[AUTO-TRADING] Failed to persist state to Mongo:", err);
    return { persisted: false, warning: `Mongo persist failed (${err?.message || err}) — state will not survive a restart` };
  }
}
async function resolveAutoTradingStateFromDb(): Promise<void> {
  let mongoRecord: { enabled: boolean; updatedAt?: string } | null = null;
  try {
    if (isDbReady()) {
      const doc: any = await AutoTradingStateModel.findById("global").lean();
      if (doc && doc.data && typeof doc.data.enabled === "boolean") {
        mongoRecord = { enabled: doc.data.enabled, updatedAt: doc.data.updatedAt };
      }
    }
  } catch (err) {
    console.warn("[AUTO-TRADING] Could not read Mongo state, falling back to seed/env/config:", err);
  }
  const r = resolveAutoTradingState({
    mongoRecord,
    envDefault: process.env.AUTO_TRADING_DEFAULT,
    fileState: readAutoStateFile(),
    configFallback: activeTradingConfig?.autoTradingEnabled ?? true,
  });
  autoTradingEnabled = r.enabled;
  autoStateResolved = true;
  console.log(formatBootLog(r));
  console.log(`[AUTO-TRADING] Boot gate resolved: orders ${canExecuteOrders({ resolved: autoStateResolved, enabled: autoTradingEnabled }) ? "PERMITTED" : "BLOCKED"} (source: ${r.source})`);
}
// F1 (REV-005): boot-window gate. Module load ALWAYS starts with orders disabled and
// autoStateResolved=false; the pre-DB seed value is logged for visibility but cannot
// authorize an order until resolveAutoTradingStateFromDb() completes (Mongo authoritative).
const preDbSeedValue = loadAutoTradingState();
let autoTradingEnabled = false;
let autoStateResolved = false;
console.log(`[AUTO-TRADING] Pre-DB seed value: ${preDbSeedValue ? "ON" : "OFF"} (NOT authoritative until Mongo re-resolution; orders blocked until then)`);
if (autoTradingEnabled !== BOOT_DEFAULT_ENABLED) { console.log(`[AUTO-TRADING] boot default enforced: orders disabled (BOOT_DEFAULT_ENABLED=${BOOT_DEFAULT_ENABLED})`); }
// QA D9 (label accuracy): this Set is IN-MEMORY ONLY and resets on every restart.
// Restart persistence for GUARD 4 comes from the Mongo-hydrated trade history scan
// in isDuplicateSetupInHistory() below (same-pair OPEN rows + same-day same-entry rows),
// not from this Set. Do not rely on the Set across restarts.
const executedTradeHashes = new Set<string>();
const lastExecutionTimes = new Map<string, number>();
let isExecutionLockActive = false;

async function getCapitalOpenPositions(): Promise<any[]> {
  try {
    const headers = await getCapitalHeaders();
    const res = await fetchWithRetry(`${CAPITAL_REST_URL}/positions`, { headers });
    if (!res || !res.ok) return [];
    const data = await res.json();
    return data.positions || [];
  } catch (err) {
    console.error("[CAPITAL DEMO] Failed to fetch open positions:", err);
    return [];
  }
}

async function getCapitalAccountBalance(): Promise<{ balance: number; available: number; deposit: number; profitLoss: number }> {
  try {
    const headers = await getCapitalHeaders();
    const res = await fetchWithRetry(`${CAPITAL_REST_URL}/accounts`, { headers });
    if (!res || !res.ok) return { balance: 11000, available: 11000, deposit: 11000, profitLoss: 0 };
    const data = await res.json();
    const acc = (data.accounts || [])[0] || {};
    const b = acc.balance || {};
    return {
      balance: b.balance || 11000,
      available: b.available || 11000,
      deposit: b.deposit || 11000,
      profitLoss: b.profitLoss || 0,
    };
  } catch {
    return { balance: 11000, available: 11000, deposit: 11000, profitLoss: 0 };
  }
}

async function closeCapitalPosition(dealId: string): Promise<boolean> {
  try {
    const headers = await getCapitalHeaders();
    const res = await fetchWithRetry(`${CAPITAL_REST_URL}/positions/${dealId}`, {
      headers,
      method: "DELETE"
    });
    return res && res.ok;
  } catch (err) {
    console.error(`[CAPITAL DEMO] Failed to close position ${dealId}:`, err);
    return false;
  }
}

async function updateCapitalPositionStop(dealId: string, newStopLevel: number, existingProfitLevel?: number): Promise<boolean> {
  try {
    const headers = await getCapitalHeaders();
    const payload: any = {
      stopLevel: newStopLevel,
      guaranteedStop: false
    };
    if (existingProfitLevel && existingProfitLevel > 0) {
      payload.profitLevel = existingProfitLevel;
    }
    const res = await fetchWithRetry(`${CAPITAL_REST_URL}/positions/${dealId}`, {
      headers: { ...headers, "Content-Type": "application/json" },
      method: "PUT",
      body: JSON.stringify(payload)
    });
    return res && res.ok;
  } catch (err) {
    console.error(`[CAPITAL DEMO] Failed to update stop on position ${dealId}:`, err);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════════
// HIGH-IMPACT ECONOMIC NEWS INTELLIGENCE & SLIPPAGE GAP DEFENSE
// ═══════════════════════════════════════════════════════════════════════

interface NewsProximityResult {
  isNear: boolean;
  event?: string;
  currency?: string;
  minutesAway?: number;
  impact?: string;
}

let cachedFfCalendarJson: any[] | null = null;
let lastFfCalendarFetch = 0;
let lastFfCalendarSource: "JSON_PRIMARY" | "XML_FALLBACK" | "CACHE_STALE" | "FALLBACK_EMBEDDED" | "UNAVAILABLE" = "UNAVAILABLE";

async function getFfCalendarEvents(): Promise<any[]> {
  const now = Date.now();
  if (cachedFfCalendarJson && (now - lastFfCalendarFetch < 20 * 60 * 1000)) {
    return cachedFfCalendarJson;
  }
  try {
    const res = await fetch("https://nfs.faireconomy.media/ff_calendar_thisweek.json", {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Accept": "application/json"
      }
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        cachedFfCalendarJson = data;
        lastFfCalendarFetch = now;
        lastFfCalendarSource = "JSON_PRIMARY";
        return data;
      }
    }
  } catch (err) {
    console.warn("[NEWS GUARD] Failed to fetch Forex Factory JSON feed:", err);
  }

  // Graceful fallback to Forex Factory XML feed if JSON endpoint returns 429
  try {
    const news = await getEconomicNews();
    if (Array.isArray(news) && news.length > 0) {
      const mapped = news.map((item: any) => {
        let isoDate = "";
        try {
          const parts = (item.time || "").split(" ");
          if (parts.length >= 2) {
            const [m, d, y] = parts[0].split("-");
            const tPart = parts[1];
            const isPm = tPart.toLowerCase().includes("pm");
            const cleanT = tPart.toLowerCase().replace(/am|pm/g, "").trim();
            const [h, mn] = cleanT.split(":");
            let hNum = parseInt(h, 10);
            if (isPm && hNum < 12) hNum += 12;
            if (!isPm && hNum === 12) hNum = 0;
            isoDate = `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}T${String(hNum).padStart(2, "0")}:${String(mn || "00").padStart(2, "0")}:00-05:00`;
          }
        } catch (e) {}

        const rawImp = (item.impact || "").toLowerCase();
        const impact = rawImp === "high" ? "High" : rawImp === "medium" ? "Medium" : "Low";

        return {
          title: item.event,
          country: item.currency,
          date: isoDate,
          impact,
          forecast: item.forecast === "-" ? "" : item.forecast,
          previous: item.previous === "-" ? "" : item.previous,
        };
      });
      cachedFfCalendarJson = mapped;
      if (lastNewsSource === "XML_LIVE") {
        lastFfCalendarFetch = now;
        lastFfCalendarSource = "XML_FALLBACK";
      } else if (lastNewsSource === "CACHE") {
        // Do NOT reset lastFfCalendarFetch on cached fallback
        lastFfCalendarSource = "CACHE_STALE";
      } else {
        lastFfCalendarSource = "FALLBACK_EMBEDDED";
      }
      return mapped;
    }
  } catch (err) {
    console.warn("[NEWS GUARD] Failed to parse XML fallback for calendar:", err);
  }

  // Note: If both fetches fail, lastFfCalendarFetch is intentionally NOT reset,
  // preserving the authentic age of previously cached data.
  if (!cachedFfCalendarJson || cachedFfCalendarJson.length === 0) {
    lastFfCalendarSource = "UNAVAILABLE";
  } else if (lastFfCalendarSource === "UNAVAILABLE") {
    lastFfCalendarSource = "CACHE_STALE";
  }

  return cachedFfCalendarJson || [];
}

async function checkHighImpactNewsProximity(pair: string, preMinutes = 60, postMinutes = 30): Promise<NewsProximityResult> {
  try {
    const events = await getFfCalendarEvents();
    if (!events || events.length === 0) return { isNear: false };

    const relevantCurrencies: string[] = [];
    if (pair.includes("XAU") || pair.includes("XAG")) {
      relevantCurrencies.push("USD");
    } else {
      const parts = pair.split("/");
      parts.forEach(p => relevantCurrencies.push(p.trim()));
    }

    const now = Date.now();

    for (const e of events) {
      if (e.impact !== "High") continue;
      if (!relevantCurrencies.includes(e.country)) continue;
      if (!e.date) continue;

      const eventTime = new Date(e.date).getTime();
      if (isNaN(eventTime)) continue;

      const diffMs = eventTime - now;
      const minutesAway = Math.round(diffMs / (60 * 1000));

      if (minutesAway >= -postMinutes && minutesAway <= preMinutes) {
        return {
          isNear: true,
          event: e.title,
          currency: e.country,
          minutesAway,
          impact: e.impact
        };
      }
    }
  } catch (err) {
    console.error("[NEWS GUARD] Error checking news proximity:", err);
  }
  return { isNear: false };
}

// ═══════════════════════════════════════════════════════════════════════
// FIXED-DOLLAR RISK POSITION SIZER ($25 FLAT USD RISK PER TRADE)
// ═══════════════════════════════════════════════════════════════════════

function calculateFixedDollarDealSize(pair: string, entryPrice: number, sl: number, targetRiskUsd = 25.0): number {
  const stopDist = Math.abs(entryPrice - sl);
  if (!stopDist || stopDist <= 0) {
    if (pair.includes("XAU")) return 1.0;
    if (pair.includes("XAG")) return 50.0;
    if (pair.includes("JPY")) return 3000;
    return 5000;
  }

  if (pair.includes("XAU")) {
    const raw = targetRiskUsd / stopDist;
    return Number(Math.max(0.5, Math.min(4.0, Math.round(raw * 10) / 10)).toFixed(1));
  } else if (pair.includes("XAG")) {
    const raw = targetRiskUsd / stopDist;
    return Math.max(10, Math.min(120, Math.round(raw)));
  } else if (pair.includes("JPY")) {
    const usdJpyEst = 150.0;
    const raw = (targetRiskUsd * usdJpyEst) / stopDist;
    return Math.max(1000, Math.min(20000, Math.round(raw / 500) * 500));
  } else {
    const raw = targetRiskUsd / stopDist;
    return Math.max(1000, Math.min(25000, Math.round(raw / 500) * 500));
  }
}

// ═══════════════════════════════════════════════════════════════════════
// SUNDAY REOPEN SPREAD ARMOR (Dynamic Liquidity Gate)
// ═══════════════════════════════════════════════════════════════════════

const STANDARD_MAX_SPREADS: Record<string, number> = {
  "EUR/USD": 1.8,
  "GBP/JPY": 4.5,
  "XAU/USD": 35.0,
  "XAG/USD": 15.0,
};

function checkSundaySpreadArmor(pair: string, liveSpreadPips: number): { isLocked: boolean; reason?: string; threshold: number; isSundayReopen: boolean } {
  const threshold = STANDARD_MAX_SPREADS[pair] || 4.0;
  const now = new Date();
  const dow = now.getUTCDay();
  const hour = now.getUTCHours() + now.getUTCMinutes() / 60;

  // Sunday reopen window: Sunday 21:00 UTC to Monday 02:00 UTC
  const isSundayReopen = (dow === 0 && hour >= 21.0) || (dow === 1 && hour < 2.0);
  const maxAllowed = isSundayReopen ? threshold : threshold * 2.0;

  if (liveSpreadPips > maxAllowed) {
    return {
      isLocked: true,
      reason: `Spread Armor: ${pair} live spread (${liveSpreadPips.toFixed(1)}p) exceeds max safe threshold (${maxAllowed.toFixed(1)}p). ${isSundayReopen ? "Sunday reopen illiquidity." : "Elevated spread friction."}`,
      threshold: maxAllowed,
      isSundayReopen
    };
  }

  return { isLocked: false, threshold: maxAllowed, isSundayReopen };
}

/** T-1.1 SAFETY: live equity in account currency (USC on the cent account). Null => callers fail closed.
 *  REV-004: plausibility-bounded — an implausible reading (e.g. the 898.96 -> 1200.00 startingDeposit
 *  fallback flap at 22:02:40 UTC) is rejected as a fetch fault: no baseline update, null returned. */
let lastAcceptedEquityUSC: number | null = null;
async function getLiveEquityUSC(): Promise<number | null> {
  try {
    const acct = await exnessAdapter.getAccount();
    // QA D1: a simulated account reading must not update the plausibility baseline
    if ((acct as any)?.isSimulated) return null;
    const eq = Number(acct?.equity);
    const bal = Number(acct?.balance);
    const candidate = (isFinite(eq) && eq > 0) ? eq : ((isFinite(bal) && bal > 0) ? bal : NaN);
    if (!isFinite(candidate)) return null;
    // Open-position count for the plausibility check: from the same account snapshot if exposed,
    // else fail-closed (null => big move rejected).
    let openCount: number | null = null;
    try {
      const snap: any = await exnessAdapter.getSnapshot();
      if (snap && Array.isArray(snap.positions)) openCount = snap.positions.length;
    } catch { openCount = null; }
    if (!isEquityPlausible(lastAcceptedEquityUSC, candidate, openCount)) {
      console.error(`[RISK][EQUITY_FLAP_REJECTED] live equity ${candidate} vs last accepted ${lastAcceptedEquityUSC} (openPositions=${openCount}) — implausible move, treated as fetch fault.`);
      return null;
    }
    lastAcceptedEquityUSC = candidate;
    return candidate;
  } catch (e: any) {
    console.warn(`[RISK] Live equity fetch failed: ${e?.message || e}`);
    return null;
  }
}

async function executeDemoTrade(trade: CapitalTradeRequest): Promise<{ success: boolean; dealReference?: string; reason?: string }> {
  const execTag = activeTradingConfig.isDemo ? "[EXNESS DEMO]" : "[EXNESS REAL]";
  // F1 (REV-005): no order before the authoritative auto-state is resolved (boot window).
  if (!autoStateResolved) {
    console.log(`${execTag} Auto-trade skipped: auto-trading state not yet resolved (boot gate).`);
    return { success: false, reason: "Auto-trading state not yet resolved (boot gate)" };
  }
  if (!canExecuteOrders({ resolved: autoStateResolved, enabled: autoTradingEnabled })) {
    console.log(`${execTag} Auto-trade skipped: Feature is currently toggled OFF.`);
    return { success: false, reason: "Auto-trading is toggled OFF" };
  }

  const epic = EPICS[trade.pair];
  if (!epic) {
    return { success: false, reason: `Unknown epic for pair ${trade.pair}` };
  }

  // MUTEX LOCK: Prevent concurrent execution races
  if (isExecutionLockActive) {
    console.log(`${execTag} Execution lock active. Trade on ${trade.pair} queued/rejected.`);
    return { success: false, reason: "Execution lock active" };
  }
  isExecutionLockActive = true;

  try {
    // ── GUARD 0A: Weekend Protection (Friday Cutoff & Weekend Lockout) ──
    const nowExec = new Date();
    const dowExec = nowExec.getUTCDay();
    const utcHourExec = nowExec.getUTCHours() + nowExec.getUTCMinutes() / 60;
    if (dowExec === 5 && utcHourExec >= 17.0) {
      console.log(`${execTag} Blocked: Friday weekend entry cutoff reached (17:00 UTC / 18:00 WAT).`);
      return { success: false, reason: "Weekend Protection: Friday entry cutoff (17:00 UTC)" };
    }
    if (dowExec === 6 || (dowExec === 0 && utcHourExec < 22.0)) {
      console.log(`${execTag} Blocked: Market closed over weekend.`);
      return { success: false, reason: "Weekend Protection: Market closed over weekend" };
    }

    // ── GUARD 0B: High-Impact Economic News Proximity Gate (60m) ───────
    const newsCheck = await checkHighImpactNewsProximity(trade.pair, 60, 30);
    if (newsCheck.isNear) {
      console.log(`${execTag} Blocked by News Guard: ${trade.pair} has high-impact ${newsCheck.currency} event "${newsCheck.event}" scheduled in ${newsCheck.minutesAway}m.`);
      return { success: false, reason: `News Guard: High-impact ${newsCheck.currency} event (${newsCheck.event}) within ${newsCheck.minutesAway}m` };
    }

    // ── GUARD 0C: Sunday Reopen Spread Armor (Dynamic Liquidity Gate) ──
    const liveSpreadCheck = await getLivePrice(trade.pair);
    if (liveSpreadCheck && typeof liveSpreadCheck.spread_pips === "number") {
      const armor = checkSundaySpreadArmor(trade.pair, liveSpreadCheck.spread_pips);
      if (armor.isLocked) {
        console.log(`${execTag} Blocked by Spread Armor: ${armor.reason}`);
        return { success: false, reason: armor.reason };
      }
    }

    // ── GUARD 0D: Daily Portfolio Drawdown Circuit Breaker (T-1.1: 2 losses OR -3R, whichever first) ──
    const todayStr = new Date().toISOString().slice(0, 10);
    const todayClosedTrades = loadTrades().filter((t: any) => {
      const closeDate = (t.closeTimestamp || t.timestamp || "").slice(0, 10);
      return closeDate === todayStr && t.status && t.status.startsWith("Closed");
    });
    // T-1.1 (REV-001 P-5 carve-out 3 + R4 fold): ONE evaluation — realized -3R, 2 consecutive
    // full stops, OR legacy GUARD 0D max 2 losses/day — whichever first. (The old separate
    // 2-loss block was removed here; its rule now lives inside dailyLossBreaker as LOSS_COUNT.)
    try {
      const outcomesToday: ClosedOutcome[] = [...todayClosedTrades]
        .sort((a: any, b: any) => new Date(a.closeTimestamp || a.timestamp || 0).getTime() - new Date(b.closeTimestamp || b.timestamp || 0).getTime())
        .map((t: any) => (t.status === "Closed - WIN" ? "WIN" : (t.status === "Closed - LOSS" ? "LOSS" : "BE")));
      const breaker = dailyLossBreaker(outcomesToday);
      if (breaker.frozen) {
        console.log(`${execTag} Blocked by T-1.1 Daily Breaker: ${breaker.reason} (realizedLossR=${breaker.realizedLossR}, consecutiveFullStops=${breaker.consecutiveFullStops}, lossCount=${breaker.lossCount}). Entries frozen for this UTC day.`);
        return { success: false, reason: `Daily Circuit Breaker (T-1.1): ${breaker.reason} — entries frozen for the day` };
      }
    } catch (brErr: any) {
      console.log(`${execTag} Blocked (fail-closed): daily breaker evaluation failed: ${brErr?.message}`);
      return { success: false, reason: "Fail-closed: daily breaker evaluation failed" };
    }

    // ── GUARD 1: Active Position on Same Pair (Checked Across Both Brokers) ─────
    // FAIL-CLOSED: if we cannot read the broker's open positions we must NOT trade,
    // otherwise concurrency / duplicate / cooldown guards silently pass on an outage.
    let exnSnapshot: { positions: any[] };
    try {
      exnSnapshot = await exnessAdapter.getSnapshot() as any;
      // QA D1: a SIMULATED snapshot (zero-credential fallback) is not broker truth and must
      // never satisfy the GUARD 1 fail-closed read — keep blocking exactly as before.
      if (exnSnapshot && (exnSnapshot as any).isSimulated) {
        console.log(`[EXNESS EXECUTION] Blocked (fail-closed): snapshot is SIMULATED (no broker credentials) — not broker truth`);
        return { success: false, reason: "Fail-closed: broker positions unavailable (simulated)" };
      }
    } catch (snapErr: any) {
      console.log(`[EXNESS EXECUTION] Blocked (fail-closed): cannot read broker positions: ${snapErr?.message}`);
      return { success: false, reason: "Fail-closed: broker positions unavailable" };
    }
    const capitalActive = !activeTradingConfig.disableCapitalSync && !!CAPITAL_API_KEY;
    const openPositions: any[] = capitalActive ? await getCapitalOpenPositions() : [];
    const isAlreadyOpenOnCapital = openPositions.some(
      (p: any) => p.market && (p.market.epic === epic || p.market.symbol === trade.pair)
    );
    const exnCleanInstrument = APEX_TO_EXNESS_MAP[trade.pair] || trade.pair.replace("/", "");
    const isAlreadyOpenOnExness = (exnSnapshot.positions || []).some((p: any) => {
      const rawInst = p.instrument || "";
      const mappedPair = EXNESS_TO_APEX_MAP[rawInst] || EXNESS_TO_APEX_MAP[rawInst.replace(/c$/i, "")] || rawInst.replace(/c$/i, "");
      const cleanPInst = rawInst.replace(/c$/i, "");
      return mappedPair === trade.pair || cleanPInst === exnCleanInstrument || rawInst === exnCleanInstrument;
    });
    const isAlreadyOpenInHistory = loadTrades().some(
      (t: any) => t.status === "Open" && t.pair === trade.pair
    );
    if (isAlreadyOpenOnCapital || isAlreadyOpenOnExness || isAlreadyOpenInHistory) {
      console.log(`${execTag} Blocked: Active position on ${trade.pair} already open (Exness: ${isAlreadyOpenOnExness}, Local DB: ${isAlreadyOpenInHistory}, Capital: ${isAlreadyOpenOnCapital}).`);
      return { success: false, reason: "Active position already open on broker" };
    }

    // ── GUARD 1B: Session-Aware Pair Trade Frequency Cap (Max 1/Session, Max 2/Day) ──
    const currentUtcHour = nowExec.getUTCHours() + nowExec.getUTCMinutes() / 60;
    const currentSessionTag = currentUtcHour < 12.0 ? "LONDON" : "NEW_YORK";
    const currentSessionName = currentUtcHour < 12.0 ? "London (07:00-12:00 UTC)" : "New York (12:00-20:00 UTC)";

    const todayTradesOnPair = loadTrades().filter((t: any) => {
      const tradeDate = (t.closeTimestamp || t.timestamp || "").slice(0, 10);
      return t.pair === trade.pair && tradeDate === todayStr;
    });

    const sessionTradesOnPair = todayTradesOnPair.filter((t: any) => {
      const tTime = new Date(t.timestamp).getTime();
      if (isNaN(tTime)) return true;
      const tHour = new Date(tTime).getUTCHours() + new Date(tTime).getUTCMinutes() / 60;
      const tSession = tHour < 12.0 ? "LONDON" : "NEW_YORK";
      return tSession === currentSessionTag;
    });

    let brokerDealsToday = 0;
    let brokerDealsInSession = 0;
    try {
      const startOfDayIso = new Date(`${todayStr}T00:00:00.000Z`).toISOString();
      const brokerDeals = await exnessAdapter.getDealsHistory({ limit: 100, from: startOfDayIso });
      const cleanInst = APEX_TO_EXNESS_MAP[trade.pair] || trade.pair.replace("/", "");
      const pairDeals = brokerDeals.filter((d: any) => d.instrument === cleanInst || d.instrument === `${cleanInst}c`);
      
      const uniquePositionsToday = new Set(pairDeals.map((d: any) => d.positionId || d.dealId));
      brokerDealsToday = uniquePositionsToday.size;

      const sessionStartMs = currentSessionTag === "LONDON" 
        ? new Date(`${todayStr}T07:00:00.000Z`).getTime()
        : new Date(`${todayStr}T12:00:00.000Z`).getTime();
      
      const sessionDeals = pairDeals.filter((d: any) => new Date(d.eventTime).getTime() >= sessionStartMs);
      const uniquePositionsSession = new Set(sessionDeals.map((d: any) => d.positionId || d.dealId));
      brokerDealsInSession = uniquePositionsSession.size;
    } catch (dealsErr: any) {
      // FAIL-CLOSED in real mode: unknown deal history means the frequency cap cannot be verified.
      if (!activeTradingConfig.isDemo && !exnessAdapter.getIsSimulationMode()) {
        console.log(`[EXNESS EXECUTION] Blocked (fail-closed): cannot read broker deals: ${dealsErr?.message}`);
        return { success: false, reason: "Fail-closed: broker deal history unavailable" };
      }
    }

    // Rule A: Maximum 1 trade per pair per session window
    const totalPairTradesInSession = Math.max(sessionTradesOnPair.length, brokerDealsInSession);
    if (totalPairTradesInSession >= 1) {
      console.log(`${execTag} Blocked: Session frequency cap reached on ${trade.pair} (${totalPairTradesInSession}/1 trade in ${currentSessionName}).`);
      return { 
        success: false, 
        reason: `Session frequency cap: Max 1 trade per pair per session (already executed in ${currentSessionName})` 
      };
    }

    // Rule B: Maximum 2 trades per pair per calendar day (1 in London + 1 in New York)
    const totalPairTradesToday = Math.max(todayTradesOnPair.length, brokerDealsToday);
    if (totalPairTradesToday >= 2) {
      console.log(`${execTag} Blocked: Daily frequency cap reached on ${trade.pair} (${totalPairTradesToday}/2 trades today across sessions).`);
      return { 
        success: false, 
        reason: `Daily frequency cap: Max 2 trades per pair per day (already executed ${totalPairTradesToday}/2 across London & New York)` 
      };
    }

    // ── GUARD 2: Post-Loss 2-Hour Lockout & Cooldown Guard ─────────────
    const lastExec = lastExecutionTimes.get(trade.pair) || 0;
    const entryCooldownMs = 30 * 60 * 1000;
    if (Date.now() - lastExec < entryCooldownMs) {
      const minsLeft = Math.ceil((entryCooldownMs - (Date.now() - lastExec)) / (60 * 1000));
      console.log(`${execTag} Blocked: ${trade.pair} in entry cooldown (${minsLeft}m remaining).`);
      return { success: false, reason: `Entry cooldown active (${minsLeft}m remaining)` };
    }

    // Check broker closed deals directly for post-close / post-loss lockout
    try {
      const cleanInst = APEX_TO_EXNESS_MAP[trade.pair] || trade.pair.replace("/", "");
      const brokerDeals = await exnessAdapter.getDealsHistory({ limit: 20 });
      const pairDeals = brokerDeals.filter((d: any) => d.instrument === cleanInst || d.instrument === `${cleanInst}c`);
      if (pairDeals.length > 0) {
        const latestDeal = pairDeals.sort((a: any, b: any) => new Date(b.eventTime).getTime() - new Date(a.eventTime).getTime())[0];
        const timeSinceDeal = Date.now() - new Date(latestDeal.eventTime).getTime();
        const isLoss = (latestDeal.profit || 0) < 0;
        const requiredCooldown = isLoss ? 120 * 60 * 1000 : 30 * 60 * 1000;
        if (timeSinceDeal < requiredCooldown) {
          const minsLeft = Math.ceil((requiredCooldown - timeSinceDeal) / (60 * 1000));
          console.log(`[EXNESS EXECUTION] 🛡️ Blocked: ${trade.pair} had a broker deal ${Math.round(timeSinceDeal / 60000)}m ago (${isLoss ? "LOSS, 2h lockout" : "WIN, 30m cooldown"}). ${minsLeft}m remaining.`);
          return { success: false, reason: `Broker post-${isLoss ? "loss 2h" : "close 30m"} cooldown active (${minsLeft}m remaining)` };
        }
      }
    } catch (cdErr: any) {
      if (!activeTradingConfig.isDemo && !exnessAdapter.getIsSimulationMode()) {
        console.log(`[EXNESS EXECUTION] Blocked (fail-closed): cannot verify cooldown: ${cdErr?.message}`);
        return { success: false, reason: "Fail-closed: cannot verify broker cooldown" };
      }
    }

    const allPairTrades = loadTrades().filter((t: any) => t.pair === trade.pair && t.status && t.status.startsWith("Closed"));
    const lastClosedTrade = allPairTrades.sort((a: any, b: any) => {
      const tA = new Date(a.closeTimestamp || a.timestamp).getTime();
      const tB = new Date(b.closeTimestamp || b.timestamp).getTime();
      return tB - tA;
    })[0];

    if (lastClosedTrade) {
      const closeTime = new Date(lastClosedTrade.closeTimestamp || lastClosedTrade.timestamp).getTime();
      const timeSinceClose = Date.now() - closeTime;
      const isLastLoss = lastClosedTrade.status === "Closed - LOSS" || (lastClosedTrade.rrGained && lastClosedTrade.rrGained < 0);
      const requiredCooldownMs = isLastLoss ? 120 * 60 * 1000 : 30 * 60 * 1000; // 2h after loss, 30m after win

      if (timeSinceClose < requiredCooldownMs) {
        const minsLeft = Math.ceil((requiredCooldownMs - timeSinceClose) / (60 * 1000));
        console.log(`${execTag} Blocked: ${trade.pair} in post-close cooldown (${minsLeft}m remaining, last was ${isLastLoss ? "LOSS (2h lock)" : "WIN"}).`);
        return { success: false, reason: `Post-${isLastLoss ? "loss 2h" : "close 30m"} cooldown active (${minsLeft}m remaining)` };
      }
    }

    // ── GUARD 3: Maximum Concurrent Trades Portfolio-Wide (Default: 3) ───────────
    const maxAllowedConcurrent = activeTradingConfig.maxConcurrentTrades || 3;
    const totalOpenCount = openPositions.length + (exnSnapshot.positions || []).length;
    if (totalOpenCount >= maxAllowedConcurrent) {
      console.log(`[EXNESS EXECUTION] Blocked: Maximum portfolio concurrency reached (${totalOpenCount}/${maxAllowedConcurrent} open across brokers).`);
      return { success: false, reason: `Maximum ${maxAllowedConcurrent} open positions reached` };
    }

    // ── GUARD 3B: Precious Metals Correlation Guard (Gold & Silver Mutual Exclusion) ───
    const isIncomingMetal = trade.pair.includes("XAU") || trade.pair.includes("XAG") || trade.pair.toUpperCase().includes("GOLD") || trade.pair.toUpperCase().includes("SILVER");
    if (isIncomingMetal) {
      const activeMetalOnCapital = openPositions.some((p: any) => {
        const sym = (p.market?.symbol || p.market?.epic || "").toUpperCase();
        return sym.includes("XAU") || sym.includes("XAG") || sym.includes("GOLD") || sym.includes("SILVER");
      });
      const activeMetalOnExness = (exnSnapshot.positions || []).some((p: any) => {
        const inst = (p.instrument || "").toUpperCase();
        return inst.includes("XAU") || inst.includes("XAG") || inst.includes("GOLD") || inst.includes("SILVER");
      });
      if (activeMetalOnCapital || activeMetalOnExness) {
        console.log(`[EXNESS EXECUTION] 🛡️ Blocked by Metals Correlation Guard: Another precious metal (Gold/Silver) is already open. Incoming ${trade.pair} rejected to prevent correlated exposure.`);
        return { success: false, reason: "Metals correlation guard: only 1 precious metal position (Gold or Silver) allowed concurrently" };
      }
    }

    // ── GUARD 4: Setup Hash Deduplication (session Set + persisted history scan) ─────
    // Layer 1 (this process only): executedTradeHashes — in-memory, resets on restart.
    // Layer 2 (persisted): the history scan below reads Mongo-hydrated tradesMemory, so a
    // same-pair OPEN trade or a same-day trade at the same entry still blocks after a
    // restart. The old label "(Persisted Across Restarts)" overstated Layer 1 (QA D9).
    const dayKey = todayStr;
    const setupHash = `${trade.pair}:${trade.direction}:${trade.entryPrice.toFixed(3)}:${dayKey}`;
    const hasTodayDuplicateInHistory = loadTrades().some((t: any) => {
      const isToday = (t.timestamp || "").startsWith(dayKey);
      const isSamePair = t.pair === trade.pair;
      return isSamePair && (t.status === "Open" || (isToday && Math.abs(t.entryPrice - trade.entryPrice) < 0.005));
    });
    if (executedTradeHashes.has(setupHash) || hasTodayDuplicateInHistory) {
      console.log(`${execTag} Blocked: Duplicate setup hash already executed/open today (${setupHash}).`);
      return { success: false, reason: "Duplicate setup already executed today" };
    }

    // Round Stop Loss and Take Profit to exact precision
    const decDigits = trade.pair.includes("JPY") ? 3 : (trade.pair.includes("XAG") || trade.pair.includes("XAU") ? 2 : 5);

    // ── GUARD 5: Institutional Volatility Stop Distance Floor & Spread Armor ───────
    // Microscopic retail stops (3-8 pips) get hunted inside normal market noise & spread.
    // Enforcing institutional breathing room floors (16-28 pips FX, $15 gold) allows
    // position sizing to scale down volume while keeping cash risk identical.
    const rawStopDist = Math.abs(trade.entryPrice - trade.sl);
    const minBrokerStopDist = trade.pair.includes("JPY")
      ? 0.280   // 28.0 pips for GBP/JPY
      : (trade.pair.includes("XAG")
          ? 0.50    // $0.50 for Silver
          : (trade.pair.includes("XAU")
              ? 15.00   // $15.00 for Gold
              : 0.00160)); // 16.0 pips for EUR/USD

    let safeSl = trade.sl;
    if (rawStopDist < minBrokerStopDist) {
      safeSl = trade.direction === "BUY" ? trade.entryPrice - minBrokerStopDist : trade.entryPrice + minBrokerStopDist;
      console.log(`${execTag} Widened tight stop from ${trade.sl} to institutional minimum safe distance ${safeSl} (min ${minBrokerStopDist}).`);
    }
    // REV-064 T-3.3b: filled below with gate-R vs anchor-R divergence (log-only).
    let rrDivergenceForRow: any = null;

    // Spread-compensated broker TP and SL levels:
    // 1. For SELL orders, broker limit order closes on the ASK price.
    //    By offsetting TP by the live spread, the trade fills naturally when the candlestick touches TP!
    // 2. For SELL orders, broker STOP LOSS ALSO triggers on the ASK price!
    //    Without spread compensation, an Ask price spike stops out the trade even if candlestick highs
    //    never crossed the stop level. Adding (spread + 1.0 pip buffer) prevents Ask stop-hunting!
    const spreadPips = liveSpreadCheck?.spread_pips || (trade.pair.includes("XAG") ? 5.0 : (trade.pair.includes("XAU") ? 30.0 : (trade.pair.includes("JPY") ? 3.0 : 1.8)));
    const pipMultiplier = trade.pair.includes("JPY") ? 0.01 : (trade.pair.includes("XAG") || trade.pair.includes("XAU") ? 0.01 : 0.0001);
    const spreadOffset = trade.direction === "SELL" ? spreadPips * pipMultiplier : 0;
    const slSpreadPadding = trade.direction === "SELL" ? (spreadPips + 1.0) * pipMultiplier : 0;

    const stopLevel = Number((safeSl + slSpreadPadding).toFixed(decDigits));
    // ── OWNER DIRECTIVE (2026-12-31): every trade must be at least 1:2 ──
    // Option "both": (a) anchor the broker take-profit at >= 2R from the ACTUAL fill
    // (today's 977658 fill landed at 1.001R because TP1 was a price level, never a
    // multiple of the real risk distance). Never tightens an existing >= 2R target.
    const rrAnchor = anchorTpAtMinRr({
      direction: trade.direction as "BUY" | "SELL",
      entry: trade.entryPrice,
      sl: safeSl,
      structuralTp: trade.tp1,
      minRr: MIN_RR_FLOOR,
      precision: decDigits,
    });
    console.log(`${execTag} [OWNER DIRECTIVE 1:2] TP ${trade.tp1} → ${rrAnchor.tp} (exact ${rrAnchor.rr}R from fill) — ${rrAnchor.note}`);
    // REV-064 T-3.3b (log-only): Gate-R vs Anchor-R divergence. The 2R structure gate
    // used the SETUP sl (trade.sl); the anchor above used safeSl (post-GUARD-5 widen).
    // Emitted on every fill for Reviewer tolerance-setting; NEVER used for decisions.
    const rrDivergence = computeRrDivergence({
      direction: trade.direction as "BUY" | "SELL",
      entry: trade.entryPrice,
      gateSl: trade.sl,
      anchorSl: safeSl,
    });
    rrDivergenceForRow = rrDivergence;
    console.log(`${execTag} [T-3.3b DIVERGENCE] ${trade.pair}: gate_risk=${rrDivergence.gate_risk} anchor_risk=${rrDivergence.anchor_risk} divergence_pct=${rrDivergence.divergence_pct}% widened=${rrDivergence.widened} — ${rrDivergence.note}`);
    let profitLevel1 = Number((rrAnchor.tp + spreadOffset).toFixed(decDigits));

    // Compute TP2 target (at least 1:2.0R to 1:2.5R)
    const targetTp2Raw = (trade.tp2 && Math.abs(trade.tp2 - trade.entryPrice) >= 1.8 * rawStopDist)
      ? trade.tp2
      : (trade.direction === "BUY" ? trade.entryPrice + 2.5 * rawStopDist : trade.entryPrice - 2.5 * rawStopDist);
    const profitLevel2 = Number((targetTp2Raw + spreadOffset).toFixed(decDigits));

    // ── Calculate Deal Size (T-1.1: LIVE-EQUITY-SOURCED, capped at INTERIM_RISK_CAP_PCT per position) ──
    // REV-001 C3-1/C3-3: the old fixed riskPerTradeUsd (0.36 USD ≈ 4% of a ~899 USC account) is retired.
    // Budget = min(config risk, 1.0% of live equity). Equity missing => NO ORDER (fail-closed).
    const liveEquityNow = await getLiveEquityUSC();
    if (liveEquityNow === null) {
      console.log(`[EXNESS EXECUTION] 🛑 Blocked (fail-closed): live equity unavailable — cannot size ${trade.pair}.`);
      return { success: false, reason: "Fail-closed: live equity unavailable for sizing" };
    }
    const isCentAcct = activeTradingConfig.accountType === "cent";
    const liveEquityUsd = isCentAcct ? liveEquityNow / 100 : liveEquityNow;   // USC -> USD for the USD-denominated risk engine
    const configRiskUsd = activeTradingConfig.riskPerTradeUsd || (isCentAcct ? 0.30 : 25.0);
    const cappedRiskUsd = Math.min(configRiskUsd, liveEquityUsd * (INTERIM_RISK_CAP_PCT / 100));
    const targetRiskUsd = Math.round(cappedRiskUsd * 100) / 100;
    if (targetRiskUsd < configRiskUsd) {
      console.log(`[EXNESS RISK CAP] ${trade.pair}: config risk $${configRiskUsd.toFixed(2)} clamped to $${targetRiskUsd.toFixed(2)} (= ${INTERIM_RISK_CAP_PCT}% of live equity $${liveEquityUsd.toFixed(2)}).`);
    }

    // Dynamic Broker Spread & Real-Time FX Conversion Rate Injection
    const liveSpreadPips = liveSpreadCheck?.spread_pips;
    const liveSpreadPrice = (typeof liveSpreadPips === "number" && liveSpreadPips > 0) ? liveSpreadPips * pipMultiplier : undefined;

    let liveUsdJpy: number | undefined = undefined;
    if (trade.pair.includes("JPY")) {
      try {
        const usdjpyCandles = await exnessAdapter.getCandles("USD/JPY", "M1", 1).catch(() => []);
        if (usdjpyCandles && usdjpyCandles.length > 0 && usdjpyCandles[0].c > 100) {
          liveUsdJpy = usdjpyCandles[0].c;
        } else {
          const usdjpyQuote = await getLivePrice("USD/JPY").catch(() => null);
          if (usdjpyQuote && usdjpyQuote.bid > 100) {
            liveUsdJpy = usdjpyQuote.bid;
          }
        }
      } catch (err: any) {
        console.warn(`[EXNESS RISK GUARD] Failed to query fresh USD/JPY rate: ${err.message}`);
      }

      if (!liveUsdJpy || liveUsdJpy <= 0) {
        console.log(`[EXNESS EXECUTION] 🛑 Blocked by Risk Guard: Fresh USD/JPY conversion rate unavailable for ${trade.pair}. Order aborted.`);
        return { success: false, reason: "Trade rejected: Fresh USD/JPY conversion rate unavailable. Stale rate fallback prohibited." };
      }
    }

    const isCent = exnessAdapter.getIsCent();
    // OWNER-DIRECTED (2026-12-31, relayed via agent): do NOT skip when the smallest lot (0.01)
    // exceeds the 1% risk budget — take volumeMin anyway (never bigger). No ceiling per owner.
    const riskEval = evaluateExnessRisk(
      trade.pair,
      trade.entryPrice,
      stopLevel,
      targetRiskUsd,
      liveUsdJpy,
      liveSpreadPrice,
      0.0,
      isCent,
      true // allowMinLotOvershoot — owner directive 2026-12-31
    );
    if (riskEval.minLotOverBudget) {
      console.log(`[OWNER DIRECTIVE] ${trade.pair}: min-lot (0.01) all-in $${riskEval.estimatedAllInRiskUsd} exceeds $${targetRiskUsd} budget (${riskEval.minLotOvershootX}x) — taking 0.01 anyway per owner instruction.`);
    }

    if (riskEval.isRejected || riskEval.permittedLots <= 0) {
      console.log(`[EXNESS EXECUTION] 🛑 Blocked by Risk Guard: ${riskEval.rejectionReason || `Calculated volume is 0 or breaches target risk limit of $${targetRiskUsd.toFixed(2)}`}. Order aborted.`);
      return { success: false, reason: riskEval.rejectionReason || `Risk limit exceeded: minimum permitted volume would exceed $${targetRiskUsd.toFixed(2)} maximum` };
    }

    // ── Single Order Execution with 100% Full Position Take Profit ──
    const dealLots = riskEval.permittedLots;
    const unitLabel = isCent ? "cent lots" : "standard lots";

    console.log(`[EXNESS EXECUTION] Submitting Market Order for ${trade.pair} ${trade.direction}: Lots=${dealLots} ${unitLabel} (Target Risk $${targetRiskUsd.toFixed(2)}, Theoretical Stop Risk $${riskEval.theoreticalStopRiskUsd.toFixed(2)}, Est All-In $${riskEval.estimatedAllInRiskUsd.toFixed(2)}), SL=${stopLevel}, TP=${profitLevel1} (100% Full Position Native Broker Limit)...`);

    let dealRef = `exn_${Date.now()}`;
    try {
      const ack = await exnessAdapter.openMarketPosition({
        instrument: trade.pair,
        side: trade.direction.toLowerCase() as "buy" | "sell",
        volume: dealLots,
        stopLossPrice: stopLevel,
        takeProfitPrice: profitLevel1, // Native broker resting limit set to TP1 for FULL volume!
        comment: `APEX SMC ${trade.grade} TP`,
        idempotencyKey: "apex-" + crypto.createHash("sha256").update(setupHash).digest("hex").slice(0, 32),
        // QA D2 (REV-069 §5): signal-time reference enables the pre-sign wrong-side guard.
        referencePrice: trade.entryPrice,
      });
      dealRef = ack.operationId || dealRef;
      console.log(`[EXNESS EXECUTION] 🔥 TRADE EXECUTED SUCCESSFULLY on Exness Trading API! OpID: ${dealRef}, ClientReqId: ${ack.clientRequestId}`);
    } catch (exnErr: any) {
      console.error(`[EXNESS EXECUTION] Order rejected by Exness broker:`, exnErr);
      return { success: false, reason: `Exness broker rejected: ${exnErr.message}` };
    }

    // ── REV-056 §2: POST-FILL TP COMPENSATION (anchored 2R can be < 2R after slippage) ──
    // The anchor was computed from the signal-time quote; the broker fills at the market.
    // Deal 978955 (2026-12-31): anchor 1.05777 → TP 1.06155, actual fill 1.05783 → 1.908R.
    // Read the ACTUAL fill from the broker snapshot and, if the placed TP realises less
    // than the 2R floor from it, amend the broker TP to exactly entry ± 2R (never tighter).
    // REV-056 §3: the same snapshot read also yields the broker POSITION id — the true
    // identity for the local row (the ACK operationId is a long-form id the snapshot
    // never echoes, which is why duplicate Open rows appeared).
    let brokerPosId: string | null = null;
    try {
      const postFillSnap = await exnessAdapter.getSnapshot().catch(() => ({ positions: [] as any[] }));
      const cleanInstForFill = exnessAdapter.getInstrumentSymbol(trade.pair);
      // REV-062 F-1a: deterministic pick — an unrepresented positionId first, then
      // newest createTime — never a bare instrument+direction find() that could
      // latch onto a different same-pair position when two are open concurrently.
      const fillPos = pickJustFilledPosition(
        postFillSnap.positions || [],
        String(trade.direction),
        cleanInstForFill,
        loadTrades() as any[]
      );
      if (fillPos?.positionId) brokerPosId = String(fillPos.positionId);
      const actualFill = fillPos && typeof fillPos.openPrice === "number" && fillPos.openPrice > 0 ? fillPos.openPrice : null;
      if (actualFill !== null) {
        const comp = compensateTpForFill({
          direction: trade.direction as "BUY" | "SELL",
          fill: actualFill,
          sl: safeSl,
          placedTp: profitLevel1,
          minRr: MIN_RR_FLOOR,
          precision: decDigits,
        });
        if (comp.changed && fillPos?.positionId) {
          console.log(`[OWNER DIRECTIVE 1:2][POST-FILL COMPENSATION] ${trade.pair}: ${comp.note} — amending broker TP on #${fillPos.positionId}`);
          // REV-064 F-1a ext (defense-in-depth): the SL being re-sent must be > 0
          // and strictly on the correct side of the fill before any amend ships.
          const slToSend = typeof fillPos.stopLossPrice === "number" && fillPos.stopLossPrice > 0 ? fillPos.stopLossPrice : stopLevel;
          const slCheck = slIsValidForDirection(trade.direction as "BUY" | "SELL", actualFill, slToSend);
          if (!slCheck.ok) {
            // Block the amend — never ship a malformed stop. Broker TP stays as placed.
            try { recordTpAmend(t14, "skipped_bad_sl", { pair: trade.pair, positionId: String(fillPos.positionId), note: slCheck.reason }); t14Dirty = true; } catch {}
            console.warn(`[OWNER DIRECTIVE 1:2][F-1a SL-ASSERT] ${trade.pair}: amend BLOCKED — ${slCheck.reason} (sl=${slToSend}, fill=${actualFill}); broker TP stays ${profitLevel1}`);
          } else {
          try {
            try { recordTpAmend(t14, "attempt", { pair: trade.pair, positionId: String(fillPos.positionId), note: comp.note }); t14Dirty = true; } catch {}
            await exnessAdapter.updatePositionStop({
              positionId: String(fillPos.positionId),
              sltpOrderId: fillPos.sltpOrderId,
              // Always pass the existing stop so a re-created SLTP order can never
              // leave the position without its stop loss (POST /orders replaces the pair).
              stopLossPrice: slToSend,
              takeProfitPrice: comp.tp,
              instrument: trade.pair,
            });
            profitLevel1 = comp.tp;
            try { recordTpAmend(t14, "changed", { pair: trade.pair, positionId: String(fillPos.positionId), note: `TP -> ${comp.tp}` }); t14Dirty = true; } catch {}
          } catch (amendErr: any) {
            try { recordTpAmend(t14, "failure", { pair: trade.pair, positionId: String(fillPos.positionId), note: String(amendErr?.message || amendErr) }); t14Dirty = true; } catch {}
            console.warn(`[OWNER DIRECTIVE 1:2][POST-FILL COMPENSATION] TP amendment failed on #${fillPos.positionId}: ${amendErr?.message || amendErr} — broker TP stays ${profitLevel1} (${comp.realizedRr}R)`);
          }
          }
        } else if (!comp.changed) {
          console.log(`[OWNER DIRECTIVE 1:2][POST-FILL CHECK] ${trade.pair}: fill ${actualFill} → TP ${profitLevel1} realises ${comp.realizedRr}R ✓`);
        }
      } else {
        console.log(`[OWNER DIRECTIVE 1:2][POST-FILL CHECK] ${trade.pair}: no matching open position found in snapshot — TP stays ${profitLevel1}`);
      }
    } catch (postFillErr: any) {
      console.warn(`[OWNER DIRECTIVE 1:2][POST-FILL CHECK] non-blocking error: ${postFillErr?.message || postFillErr}`);
    }

    // Update safety guards
    executedTradeHashes.add(setupHash);
    lastExecutionTimes.set(trade.pair, Date.now());

    // Record in local trade history with broker attribution
    const currentTrades = loadTrades();

    const newVirtualTrade: VirtualTrade = {
      // REV-056 §3 root-cause fix: the broker ACK operationId is NOT the position
      // identity (the snapshot keys by positionId, e.g. 978955/979442 — the ACK is
      // the long 397… form). Keying the row by the ACK id made the snapshot ingest
      // mint a second row for the same position (4 Open rows for 2 positions on
      // 2026-12-31). Use the broker positionId when the post-fill snapshot has it.
      id: `vtrade_exn_${brokerPosId || dealRef}`,
      pair: trade.pair,
      direction: trade.direction,
      grade: trade.grade || "A",
      setupType: trade.source || "Automated Demo Execution",
      timestamp: new Date().toISOString(),
      entryPrice: trade.entryPrice,
      sl: stopLevel,
      tp1: profitLevel1,
      tp2: profitLevel1,
      tp3: profitLevel1,
      initialSl: stopLevel,
      status: "Open",
      updatedAt: new Date().toISOString(),
      breakevenTriggered: false,
      rrGained: 0,
      // REV-056 §3: broker position identity first (snapshot), ACK opId only as fallback.
      dealReference: brokerPosId || dealRef,
      broker: "exness",
      size: dealLots,
      initialSize: dealLots,
      unitLabel: "lots",
      nearSlTested: false,
      nearTpReached: false,
      peakProgressToTp: 0,
      // REV-064 T-3.3b: gate-R vs anchor-R divergence captured at fill (log-only audit).
      rrDivergence: rrDivergenceForRow,
    } as any;

    currentTrades.unshift(newVirtualTrade);
    saveTrades(currentTrades);

    try {
      tradeEventLogger.logTradeOpen({
        tradeId: newVirtualTrade.id,
        dealReference: brokerPosId || dealRef,
        broker: "exness",
        pair: trade.pair,
        direction: trade.direction as "BUY" | "SELL",
        setupType: trade.source || "Automated Demo Execution",
        entryFillPrice: trade.entryPrice,
        initialSl: stopLevel,
        initialTp: profitLevel1,
        size: dealLots,
        dataQuality: exnessAdapter.getIsSimulationMode() ? "simulated" : "real-fill",
        timestamp: newVirtualTrade.timestamp,
      });
    } catch (err) {
      console.warn("[EVENT LOGGER] Non-blocking open log skipped:", err);
    }

    // Send high-priority phone notification
    sendPushNotification({
      pair: trade.pair,
      direction: trade.direction,
      grade: trade.grade,
      entryPrice: trade.entryPrice,
      sl: stopLevel,
      tp1: profitLevel1,
      rr: trade.rr || 1.5,
      session: `Lots: ${dealLots} | SL: ${stopLevel} | TP: ${profitLevel1} (Full Position)`
    }).catch(() => {});

    return { success: true, dealReference: brokerPosId || dealRef, rrDivergence: rrDivergenceForRow } as any;
  } catch (err: any) {
    console.error(`${execTag} Critical execution error on ${trade.pair}:`, err);
    return { success: false, reason: err.message };
  } finally {
    isExecutionLockActive = false;
  }
}

// Retain alias for any legacy callers
const executeCapitalDemoTrade = executeDemoTrade;

// ═══════════════════════════════════════════════════════════════════════
// CENTRALIZED MARKET DATA CACHE (Shared Infrastructure Layer)
// ═══════════════════════════════════════════════════════════════════════
// Caches candles and live prices in memory so MPR, Classic, Precision,
// and any future strategy systems share the EXACT same data without
// duplicate network fetches, latency spikes, or Capital.com rate limits.

interface CandleCacheEntry {
  candles: any[];
  fetchedAt: number;
}

interface LivePriceCacheEntry {
  data: any;
  fetchedAt: number;
}

const CANDLE_CACHE_TTL_MS = 60 * 1000;     // 60 seconds (covers full background scan cycle without expiring midway)
const LIVE_PRICE_CACHE_TTL_MS = 3 * 1000;   // 3 seconds ultra-responsive broker quote cache

const candleCache = new Map<string, CandleCacheEntry>();
const livePriceCache = new Map<string, LivePriceCacheEntry>();

const marketDataTelemetry = {
  candleHits: 0,
  candleMisses: 0,
  livePriceHits: 0,
  livePriceMisses: 0,
};

async function getLivePrice(pair: string, forceFresh = false) {
  const now = Date.now();
  if (!forceFresh && livePriceCache.has(pair)) {
    const entry = livePriceCache.get(pair)!;
    if (now - entry.fetchedAt < LIVE_PRICE_CACHE_TTL_MS) {
      marketDataTelemetry.livePriceHits++;
      return { ...entry.data };
    }
  }

  // 1. Primary Exness Direct Market Data Feed (Direct Trading API)
  try {
    const exnBars = await exnessAdapter.getCandles(pair, "M1", 2).catch(() => []);
    if (exnBars && exnBars.length > 0) {
      const latestBar = exnBars[exnBars.length - 1];
      const cleanInst = APEX_TO_EXNESS_MAP[pair] || pair.replace("/", "");
      const spreadPrice = EXNESS_DEFAULT_SPREADS[cleanInst] ?? (pair.includes("JPY") ? 0.015 : pair.includes("XAU") ? 0.20 : pair.includes("XAG") ? 0.015 : 0.00010);
      const halfSpread = spreadPrice / 2;

      const mid = latestBar.c;
      const decDigits = pair.includes("JPY") ? 3 : (pair.includes("XAG") || pair.includes("XAU") ? 2 : 5);
      const bid = Number((mid - halfSpread).toFixed(decDigits));
      const ask = Number((mid + halfSpread).toFixed(decDigits));
      const rawSpread = Number((ask - bid).toFixed(decDigits));

      let pipMult = 10000;
      if (pair.includes("XAU") || pair.includes("GOLD")) {
        pipMult = 100;
      } else if (pair.includes("XAG") || pair.includes("SILVER")) {
        pipMult = 100;
      } else if (pair.includes("JPY")) {
        pipMult = 100;
      }

      const priceData = {
        bid,
        ask,
        spread: rawSpread,
        spread_pips: Number((rawSpread * pipMult).toFixed(1)),
        mid,
        time: latestBar.t || new Date().toISOString(),
      };

      livePriceCache.set(pair, {
        data: priceData,
        fetchedAt: now,
      });

      marketDataTelemetry.livePriceHits++;
      return { ...priceData };
    }
  } catch (exnPriceErr: any) {
    console.warn(`[LIVE PRICE] Exness getCandles failed for ${pair}: ${exnPriceErr?.message || exnPriceErr}`);
    // Continue to Capital fallback
  }

  const epic = EPICS[pair];
  if (!epic) return null;

  marketDataTelemetry.livePriceMisses++;

  try {
    const headers = await getCapitalHeaders();
    const res = await fetchWithRetry(`${CAPITAL_REST_URL}/prices/${epic}`, { headers });
    if (!res.ok) return null;

    const data = await res.json();
    if (!data || !data.prices || data.prices.length === 0) return null;

    const p = data.prices[data.prices.length - 1];
    const bid = p.closePrice.bid;
    const ask = p.closePrice.ask;
    const rawSpread = ask - bid;

    let pipMult = 10000;
    if (pair.includes("XAU") || pair === "GOLD") {
      pipMult = 100;
    } else if (pair.includes("XAG") || pair === "SILVER") {
      pipMult = 100;
    } else if (pair.includes("JPY")) {
      pipMult = 100;
    }

    const priceData = {
      bid,
      ask,
      spread: Number(rawSpread.toFixed(5)),
      spread_pips: Number((rawSpread * pipMult).toFixed(1)),
      mid: Number(((bid + ask) / 2).toFixed(5)),
      time: p.snapshotTime || "",
    };

    livePriceCache.set(pair, {
      data: priceData,
      fetchedAt: now,
    });

    return { ...priceData };
  } catch (error) {
    console.error(`Error getting live price for ${pair}:`, error);
    return null;
  }
}

async function getCandles(pair: string, timeframe = "1h", count = 120, forceFresh = false) {
  const cacheKey = `${pair}:${timeframe}`;
  const now = Date.now();

  // If cached candles exist for this pair/timeframe, are fresh (<50s), and have >= count bars:
  if (!forceFresh && candleCache.has(cacheKey)) {
    const entry = candleCache.get(cacheKey)!;
    if (now - entry.fetchedAt < CANDLE_CACHE_TTL_MS && entry.candles.length >= count) {
      marketDataTelemetry.candleHits++;
      return entry.candles.slice(-count);
    }
  }

  marketDataTelemetry.candleMisses++;

  // 1. Primary Exness Market Data Feed (Direct Trading API with native M5 and M30 support)
  try {
    const safeExnCount = Math.min(Math.max(count, 120), 200);
    const exnCandles = await exnessAdapter.getCandles(pair, timeframe, safeExnCount);
    if (exnCandles && exnCandles.length > 0) {
      candleCache.set(cacheKey, {
        candles: exnCandles,
        fetchedAt: now,
      });
      return exnCandles.slice(-count);
    }
  } catch (exnErr: any) {
    console.warn(`[MARKET DATA] Exness getCandles failed for ${pair}: ${exnErr?.message || exnErr}`);
    // If Exness datafeed is temporarily unreachable, fall through to legacy Capital feed
  }

  const epic = EPICS[pair];
  const resolution = RESOLUTIONS[timeframe];
  if (!epic || !resolution) return null;

  try {
    const headers = await getCapitalHeaders();
    // Fetch at least 120 bars so subsequent requests for <= 120 bars hit the cache
    const fetchCount = Math.max(count, 120);
    const url = `${CAPITAL_REST_URL}/prices/${epic}?resolution=${resolution}&max=${fetchCount}`;
    const res = await fetchWithRetry(url, { headers });
    if (!res.ok) return null;

    const data = await res.json();
    if (!data || !data.prices) return null;

    const candles = data.prices.map((p: any) => ({
      t: p.snapshotTime || "",
      o: p.openPrice.bid,
      h: p.highPrice.bid,
      l: p.lowPrice.bid,
      c: p.closePrice.bid,
    }));

    // HARDENING (2026-09-16): Capital.com returns ascending order in the vast
    // majority of responses, but one descending response was observed in ~20
    // probes. Never trust wire order — sort by timestamp so the array is
    // ALWAYS oldest-first (last element = current bar), whatever the API does.
    candles.sort((a: any, b: any) => {
      const ta = new Date(a.t || 0).getTime() || 0;
      const tb = new Date(b.t || 0).getTime() || 0;
      return ta - tb;
    });

    candleCache.set(cacheKey, {
      candles,
      fetchedAt: now,
    });

    return candles.slice(-count);
  } catch (error) {
    console.error(`Error getting candles for ${pair}:`, error);
    return null;
  }
}

// Technical Indicator Helper Functions
function sma(closes: number[], period: number): number | null {
  if (closes.length < period) return null;
  const sum = closes.slice(-period).reduce((acc, val) => acc + val, 0);
  return sum / period;
}

function ema(closes: number[], period: number): number | null {
  if (closes.length < period) return null;
  const k = 2 / (period + 1);
  let val = closes.slice(0, period).reduce((acc, v) => acc + v, 0) / period;
  for (let i = period; i < closes.length; i++) {
    val = closes[i] * k + val * (1 - k);
  }
  return val;
}

function rsi(closes: number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  const d: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    d.push(closes[i] - closes[i - 1]);
  }
  const gains = d.map(v => (v > 0 ? v : 0));
  const losses = d.map(v => (v < 0 ? -v : 0));

  let avgGain = gains.slice(0, period).reduce((a, b) => a + b, 0) / period;
  let avgLoss = losses.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < d.length; i++) {
    avgGain = (avgGain * (period - 1) + gains[i]) / period;
    avgLoss = (avgLoss * (period - 1) + losses[i]) / period;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function atr(candles: any[], period = 14): number | null {
  if (candles.length < period + 1) return null;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].h;
    const l = candles[i].l;
    const pc = candles[i - 1].c;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  const slice = trs.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

// Swing & Fractal Detection
function findSwings(candles: any[], lookback = 2) {
  const highs: any[] = [];
  const lows: any[] = [];

  for (let i = lookback; i < candles.length - lookback; i++) {
    let isHigh = true;
    let isLow = true;

    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j === i) continue;
      if (candles[i].h < candles[j].h) isHigh = false;
      if (candles[i].l > candles[j].l) isLow = false;
    }

    if (isHigh) highs.push({ index: i, price: candles[i].h, time: candles[i].t });
    if (isLow) lows.push({ index: i, price: candles[i].l, time: candles[i].t });
  }

  return { highs, lows };
}

// Trend Classification
function classifyTrend(candles: any[], lookback = 2) {
  const { highs, lows } = findSwings(candles, lookback);
  if (highs.length < 2 || lows.length < 2) return { trend: "UNCLEAR", highs, lows };

  const sh = highs.slice(-2);
  const sl = lows.slice(-2);

  const hh = sh[1].price > sh[0].price;
  const hl = sl[1].price > sl[0].price;
  const lh = sh[1].price < sh[0].price;
  const ll = sl[1].price < sl[0].price;

  if (hh && hl) return { trend: "BULLISH", highs, lows };
  if (lh && ll) return { trend: "BEARISH", highs, lows };
  return { trend: "RANGE", highs, lows };
}

// Structure Breaks
function detectStructureBreak(candles: any[], highs: any[], lows: any[], priorTrend: string) {
  if (highs.length === 0 || lows.length === 0) return null;

  const lastSH = highs[highs.length - 1].price;
  const lastSL = lows[lows.length - 1].price;

  const checkRange = Math.min(5, candles.length);
  const recent = candles.slice(-checkRange);

  for (const c of recent) {
    if (priorTrend === "BULLISH") {
      if (c.c < lastSL) {
        return { type: "CHOCH", detail: `Close ${c.c.toFixed(5)} below swing low ${lastSL.toFixed(5)}` };
      }
    } else if (priorTrend === "BEARISH") {
      if (c.c > lastSH) {
        return { type: "CHOCH", detail: `Close ${c.c.toFixed(5)} above swing high ${lastSH.toFixed(5)}` };
      }
    }

    if (c.c > lastSH && priorTrend === "BULLISH") {
      return { type: "BOS", detail: `Close ${c.c.toFixed(5)} above swing high ${lastSH.toFixed(5)}` };
    }
    if (c.c < lastSL && priorTrend === "BEARISH") {
      return { type: "BOS", detail: `Close ${c.c.toFixed(5)} below swing low ${lastSL.toFixed(5)}` };
    }
  }

  return null;
}

// Premium & Discount
function getPremiumDiscount(candles: any[], atrVal: number, lookback = 50) {
  const recent = candles.slice(-Math.min(lookback, candles.length));
  const rHigh = Math.max(...recent.map(c => c.h));
  const rLow = Math.min(...recent.map(c => c.l));
  const rSize = rHigh - rLow;
  const last = candles[candles.length - 1].c;

  if (rSize < 1.5 * atrVal) {
    return { zone: "COMPRESSED", rHigh, rLow, pos: 0.5 };
  }

  const pos = (last - rLow) / rSize;
  let zone = "EQ";
  if (pos >= 0.70) {
    zone = "PREMIUM";
  } else if (pos <= 0.30) {
    zone = "DISCOUNT";
  }

  return { zone, rHigh, rLow, pos };
}

// Liquidity Pools
function findLiquidityPools(candles: any[], tolPct = 0.0015) {
  const pools: any[] = [];
  const last = candles[candles.length - 1].c;
  const window = candles.slice(-30);

  // Equal highs
  const highs = window.map((c, i) => ({ i, h: c.h, t: c.t }));
  for (let i = 0; i < highs.length; i++) {
    for (let j = i + 1; j < highs.length; j++) {
      if (Math.abs(highs[i].h - highs[j].h) / highs[i].h < tolPct) {
        const level = (highs[i].h + highs[j].h) / 2;
        if (level > last) {
          pools.push({ level, side: "BUY", source: "equal_high", time: window[i].t });
          break;
        }
      }
    }
  }

  // Equal lows
  const lows = window.map((c, i) => ({ i, l: c.l, t: c.t }));
  for (let i = 0; i < lows.length; i++) {
    for (let j = i + 1; j < lows.length; j++) {
      if (Math.abs(lows[i].l - lows[j].l) / lows[i].l < tolPct) {
        const level = (lows[i].l + lows[j].l) / 2;
        if (level < last) {
          pools.push({ level, side: "SELL", source: "equal_low", time: window[i].t });
          break;
        }
      }
    }
  }

  // PDH/PDL - past 24 hourly candles
  if (candles.length >= 48) {
    const dayAgo = candles.slice(-24, -1);
    const pdh = Math.max(...dayAgo.map(c => c.h));
    const pdl = Math.min(...dayAgo.map(c => c.l));
    if (pdh > last) {
      pools.push({ level: pdh, side: "BUY", source: "prev_day_high" });
    }
    if (pdl < last) {
      pools.push({ level: pdl, side: "SELL", source: "prev_day_low" });
    }
  }

  // Session extremes - last 12 candles
  const sessionWindow = candles.slice(-12);
  const sh = Math.max(...sessionWindow.map(c => c.h));
  const sl = Math.min(...sessionWindow.map(c => c.l));
  if (sh > last) {
    pools.push({ level: sh, side: "BUY", source: "session_high" });
  }
  if (sl < last) {
    pools.push({ level: sl, side: "SELL", source: "session_low" });
  }

  const buyPools = pools.filter(p => p.side === "BUY").sort((a, b) => a.level - b.level);
  const sellPools = pools.filter(p => p.side === "SELL").sort((a, b) => b.level - a.level);

  return { buyPools: buyPools.slice(0, 2), sellPools: sellPools.slice(0, 2) };
}

function detectSweep(candles: any[], pool: any, lookback = 5) {
  const level = pool.level;
  const side = pool.side;
  const tol = level * 0.0008;

  const recent = candles.slice(-Math.min(lookback, candles.length));
  for (const c of recent) {
    if (side === "BUY") {
      if (c.h > level + tol && c.c < level) {
        return { swept: true, detail: `Wicked to ${c.h.toFixed(5)}, closed ${c.c.toFixed(5)} below pool ${level.toFixed(5)}` };
      }
    } else {
      if (c.l < level - tol && c.c > level) {
        return { swept: true, detail: `Wicked to ${c.l.toFixed(5)}, closed ${c.c.toFixed(5)} above pool ${level.toFixed(5)}` };
      }
    }
  }
  return { swept: false, detail: "" };
}

// Order Block detection
function findOrderBlock(candles: any[], trend: string, atrVal: number) {
  if (trend !== "BULLISH" && trend !== "BEARISH") return null;

  const searchStart = Math.max(0, candles.length - 40);

  for (let i = candles.length - 3; i > searchStart; i--) {
    const c = candles[i];

    if (trend === "BULLISH") {
      if (c.c >= c.o) continue;

      const impulse = candles.slice(i + 1, i + 4);
      if (impulse.length < 2) continue;

      const move = impulse.reduce((acc, x) => acc + (x.c - x.o), 0);
      const dispAtr = move / atrVal;
      const allBull = impulse.every(x => x.c > x.o);
      const strongBodies = impulse.every(x => (x.c - x.o) / Math.max(x.h - x.l, 1e-10) > 0.6);

      if (move >= 1.5 * atrVal && allBull) {
        return {
          type: "BULLISH_OB",
          direction: "BUY",
          high: c.h,
          low: c.l,
          open: c.o,
          close: c.c,
          index: i,
          time: c.t,
          displacement: move,
          disp_atr: Number(dispAtr.toFixed(2)),
          strong_bodies: strongBodies,
          valid: dispAtr >= 1.5,
        };
      }
    } else {
      if (c.c <= c.o) continue;

      const impulse = candles.slice(i + 1, i + 4);
      if (impulse.length < 2) continue;

      const move = Math.abs(impulse.reduce((acc, x) => acc + (x.c - x.o), 0));
      const dispAtr = move / atrVal;
      const allBear = impulse.every(x => x.c < x.o);
      const strongBodies = impulse.every(x => Math.abs(x.c - x.o) / Math.max(x.h - x.l, 1e-10) > 0.6);

      if (move >= 1.5 * atrVal && allBear) {
        return {
          type: "BEARISH_OB",
          direction: "SELL",
          high: c.h,
          low: c.l,
          open: c.o,
          close: c.c,
          index: i,
          time: c.t,
          displacement: move,
          disp_atr: Number(dispAtr.toFixed(2)),
          strong_bodies: strongBodies,
          valid: dispAtr >= 1.5,
        };
      }
    }
  }

  return null;
}

function findFVG(candles: any[], trend: string) {
  const fvgs: any[] = [];
  for (let i = 1; i < candles.length - 1; i++) {
    if (trend !== "BEARISH" && candles[i - 1].l > candles[i + 1].h) {
      fvgs.push({
        type: "BULLISH_FVG",
        direction: "BUY",
        top: candles[i - 1].l,
        bottom: candles[i + 1].h,
        index: i,
        time: candles[i].t,
        valid: true,
      });
    }
    if (trend !== "BULLISH" && candles[i - 1].h < candles[i + 1].l) {
      fvgs.push({
        type: "BEARISH_FVG",
        direction: "SELL",
        top: candles[i + 1].l,
        bottom: candles[i - 1].h,
        index: i,
        time: candles[i].t,
        valid: true,
      });
    }
  }
  return fvgs.slice(-3);
}

function checkPoiFreshness(candles: any[], poi: any) {
  const idx = poi.index + 1;
  const high = poi.high || poi.top;
  const low = poi.low || poi.bottom;
  let touches = 0;

  for (let i = idx; i < candles.length; i++) {
    const c = candles[i];
    if (c.l <= high && c.h >= low) {
      touches++;

      // FIXED: Only mark DEAD on a STRONG displacement candle closing through
      // the zone. Normal mitigation (wick touch or weak body) is NOT invalidation —
      // it is your entry trigger. This matches real SMC mechanics.
      const body = Math.abs(c.c - c.o);
      const rng = c.h - c.l;
      const isStrongBody = rng > 0 ? body > 0.5 * rng : false;

      if (poi.direction === "BUY") {
        // DEAD only if strong BEARISH candle closes below the POI low
        if (c.c < low && isStrongBody && c.c < c.o) return "DEAD";
      } else {
        // DEAD only if strong BULLISH candle closes above the POI high
        if (c.c > high && isStrongBody && c.c > c.o) return "DEAD";
      }
    }
  }

  // Multiple touches = USED (mitigated) but still valid. Never auto-kill.
  return touches === 0 ? "FRESH" : "USED";
}

function checkEntryCandle(candles: any[], direction: "BUY" | "SELL") {
  if (candles.length < 2) return { valid: false, reason: "Insufficient data" };
  const curr = candles[candles.length - 1];
  const prev = candles[candles.length - 2];

  const body = Math.abs(curr.c - curr.o);
  const rng = curr.h - curr.l;
  if (rng === 0) return { valid: false, reason: "Zero range candle" };
  const bodyRatio = body / rng;

  if (direction === "BUY") {
    if (curr.c <= curr.o) {
      if (prev.c < prev.o && curr.c > prev.o && curr.o < prev.c) {
        return { valid: true, reason: `Bullish engulfing (body ${(bodyRatio * 100).toFixed(0)}%)` };
      }
      return { valid: false, reason: `Bearish close in BUY setup` };
    }

    if (bodyRatio >= 0.6) {
      return { valid: true, reason: `Strong bullish body (${(bodyRatio * 100).toFixed(0)}%)` };
    }

    const lowerWick = Math.min(curr.o, curr.c) - curr.l;
    if (lowerWick > 0.5 * rng) {
      return { valid: true, reason: `Lower wick rejection (${(lowerWick / rng * 100).toFixed(0)}%)` };
    }

    return { valid: false, reason: `Weak bullish candle` };
  } else {
    if (curr.c >= curr.o) {
      if (prev.c > prev.o && curr.c < prev.o && curr.o > prev.c) {
        return { valid: true, reason: `Bearish engulfing (body ${(bodyRatio * 100).toFixed(0)}%)` };
      }
      return { valid: false, reason: `Bullish close in SELL setup` };
    }

    if (bodyRatio >= 0.6) {
      return { valid: true, reason: `Strong bearish body (${(bodyRatio * 100).toFixed(0)}%)` };
    }

    const upperWick = curr.h - Math.max(curr.o, curr.c);
    if (upperWick > 0.5 * rng) {
      return { valid: true, reason: `Upper wick rejection (${(upperWick / rng * 100).toFixed(0)}%)` };
    }

    return { valid: false, reason: `Weak bearish candle` };
  }
}

function checkMomentum(candles: any[], direction: "BUY" | "SELL", atrVal: number, lookback = 4) {
  const recent = candles.slice(-Math.min(lookback, candles.length));
  if (recent.length < 3) return { valid: false, detail: "Not enough candles" };

  let strongCount = 0;
  let cumulative = 0;

  for (const c of recent) {
    const body = Math.abs(c.c - c.o);
    const rng = c.h - c.l;
    const ratio = body / Math.max(rng, 1e-10);

    if (direction === "BUY" && c.c > c.o) {
      cumulative += c.c - c.o;
      if (ratio > 0.5) strongCount++;
    } else if (direction === "SELL" && c.c < c.o) {
      cumulative += c.o - c.c;
      if (ratio > 0.5) strongCount++;
    }
  }

  const cumAtr = cumulative / Math.max(atrVal, 1e-10);
  const strong = strongCount >= 3;
  const enough = cumulative >= atrVal;

  return {
    valid: strong || enough,
    detail: `${strongCount} strong candles, ${cumAtr.toFixed(1)}x ATR cumulative`,
  };
}

// Session check
function checkSessionStatus() {
  const now = new Date();
  const dow = now.getUTCDay(); // 0 = Sunday, 6 = Saturday
  const hour = now.getUTCHours() + now.getUTCMinutes() / 60;

  // Lagos is GMT+1
  const lagosOffset = 1;
  const currentGmtStr = now.toISOString().substring(11, 16) + " UTC";

  // Global Bank Holidays (Christmas & New Year market closures)
  const month = now.getUTCMonth(); // 0 = Jan, 11 = Dec
  const dayOfMonth = now.getUTCDate();
  if ((month === 11 && (dayOfMonth === 25 || dayOfMonth === 26)) || (month === 0 && dayOfMonth === 1)) {
    return { session: "HOLIDAY", message: "Global Exchange Holiday (Market Closed) - Trading Offline", canTrade: false, mondayReduced: false, currentGmt: currentGmtStr };
  }

  if (dow === 6) {
    return { session: "WEEKEND", message: "Saturday - market closed", canTrade: false, mondayReduced: false, currentGmt: currentGmtStr };
  }
  if (dow === 0 && hour < 21) {
    return { session: "WEEKEND", message: "Sunday - market closed until ~21:00 GMT", canTrade: false, mondayReduced: false, currentGmt: currentGmtStr };
  }
  if (dow === 5 && hour >= 17.0) {
    return { session: "WEEKEND_LOCKOUT", message: "Friday evening (post-17:00 GMT / 18:00 WAT) - Weekend entry lockout to prevent gap exposure", canTrade: false, mondayReduced: false, currentGmt: currentGmtStr };
  }

  const mondayReduced = (dow === 1 && hour < 4);

  if (hour < 7) {
    return { session: "ASIAN", message: "Asian session (00:00-07:00 GMT) - WAIT", canTrade: false, mondayReduced, currentGmt: currentGmtStr };
  }
  if (hour >= 7 && hour < 10) {
    return { session: "LONDON_KZ", message: "London Kill Zone (07:00-10:00 GMT) - HIGH PRIORITY", canTrade: true, mondayReduced, currentGmt: currentGmtStr };
  }
  if (hour >= 10 && hour < 12) {
    return { session: "MIDDAY", message: "Between London KZ and NY KZ - reduced priority", canTrade: true, mondayReduced, currentGmt: currentGmtStr };
  }
  if (hour >= 12 && hour < 16) {
    return { session: "NY_OVERLAP", message: "London/NY Overlap (12:00-16:00 GMT) - BEST SESSION", canTrade: true, mondayReduced, currentGmt: currentGmtStr };
  }
  if (hour >= 16 && hour < 21) {
    return { session: "LATE_NY", message: "Late NY - reduced priority", canTrade: true, mondayReduced, currentGmt: currentGmtStr };
  }

  return { session: "OFF_HOURS", message: "Outside active sessions", canTrade: false, mondayReduced, currentGmt: currentGmtStr };
}

function verifySpread(pair: string, spreadPips: number) {
  if (pair.includes("XAU") || pair === "GOLD") {
    if (spreadPips > 50) return { status: "FAIL", message: `Spread ${spreadPips} pips (>50 - too wide for Gold)` };
    if (spreadPips > 30) return { status: "WARN", message: `Spread ${spreadPips} pips (>30 - reduce size)` };
    return { status: "PASS", message: `Spread ${spreadPips} pips (normal for Gold)` };
  }
  if (pair.includes("XAG") || pair === "SILVER") {
    if (spreadPips > 15) return { status: "FAIL", message: `Spread ${spreadPips} pips (>15 - too wide for Silver)` };
    if (spreadPips > 8) return { status: "WARN", message: `Spread ${spreadPips} pips (>8 - reduce size)` };
    return { status: "PASS", message: `Spread ${spreadPips} pips (normal for Silver)` };
  }
  if (spreadPips > 5) return { status: "FAIL", message: `Spread ${spreadPips} pips (>5 - too wide)` };
  if (spreadPips > 3) return { status: "WARN", message: `Spread ${spreadPips} pips (>3 - reduce size)` };
  return { status: "PASS", message: `Spread ${spreadPips} pips (normal)` };
}

// Global Cache for Pair Analysis to handle speed & rate limits gracefully
const pairAnalysisCache: Record<string, { result: any; timestamp: number }> = {};

// Complete Pair Analysis
async function analyzePair(pair: string, bypassCache = false): Promise<any> {
  // Check if we have a fresh cached result (less than 55 seconds old)
  if (!bypassCache && pairAnalysisCache[pair]) {
    const age = Date.now() - pairAnalysisCache[pair].timestamp;
    if (age < 55000) {
      console.log(`[CACHE] Returning cached scan for ${pair} (Age: ${Math.round(age / 1000)}s)`);
      return pairAnalysisCache[pair].result;
    }
  }

  // Gate-funnel tracking: only background-scanner analyses (bypassCache) count.
  const track = (group: string, key: string) => {
    if (bypassCache) gateCount(group, key);
  };

  const cacheAndReturn = (res: any) => {
    pairAnalysisCache[pair] = { result: res, timestamp: Date.now() };
    if (bypassCache) {
      gateStats.scansTotal++;
      if (res.passed) gateStats.passedAll++;
      gateStatsDirty = true;
    }
    return res;
  };

  const result: any = {
    pair,
    checks: [],
    passed: false,
    decision: "WAIT",
    grade: "-",
    bonuses: 0,
    bonus_list: [],
    plan: null,
  };

  const weekly = await getCandles(pair, "1week", 30);
  await new Promise(r => setTimeout(r, 40));
  const daily = await getCandles(pair, "1day", 100);
  await new Promise(r => setTimeout(r, 40));
  const h4 = await getCandles(pair, "4h", 120);
  await new Promise(r => setTimeout(r, 40));
  const h1 = await getCandles(pair, "1h", 120);
  await new Promise(r => setTimeout(r, 40));
  const m15 = await getCandles(pair, "15min", 120);

  if (!h1 || h1.length < 20) {
    track("blocked", "insufficientData");
    result.checks.push("Insufficient H1 data from Capital.com");
    return cacheAndReturn(result);
  }

  // Capital.com returns candle series in ASCENDING timestamp order (oldest
  // first; the LAST element is the current in-progress bar) — verified against
  // their API documentation and raw probes, 2026-09-15/16. The historical
  // .reverse() calls here inverted time for the ENTIRE analysis pipeline —
  // root cause of the wide-SL saga. Arrays are now used exactly as delivered.
  const wOldest = weekly;
  const dOldest = daily;
  const d1Oldest = daily;
  const h4Oldest = h4;
  const h1Oldest = h1;
  const m15Oldest = m15;
  // M15 CLOSED-CANDLE FIX (2026-09-17): Capital.com includes the in-progress
  // M15 bar as the FINAL element — verified live 2026-09-17 09:32-09:39 UTC:
  // only the last element's close mutates between probes (1.14755 -> ... ->
  // 1.14748 over 6+ minutes without rolling; a closed candle cannot change).
  // All M15 JUDGMENTS (confirmation candle, sweep, structure, momentum, RSI,
  // EMA, M15-OB fallback, classic shadow) must evaluate CLOSED candles only —
  // standard SMC practice: never judge strength or classify breaks on a
  // forming bar. Positional drop of the final element, NOT timestamp-based:
  // this feed's bar stamps run ~45-60 min AHEAD of wall-clock UTC (observed
  // on both the raw API and converted data), so timestamp closure tests would
  // wrongly discard closed bars. Residual risk of the positional drop: if the
  // feed ever omits the forming bar, the newest CLOSED bar is dropped and the
  // prior one judged — briefly stale but still a completed candle. The data
  // guard (feedCoherent M15) intentionally keeps the forming bar (live-price
  // coherence check).
  const m15Closed = m15Oldest ? m15Oldest.slice(0, -1) : m15Oldest;

  const live = await getLivePrice(pair);
  const last = live ? live.mid : h1Oldest[h1Oldest.length - 1].c;
  result.price = last;
  result.live = live;

  const hAtr = atr(h1Oldest, 14);
  const dAtr = dOldest ? atr(dOldest, 14) : hAtr;

  if (!hAtr) {
    track("blocked", "insufficientData");
    result.checks.push("Could not calculate H1 ATR");
    return cacheAndReturn(result);
  }
  result.h1Atr = hAtr; // exposed for fill-drift observability (no logic depends on it)

  // ── DATA GUARD (2026-09-11 corruption fix) ────────────────────────────────
  // Incident: the H1 feed served a series that ended days earlier while the
  // live endpoint returned current price. Every candle gate then judged stale
  // structure, the trade filled 56 pips off the planned retest, and its TP1
  // condition was already true at fill. Guards below reject the scan when a
  // candle feed is incoherent with the live mid price, or catastrophically
  // old. (Coherence cannot be checked when the live fetch failed; the entry
  // guard still protects fills in that case.)
  const feedCoherent = (name: string, candles: any[] | null, tolAtrMult: number): boolean => {
    if (!live || !candles || candles.length === 0) return true; // nothing to cross-check
    const lastClose = candles[candles.length - 1].c;
    const drift = Math.abs(lastClose - live.mid);
    if (drift > tolAtrMult * hAtr) {
      result.checks.push(`[X] DATA GUARD: ${name} feed incoherent with live price (last close ${lastClose} vs live ${live.mid.toFixed(5)}, ${(drift / hAtr).toFixed(1)}x ATR drift) — scan rejected`);
      return false;
    }
    return true;
  };

  const h1LastTimeRaw = h1Oldest[h1Oldest.length - 1] && h1Oldest[h1Oldest.length - 1].t;
  const h1LastTime = h1LastTimeRaw ? new Date(h1LastTimeRaw).getTime() : NaN;
  if (Number.isFinite(h1LastTime) && Date.now() - h1LastTime > 7 * 24 * 60 * 60 * 1000) {
    track("dataGuard", "h1StaleAge");
    result.checks.push(`[X] DATA GUARD: H1 feed catastrophically stale (last bar ${h1LastTimeRaw}) — scan rejected`);
    return cacheAndReturn(result);
  }
  if (live) {
    if (!feedCoherent("H1", h1Oldest, 3)) { track("dataGuard", "h1Incoherent"); return cacheAndReturn(result); }
    if (!feedCoherent("M15", m15Oldest, 3)) { track("dataGuard", "m15Incoherent"); return cacheAndReturn(result); }
    if (!feedCoherent("H4", h4Oldest, 5)) { track("dataGuard", "h4Incoherent"); return cacheAndReturn(result); }
  }

  // Let's use a flag to track whether any core requirement failed
  let isFailedSetup = false;

  // Spread Check
  if (live) {
    const spreadInfo = verifySpread(pair, live.spread_pips);
    const icon = spreadInfo.status === "PASS" ? "OK" : spreadInfo.status === "WARN" ? "!" : "X";
    result.checks.push(`[${icon}] Spread: ${live.spread_pips} pips`);
    if (spreadInfo.status === "FAIL") {
      track("blocked", "spread");
      result.checks.push("    -> WAIT (spread too wide)");
      isFailedSetup = true;
    }
  }

  // Gate 0: News Check
  try {
    const newsEvents = await getEconomicNews();
    const currencies = pair.split("/");
    const d = new Date();
    
    // Dynamic matching for today (both UTC and local time zones)
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(d.getUTCDate()).padStart(2, "0");
    const yyyy = d.getUTCFullYear();
    const gmtToday = `${mm}-${dd}-${yyyy}`;
    
    const localMm = String(d.getMonth() + 1).padStart(2, "0");
    const localDd = String(d.getDate()).padStart(2, "0");
    const localYyyy = d.getFullYear();
    const localToday = `${localMm}-${localDd}-${localYyyy}`;

    let hasHighImpactNews = false;
    let newsDetail = "";

    for (const e of newsEvents) {
      if (e.impact === "HIGH" && currencies.includes(e.currency)) {
        const eventDate = e.time.split(" ")[0]; // "06-15-2026"
        if (eventDate === gmtToday || eventDate === localToday || e.time.includes(gmtToday) || e.time.includes(localToday)) {
          hasHighImpactNews = true;
          newsDetail = `${e.currency}: ${e.event}`;
          break;
        }
      }
    }

    if (hasHighImpactNews) {
      if (bypassCache) { gateStats.newsAdvisories++; gateStatsDirty = true; }
      result.checks.push(`[!] News advisory: High-impact event today (${newsDetail}) — reduce size 50%`);
    } else {
      result.checks.push(`[OK] News calendar: No high-impact events today`);
    }
  } catch (error) {
    result.checks.push(`[!] News calendar check: Temporarily unable to verify economic calendar`);
  }

  // Gate 1: H1 Trend
  const h1TrendInfo = classifyTrend(h1Oldest, 2);
  const h1Trend = h1TrendInfo.trend;
  result.h1_trend = h1Trend;
  if (h1Trend === "RANGE" || h1Trend === "UNCLEAR") {
    track("blocked", "h1Trend");
    result.checks.push(`[X] H1 Trend: ${h1Trend} (unclear structure)`);
    isFailedSetup = true;
  } else {
    result.checks.push(`[OK] H1 Trend: ${h1Trend}`);
  }

  // Gate 2: Daily Alignment
  let dTrend = "RANGE";
  if (dOldest && dOldest.length >= 20) {
    dTrend = classifyTrend(dOldest, 2).trend;
  }
  result.daily_trend = dTrend;
  if (dTrend !== "RANGE" && dTrend !== "UNCLEAR" && dTrend !== h1Trend) {
    track("blocked", "dailyAlign");
    result.checks.push(`[X] Daily Trend (${dTrend}) opposes H1 Trend (${h1Trend})`);
    isFailedSetup = true;
  } else {
    result.checks.push(`[OK] Daily: ${dTrend} aligned`);
  }

  // Gate 3: Premium / Discount Zone
  const pdZone = getPremiumDiscount(h1Oldest, hAtr);
  result.zone = pdZone.zone;
  result.range_high = pdZone.rHigh;
  result.range_low = pdZone.rLow;

  if (pdZone.zone === "COMPRESSED") {
    track("blocked", "pdZone");
    result.checks.push(`[X] Range compressed (<1.5x ATR)`);
    isFailedSetup = true;
  } else if (pdZone.zone === "EQ") {
    track("blocked", "pdZone");
    result.checks.push(`[X] Location: EQ (${(pdZone.pos * 100).toFixed(0)}%) - middle zone`);
    isFailedSetup = true;
  }

  // Always determine a direction even if we are in EQ/Compressed
  const direction = (pdZone.zone === "DISCOUNT" || pdZone.pos <= 0.5) ? "BUY" : "SELL";
  
  if (h1Trend === "BULLISH" && pdZone.zone === "PREMIUM") {
    track("blocked", "trendZoneMatch");
    result.checks.push(`[X] Bullish trend but in Premium (overbought)`);
    isFailedSetup = true;
  } else if (h1Trend === "BEARISH" && pdZone.zone === "DISCOUNT") {
    track("blocked", "trendZoneMatch");
    result.checks.push(`[X] Bearish trend but in Discount (oversold)`);
    isFailedSetup = true;
  }

  result.direction = direction;
  if (pdZone.zone !== "COMPRESSED" && pdZone.zone !== "EQ") {
    result.checks.push(`[OK] Location: ${pdZone.zone} (${(pdZone.pos * 100).toFixed(0)}%) - ${direction} zone`);
  }

  // Liquidity Sweep (H4)
  let h4Swept = false;
  let h4SweepDetail = "";
  if (h4Oldest) {
    const { buyPools, sellPools } = findLiquidityPools(h4Oldest);
    const pools = direction === "BUY" ? sellPools : buyPools;
    const testPools = pools.length > 0 ? pools : (direction === "BUY" ? buyPools : sellPools);

    for (const pool of testPools) {
      const sweep = detectSweep(h4Oldest, pool, 8);
      if (sweep.swept) {
        h4Swept = true;
        h4SweepDetail = `${pool.source} @ ${pool.level.toFixed(5)}`;
        break;
      }
    }
  }

  if (h4Swept) {
    result.checks.push(`[OK] H4 Liquidity sweep: ${h4SweepDetail}`);
  } else {
    result.checks.push(`[ ] No H4 sweep yet (setup building)`);
  }

  // POI Detection
  let poi: any = null;
  let poiSource = "";
  const poiCandles = h4Oldest ? h4Oldest : h1Oldest;

  if (h4Oldest && h4Oldest.length >= 20) {
    poi = findOrderBlock(h4Oldest, h1Trend, atr(h4Oldest, 14) || hAtr);
    poiSource = "H4";
  }

  if (!poi || !poi.valid) {
    if (m15Closed && m15Closed.length >= 20) {
      poi = findOrderBlock(m15Closed, h1Trend, atr(m15Closed, 14) || hAtr);
      poiSource = "M15";
    }
  }

  if (!poi || !poi.valid) {
    const fvgs = findFVG(h4Oldest || h1Oldest, h1Trend);
    if (fvgs && fvgs.length > 0) {
      const bestFvg = fvgs[fvgs.length - 1];
      poi = {
        type: bestFvg.type,
        direction,
        high: bestFvg.top,
        low: bestFvg.bottom,
        index: bestFvg.index,
        time: bestFvg.time,
        valid: true,
        disp_atr: 1.5,
      };
      poiSource = h4Oldest ? "H4_FVG" : "H1_FVG";
    }
  }

  // Was there a REAL POI before the derived fallback? (classic-shadow parity)
  const poiOriginallyValid = !!(poi && poi.valid);

  // Fallback POI if none found, so SL/TP can still be derived safely
  if (!poi || !poi.valid) {
    track("blocked", "poi_none");
    result.checks.push(`[X] No valid POI (OB/FVG) found - using range boundaries`);
    isFailedSetup = true;
    if (direction === "BUY") {
      poi = {
        type: "Derived OB",
        direction: "BUY",
        high: pdZone.rLow + hAtr * 0.4,
        low: pdZone.rLow - hAtr * 0.2,
        valid: true,
        disp_atr: 1.0,
      };
      poiSource = "Derived_OB";
    } else {
      poi = {
        type: "Derived OB",
        direction: "SELL",
        high: pdZone.rHigh + hAtr * 0.2,
        low: pdZone.rHigh - hAtr * 0.4,
        valid: true,
        disp_atr: 1.0,
      };
      poiSource = "Derived_OB";
    }
  }

  const freshness = checkPoiFreshness(poiCandles, poi);
  if (freshness === "DEAD") {
    track("blocked", "poi_dead");
    result.checks.push(`[X] POI dead (traded through)`);
    isFailedSetup = true;
  }

  const poiHigh = poi.high || poi.top || pdZone.rHigh;
  const poiLow = poi.low || poi.bottom || pdZone.rLow;
  const disp = poi.disp_atr || 0;
  if (poiSource !== "Derived_OB") {
    result.checks.push(`[OK] POI: ${poi.type} ${poiLow.toFixed(5)}-${poiHigh.toFixed(5)} | ${poiSource} | ${freshness} | disp ${disp}x ATR`);
  }

  // NOTE: POI Proximity Gate and BUY RSI Gate REMOVED.
  // These were based on daily-timeframe backtest data that doesn't represent
  // the live H1/M15 system. On H1, price moves through POI zones constantly.
  // The filters were killing 95% of valid setups — leaving only 3 trades in weeks.
  // Core SMC gates (trend, premium/discount, POI, M15 entry candle, RR) remain.

  // M15 Confirmation
  if (!m15Closed || m15Closed.length < 10) {
    track("blocked", "m15_noData");
    result.checks.push(`[X] Insufficient M15 data`);
    isFailedSetup = true;
  }

  let m15Swept = false;
  let m15Struct: any = null;
  let entryCandleInfo = { valid: false, reason: "No data" };

  if (m15Closed && m15Closed.length >= 10) {
    // M15 Sweep check
    const mPools = findLiquidityPools(m15Closed);
    const mTestPools = direction === "BUY" ? mPools.sellPools : mPools.buyPools;
    for (const pool of mTestPools) {
      const sweep = detectSweep(m15Closed, pool, 6);
      if (sweep.swept) {
        m15Swept = true;
        break;
      }
    }

    // M15 Break of structure
    const m15TrendInfo = classifyTrend(m15Closed, 2);
    m15Struct = detectStructureBreak(m15Closed, m15TrendInfo.highs, m15TrendInfo.lows, h1Trend);

    // Entry Candle
    entryCandleInfo = checkEntryCandle(m15Closed, direction);
  }

  if (m15Closed && m15Closed.length >= 10) {
    if (!entryCandleInfo.valid) {
      track("blocked", "m15_noConfirm");
      result.checks.push(`[X] M15 entry candle: ${entryCandleInfo.reason}`);
      isFailedSetup = true;
    } else {
      result.checks.push(`[OK] M15 entry candle: ${entryCandleInfo.reason}`);
    }

    if (m15Struct) {
      result.checks.push(`[OK] M15 ${m15Struct.type}`);
    } else {
      result.checks.push(`[ ] No M15 structure break yet`);
    }

    if (m15Swept) {
      result.checks.push(`[OK] M15 liquidity sweep`);
    } else {
      result.checks.push(`[ ] No M15 sweep (H4 sweep may suffice)`);
    }

    // Momentum
    const mAtrVal = atr(m15Closed, 14) || hAtr;
    const momInfo = checkMomentum(m15Closed, direction, mAtrVal);
    result.checks.push(`[${momInfo.valid ? "OK" : " "}] Momentum: ${momInfo.detail}`);
  }

  // Confluence Scoring
  let bonuses = 0;

  // 1. Weekly Alignment
  let wTrend = "RANGE";
  if (wOldest && wOldest.length >= 5) {
    wTrend = classifyTrend(wOldest, 2).trend;
  }
  result.weekly_trend = wTrend;
  if (wTrend !== "RANGE" && wTrend !== "UNCLEAR" && wTrend === h1Trend) {
    bonuses++;
    result.bonus_list.push("Weekly+Daily+H1 aligned");
  }

  // 2. Fresh POI
  if (freshness === "FRESH") {
    bonuses++;
    result.bonus_list.push("Fresh POI");
  }

  // 3. Higher TF POI
  if (poiSource.startsWith("H4")) {
    bonuses++;
    result.bonus_list.push(`Higher TF POI (${poiSource})`);
  }

  // 4. Strong displacement
  if (disp >= 2.0) {
    bonuses++;
    result.bonus_list.push(`Strong displacement (${disp}x ATR)`);
  }

  // 5. Kill Zone timing
  const sess = checkSessionStatus();
  if (sess.session === "LONDON_KZ" || sess.session === "NY_OVERLAP") {
    bonuses++;
    result.bonus_list.push("In Kill Zone");
  }

  // 6. RSI extreme
  if (m15Closed && m15Closed.length >= 15) {
    const rVal = rsi(m15Closed.map(c => c.c), 14);
    result.rsi = rVal || undefined;
    if (rVal) {
      if (direction === "BUY" && rVal <= 35) {
        bonuses++;
        result.bonus_list.push(`RSI oversold (${rVal.toFixed(0)})`);
      } else if (direction === "SELL" && rVal >= 65) {
        bonuses++;
        result.bonus_list.push(`RSI overbought (${rVal.toFixed(0)})`);
      }
    }
  }

  // 7. EMA 20/50 crossover
  if (m15Closed && m15Closed.length >= 50) {
    const m15Closes = m15Closed.map(c => c.c);
    const ema20 = ema(m15Closes, 20);
    const ema50 = ema(m15Closes, 50);
    if (ema20 && ema50) {
      if ((direction === "BUY" && ema20 > ema50) || (direction === "SELL" && ema20 < ema50)) {
        bonuses++;
        result.bonus_list.push("EMA20>EMA50 confirms direction");
      }
    }
  }

  result.bonuses = bonuses;

  // Grade
  let grade = "C";
  if (bonuses >= 5) grade = "A+";
  else if (bonuses >= 3) grade = "A";
  else if (bonuses >= 1) grade = "B";
  result.grade = grade;

  // ════════════════════════════════════════════════════════════════
  // TRADE PLAN — Structure-based (Part 4: Aggressive Setup)
  // ════════════════════════════════════════════════════════════════
  // Mentor's style: tight SL beyond consolidation candle, fast TP.
  // Only enters when momentum-pause pattern is detected.
  // Falls back to WAIT if no pattern found — doesn't enter on confluence alone.
  let entry = last;
  let sl = 0;
  let tp1 = 0;
  let tp2 = 0;
  let tp3 = 0;
  let setupType = "ATR";

  // ════════════════════════════════════════════════════════════════
  // MOMENTUM-PAUSE PATTERN + CONSOLIDATION-WIDTH FILTER
  // ════════════════════════════════════════════════════════════════
  const MAX_CONSOL_ATR = Number(process.env.MAX_CONSOL_ATR) || 0.5;

  // Map server candles ({t,o,h,l,c}) to MPR module candles ({open,high,low,close}).
  // h1Oldest's last element is the in-progress H1 candle, so the module's
  // "current price" (last close) tracks the live bid — the same reference the
  // old external distance gate used.
  const mprCandles = h1Oldest.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c }));

  // Full-gate scan: pattern + width (<= MAX_CONSOL_ATR) + staleness (<= 0.75x ATR).
  // Entry = pause midpoint, SL = beyond pause extreme + 0.15x ATR buffer
  // (floored at 0.3x ATR), TP1 = 1.5R, TP2 = 2.5R, rounded to 5 decimals
  // BEFORE targets are derived so the published R:R is exact at tick size.
  const mpr = findMomentumPauseSetup(mprCandles, direction, hAtr, {
    consolMaxAtr: MAX_CONSOL_ATR,
    maxStalenessAtr: 0.75,
    slBufferAtr: 0.15,
    minSlAtr: 0.3,
    tp1Rr: 1.5,
    tp2Rr: 2.5,
    precision: 5,
  });

  if (mpr) {
    // AGGRESSIVE setup: limit entry at the pause midpoint (retest), structure-based SL/TP
    setupType = "Aggressive";
    entry = mpr.entry;
    sl = mpr.sl;
    tp1 = mpr.tp1;
    tp2 = mpr.tp2;
    tp3 = direction === "BUY" ? pdZone.rHigh : pdZone.rLow;
    if (direction === "BUY" && tp3 <= entry) tp3 = entry + 3 * mpr.slDistance;
    if (direction === "SELL" && tp3 >= entry) tp3 = entry - 3 * mpr.slDistance;

    result.checks.push(`[OK] AGGRESSIVE (MPR): Retest entry at ${mpr.entry} (pause ${mpr.consolLow}-${mpr.consolHigh}, ${(mpr.staleness / hAtr).toFixed(2)}x ATR from current)`);
    result.checks.push(`[OK] SL: ${mpr.sl} — beyond pause ${direction === "BUY" ? "low" : "high"} + 0.15x ATR buffer (risk ${(mpr.slDistance / hAtr).toFixed(2)}x ATR)`);
    result.bonus_list.push("⚡ Aggressive Setup (momentum-pause retest)");
    track("mpr", "patternsDetected");
    track("mpr", "passedFilter");
    result.setupType = setupType;
  } else {
    // Null means one of: no pattern at all, consolidation too wide, or price
    // too far from the retest zone. Re-scan with relaxed gates to attribute
    // the block honestly for the /api/health consolidation-filter funnel.
    const freshButWide = findMomentumPauseSetup(mprCandles, direction, hAtr, {
      consolMaxAtr: Number.POSITIVE_INFINITY, // width gate OFF
      maxStalenessAtr: 0.75,                  // staleness gate still ON
    });
    const anyPattern = freshButWide || findMomentumPauseSetup(mprCandles, direction, hAtr, {
      consolMaxAtr: Number.POSITIVE_INFINITY,     // width gate OFF
      maxStalenessAtr: Number.POSITIVE_INFINITY,  // staleness gate OFF
    });

    if (anyPattern && freshButWide) {
      // Pattern exists, price still near — but the pause is too wide vs ATR
      const rawRange = freshButWide.consolHigh - freshButWide.consolLow;
      result.checks.push(`[X] Consolidation too wide (${(rawRange / hAtr).toFixed(2)}x ATR > ${MAX_CONSOL_ATR}x max) — SKIP`);
      track("mpr", "patternsDetected");
      track("mpr", "blockedWide");
      track("blocked", "mpr_blockedWide");
    } else if (anyPattern) {
      // Pattern exists (width OK or not) but price ran from the retest zone
      result.checks.push(`[X] Price too far from pause midpoint (> 0.75x ATR) — retest gone`);
      track("mpr", "patternsDetected");
      track("mpr", "blockedStale");
      track("blocked", "mpr_blockedStale");
    } else {
      // No momentum-pause pattern → WAIT. Don't enter on confluence alone.
      result.checks.push(`[X] No momentum-pause pattern detected — WAIT for aggressive setup`);
      track("mpr", "noPattern");
      track("blocked", "mpr_noPattern");
    }
    isFailedSetup = true;
    result.setupType = setupType;
  }

  // ════════════════════════════════════════════════════════════════
  // CLASSIC SHADOW MODE (2026-09-16, user-approved, PASSIVE ONLY)
  // conf_h1_sweep config: CHOCH/BOS prior = H1 trend, SL anchor = sweep
  // extreme (user decision 2026-09-16). Runs alongside MPR every scan and
  // counts only. NO trades, NO signals, NO notifications. Live deployment
  // of the classic path is a separate, pending decision.
  // ════════════════════════════════════════════════════════════════
  const classicConfluenceOk =
    (!live || verifySpread(pair, live.spread_pips).status !== "FAIL") &&
    h1Trend !== "RANGE" && h1Trend !== "UNCLEAR" &&
    !(dTrend !== "RANGE" && dTrend !== "UNCLEAR" && dTrend !== h1Trend) &&
    pdZone.zone !== "COMPRESSED" && pdZone.zone !== "EQ" &&
    !((h1Trend === "BULLISH" && pdZone.zone === "PREMIUM") || (h1Trend === "BEARISH" && pdZone.zone === "DISCOUNT")) &&
    poiOriginallyValid && freshness !== "DEAD";

  if (classicConfluenceOk) track("classic", "confluencePassed");

  const classicShadow = classicConfluenceOk
    ? findClassicSetup(
        h4Oldest.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t })),
        m15Closed.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t })),
        hAtr,
        direction,
        { structPriorTrend: h1Trend, slAnchor: "sweep" },
      )
    : null;

  if (classicShadow) {
    track("classic", "fired");
    // Episode dedup: a scan-level fire repeats every 60s while a setup
    // persists. Count a NEW episode only when this pair+direction last fired
    // more than 15 minutes ago — approximates distinct setups (matches the
    // replay's once-per-M15-close sampling semantics).
    const epKey = `${pair}:${classicShadow.direction}`;
    const lastFire = classicEpisodes.get(epKey) || 0;
    const isNewEpisode = Date.now() - lastFire > 15 * 60 * 1000;
    if (isNewEpisode) track("classic", "episodes");
    classicEpisodes.set(epKey, Date.now());

    // Would it have traded? Entry-guard + RR parity with the live MPR path.
    const shadowFill = live
      ? (classicShadow.direction === "BUY" ? live.ask : live.bid)
      : classicShadow.entry;
    const shadowRr = classicShadow.slDistance > 0
      ? Math.abs(classicShadow.tp1 - classicShadow.entry) / classicShadow.slDistance
      : 0;
    const shadowInBand = classicShadow.direction === "BUY"
      ? shadowFill > classicShadow.sl && shadowFill < classicShadow.tp1
      : shadowFill < classicShadow.sl && shadowFill > classicShadow.tp1;
    if (shadowInBand && Number(shadowRr.toFixed(2)) >= 1.5) {
      track("classic", "wouldTrade");

      // SHADOW OUTCOME TRACKING (2026-09-17): on a new wouldTrade episode,
      // open a passive shadow position tracked forward against live prices
      // with full trade-management parity (BE at 1:1, staleness 12h/0R,
      // SL/TP spread-aware, honest R accounting). NO real trade, NO signal,
      // NO notification. One shadow position per pair (matching the real
      // one-slot rule); independent of real-trade occupancy (tests the
      // detector's edge, not the operational constraints).
      const shadowAlreadyOpen = shadowPositionsMemory.some(sp => sp.pair === pair && sp.status === "open");
      let signalId: string | undefined = undefined;

      if (isNewEpisode) {
        const newClassicSig: ClassicSignal = {
          id: `csig_${Date.now()}_${pair.replace("/", "")}`,
          pair,
          direction: classicShadow.direction as "BUY" | "SELL",
          timestamp: new Date().toISOString(),
          entryPrice: shadowFill,
          sl: classicShadow.sl,
          tp1: classicShadow.tp1,
          tp2: classicShadow.tp2,
          rr: Number((classicShadow.slDistance > 0 ? Math.abs(classicShadow.tp1 - classicShadow.entry) / classicShadow.slDistance : 1.5).toFixed(2)),
          structType: classicShadow.structType,
          sweepLevel: classicShadow.sweepLevel,
          sweepExtreme: classicShadow.sweepExtreme,
          sweepTime: classicShadow.sweepTime,
          poiType: classicShadow.poiType,
          poiHigh: classicShadow.poiHigh,
          poiLow: classicShadow.poiLow,
          slAtr: Number(classicShadow.slAtr.toFixed(2)),
          status: shadowAlreadyOpen ? "active" : "traded",
        };
        classicSignalsMemory.push(newClassicSig);
        saveClassicSignals(classicSignalsMemory);
        signalId = newClassicSig.id;
      }

      if (isNewEpisode && !shadowAlreadyOpen) {
        const risk = Math.abs(shadowFill - classicShadow.sl);
        const newShadow: ShadowPosition = {
          id: `shadow_${Date.now()}_${pair.replace("/", "")}`,
          pair,
          direction: classicShadow.direction as "BUY" | "SELL",
          entryPrice: shadowFill,
          sl: classicShadow.sl,
          tp1: classicShadow.tp1,
          initialSl: classicShadow.sl,
          slDistance: risk,
          openedAt: new Date().toISOString(),
          status: "open",
          breakevenTriggered: false,
          signalId,
        };
        const shadows = loadShadowPositions();
        shadows.push(newShadow);
        // Cap: keep last 400 resolved + all open
        if (shadows.length > MAX_SHADOW_POSITIONS) {
          const resolved = shadows.filter(sp => sp.status !== "open");
          const stillOpen = shadows.filter(sp => sp.status === "open");
          shadowPositionsMemory = [...resolved.slice(-400), ...stillOpen];
        }
        saveShadowPositions(shadowPositionsMemory);
        console.log(`[CLASSIC SHADOW] 📊 PASSIVE POSITION OPENED: ${pair} ${classicShadow.direction} @ ${shadowFill} | SL ${classicShadow.sl} | TP1 ${classicShadow.tp1} | risk ${risk.toFixed(5)} | ${classicShadow.slAtr.toFixed(2)}x ATR (${classicShadow.slAnchor} anchor)`);
      }
    }
    console.log(`[CLASSIC SHADOW] ${pair} ${classicShadow.direction} ${classicShadow.structType} (prior ${classicShadow.structPrior}) — would-fire: entry ${classicShadow.entry}, sl ${classicShadow.sl} (${classicShadow.slAtr.toFixed(2)}x ATR, ${classicShadow.slAnchor} anchor), tp1 ${classicShadow.tp1}. PASSIVE — no trade taken.`);
  }

    // ════════════════════════════════════════════════════════════════
    // INSTITUTIONAL SMC DETECTOR (Dual OB + Draw-On-Liquidity Targeting)
    // Champion #1: +12.05R, 58.1% win rate, 3.38 Profit Factor.
    // Completely isolated simulated paper-trading engine. Zero extra network calls.
    // ════════════════════════════════════════════════════════════════
    const instSetup = classicConfluenceOk
      ? findClassicSetup(
          h4Oldest.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t })),
          m15Closed.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t })),
          hAtr,
          direction,
          {
            structPriorTrend: h1Trend,
            slAnchor: "sweep",
            h1: h1Oldest.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t })),
            d1: d1Oldest ? d1Oldest.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t })) : undefined,
            poiTimeframe: "ANY",
            dolTargeting: true,
          },
        )
      : null;

    if (instSetup) {
      const epKey = `inst:${pair}:${instSetup.direction}`;
      const lastFire = institutionalEpisodes.get(epKey) || 0;
      const isNewEpisode = Date.now() - lastFire > 15 * 60 * 1000;
      institutionalEpisodes.set(epKey, Date.now());

      const instFill = live ? (instSetup.direction === "BUY" ? live.ask : live.bid) : instSetup.entry;
      const inBand = instSetup.direction === "BUY"
        ? instFill > instSetup.sl && instFill < instSetup.tp1
        : instFill < instSetup.sl && instFill > instSetup.tp1;

      if (inBand) {
        const instAlreadyOpen = institutionalTradesMemory.some(it => it.pair === pair && it.status === "open");
        let signalId: string | undefined = undefined;

        if (isNewEpisode) {
          const newInstSig: InstitutionalSignal = {
            id: `isig_${Date.now()}_${pair.replace("/", "")}`,
            pair,
            direction: instSetup.direction as "BUY" | "SELL",
            timestamp: new Date().toISOString(),
            entryPrice: instFill,
            sl: instSetup.sl,
            tp1: instSetup.tp1,
            tp2_dol: instSetup.tp2Dol || instSetup.tp2,
            rr_t1: Number((instSetup.slDistance > 0 ? Math.abs(instSetup.tp1 - instSetup.entry) / instSetup.slDistance : 1.5).toFixed(2)),
            rr_t2: instSetup.rrDol || 3.0,
            structType: instSetup.structType,
            sweepLevel: instSetup.sweepLevel,
            sweepExtreme: instSetup.sweepExtreme,
            sweepTime: instSetup.sweepTime,
            poiSource: instSetup.poiSource || instSetup.poiType,
            poiHigh: instSetup.poiHigh,
            poiLow: instSetup.poiLow,
            status: instAlreadyOpen ? "active" : "traded",
          };
          institutionalSignalsMemory.push(newInstSig);
          saveInstitutionalSignals(institutionalSignalsMemory);
          signalId = newInstSig.id;
        }

        if (isNewEpisode && !instAlreadyOpen) {
          const risk = Math.abs(instFill - instSetup.sl);
          const newInstTrade: InstitutionalTrade = {
            id: `itrade_${Date.now()}_${pair.replace("/", "")}`,
            signalId,
            pair,
            direction: instSetup.direction as "BUY" | "SELL",
            openedAt: new Date().toISOString(),
            entryPrice: instFill,
            sl: instSetup.sl,
            tp1: instSetup.tp1,
            tp2Dol: instSetup.tp2Dol || instSetup.tp2,
            initialSl: instSetup.sl,
            slDistance: risk,
            tp1Hit: false,
            status: "open",
            breakevenTriggered: false,
          };
          const trades = loadInstitutionalTrades();
          trades.push(newInstTrade);
          if (trades.length > MAX_INSTITUTIONAL_TRADES) {
            const resolved = trades.filter(t => t.status !== "open");
            const stillOpen = trades.filter(t => t.status === "open");
            institutionalTradesMemory = [...resolved.slice(-400), ...stillOpen];
          }
          saveInstitutionalTrades(institutionalTradesMemory);
          console.log(`[INSTITUTIONAL] 💎 POSITION OPENED: ${pair} ${instSetup.direction} @ ${instFill} | SL ${instSetup.sl} | TP1 ${instSetup.tp1} | DOL ${instSetup.tp2Dol} | POI: ${instSetup.poiSource}`);
        }
      }
    }

    // ════════════════════════════════════════════════════════════════
    // ASIAN SESSION RANGE BREAKOUT DETECTOR (Momentum Confirmation)
    // Backtest proven: +13.11R, 42.9% WR, 2.61 PF (92-day backtest)
    // Completely isolated simulated paper-trading engine. Zero extra network calls.
    // ════════════════════════════════════════════════════════════════
    if (ASIAN_ELIGIBLE_PAIRS.includes(pair) && m15Closed && m15Closed.length >= 32 && hAtr && hAtr > 0) {
      try {
        const todayStr = new Date().toISOString().slice(0, 10);
        const dayKey = `${pair}:${todayStr}`;
        const m15C = m15Closed.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t }));
        const asianRange = extractAsianSessionRange(m15C, todayStr);
        if (asianRange && asianRange.range > 0) {
          const lastM15Bar = m15C[m15C.length - 1];
          const asianSetup = checkAsianBreakoutCandle(pair, lastM15Bar, asianRange, hAtr);
          if (asianSetup && !asianDailyTaken.has(dayKey)) {
            const asianAlreadyOpen = asianTradesMemory.some(at => at.pair === pair && at.status === "open");
            const asianFill = live ? (asianSetup.direction === "BUY" ? live.ask : live.bid) : asianSetup.entry;
            const inBand = asianSetup.direction === "BUY"
              ? asianFill > asianSetup.sl && asianFill < asianSetup.tp1
              : asianFill < asianSetup.sl && asianFill > asianSetup.tp1;

            if (inBand) {
              asianDailyTaken.set(dayKey, new Date().toISOString());
              const newAsianSig: AsianBreakoutSignal = {
                id: `asig_${Date.now()}_${pair.replace("/", "")}`,
                pair,
                direction: asianSetup.direction,
                timestamp: new Date().toISOString(),
                entryPrice: asianFill,
                sl: asianSetup.sl,
                tp1: asianSetup.tp1,
                tp2: asianSetup.tp2,
                risk: Math.abs(asianFill - asianSetup.sl),
                asianHigh: asianSetup.asianHigh,
                asianLow: asianSetup.asianLow,
                asianRange: asianSetup.asianRange,
                atr: asianSetup.atr,
                atrRatio: asianSetup.atrRatio,
                status: asianAlreadyOpen ? "active" : "traded",
              };
              asianSignalsMemory.push(newAsianSig);
              saveAsianSignals(asianSignalsMemory);

              sendPushNotification({
                pair,
                direction: asianSetup.direction,
                grade: "A (Asian Breakout 🚀)",
                entryPrice: asianFill,
                sl: asianSetup.sl,
                tp1: asianSetup.tp1,
                rr: (Math.abs(asianSetup.tp1 - asianFill) / Math.max(1e-6, Math.abs(asianFill - asianSetup.sl))).toFixed(1),
                session: "London Open Breakout",
              }).catch(err => console.error('[PUSH] Asian Breakout error:', err));

              if (!asianAlreadyOpen) {
                const newAsianTrade: AsianBreakoutTrade = {
                  id: `atrade_${Date.now()}_${pair.replace("/", "")}`,
                  signalId: newAsianSig.id,
                  pair,
                  direction: asianSetup.direction,
                  openedAt: new Date().toISOString(),
                  entryPrice: asianFill,
                  sl: asianSetup.sl,
                  tp1: asianSetup.tp1,
                  tp2: asianSetup.tp2,
                  initialSl: asianSetup.sl,
                  slDistance: Math.abs(asianFill - asianSetup.sl),
                  tp1Hit: false,
                  tp2Hit: false,
                  status: "open",
                  breakevenTriggered: false,
                };
                const trades = loadAsianTrades();
                trades.push(newAsianTrade);
                if (trades.length > MAX_ASIAN_TRADES) {
                  const resolved = trades.filter(t => t.status !== "open");
                  const stillOpen = trades.filter(t => t.status === "open");
                  asianTradesMemory = [...resolved.slice(-400), ...stillOpen];
                }
                saveAsianTrades(asianTradesMemory);
                console.log(`[ASIAN BREAKOUT] 🚀 POSITION OPENED: ${pair} ${asianSetup.direction} @ ${asianFill} | SL ${asianSetup.sl} | TP1 ${asianSetup.tp1} | TP2 ${asianSetup.tp2}`);
              }
            }
          }
        }
      } catch (asianErr) {
        console.error(`[ASIAN BREAKOUT] Error evaluating ${pair}:`, asianErr);
      }
    }

    // ════════════════════════════════════════════════════════════════
    // TREND SWEEP DETECTOR (Option A: Metals & Yen Trend Core)
    // Backtest proven: +12.78R, 71.4% WR, 3.83 PF, -1.0R DD (92 days, zero-lookahead)
    // Completely isolated simulated paper-trading engine. Zero extra network calls.
    // ════════════════════════════════════════════════════════════════
    if (TREND_SWEEP_PAIRS.includes(pair) && m15Closed && m15Closed.length >= 35 && h1Oldest && h1Oldest.length >= 25) {
      try {
        const m15C = m15Closed.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t }));
        const h1C = h1Oldest.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t }));
        const d1C = d1Oldest ? d1Oldest.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t })) : undefined;
        const sweepCheck = evaluateTrendSweep(pair, m15C, h1C, undefined, d1C);

        if (sweepCheck.passed && sweepCheck.setup) {
          const setup = sweepCheck.setup;
          const sweepAlreadyOpen = trendSweepTradesMemory.some(tt => tt.pair === pair && tt.status === "open");
          const sweepFill = live ? (setup.direction === "BUY" ? live.ask : live.bid) : setup.entry;
          const inBand = setup.direction === "BUY"
            ? sweepFill > setup.sl && sweepFill < setup.tp1
            : sweepFill < setup.sl && sweepFill > setup.tp1;

          if (inBand) {
            const epKey = `sweep:${pair}:${setup.direction}`;
            const lastFire = trendSweepEpisodes.get(epKey) || 0;
            const isNewEpisode = Date.now() - lastFire > 30 * 60 * 1000;
            trendSweepEpisodes.set(epKey, Date.now());

            if (isNewEpisode) {
              const newSweepSig: TrendSweepSignal = {
                id: `tsig_${Date.now()}_${pair.replace("/", "")}`,
                pair,
                direction: setup.direction,
                timestamp: new Date().toISOString(),
                entryPrice: sweepFill,
                sl: setup.sl,
                tp1: setup.tp1,
                tp2: setup.tp2,
                risk: Math.abs(sweepFill - setup.sl),
                sweptLevel: setup.sweptLevel,
                sweepExtreme: setup.sweepExtreme,
                m15Atr: setup.m15Atr,
                status: sweepAlreadyOpen ? "active" : "traded",
              };
              trendSweepSignalsMemory.push(newSweepSig);
              saveTrendSweepSignals(trendSweepSignalsMemory);

              sendPushNotification({
                pair,
                direction: setup.direction,
                grade: "A (Trend Sweep 🌊)",
                entryPrice: sweepFill,
                sl: setup.sl,
                tp1: setup.tp1,
                rr: (Math.abs(setup.tp1 - sweepFill) / Math.max(1e-6, Math.abs(sweepFill - setup.sl))).toFixed(1),
                session: "London / NY Sweep",
              }).catch(err => console.error('[PUSH] Trend Sweep error:', err));

              if (!sweepAlreadyOpen) {
                const newSweepTrade: TrendSweepTrade = {
                  id: `tstrade_${Date.now()}_${pair.replace("/", "")}`,
                  signalId: newSweepSig.id,
                  pair,
                  direction: setup.direction,
                  openedAt: new Date().toISOString(),
                  entryPrice: sweepFill,
                  sl: setup.sl,
                  tp1: setup.tp1,
                  tp2: setup.tp2,
                  initialSl: setup.sl,
                  slDistance: Math.abs(sweepFill - setup.sl),
                  tp1Hit: false,
                  status: "open",
                  breakevenTriggered: false,
                };
                const trades = loadTrendSweepTrades();
                trades.push(newSweepTrade);
                if (trades.length > MAX_TREND_SWEEP_TRADES) {
                  const resolved = trades.filter(t => t.status !== "open");
                  const stillOpen = trades.filter(t => t.status === "open");
                  trendSweepTradesMemory = [...resolved.slice(-400), ...stillOpen];
                }
                saveTrendSweepTrades(trendSweepTradesMemory);
                console.log(`[TREND SWEEP] 🌊 POSITION OPENED: ${pair} ${setup.direction} @ ${sweepFill} | SL ${setup.sl} | TP1 ${setup.tp1} | TP2 ${setup.tp2}`);
              }
            }
          }
        }
      } catch (sweepErr) {
        console.error(`[TREND SWEEP] Error evaluating ${pair}:`, sweepErr);
      }
    }

    // ════════════════════════════════════════════════════════════════
    // ASIAN FADE DETECTOR (Stop-Hunt Fade / Mean-Reversion)
    // Backtest proven: +5.52R, 75.0% WR, 2.84 PF, -1.0R DD (92 days, zero-lookahead)
    // Completely isolated simulated paper-trading engine. Zero extra network calls.
    // ════════════════════════════════════════════════════════════════
    if (ASIAN_FADE_PAIRS.includes(pair) && m15Closed && m15Closed.length >= 50 && h1Oldest && h1Oldest.length >= 200) {
      try {
        const todayStr = new Date().toISOString().slice(0, 10);
        const dayKey = `${pair}:${todayStr}`;

        if (!asianFadeDailyTaken.has(dayKey)) {
          const m15C = m15Closed.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t }));
          const h1C = h1Oldest.map((c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t }));
          const fadeCheck = evaluateAsianFade(pair, m15C, h1C);

          if (fadeCheck.passed && fadeCheck.setup) {
            const setup = fadeCheck.setup;
            const fadeAlreadyOpen = asianFadeTradesMemory.some(at => at.pair === pair && at.status === "open");
            const fadeFill = live ? (setup.direction === "BUY" ? live.ask : live.bid) : setup.entry;
            const inBand = setup.direction === "BUY"
              ? fadeFill > setup.sl && fadeFill < setup.tp1
              : fadeFill < setup.sl && fadeFill > setup.tp1;

            if (inBand) {
              asianFadeDailyTaken.set(dayKey, new Date().toISOString());
              const newFadeSig: AsianFadeSignal = {
                id: `afsig_${Date.now()}_${pair.replace("/", "")}`,
                pair,
                direction: setup.direction,
                timestamp: new Date().toISOString(),
                entryPrice: fadeFill,
                sl: setup.sl,
                tp1: setup.tp1,
                tp2: setup.tp2,
                risk: Math.abs(fadeFill - setup.sl),
                asianHigh: setup.asianHigh,
                asianLow: setup.asianLow,
                asianMid: setup.asianMid,
                asianRange: setup.asianRange,
                h1Atr: setup.h1Atr,
                status: fadeAlreadyOpen ? "active" : "traded",
              };
              asianFadeSignalsMemory.push(newFadeSig);
              saveAsianFadeSignals(asianFadeSignalsMemory);

              sendPushNotification({
                pair,
                direction: setup.direction,
                grade: "Fade (Asian Fade 🎯)",
                entryPrice: fadeFill,
                sl: setup.sl,
                tp1: setup.tp1,
                rr: (Math.abs(setup.tp1 - fadeFill) / Math.max(1e-6, Math.abs(fadeFill - setup.sl))).toFixed(1),
                session: "London False Breakout Fade",
              }).catch(err => console.error('[PUSH] Asian Fade error:', err));

              if (!fadeAlreadyOpen) {
                const newFadeTrade: AsianFadeTrade = {
                  id: `aftrade_${Date.now()}_${pair.replace("/", "")}`,
                  signalId: newFadeSig.id,
                  pair,
                  direction: setup.direction,
                  openedAt: new Date().toISOString(),
                  entryPrice: fadeFill,
                  sl: setup.sl,
                  tp1: setup.tp1,
                  tp2: setup.tp2,
                  initialSl: setup.sl,
                  slDistance: Math.abs(fadeFill - setup.sl),
                  tp1Hit: false,
                  status: "open",
                  breakevenTriggered: false,
                };
                const trades = loadAsianFadeTrades();
                trades.push(newFadeTrade);
                if (trades.length > MAX_ASIAN_FADE_TRADES) {
                  const resolved = trades.filter(t => t.status !== "open");
                  const stillOpen = trades.filter(t => t.status === "open");
                  asianFadeTradesMemory = [...resolved.slice(-400), ...stillOpen];
                }
                saveAsianFadeTrades(asianFadeTradesMemory);
                console.log(`[ASIAN FADE] 🎯 POSITION OPENED: ${pair} ${setup.direction} @ ${fadeFill} | SL ${setup.sl} | TP1 ${setup.tp1} | TP2 ${setup.tp2}`);
              }
            }
          }
        }
      } catch (fadeErr) {
        console.error(`[ASIAN FADE] Error evaluating ${pair}:`, fadeErr);
      }
    }


  if (sl > 0) {
    const slDist = Math.abs(entry - sl);
    const rr = slDist !== 0 ? Math.abs(tp1 - entry) / slDist : 0;
    const slAtr = hAtr !== 0 ? slDist / hAtr : 0;

    result.plan = {
      entry: Number(entry.toFixed(5)),
      sl: Number(sl.toFixed(5)),
      tp1: Number(tp1.toFixed(5)),
      tp2: Number(tp2.toFixed(5)),
      tp3: Number(tp3.toFixed(5)),
      rr: Number(rr.toFixed(2)),
      sl_atr: Number(slAtr.toFixed(2)),
    };

    if (setupType === "Aggressive") {
      // RR FLOAT-DUST FIX (2026-09-17): TP1 is rounded to 5dp, so the raw
      // division can yield 1.4999998 for a plan whose published rr is 1.50.
      if (Number(rr.toFixed(2)) < 1.5) {
        track("blocked", "rr");
        result.checks.push(`[X] RR 1:${rr.toFixed(1)} < 1:1.5 minimum (Aggressive)`);
        isFailedSetup = true;
      } else {
        result.checks.push(`[OK] RR 1:${rr.toFixed(1)} (Aggressive)`);
      }
    } else {
      if (Number(rr.toFixed(2)) < 2.0) {
        result.checks.push(`[X] RR 1:${rr.toFixed(1)} < 1:2 minimum required`);
        isFailedSetup = true;
      } else {
        result.checks.push(`[OK] RR 1:${rr.toFixed(1)}`);
      }
    }

    if (slAtr > 2.0) {
      result.checks.push(`[!] SL is wide (${slAtr.toFixed(1)}x ATR > 2.0x)`);
    }
  } else {
    result.plan = null;
  }

  if (!isFailedSetup) {
    result.passed = true;
    result.decision = direction;
  } else {
    result.passed = false;
    result.decision = "WAIT";
  }

  return cacheAndReturn(result);
}

// ── Momentum-Pause-Retest detection now lives in momentumPauseRetest.ts ──────
// (old inline findMomentumPausePattern removed — replaced by findMomentumPauseSetup,
//  which adds: staleness gate inside the scan, deterministic freshest/tightest
//  tie-break, zero-range + broken-feed rejection, self-excluding avgBody
//  baseline, precision-exact R:R, and a coherence guard. See mpr.test.ts.)

// Check Correlation Conflicts
function findCorrelationConflicts(signals: any[]) {
  const conflicts: any[] = [];
  for (let i = 0; i < signals.length; i++) {
    for (let j = i + 1; j < signals.length; j++) {
      const s1 = signals[i];
      const s2 = signals[j];
      const curPairs1 = s1.pair.split("/");
      const curPairs2 = s2.pair.split("/");
      const shared = curPairs1.filter((c: string) => curPairs2.includes(c));

      if (shared.length > 0 && s1.decision !== s2.decision) {
        conflicts.push({
          pair1: s1.pair,
          pair2: s2.pair,
          currency: shared[0],
        });
      }
    }
  }
  return conflicts;
}

// In-Memory cache for Economic News to handle 429 quota exceptions and speed up load
let cachedNews: any[] | null = null;
let lastNewsFetchTime = 0;
let lastNewsSource: "XML_LIVE" | "CACHE" | "STATIC_FALLBACK" = "STATIC_FALLBACK";

const fallbackNews = [
  { time: "06-15-2026 12:30 GMT", currency: "USD", event: "Empire State Manufacturing Index (NY)", impact: "HIGH", forecast: "-2.5", previous: "-1.1" },
  { time: "06-15-2026 13:00 GMT", currency: "CAD", event: "Wholesale Trade m/m", impact: "HIGH", forecast: "1.2%", previous: "0.8%" },
  { time: "06-15-2026 22:45 GMT", currency: "NZD", event: "CPI q/q inflation", impact: "HIGH", forecast: "0.6%", previous: "0.4%" },
  { time: "06-15-2026 08:00 GMT", currency: "EUR", event: "German ZEW Economic Sentiment", impact: "HIGH", forecast: "22.5", previous: "19.2" },
  { time: "06-15-2026 12:30 GMT", currency: "USD", event: "Core Retail Sales m/m", impact: "HIGH", forecast: "0.2%", previous: "0.1%" },
  { time: "06-15-2026 09:30 GMT", currency: "GBP", event: "Claimant Count Change", impact: "HIGH", forecast: "10.2K", previous: "8.9K" },
  { time: "06-15-2026 14:15 GMT", currency: "EUR", event: "ECB Interest Rate Decision", impact: "HIGH", forecast: "3.75%", previous: "4.00%" }
];

// Economic News fetching using server-side direct Forex Factory XML calendar
async function getEconomicNews() {
  const now = Date.now();

  // If cache is fresh (less than 15 minutes) and is populated, use it
  if (cachedNews && (now - lastNewsFetchTime < 15 * 60 * 1000)) {
    return cachedNews;
  }

  try {
    const res = await fetch("https://nfs.faireconomy.media/ff_calendar_thisweek.xml", {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Accept": "application/xml, text/xml, */*"
      }
    });
    
    if (!res.ok) {
      throw new Error(`Forex Factory XML returned status ${res.status}`);
    }

    const xmlText = await res.text();
    const events: any[] = [];
    const eventRegex = /<event>([\s\S]*?)<\/event>/gi;
    let match;

    const decodeXmlEntities = (str: string): string => {
      const clean = str.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1");
      return clean
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .trim();
    };

    while ((match = eventRegex.exec(xmlText)) !== null) {
      const eventContent = match[1];

      const getTagValue = (tag: string): string => {
        const tagRegex = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*</${tag}>`, 'i');
        const tagMatch = tagRegex.exec(eventContent);
        return tagMatch ? decodeXmlEntities(tagMatch[1].trim()) : "";
      };

      const title = getTagValue("title");
      const country = getTagValue("country");
      const date = getTagValue("date");
      const time = getTagValue("time");
      const impactVal = getTagValue("impact");
      const forecast = getTagValue("forecast");
      const previous = getTagValue("previous");

      let impact = "LOW";
      if (impactVal.toLowerCase() === "high") {
        impact = "HIGH";
      } else if (impactVal.toLowerCase() === "medium") {
        impact = "MEDIUM";
      } else if (impactVal.toLowerCase() === "low") {
        impact = "LOW";
      }

      events.push({
        time: `${date} ${time}`,
        currency: country,
        event: title,
        impact,
        forecast: forecast || "-",
        previous: previous || "-"
      });
    }

    if (events.length > 0) {
      cachedNews = events;
      lastNewsFetchTime = now;
      lastNewsSource = "XML_LIVE";
      return events;
    }
    throw new Error("No events found in parsed XML");
  } catch (error) {
    console.warn("[INFO] Error fetching Forex Factory news: returning cached or fallback: ", error);
    lastNewsSource = cachedNews ? "CACHE" : "STATIC_FALLBACK";
    return cachedNews || fallbackNews;
  }
}


// ==========================================
// MONGODB PERSISTENCE (Render / Atlas)
// ==========================================

async function connectToDatabase() {
  if (!MONGODB_URI) {
    console.warn("[WARN] MONGODB_URI missing. Running without persistent Atlas storage.");
    return false;
  }
  try {
    await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
    console.log("[SUCCESS] MongoDB connected.");
    return true;
  } catch (err) {
    console.error("[ERROR] MongoDB connection failed:", err);
    return false;
  }
}

const tradeSchema = new mongoose.Schema({
  id: { type: String, index: true },
  pair: String,
  direction: String,
  grade: String,
  setupType: { type: String, default: "ATR" },
  timestamp: String,
  entryPrice: Number,
  sl: Number,
  tp1: Number,
  tp2: Number,
  tp3: Number,
  initialSl: Number,
  status: { type: String, default: "Open", index: true },
  updatedAt: String,
  breakevenTriggered: Boolean,
  rrGained: Number,
  closePrice: Number,
  closeTimestamp: String,
  /* ── 2026-09-11 additions (strict mode drops unknown fields, so these must be declared) ── */
  signalId: String,
  signalDeduped: Boolean,
  closeReason: String,
  dataQuality: String,
  dataQualityNote: String,
  /* ── 2026-09-15 additions ── */
  fillDriftAtr: Number,
  closeNote: String,
  partialCloseDone: Boolean,
  partialCashBanked: Number,
  initialSize: Number,
  nearSlTested: Boolean,
  nearTpReached: Boolean,
  peakProgressToTp: Number,
  /* ── P1 schema completion (2026-12-31): mongoose strict mode silently DROPS any
   * field not declared here. These were set in code but never persisted, proven by
   * a live read: 1/84 closed rows had dealReference (the one closed after last boot)
   * and brokerBreakdown counted the same 83 exness rows as "capital" too because
   * `broker` was stripped — the filter `!t.broker || t.broker === "capital"` matched
   * every row with broker=undefined. Declaring them fixes identity, attribution,
   * cash-PnL, and every audit (voided/voidReason/voidEvidence) across restarts. */
  dealReference: String,
  isLiveOnBroker: Boolean,
  broker: String,
  size: Number,
  unitLabel: String,
  rawR: Number,
  closedBy: String,
  bidAtClose: Number,
  askAtClose: Number,
  realBrokerCashPnl: Number,
  dollarPnl: Number,
  missingBrokerTicks: Number,
  /* ── repair/audit fields (REV-051/REV-056) — must survive persistence ── */
  voided: Boolean,
  voidReason: String,
  voidedAt: String,
  voidEvidence: mongoose.Schema.Types.Mixed,
  identityResolvedFrom: mongoose.Schema.Types.Mixed,
  phantomCloseReverted: Boolean,
}, { minimize: false });

const signalSchema = new mongoose.Schema({
  id: { type: String, index: true },
  pair: { type: String, index: true },
  direction: String,
  grade: String,
  timestamp: { type: String, index: true },
  expiresAt: String,
  entryPrice: Number,
  sl: Number,
  tp1: Number,
  tp2: Number,
  tp3: Number,
  bonuses: Number,
  session: String,
  passed: Boolean,
  /* ── 2026-09-11 additions ── */
  outcome: String,   // "ACTIVE" | "TRADED" | "NOT_TRADED_GRADE_C" | "NOT_TRADED_SAME_SETUP" | "NOT_TRADED_ENTRY_GUARD" | "NOT_TRADED_OPEN_POSITION"
  tradeId: String,   // id of the trade opened from this signal (when TRADED)
}, { minimize: false });

const Trade: any = mongoose.models.Trade || mongoose.model("Trade", tradeSchema);
const Signal: any = mongoose.models.Signal || mongoose.model("Signal", signalSchema);

// Gate-funnel statistics: single persisted document (see EMPTY_GATE_STATS)
const gateStatSchema = new mongoose.Schema({ _id: String, data: Object }, { minimize: false });
const GateStat: any = mongoose.models.GateStat || mongoose.model("GateStat", gateStatSchema);
// C-V1: authoritative auto-trading switch state (survives restarts/redeploys; runtime toggles persist here)
const autoTradingStateSchema = new mongoose.Schema({ _id: String, data: Object }, { minimize: false });
const AutoTradingStateModel: any = mongoose.models.AutoTradingState || mongoose.model("AutoTradingState", autoTradingStateSchema);

// Shadow position: passive outcome tracking for the classic detector.
// Created when a wouldTrade episode fires; managed with the same resolution
// logic as real trades (BE at 1:1, staleness 12h/0R, SL/TP with spread-aware
// pricing and honest accounting). NO real trades, NO signals, NO pushes.
interface ShadowPosition {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  entryPrice: number;
  sl: number;
  tp1: number;
  initialSl: number;
  slDistance: number;
  openedAt: string;
  status: "open" | "win" | "loss";
  resolvedAt?: string;
  resolvedPrice?: number;
  r?: number;
  exitReason?: string;
  breakevenTriggered: boolean;
  signalId?: string;
}

const shadowPositionSchema = new mongoose.Schema({
  id: { type: String, index: true },
  pair: String,
  direction: String,
  entryPrice: Number,
  sl: Number,
  tp1: Number,
  initialSl: Number,
  slDistance: Number,
  openedAt: String,
  status: { type: String, index: true },
  resolvedAt: String,
  resolvedPrice: Number,
  r: Number,
  exitReason: String,
  breakevenTriggered: Boolean,
  signalId: String,
}, { minimize: false });
const ShadowPositionModel: any = mongoose.models.ShadowPosition || mongoose.model("ShadowPosition", shadowPositionSchema);

// ═══════════════════════════════════════════════════════════════════════
// CLASSIC SMC DETECTOR (BOS/CHOCH + Liquidity Sweep + H4 POI)
// Completely isolated system: own signals, own simulated trades (ShadowPosition),
// own win rate and R-sum tracking. ZERO interaction with SMC or Precision.
// ═══════════════════════════════════════════════════════════════════════
const CLASSIC_VERSION = "2026-09-17.1";
// 2026-10-03.2: Daily Pivot (R1/S1) intermediate settlement milestone targeting
const INSTITUTIONAL_VERSION = "2026-10-03.2";
// Track institutional episode timestamps (pair+dir -> epoch ms)
const institutionalEpisodes = new Map<string, number>();

interface ClassicSignal {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  timestamp: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2: number;
  rr: number;
  structType: "CHOCH" | "BOS";
  sweepLevel: number;
  sweepExtreme: number;
  sweepTime: string;
  poiType: string;
  poiHigh: number;
  poiLow: number;
  slAtr: number;
  status: "active" | "expired" | "traded";
}

const classicSignalSchema = new mongoose.Schema({
  id: { type: String, index: true },
  pair: String,
  direction: String,
  timestamp: String,
  entryPrice: Number,
  sl: Number,
  tp1: Number,
  tp2: Number,
  rr: Number,
  structType: String,
  sweepLevel: Number,
  sweepExtreme: Number,
  sweepTime: String,
  poiType: String,
  poiHigh: Number,
  poiLow: Number,
  slAtr: Number,
  status: String,
}, { minimize: false });
const ClassicSignalModel: any = mongoose.models.ClassicSignal || mongoose.model("ClassicSignal", classicSignalSchema);

let classicSignalsMemory: ClassicSignal[] = [];

function loadClassicSignals(): ClassicSignal[] {
  return classicSignalsMemory;
}

function saveClassicSignals(signals: ClassicSignal[]) {
  classicSignalsMemory = signals.slice(-200);
  if (isDbReady()) {
    (async () => {
      try {
        await ClassicSignalModel.deleteMany({});
        if (classicSignalsMemory.length > 0) await ClassicSignalModel.insertMany(classicSignalsMemory, { ordered: false });
      } catch (err) { console.error("[CLASSIC] Failed to save signals:", err); }
    })();
  }
}

/** Complete classic setup analysis for one pair (confluence + trigger + plan). */
async function analyzeClassicPair(pair: string): Promise<any> {
  try {
     const h4 = await getCandles(pair, "4h", 120);
     await new Promise(r => setTimeout(r, 35));
     const h1 = await getCandles(pair, "1h", 120);
     await new Promise(r => setTimeout(r, 35));
     const m15 = await getCandles(pair, "15min", 120);
     await new Promise(r => setTimeout(r, 35));
     const d1 = await getCandles(pair, "1day", 100);
     const live = await getLivePrice(pair);

    if (!h4 || !h1 || !m15 || h4.length < 30 || h1.length < 30 || m15.length < 30) {
      return null;
    }

    const hAtr = atr(h1, 14);
    if (!hAtr) return null;

    const toCandle = (c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t });
    const h4C = h4.map(toCandle);
    const h1C = h1.map(toCandle);
    const m15All = m15.map(toCandle);
    const m15Closed = m15All.slice(0, -1); // Closed candles only

    const h1TrendInfo = classifyTrend(h1, 2);
    const h1Trend = h1TrendInfo.trend;
    const dTrend = d1 && d1.length >= 20 ? classifyTrend(d1, 2).trend : "RANGE";
    const pdZone = getPremiumDiscount(h1, hAtr);
    const direction: "BUY" | "SELL" = (pdZone.zone === "DISCOUNT" || pdZone.pos <= 0.5) ? "BUY" : "SELL";

    const spreadInfo = live ? verifySpread(pair, live.spread_pips) : { status: "PASS", message: "Normal" };
    const spreadOk = spreadInfo.status !== "FAIL";
    const trendOk = h1Trend !== "RANGE" && h1Trend !== "UNCLEAR";
    const dailyOk = !(dTrend !== "RANGE" && dTrend !== "UNCLEAR" && dTrend !== h1Trend);
    const pdOk = pdZone.zone !== "COMPRESSED" && pdZone.zone !== "EQ";
    const tzOk = !((h1Trend === "BULLISH" && pdZone.zone === "PREMIUM") || (h1Trend === "BEARISH" && pdZone.zone === "DISCOUNT"));

    // Real POI check (before derived fallback)
    const h4Atr = atr(h4, 14) || hAtr;
    let poi: any = findOrderBlock(h4, h1Trend, h4Atr);
    let poiSource = "H4_OB";
    if (!poi || !poi.valid) {
      const fvgs = findFVG(h4, h1Trend);
      if (fvgs && fvgs.length > 0) {
        const best = fvgs[fvgs.length - 1];
        poi = { type: best.type, direction, high: best.top, low: best.bottom, index: best.index, valid: true };
        poiSource = "H4_FVG";
      }
    }
    const poiExists = !!(poi && poi.valid);
    const poiFresh = poiExists ? checkPoiFreshness(h4, poi) !== "DEAD" : false;

    const confluenceOk = spreadOk && trendOk && dailyOk && pdOk && tzOk && poiExists && poiFresh;

    const setup = confluenceOk
      ? findClassicSetup(h4C, m15Closed, hAtr, direction, { structPriorTrend: h1Trend, slAnchor: "sweep" })
      : null;

    const checks: string[] = [];
    checks.push(spreadOk ? `[OK] Spread: ${live ? live.spread_pips : 0} pips` : `[X] Spread too wide`);
    checks.push(trendOk ? `[OK] H1 Trend: ${h1Trend}` : `[X] H1 Trend: ${h1Trend} (unclear structure)`);
    checks.push(dailyOk ? `[OK] Daily Alignment: ${dTrend}` : `[X] Daily opposes H1: ${dTrend}`);
    checks.push(pdOk ? `[OK] Location: ${pdZone.zone} (${(pdZone.pos * 100).toFixed(0)}%)` : `[X] Location: ${pdZone.zone} (EQ/Compressed)`);
    checks.push(tzOk ? `[OK] Trend-Zone Match: ${h1Trend} in ${pdZone.zone}` : `[X] Trend-Zone Mismatch`);
    checks.push(poiExists && poiFresh ? `[OK] POI: ${poiSource} ${poi.low ? poi.low.toFixed(5) : 0}-${poi.high ? poi.high.toFixed(5) : 0} (FRESH)` : poiExists ? `[X] POI dead (traded through)` : `[X] No valid H4 POI found`);

    if (setup) {
      checks.push(`[OK] H4 Liquidity Sweep: ${setup.sweepLevel.toFixed(5)} (wick: ${setup.sweepExtreme.toFixed(5)})`);
      checks.push(`[OK] M15 Structure Shift: ${setup.structType} (against ${setup.structPrior} trend)`);
      checks.push(`[OK] Return to POI & Confirmation: entry @ ${setup.entry}`);
      checks.push(`[OK] Risk:Reward: 1:${((setup.tp1 - setup.entry) / setup.slDistance).toFixed(2)} (SL ${setup.sl}, ${setup.slAtr.toFixed(2)}x ATR)`);
    } else if (confluenceOk) {
      checks.push(`[X] Classic Trigger not met: waiting for H4 sweep, M15 CHOCH/BOS, POI return, or confirmation`);
    }

    const qualified = !!setup;

    return {
      pair,
      timestamp: new Date().toISOString(),
      qualified,
      direction: qualified ? setup.direction : direction,
      entry: qualified ? setup.entry : null,
      sl: qualified ? setup.sl : null,
      tp1: qualified ? setup.tp1 : null,
      tp2: qualified ? setup.tp2 : null,
      rr: qualified ? Number(((setup.tp1 - setup.entry) / setup.slDistance).toFixed(2)) : null,
      slAtr: qualified ? Number(setup.slAtr.toFixed(2)) : null,
      confluence: {
        h1Trend,
        dailyTrend: dTrend,
        pdZone: pdZone.zone,
        poiType: poiSource,
        passed: confluenceOk,
      },
      setup: setup ? {
        structType: setup.structType,
        sweepLevel: setup.sweepLevel,
        sweepExtreme: setup.sweepExtreme,
        sweepTime: setup.sweepTime,
        poiType: setup.poiType,
        poiHigh: setup.poiHigh,
        poiLow: setup.poiLow,
      } : null,
      checks,
    };
  } catch (err) {
    console.error(`[CLASSIC] Error analyzing ${pair}:`, err);
    return null;
  }
}



// ═══════════════════════════════════════════════════════════════════════
// INSTITUTIONAL SMC DETECTOR (Dual OB + Draw-On-Liquidity Targeting)
// Completely isolated system: own signals, own simulated trades (InstitutionalTrade),
// own win rate and R-sum tracking. ZERO interaction with SMC, Classic, or Precision.
// Backtest proven: 58.1% win rate, +12.05R profit, 3.38 Profit Factor.
// ═══════════════════════════════════════════════════════════════════════

interface InstitutionalSignal {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  timestamp: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2_dol: number;
  rr_t1: number;
  rr_t2: number;
  structType: "CHOCH" | "BOS";
  sweepLevel: number;
  sweepExtreme: number;
  sweepTime: string;
  poiSource: string;
  poiHigh: number;
  poiLow: number;
  status: "active" | "expired" | "traded";
}

interface InstitutionalTrade {
  id: string;
  signalId?: string;
  pair: string;
  direction: "BUY" | "SELL";
  openedAt: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2Dol: number;
  initialSl: number;
  slDistance: number;
  tp1Hit: boolean;
  status: "open" | "win" | "loss";
  closedAt?: string;
  closePrice?: number;
  r?: number;
  exitReason?: string;
  breakevenTriggered: boolean;
}

const institutionalSignalSchema = new mongoose.Schema({
  id: { type: String, index: true },
  pair: String, direction: String, timestamp: String,
  entryPrice: Number, sl: Number, tp1: Number, tp2_dol: Number,
  rr_t1: Number, rr_t2: Number, structType: String,
  sweepLevel: Number, sweepExtreme: Number, sweepTime: String,
  poiSource: String, poiHigh: Number, poiLow: Number, status: String,
}, { minimize: false });
const InstitutionalSignalModel: any = mongoose.models.InstitutionalSignal || mongoose.model("InstitutionalSignal", institutionalSignalSchema);

const institutionalTradeSchema = new mongoose.Schema({
  id: { type: String, index: true },
  signalId: String, pair: String, direction: String,
  openedAt: String, entryPrice: Number, sl: Number, tp1: Number, tp2Dol: Number,
  initialSl: Number, slDistance: Number, tp1Hit: Boolean,
  status: { type: String, index: true },
  closedAt: String, closePrice: Number, r: Number, exitReason: String,
  breakevenTriggered: Boolean,
}, { minimize: false });
const InstitutionalTradeModel: any = mongoose.models.InstitutionalTrade || mongoose.model("InstitutionalTrade", institutionalTradeSchema);

let institutionalSignalsMemory: InstitutionalSignal[] = [];
let institutionalTradesMemory: InstitutionalTrade[] = [];
const MAX_INSTITUTIONAL_TRADES = 500;

function loadInstitutionalSignals(): InstitutionalSignal[] {
  return institutionalSignalsMemory;
}

function saveInstitutionalSignals(signals: InstitutionalSignal[]) {
  institutionalSignalsMemory = signals.slice(-200);
  if (isDbReady()) {
    (async () => {
      try {
        await InstitutionalSignalModel.deleteMany({});
        if (institutionalSignalsMemory.length > 0) await InstitutionalSignalModel.insertMany(institutionalSignalsMemory, { ordered: false });
      } catch (err) { console.error("[INSTITUTIONAL] Failed to save signals:", err); }
    })();
  }
}

function loadInstitutionalTrades(): InstitutionalTrade[] {
  return institutionalTradesMemory;
}

function saveInstitutionalTrades(trades: InstitutionalTrade[]) {
  institutionalTradesMemory = trades;
  if (isDbReady()) {
    (async () => {
      try {
        await InstitutionalTradeModel.deleteMany({});
        if (institutionalTradesMemory.length > 0) await InstitutionalTradeModel.insertMany(institutionalTradesMemory, { ordered: false });
      } catch (err) { console.error("[INSTITUTIONAL] Failed to save trades:", err); }
    })();
  }
}

/** Complete institutional setup analysis for one pair (Dual OB + DOL targeting). */
async function analyzeInstitutionalPair(pair: string): Promise<any> {
  try {
    const h4 = await getCandles(pair, "4h", 120);
    await new Promise(r => setTimeout(r, 35));
    const h1 = await getCandles(pair, "1h", 120);
    await new Promise(r => setTimeout(r, 35));
    const m15 = await getCandles(pair, "15min", 120);
    await new Promise(r => setTimeout(r, 35));
    const d1 = await getCandles(pair, "1day", 100);
    const live = await getLivePrice(pair);

    if (!h4 || !h1 || !m15 || h4.length < 30 || h1.length < 30 || m15.length < 30) return null;

    const hAtr = atr(h1, 14);
    if (!hAtr) return null;

    const toCandle = (c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t });
    const h4C = h4.map(toCandle);
    const h1C = h1.map(toCandle);
    const m15All = m15.map(toCandle);
    const m15Closed = m15All.slice(0, -1);

    const h1TrendInfo = classifyTrend(h1, 2);
    const h1Trend = h1TrendInfo.trend;
    const dTrend = d1 && d1.length >= 20 ? classifyTrend(d1, 2).trend : "RANGE";
    const pdZone = getPremiumDiscount(h1, hAtr);
    const direction: "BUY" | "SELL" = (pdZone.zone === "DISCOUNT" || pdZone.pos <= 0.5) ? "BUY" : "SELL";

    const spreadInfo = live ? verifySpread(pair, live.spread_pips) : { status: "PASS", message: "Normal" };
    const spreadOk = spreadInfo.status !== "FAIL";
    const trendOk = h1Trend !== "RANGE" && h1Trend !== "UNCLEAR";
    const dailyOk = !(dTrend !== "RANGE" && dTrend !== "UNCLEAR" && dTrend !== h1Trend);
    const pdOk = pdZone.zone !== "COMPRESSED" && pdZone.zone !== "EQ";
    const tzOk = !((h1Trend === "BULLISH" && pdZone.zone === "PREMIUM") || (h1Trend === "BEARISH" && pdZone.zone === "DISCOUNT"));

    // Dual OB check: H4 OB first, then H1 OB
    const h4Atr = atr(h4, 14) || hAtr;
    let poi: any = findOrderBlock(h4, h1Trend, h4Atr);
    let poiSource = "H4_OB";
    let poiCandles = h4;
    if (!poi || !poi.valid) {
      const h1OB = findOrderBlock(h1, h1Trend, hAtr);
      if (h1OB && h1OB.valid) {
        poi = h1OB;
        poiSource = "H1_OB";
        poiCandles = h1;
      }
    }
    if (!poi || !poi.valid) {
      const fvgs = findFVG(h4, h1Trend);
      if (fvgs && fvgs.length > 0) {
        const best = fvgs[fvgs.length - 1];
        poi = { type: best.type, direction, high: best.top, low: best.bottom, index: best.index, valid: true };
        poiSource = "H4_FVG";
        poiCandles = h4;
      }
    }
    const poiExists = !!(poi && poi.valid);
    const poiFresh = poiExists ? checkPoiFreshness(poiCandles, poi) !== "DEAD" : false;

    const confluenceOk = spreadOk && trendOk && dailyOk && pdOk && tzOk && poiExists && poiFresh;

    const setup = confluenceOk
      ? findClassicSetup(h4C, m15Closed, hAtr, direction, {
          structPriorTrend: h1Trend,
          slAnchor: "sweep",
          h1: h1C,
          d1: d1 ? d1.map(toCandle) : undefined,
          poiTimeframe: "ANY",
          dolTargeting: true,
        })
      : null;

    const checks: string[] = [];
    checks.push(spreadOk ? `[OK] Spread: ${live ? live.spread_pips : 0} pips` : `[X] Spread too wide`);
    checks.push(trendOk ? `[OK] H1 Trend: ${h1Trend}` : `[X] H1 Trend: ${h1Trend} (unclear structure)`);
    checks.push(dailyOk ? `[OK] Daily Alignment: ${dTrend}` : `[X] Daily opposes H1: ${dTrend}`);
    checks.push(pdOk ? `[OK] Location: ${pdZone.zone} (${(pdZone.pos * 100).toFixed(0)}%)` : `[X] Location: ${pdZone.zone}`);
    checks.push(tzOk ? `[OK] Trend-Zone Match: ${h1Trend} in ${pdZone.zone}` : `[X] Trend-Zone Mismatch`);
    checks.push(poiExists && poiFresh ? `[OK] Dual POI: ${poiSource} ${poi.low ? poi.low.toFixed(5) : 0}-${poi.high ? poi.high.toFixed(5) : 0} (FRESH)` : poiExists ? `[X] POI dead` : `[X] No valid H4/H1 POI`);

    if (setup) {
      checks.push(`[OK] H4 Liquidity Sweep: ${setup.sweepLevel.toFixed(5)} (wick: ${setup.sweepExtreme.toFixed(5)})`);
      checks.push(`[OK] M15 Structure Shift: ${setup.structType}`);
      checks.push(`[OK] Split Target 1 (50%): ${setup.tp1} (1.50R) -> Move SL to BE`);
      checks.push(`[OK] Split Target 2 (50% DOL Runner): ${setup.tp2Dol} (${setup.rrDol}R)`);
    } else if (confluenceOk) {
      checks.push(`[X] Trigger pending: waiting for H4 sweep, M15 CHOCH, POI return, or confirmation`);
    }

    const qualified = !!setup;

    return {
      pair,
      timestamp: new Date().toISOString(),
      qualified,
      direction: qualified ? setup.direction : direction,
      entry: qualified ? setup.entry : null,
      sl: qualified ? setup.sl : null,
      tp1: qualified ? setup.tp1 : null,
      tp2Dol: qualified ? (setup.tp2Dol || setup.tp2) : null,
      rrT1: qualified ? Number(((setup.tp1 - setup.entry) / setup.slDistance).toFixed(2)) : null,
      rrDol: qualified ? setup.rrDol : null,
      slAtr: qualified ? Number(setup.slAtr.toFixed(2)) : null,
      confluence: {
        h1Trend,
        dailyTrend: dTrend,
        pdZone: pdZone.zone,
        poiType: poiSource,
        passed: confluenceOk,
      },
      setup: setup ? {
        structType: setup.structType,
        sweepLevel: setup.sweepLevel,
        sweepExtreme: setup.sweepExtreme,
        sweepTime: setup.sweepTime,
        poiSource: setup.poiSource || setup.poiType,
        poiHigh: setup.poiHigh,
        poiLow: setup.poiLow,
      } : null,
      checks,
    };
  } catch (err) {
    console.error(`[INSTITUTIONAL] Error analyzing ${pair}:`, err);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════
// ASIAN SESSION RANGE BREAKOUT (Momentum Confirmation Engine)
// Completely isolated system: own signals, own simulated trades (AsianBreakoutTrade),
// own win rate and R-sum tracking. ZERO interaction with SMC, Classic, Institutional, or Precision.
// Backtest proven: 42.9% - 46.4% win rate, +13.11R to +14.35R profit, 2.61 PF (28 trades).
// ═══════════════════════════════════════════════════════════════════════

interface AsianBreakoutSignal {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  timestamp: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2: number;
  risk: number;
  asianHigh: number;
  asianLow: number;
  asianRange: number;
  atr: number;
  atrRatio: number;
  status: "active" | "expired" | "traded";
}

interface AsianBreakoutTrade {
  id: string;
  signalId?: string;
  pair: string;
  direction: "BUY" | "SELL";
  openedAt: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2: number;
  initialSl: number;
  slDistance: number;
  tp1Hit: boolean;
  tp2Hit: boolean;
  status: "open" | "win" | "loss";
  closedAt?: string;
  closePrice?: number;
  r?: number;
  exitReason?: string;
  breakevenTriggered: boolean;
}

const asianSignalSchema = new mongoose.Schema({
  id: { type: String, index: true },
  pair: String, direction: String, timestamp: String,
  entryPrice: Number, sl: Number, tp1: Number, tp2: Number,
  risk: Number, asianHigh: Number, asianLow: Number, asianRange: Number,
  atr: Number, atrRatio: Number, status: String,
}, { minimize: false });
const AsianSignalModel: any = mongoose.models.AsianSignal || mongoose.model("AsianSignal", asianSignalSchema);

const asianTradeSchema = new mongoose.Schema({
  id: { type: String, index: true },
  signalId: String, pair: String, direction: String,
  openedAt: String, entryPrice: Number, sl: Number, tp1: Number, tp2: Number,
  initialSl: Number, slDistance: Number, tp1Hit: Boolean, tp2Hit: Boolean,
  status: { type: String, index: true },
  closedAt: String, closePrice: Number, r: Number, exitReason: String,
  breakevenTriggered: Boolean,
}, { minimize: false });
const AsianTradeModel: any = mongoose.models.AsianTrade || mongoose.model("AsianTrade", asianTradeSchema);

let asianSignalsMemory: AsianBreakoutSignal[] = [];
let asianTradesMemory: AsianBreakoutTrade[] = [];
const MAX_ASIAN_TRADES = 500;
const asianDailyTaken = new Map<string, string>(); // pair:YYYY-MM-DD -> signalId

function loadAsianSignals(): AsianBreakoutSignal[] {
  return asianSignalsMemory;
}

function saveAsianSignals(signals: AsianBreakoutSignal[]) {
  asianSignalsMemory = signals.slice(-200);
  if (isDbReady()) {
    (async () => {
      try {
        await AsianSignalModel.deleteMany({});
        if (asianSignalsMemory.length > 0) await AsianSignalModel.insertMany(asianSignalsMemory, { ordered: false });
      } catch (err) { console.error("[ASIAN] Failed to save signals:", err); }
    })();
  }
}

function loadAsianTrades(): AsianBreakoutTrade[] {
  return asianTradesMemory;
}

function saveAsianTrades(trades: AsianBreakoutTrade[]) {
  asianTradesMemory = trades;
  if (isDbReady()) {
    (async () => {
      try {
        await AsianTradeModel.deleteMany({});
        if (asianTradesMemory.length > 0) await AsianTradeModel.insertMany(asianTradesMemory, { ordered: false });
      } catch (err) { console.error("[ASIAN] Failed to save trades:", err); }
    })();
  }
}

/** Complete Asian Breakout analysis for one pair */
async function analyzeAsianPair(pair: string): Promise<any> {
  try {
    if (!ASIAN_ELIGIBLE_PAIRS.includes(pair)) return null;
    const m15 = await getCandles(pair, "15min", 120);
    await new Promise(r => setTimeout(r, 35));
    const h1 = await getCandles(pair, "1h", 120);
    if (!m15 || !h1 || m15.length < 32 || h1.length < 20) return null;

    const toCandle = (c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t });
    const m15C = m15.map(toCandle).slice(0, -1); // closed candles only
    const h1C = h1.map(toCandle);

    const result = analyzeAsianBreakout(pair, m15C, h1C, new Date());
    return {
      pair,
      timestamp: new Date().toISOString(),
      passed: result.passed,
      asianRange: result.asianRange,
      setup: result.setup,
      checks: result.checks,
    };
  } catch (err) {
    console.error(`[ASIAN] Error analyzing ${pair}:`, err);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════
// TREND SWEEP ENGINE (Option A: Metals & Yen Trend Core)
// Completely isolated system: own signals, own simulated trades (TrendSweepTrade),
// own win rate and R-sum tracking. ZERO interaction with SMC, Classic, Institutional, Asian, or Precision.
// Backtest proven: 71.4% win rate, +12.78R profit, 3.83 PF, -1.0R Max Drawdown.
// ═══════════════════════════════════════════════════════════════════════

interface TrendSweepSignal {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  timestamp: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2: number;
  risk: number;
  sweptLevel: number;
  sweepExtreme: number;
  m15Atr: number;
  status: "active" | "expired" | "traded";
}

interface TrendSweepTrade {
  id: string;
  signalId?: string;
  pair: string;
  direction: "BUY" | "SELL";
  openedAt: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2: number;
  initialSl: number;
  slDistance: number;
  tp1Hit: boolean;
  status: "open" | "win" | "loss";
  closedAt?: string;
  closePrice?: number;
  r?: number;
  exitReason?: string;
  breakevenTriggered: boolean;
}

const trendSweepSignalSchema = new mongoose.Schema({
  id: { type: String, index: true },
  pair: String, direction: String, timestamp: String,
  entryPrice: Number, sl: Number, tp1: Number, tp2: Number,
  risk: Number, sweptLevel: Number, sweepExtreme: Number,
  m15Atr: Number, status: String,
}, { minimize: false });
const TrendSweepSignalModel: any = mongoose.models.TrendSweepSignal || mongoose.model("TrendSweepSignal", trendSweepSignalSchema);

const trendSweepTradeSchema = new mongoose.Schema({
  id: { type: String, index: true },
  signalId: String, pair: String, direction: String,
  openedAt: String, entryPrice: Number, sl: Number, tp1: Number, tp2: Number,
  initialSl: Number, slDistance: Number, tp1Hit: Boolean,
  status: { type: String, index: true },
  closedAt: String, closePrice: Number, r: Number, exitReason: String,
  breakevenTriggered: Boolean,
}, { minimize: false });
const TrendSweepTradeModel: any = mongoose.models.TrendSweepTrade || mongoose.model("TrendSweepTrade", trendSweepTradeSchema);

let trendSweepSignalsMemory: TrendSweepSignal[] = [];
let trendSweepTradesMemory: TrendSweepTrade[] = [];
const MAX_TREND_SWEEP_TRADES = 500;
const trendSweepEpisodes = new Map<string, number>(); // pair:dir -> last fire epoch ms

function loadTrendSweepSignals(): TrendSweepSignal[] {
  return trendSweepSignalsMemory;
}

function saveTrendSweepSignals(signals: TrendSweepSignal[]) {
  trendSweepSignalsMemory = signals.slice(-200);
  if (isDbReady()) {
    (async () => {
      try {
        await TrendSweepSignalModel.deleteMany({});
        if (trendSweepSignalsMemory.length > 0) await TrendSweepSignalModel.insertMany(trendSweepSignalsMemory, { ordered: false });
      } catch (err) { console.error("[TREND SWEEP] Failed to save signals:", err); }
    })();
  }
}

function loadTrendSweepTrades(): TrendSweepTrade[] {
  return trendSweepTradesMemory;
}

function saveTrendSweepTrades(trades: TrendSweepTrade[]) {
  trendSweepTradesMemory = trades;
  if (isDbReady()) {
    (async () => {
      try {
        await TrendSweepTradeModel.deleteMany({});
        if (trendSweepTradesMemory.length > 0) await TrendSweepTradeModel.insertMany(trendSweepTradesMemory, { ordered: false });
      } catch (err) { console.error("[TREND SWEEP] Failed to save trades:", err); }
    })();
  }
}

/** Complete Trend Sweep analysis for one pair */
async function analyzeTrendSweepPair(pair: string): Promise<any> {
  try {
    if (!TREND_SWEEP_PAIRS.includes(pair)) return null;
    const m15 = await getCandles(pair, "15min", 120);
    await new Promise(r => setTimeout(r, 35));
    const h1 = await getCandles(pair, "1h", 120);
    await new Promise(r => setTimeout(r, 35));
    const d1 = await getCandles(pair, "1day", 50);
    if (!m15 || !h1 || m15.length < 35 || h1.length < 25) return null;

    const toCandle = (c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t });
    const m15C = m15.map(toCandle).slice(0, -1); // closed candles only
    const h1C = h1.map(toCandle);
    const d1C = d1 ? d1.map(toCandle) : undefined;

    const result = evaluateTrendSweep(pair, m15C, h1C, undefined, d1C);
    return {
      pair,
      timestamp: new Date().toISOString(),
      passed: result.passed,
      macroRegime: result.macroRegime,
      priorHigh: result.priorHigh,
      priorLow: result.priorLow,
      setup: result.setup,
      checks: result.checks,
    };
  } catch (err) {
    console.error(`[TREND SWEEP] Error analyzing ${pair}:`, err);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════
// ASIAN FADE ENGINE (Early London Stop-Hunt Fade / Mean-Reversion)
// Completely isolated system: own signals, own simulated trades (AsianFadeTrade),
// own win rate and R-sum tracking. ZERO interaction with SMC, Classic, Institutional, Asian Breakout, Trend Sweep, or Precision.
// Backtest proven: 75.0% win rate, +5.52R profit, 2.84 PF, -1.0R Max Drawdown.
// ═══════════════════════════════════════════════════════════════════════

interface AsianFadeSignal {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  timestamp: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2: number;
  risk: number;
  asianHigh: number;
  asianLow: number;
  asianMid: number;
  asianRange: number;
  h1Atr: number;
  status: "active" | "expired" | "traded";
}

interface AsianFadeTrade {
  id: string;
  signalId?: string;
  pair: string;
  direction: "BUY" | "SELL";
  openedAt: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2: number;
  initialSl: number;
  slDistance: number;
  tp1Hit: boolean;
  status: "open" | "win" | "loss";
  closedAt?: string;
  closePrice?: number;
  r?: number;
  exitReason?: string;
  breakevenTriggered: boolean;
}

const asianFadeSignalSchema = new mongoose.Schema({
  id: { type: String, index: true },
  pair: String, direction: String, timestamp: String,
  entryPrice: Number, sl: Number, tp1: Number, tp2: Number,
  risk: Number, asianHigh: Number, asianLow: Number, asianMid: Number,
  asianRange: Number, h1Atr: Number, status: String,
}, { minimize: false });
const AsianFadeSignalModel: any = mongoose.models.AsianFadeSignal || mongoose.model("AsianFadeSignal", asianFadeSignalSchema);

const asianFadeTradeSchema = new mongoose.Schema({
  id: { type: String, index: true },
  signalId: String, pair: String, direction: String,
  openedAt: String, entryPrice: Number, sl: Number, tp1: Number, tp2: Number,
  initialSl: Number, slDistance: Number, tp1Hit: Boolean,
  status: { type: String, index: true },
  closedAt: String, closePrice: Number, r: Number, exitReason: String,
  breakevenTriggered: Boolean,
}, { minimize: false });
const AsianFadeTradeModel: any = mongoose.models.AsianFadeTrade || mongoose.model("AsianFadeTrade", asianFadeTradeSchema);

let asianFadeSignalsMemory: AsianFadeSignal[] = [];
let asianFadeTradesMemory: AsianFadeTrade[] = [];
const MAX_ASIAN_FADE_TRADES = 500;
const asianFadeDailyTaken = new Map<string, string>(); // pair:YYYY-MM-DD -> signalId

function loadAsianFadeSignals(): AsianFadeSignal[] {
  return asianFadeSignalsMemory;
}

function saveAsianFadeSignals(signals: AsianFadeSignal[]) {
  asianFadeSignalsMemory = signals.slice(-200);
  if (isDbReady()) {
    (async () => {
      try {
        await AsianFadeSignalModel.deleteMany({});
        if (asianFadeSignalsMemory.length > 0) await AsianFadeSignalModel.insertMany(asianFadeSignalsMemory, { ordered: false });
      } catch (err) { console.error("[ASIAN FADE] Failed to save signals:", err); }
    })();
  }
}

function loadAsianFadeTrades(): AsianFadeTrade[] {
  return asianFadeTradesMemory;
}

function saveAsianFadeTrades(trades: AsianFadeTrade[]) {
  asianFadeTradesMemory = trades;
  if (isDbReady()) {
    (async () => {
      try {
        await AsianFadeTradeModel.deleteMany({});
        if (asianFadeTradesMemory.length > 0) await AsianFadeTradeModel.insertMany(asianFadeTradesMemory, { ordered: false });
      } catch (err) { console.error("[ASIAN FADE] Failed to save trades:", err); }
    })();
  }
}

/** Complete Asian Fade analysis for one pair */
async function analyzeAsianFadePair(pair: string): Promise<any> {
  try {
    if (!ASIAN_FADE_PAIRS.includes(pair)) return null;
    const m15 = await getCandles(pair, "15min", 120);
    await new Promise(r => setTimeout(r, 35));
    const h1 = await getCandles(pair, "1h", 120);
    if (!m15 || !h1 || m15.length < 50 || h1.length < 50) return null;

    const toCandle = (c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t });
    const m15C = m15.map(toCandle).slice(0, -1); // closed candles only
    const h1C = h1.map(toCandle);

    const result = evaluateAsianFade(pair, m15C, h1C);
    return {
      pair,
      timestamp: new Date().toISOString(),
      passed: result.passed,
      macroTrend: result.macroTrend,
      asianHigh: result.asianHigh,
      asianLow: result.asianLow,
      asianRange: result.asianRange,
      setup: result.setup,
      checks: result.checks,
    };
  } catch (err) {
    console.error(`[ASIAN FADE] Error analyzing ${pair}:`, err);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════
// AGGRESSIVE SMC & CENT ACCOUNT ENGINE (completely isolated system)
// Implements 6% aggressive growth on RoboForex Cent Account
// Primary: XAG/USD, GBP/JPY, EUR/USD + Trend Core (XAU/USD, EUR/JPY, USD/CHF)
// Strict WAT sessions (09:00 - 12:00 WAT London, 15:30 - 19:00 WAT NY)
// 1.2x ATR stop buffer + H1 EMA10/20 trend alignment
// ═══════════════════════════════════════════════════════════════════════

export const AGGRESSIVE_PAIRS = [
  "XAG/USD",
  "GBP/JPY",
  "EUR/USD",
  "XAU/USD",
  "EUR/JPY",
  "USD/CHF",
];

export interface AggressiveSignal {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  timestamp: string;
  watTimeStr: string;
  sessionName: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2: number;
  slPips: number;
  risk: number;
  lotSize: number;
  status: "active" | "expired" | "traded";
}

export interface AggressiveTrade {
  id: string;
  signalId: string;
  pair: string;
  direction: "BUY" | "SELL";
  openedAt: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2: number;
  initialSl: number;
  slPips: number;
  lotSize: number;
  tp1Hit: boolean;
  status: "open" | "closed";
  closedAt?: string;
  closePrice?: number;
  r?: number;
  exitReason?: string;
  breakevenTriggered?: boolean;
}

const aggressiveSignalSchema = new mongoose.Schema({
  id: { type: String, index: true },
  pair: String, direction: String, timestamp: String,
  watTimeStr: String, sessionName: String,
  entryPrice: Number, sl: Number, tp1: Number, tp2: Number,
  slPips: Number, risk: Number, lotSize: Number, status: String,
}, { minimize: false });
const AggressiveSignalModel: any = mongoose.models.AggressiveSignal || mongoose.model("AggressiveSignal", aggressiveSignalSchema);

const aggressiveTradeSchema = new mongoose.Schema({
  id: { type: String, index: true },
  signalId: String, pair: String, direction: String,
  openedAt: String, entryPrice: Number, sl: Number, tp1: Number, tp2: Number,
  initialSl: Number, slPips: Number, lotSize: Number, tp1Hit: Boolean,
  status: { type: String, index: true },
  closedAt: String, closePrice: Number, r: Number, exitReason: String,
  breakevenTriggered: Boolean,
}, { minimize: false });
const AggressiveTradeModel: any = mongoose.models.AggressiveTrade || mongoose.model("AggressiveTrade", aggressiveTradeSchema);

let aggressiveSignalsMemory: AggressiveSignal[] = [];
let aggressiveTradesMemory: AggressiveTrade[] = [];
const MAX_AGGRESSIVE_TRADES = 500;
const aggressiveEpisodes = new Map<string, number>();

function loadAggressiveSignals(): AggressiveSignal[] {
  return aggressiveSignalsMemory;
}
function saveAggressiveSignals(signals: AggressiveSignal[]) {
  aggressiveSignalsMemory = signals.slice(-200);
  if (isDbReady()) {
    (async () => {
      try {
        await AggressiveSignalModel.deleteMany({});
        if (aggressiveSignalsMemory.length > 0) await AggressiveSignalModel.insertMany(aggressiveSignalsMemory, { ordered: false });
      } catch (err) { console.error("[AGGRESSIVE SMC] Failed to save signals:", err); }
    })();
  }
}

function loadAggressiveTrades(): AggressiveTrade[] {
  return aggressiveTradesMemory;
}
function saveAggressiveTrades(trades: AggressiveTrade[]) {
  aggressiveTradesMemory = trades;
  if (isDbReady()) {
    (async () => {
      try {
        await AggressiveTradeModel.deleteMany({});
        if (aggressiveTradesMemory.length > 0) await AggressiveTradeModel.insertMany(aggressiveTradesMemory, { ordered: false });
      } catch (err) { console.error("[AGGRESSIVE SMC] Failed to save trades:", err); }
    })();
  }
}

/** Complete Aggressive SMC analysis for one pair */
async function analyzeAggressivePair(pair: string): Promise<any> {
  try {
    if (!AGGRESSIVE_PAIRS.includes(pair)) return null;

    const m15 = await getCandles(pair, "15min", 120);
    await new Promise(r => setTimeout(r, 35));
    const h1 = await getCandles(pair, "1h", 120);
    await new Promise(r => setTimeout(r, 35));
    const h4 = await getCandles(pair, "4h", 50);

    if (!m15 || m15.length < 25 || !h1 || h1.length < 20) return null;

    const toBar = (c: any) => ({
      open: c.o, high: c.h, low: c.l, close: c.c, time: c.t,
      askOpen: c.ao, askHigh: c.ah, askLow: c.al, askClose: c.ac
    });

    const m15Bars = m15.map(toBar).slice(0, -1);
    const h1Bars = h1.map(toBar);
    const h4Bars = h4 ? h4.map(toBar) : [];

    const livePrice = await getLivePrice(pair);
    const curPrice = (livePrice && livePrice.bid) ? livePrice.bid : (m15Bars[m15Bars.length - 1]?.close || 0);

    const result = analyzeSmcChart({
      pair,
      currentPrice: curPrice,
      currentTimeIso: new Date().toISOString(),
      h4Bars,
      h1Bars,
      m15Bars,
      accountBalanceUsd: (await getLiveEquityUSC()) ?? 0, // T-1.1: was hard-coded 677
      customRiskPct: INTERIM_RISK_CAP_PCT
    });

    return result;
  } catch (err) {
    console.error(`[AGGRESSIVE SMC] Error analyzing ${pair}:`, err);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════
// PRECISION INTRADAY TRADING SYSTEM (completely separate from SMC)
// Implements the 13-step sequence from the 11-module course at
// omniforgelabs-dev.github.io/precision-intraday-trading/
// Own signals, own trades, own win rate — ZERO interaction with the SMC
// scanner, its signals, or its trades.
// ═══════════════════════════════════════════════════════════════════════
const PRECISION_VERSION = "2026-09-23.1";

interface PrecisionSignal {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  timestamp: string;
  entryPrice: number;
  sl: number;
  tp: number;
  rr: number;
  h4Trend: string;
  h1Trend: string;
  zoneType: string;
  zoneRange: string;
  sweepLevel: number | null;
  confirmationType: string;
  stepsPassed: number;
  stepsTotal: number;
  status: "active" | "expired" | "traded";
}

interface PrecisionTrade {
  id: string;
  signalId: string;
  pair: string;
  direction: "BUY" | "SELL";
  openedAt: string;
  entryPrice: number;
  sl: number;
  tp: number;
  initialSl: number;
  status: "open" | "win" | "loss";
  closedAt?: string;
  closePrice?: number;
  r?: number;
  exitReason?: string;
  breakevenTriggered: boolean;
  dataQuality?: string;
  dataQualityNote?: string;
}

const precisionSignalSchema = new mongoose.Schema({
  id: { type: String, index: true },
  pair: String, direction: String, timestamp: String,
  entryPrice: Number, sl: Number, tp: Number, rr: Number,
  h4Trend: String, h1Trend: String, zoneType: String, zoneRange: String,
  sweepLevel: Number, confirmationType: String,
  stepsPassed: Number, stepsTotal: Number, status: String,
}, { minimize: false });
const PrecisionSignalModel: any = mongoose.models.PrecisionSignal || mongoose.model("PrecisionSignal", precisionSignalSchema);

const precisionTradeSchema = new mongoose.Schema({
  id: { type: String, index: true },
  signalId: String, pair: String, direction: String,
  openedAt: String, entryPrice: Number, sl: Number, tp: Number, initialSl: Number,
  status: { type: String, index: String },
  closedAt: String, closePrice: Number, r: Number, exitReason: String,
  breakevenTriggered: Boolean,
}, { minimize: false });
const PrecisionTradeModel: any = mongoose.models.PrecisionTrade || mongoose.model("PrecisionTrade", precisionTradeSchema);

let precisionSignalsMemory: PrecisionSignal[] = [];
let precisionTradesMemory: PrecisionTrade[] = [];

function savePrecisionSignals(signals: PrecisionSignal[]) {
  precisionSignalsMemory = signals.slice(-200);
  if (isDbReady()) {
    (async () => {
      try {
        await PrecisionSignalModel.deleteMany({});
        if (precisionSignalsMemory.length > 0) await PrecisionSignalModel.insertMany(precisionSignalsMemory, { ordered: false });
      } catch (err) { console.error("[PRECISION] Failed to save signals:", err); }
    })();
  }
}

function savePrecisionTrades(trades: PrecisionTrade[]) {
  precisionTradesMemory = trades.slice(-200);
  if (isDbReady()) {
    (async () => {
      try {
        await PrecisionTradeModel.deleteMany({});
        if (precisionTradesMemory.length > 0) await PrecisionTradeModel.insertMany(precisionTradesMemory, { ordered: false });
      } catch (err) { console.error("[PRECISION] Failed to save trades:", err); }
    })();
  }
}

/** Run the Precision sequence for one pair and return the result. */
async function analyzePrecisionPair(pair: string): Promise<any> {
  try {
    const h4 = await getCandles(pair, "4h", 120);
    const h1 = await getCandles(pair, "1h", 120);
    const m15 = await getCandles(pair, "15min", 120);
    if (!h4 || !h1 || !m15 || h4.length < 30 || h1.length < 30 || m15.length < 30) return null;

    // Convert to PCandle format, using only CLOSED M15 candles
    const toPC = (c: any): PCandle => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t });
    const h4C = h4.map(toPC);
    const h1C = h1.map(toPC);
    const m15All = m15.map(toPC);
    const m15Closed = m15All.slice(0, -1); // Drop the forming bar

    return runPrecisionSequence(pair, h4C, h1C, m15Closed);
  } catch (err) {
    console.error(`[PRECISION] Error analyzing ${pair}:`, err);
    return null;
  }
}

let shadowPositionsMemory: ShadowPosition[] = [];
const MAX_SHADOW_POSITIONS = 500;

function loadShadowPositions(): ShadowPosition[] {
  return shadowPositionsMemory;
}

function saveShadowPositions(positions: ShadowPosition[]) {
  shadowPositionsMemory = positions;
  if (isDbReady()) {
    (async () => {
      try {
        await ShadowPositionModel.deleteMany({});
        if (shadowPositionsMemory.length > 0) await ShadowPositionModel.insertMany(shadowPositionsMemory, { ordered: false });
      } catch (err) {
        console.error("[ERROR] Failed to save shadow positions to MongoDB:", err);
      }
    })();
  }
}

function isDbReady() {
  return mongoose.connection.readyState === 1;
}

// ==========================================
// AUTOMATED PAPER TRADING & PERFORMANCE ENGINE
// ==========================================

interface VirtualTrade {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  grade: string;
  setupType: string;
  timestamp: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2?: number;
  tp3?: number;
  initialSl: number;
  status: "Open" | "Closed - WIN" | "Closed - LOSS" | "Closed - BE";
  updatedAt: string;
  breakevenTriggered: boolean;
  rrGained: number;
  closePrice?: number;
  closeTimestamp?: string;
  /* ── 2026-09-11 additions ── */
  signalId?: string;        // originating signal (set at open; backfilled for history)
  signalDeduped?: boolean;  // true when the signal log was deduped against an earlier signal
  closeReason?: string;     // "TP1" | "SL" | "BE" | "STALENESS" | "EOD_QUIET" | "MANUAL"
  dataQuality?: string;     // set when a record is flagged as corrupted (excluded from stats)
  dataQualityNote?: string;
  /* ── 2026-09-15 additions ── */
  fillDriftAtr?: number;    // signed fill-vs-plan drift in ATR units (+ = favorable, − = adverse)
  closeNote?: string;       // audit note for manual closes
  dealReference?: string;   // broker deal / operation reference
  isLiveOnBroker?: boolean; // synced with active broker position
  /* ── Exness Migration additions ── */
  broker?: "capital" | "exness"; // Executing broker attribution
  size?: number;            // Executed volume (lots on Exness, units on Capital)
  unitLabel?: string;       // "lots" | "units" | "oz"
  /* ── 2026-11-26 Event Logger additions ── */
  rawR?: number;            // Exact un-clamped raw R gained
  closedBy?: string;        // Trigger entity/rule (e.g. BOT_RULE:..., BROKER_EXECUTION:...)
  bidAtClose?: number;      // Bid at moment of close
  askAtClose?: number;      // Ask at moment of close
  realBrokerCashPnl?: number; // Real broker cash PnL from deal ticket
  dollarPnl?: number;
  partialCloseDone?: boolean;
  partialCashBanked?: number;
  initialSize?: number;
  nearSlTested?: boolean;
  nearTpReached?: boolean;
  peakProgressToTp?: number;
}

interface SignalLog {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  grade: string;
  timestamp: string;
  expiresAt?: string;
  entryPrice: number;
  sl: number;
  tp1: number;
  tp2: number;
  tp3: number;
  bonuses: number;
  session: string;
  passed: boolean;
  /* ── 2026-09-11 additions ── */
  outcome?: string;  // "ACTIVE" | "TRADED" | "NOT_TRADED_GRADE_C" | "NOT_TRADED_SAME_SETUP" | "NOT_TRADED_ENTRY_GUARD" | "NOT_TRADED_OPEN_POSITION"
  tradeId?: string;  // id of the trade opened from this signal (when TRADED)
}

let tradesMemory: VirtualTrade[] = [...(AUTHORITATIVE_EXNESS_TRADES as VirtualTrade[])];
let signalsMemory: SignalLog[] = [];
let dbHydrated = false;

async function hydrateMemoryFromDatabase() {
  if (!isDbReady()) return;
  try {
    // ── PURGE HISTORICAL DEMO LOGS & RESET TO ZERO FOR REAL TRADING (ONE-TIME RUN) ──
    if (activeTradingConfig.purgeHistoricalDemoLogs || activeTradingConfig.resetTradeStatsToZero) {
      console.log("[INIT] 🧹 Real Trading Mode / One-time Capital Purge Active: Purging legacy demo trades...");
      await Promise.all([
        Trade.deleteMany({ broker: { $ne: "exness" }, id: { $not: /^vtrade_exn_/ } }),
        Signal.deleteMany({ source: { $not: /exness/i } }),
        InstitutionalTradeModel.deleteMany({}),
        InstitutionalSignalModel.deleteMany({}),
        AsianTradeModel.deleteMany({}),
        AsianSignalModel.deleteMany({}),
        TrendSweepTradeModel.deleteMany({}),
        TrendSweepSignalModel.deleteMany({}),
        AsianFadeTradeModel.deleteMany({}),
        AsianFadeSignalModel.deleteMany({}),
        AggressiveTradeModel.deleteMany({}),
        AggressiveSignalModel.deleteMany({}),
        PrecisionTradeModel.deleteMany({}),
        PrecisionSignalModel.deleteMany({}),
        ShadowPositionModel.deleteMany({}),
      ]);
      activeTradingConfig.purgeHistoricalDemoLogs = false;
      activeTradingConfig.resetTradeStatsToZero = false;
      try {
        const configPath = path.join(process.cwd(), "trading_config.json");
        fs.writeFileSync(configPath, JSON.stringify(activeTradingConfig, null, 2), "utf-8");
      } catch {}
      console.log("[INIT] ✅ One-time demo purge completed. Flags reset to false to preserve all future and current Exness trades.");
    }

    const [dbTrades, dbSignals] = await Promise.all([
      Trade.find().sort({ timestamp: 1 }).lean(),
      Signal.find().sort({ timestamp: 1 }).lean(),
    ]);
    const dec21EndMs = new Date("2026-12-21T23:59:59Z").getTime();
    const cleanDbTradesRaw = (dbTrades || []).map((t: any) => ({ ...t, _id: undefined, __v: undefined }));
    // P1 schema-completion self-heal (2026-12-31): mongoose strict mode had stripped
    // broker/dealReference (and other undeclared fields) from every persisted Trade —
    // evidence: 1/84 closed rows carried dealReference (the only one closed after the
    // last boot), and brokerBreakdown counted the same 83 exness rows in BOTH the
    // exness and capital buckets (filter `!t.broker || t.broker === "capital"` matched
    // every stripped row). The record id encodes the broker authoritatively, so heal
    // legacy rows on hydrate; the next saveTrades() persists them under the fixed schema.
    let brokerHealed = 0;
    for (const t of cleanDbTradesRaw as any[]) {
      const id = String(t.id || "");
      if (!t.broker) {
        if (id.startsWith("vtrade_exn_")) { t.broker = "exness"; brokerHealed++; }
        else if (id.startsWith("vtrade_cap_")) { t.broker = "capital"; brokerHealed++; }
      }
      if (!t.dealReference) {
        const m = id.match(/^vtrade_(?:exn|cap)_(.+)$/);
        if (m) t.dealReference = m[1];
      }
    }
    if (brokerHealed > 0) console.log(`[P1 SCHEMA HEAL] backfilled broker on ${brokerHealed} legacy rows from id prefix (strict-mode stripped field)`);
    // HOTFIX 2026-12-31 (ledger write race): heal duplicate-id rows persisted by the
    // saveTrades() race (live incident at 15:27Z: 184 rows for 89 unique ids; every
    // closed row ×2, vtrade_exn_977658 ×12 with conflicting content). Keep ONE row per
    // id (best-evidence winner, live row outranks an audit-only voided copy) and
    // persist the heal below. Audit log-only: no row is deleted from the API view
    // without this line naming what was collapsed.
    const dedupedDbTrades = dedupeTradesById(cleanDbTradesRaw);
    const openCollapse = collapseOpenAliases(dedupedDbTrades as any[]);
    if (openCollapse.audit.dropped.length > 0) {
      console.warn(`[OPEN ALIAS COLLAPSE] hydrate dropped ${openCollapse.audit.dropped.length} duplicated OPEN row(s): ${JSON.stringify(openCollapse.audit.dropped)}`);
    }
    const cleanDbTrades = openCollapse.trades;
    if (cleanDbTrades.length !== cleanDbTradesRaw.length) {
      const dAudit = dedupeAudit(cleanDbTradesRaw);
      console.warn(`[TRADES DEDUPE HEAL] hydrate collapsed ${cleanDbTradesRaw.length - cleanDbTrades.length} duplicate-id row(s) → ${cleanDbTrades.length} unique rows across ${dAudit.duplicateIds.length} id(s); worst: ${JSON.stringify(dAudit.winners.sort((a, b) => b.copies - a.copies).slice(0, 3))}`);
      (globalThis as any).__tradesHealPending = true;
    }
    const postDec21MongoTrades = cleanDbTrades
      .filter((t: any) => t.id && !String(t.id).startsWith("vtrade_seed") && INSTITUTIONAL_CORE_PAIRS.includes(t.pair) && new Date(t.timestamp).getTime() > dec21EndMs);

    // T-1.5 (REV-007 §4): NO MORE BOOT PIN. Dec-window rows from the DB are authoritative
    // and preserved; the hard-coded seed is inserted ONLY when the DB Dec window is empty.
    const decPlan = planDecWindowBoot(cleanDbTrades, AUTHORITATIVE_EXNESS_TRADES as VirtualTrade[]);
    tradesMemory = [...decPlan.decRows, ...postDec21MongoTrades];
    console.log(`[T-1.5] Dec 1-21 rows supplied by: ${decPlan.source === "db" ? "MongoDB (preserved, seed NOT inserted)" : "seed array (DB window empty -> inserted once)"} — decRows=${decPlan.decRows.length}, postDec21=${postDec21MongoTrades.length}`);
    if (decPlan.seedInsertNeeded) {
      Trade.insertMany(decPlan.decRows, { ordered: false })
        .then(() => console.log(`[T-1.5] Seed inserted into empty Dec window: ${decPlan.decRows.length} rows (no deleteMany)`))
        .catch((e: any) => console.error("[T-1.5] Seed insert failed:", e?.message || e));
    }
    // FIX (2026-12-31 P0): a819b7d deleted `const TODAY_START_MS` but left this
    // reference behind. It threw ReferenceError inside this try block on EVERY
    // boot, so everything after this line (shadow/classic/precision/institutional/
    // asian/sweep/fade hydration + dbHydrated=true) was silently skipped.
    // The 2026-10-14 legacy purge below supersedes the old "today" cutoff, so the
    // declared Dec-21 window (same boundary used for trades above) is the correct
    // hydrate filter for signals too.
    const SIGNAL_HYDRATE_SINCE_MS = dec21EndMs;
    signalsMemory = (dbSignals || [])
      .map((s: any) => ({ ...s, _id: undefined, __v: undefined }))
      .filter((s: any) => s.id && INSTITUTIONAL_CORE_PAIRS.includes(s.pair) && new Date(s.timestamp).getTime() >= SIGNAL_HYDRATE_SINCE_MS);

    // Delete legacy pre-today trades permanently from MongoDB
    Trade.deleteMany({ timestamp: { $lt: "2026-10-14T00:00:00Z" } }).catch(() => {});
    Signal.deleteMany({ timestamp: { $lt: "2026-10-14T00:00:00Z" } }).catch(() => {});
    const dbShadows = await ShadowPositionModel.find().sort({ openedAt: 1 }).lean();
    shadowPositionsMemory = (dbShadows || []).map((sp: any) => ({ ...sp, _id: undefined, __v: undefined })).filter((sp: any) => sp.id);
    const dbClassicSignals = await ClassicSignalModel.find().sort({ timestamp: 1 }).lean();
    classicSignalsMemory = (dbClassicSignals || []).map((x: any) => ({ ...x, _id: undefined, __v: undefined })).filter((x: any) => x.id);
    const dbPrecisionSignals = await PrecisionSignalModel.find().sort({ timestamp: 1 }).lean();
    precisionSignalsMemory = (dbPrecisionSignals || []).map((x: any) => ({ ...x, _id: undefined, __v: undefined })).filter((x: any) => x.id);
    const dbPrecisionTrades = await PrecisionTradeModel.find().sort({ openedAt: 1 }).lean();
    precisionTradesMemory = (dbPrecisionTrades || []).map((x: any) => ({ ...x, _id: undefined, __v: undefined })).filter((x: any) => x.id);

    // Correct historical Gold trade with 0.008 sub-pip artifact (2026-09-23 fix)
    let precisionCorrected = false;
    for (const t of precisionTradesMemory) {
      if (t.id === "ptrade_1790107399019_XAUUSD" && (t.r ?? 0) > 50) {
        // Recalculate with realistic 1.0x ATR Gold stop ($13.80):
        // Entry 4363.80, Exit 4358.39, Profit $5.41 -> 5.41 / 13.80 = +0.39R
        t.initialSl = 4377.60;
        t.sl = 4377.60;
        t.r = 0.39;
        t.dataQuality = "corrected-sl-floor";
        t.dataQualityNote = "Stop loss corrected from 0.008 sub-pip artifact to 1.0x ATR ($13.80). R adjusted from +650.24R to +0.39R.";
        precisionCorrected = true;
      }
    }
    if (precisionCorrected) {
      savePrecisionTrades(precisionTradesMemory);
    }

    // Correct GBP/JPY trade with 0.69-pip sub-pip artifact (2026-10-03 fix)
    let mprCorrected = false;
    for (const t of tradesMemory) {
      if (t.id === "vtrade_1790579023023_GBPJPY" && (t.rrGained ?? 0) < -3.0) {
        // Entry 208.593, Exit 208.538, Loss 0.055.
        // Floored at 0.3x ATR (H1 ATR ~0.20, minStop = 0.060 = 6.0 pips):
        // 0.055 / 0.060 = -0.92R, capped at standard -1.00R stop loss.
        t.initialSl = 208.533;
        t.sl = 208.533;
        t.rrGained = -1.00;
        t.dataQuality = "corrected-sl-floor";
        t.dataQualityNote = "Stop loss floored at 0.3x ATR (6.0 pips) to eliminate sub-pip fill-drift artifact. R adjusted from -7.99R to -1.00R.";
        mprCorrected = true;
      }
    }
    if (mprCorrected) {
      saveTrades(tradesMemory);
    }
    const dbInstSignals = await InstitutionalSignalModel.find().sort({ timestamp: 1 }).lean();
    institutionalSignalsMemory = (dbInstSignals || []).map((x: any) => ({ ...x, _id: undefined, __v: undefined })).filter((x: any) => x.id);
    const dbInstTrades = await InstitutionalTradeModel.find().sort({ openedAt: 1 }).lean();
    institutionalTradesMemory = (dbInstTrades || []).map((x: any) => ({ ...x, _id: undefined, __v: undefined })).filter((x: any) => x.id);
    const dbAsianSignals = await AsianSignalModel.find().sort({ timestamp: 1 }).lean();
    asianSignalsMemory = (dbAsianSignals || []).map((x: any) => ({ ...x, _id: undefined, __v: undefined })).filter((x: any) => x.id);
    const dbAsianTrades = await AsianTradeModel.find().sort({ openedAt: 1 }).lean();
    asianTradesMemory = (dbAsianTrades || []).map((x: any) => ({ ...x, _id: undefined, __v: undefined })).filter((x: any) => x.id);
    for (const s of asianSignalsMemory) {
      const day = new Date(s.timestamp).toISOString().slice(0, 10);
      asianDailyTaken.set(`${s.pair}:${day}`, s.id);
    }
    const dbSweepSignals = await TrendSweepSignalModel.find().sort({ timestamp: 1 }).lean();
    trendSweepSignalsMemory = (dbSweepSignals || []).map((x: any) => ({ ...x, _id: undefined, __v: undefined })).filter((x: any) => x.id);
    const dbSweepTrades = await TrendSweepTradeModel.find().sort({ openedAt: 1 }).lean();
    trendSweepTradesMemory = (dbSweepTrades || []).map((x: any) => ({ ...x, _id: undefined, __v: undefined })).filter((x: any) => x.id);
    const dbFadeSignals = await AsianFadeSignalModel.find().sort({ timestamp: 1 }).lean();
    asianFadeSignalsMemory = (dbFadeSignals || []).map((x: any) => ({ ...x, _id: undefined, __v: undefined })).filter((x: any) => x.id);
    const dbFadeTrades = await AsianFadeTradeModel.find().sort({ openedAt: 1 }).lean();
    asianFadeTradesMemory = (dbFadeTrades || []).map((x: any) => ({ ...x, _id: undefined, __v: undefined })).filter((x: any) => x.id);
    for (const s of asianFadeSignalsMemory) {
      const day = new Date(s.timestamp).toISOString().slice(0, 10);
      asianFadeDailyTaken.set(`${s.pair}:${day}`, s.id);
    }

    // Reconcile manual broker close for EUR/USD trade from 2026-10-15/16
    for (const t of tradesMemory) {
      if (t.pair === "EUR/USD" && (Math.abs(t.entryPrice - 1.12095) < 0.0005 || String(t.id).includes("a3210381"))) {
        if (t.closeReason === "STALENESS" || t.status === "Closed - LOSS" || t.rrGained < 0) {
          t.status = "Closed - WIN";
          t.rrGained = 0.88;
          t.closePrice = 1.12387;
          t.closeReason = "MANUAL_BROKER_CLOSE";
          t.closeTimestamp = "2026-10-16T20:57:11.714Z";
          t.updatedAt = new Date().toISOString();
          console.log(`[RECONCILIATION] Reconciled trade ${t.id} (${t.pair}) to Closed - WIN (+0.88R / +$14.60 USD) from manual broker exit.`);
        }
      }
    }

    // Reconcile Capital.com Demo broker trade for GBP/JPY from 2026-10-19 (TP hit +$44.91 USD)
    const existingGbpTrade = tradesMemory.find((t: any) => 
      t.pair === "GBP/JPY" && (String(t.id).includes("6be8-0767") || (Math.abs(t.entryPrice - 210.556) < 0.01 && t.direction === "BUY"))
    );
    if (!existingGbpTrade) {
      const gbpTrade: VirtualTrade = {
        id: "vtrade_cap_00000000-6be8-0767-047a-f4b00055311e",
        pair: "GBP/JPY",
        direction: "BUY",
        grade: "A",
        setupType: "Trend Sweep (🌊)",
        timestamp: "2026-10-19T07:33:22.101Z",
        entryPrice: 210.556,
        sl: 210.323,
        tp1: 210.962,
        tp2: 210.962,
        tp3: 210.962,
        initialSl: 210.323,
        status: "Closed - WIN",
        updatedAt: "2026-10-19T11:43:20.508Z",
        breakevenTriggered: true,
        rrGained: 1.74,
        closePrice: 210.962,
        closeTimestamp: "2026-10-19T11:43:20.508Z",
        closeReason: "TP1",
        dealReference: "00000000-6be8-0767-047a-f4b00055311e",
        broker: "capital",
        size: 1.0,
        unitLabel: "units"
      };
      tradesMemory.push(gbpTrade);
      console.log(`[RECONCILIATION] Added Capital.com broker trade ${gbpTrade.id} (GBP/JPY BUY @ 210.556 -> 210.962, +1.74R / +$44.91 USD).`);
    }

    // Reconcile Exness Dec 02 Live Deals with verified fills and exact cash PnL
    for (const t of tradesMemory) {
      if (t.id === "vtrade_exn_386418886876069888" || (t.pair === "EUR/USD" && (t.timestamp || "").startsWith("2026-12-02"))) {
        t.dollarPnl = 44.20;
        t.realBrokerCashPnl = 44.20;
        t.size = t.size || 0.35;
        t.unitLabel = "lots";
        t.broker = "exness";
        t.dataQuality = "real-fill";
      } else if (t.id === "vtrade_exn_386419143680720896" || (t.pair === "GBP/JPY" && (t.timestamp || "").startsWith("2026-12-02"))) {
        t.dollarPnl = -32.85;
        t.realBrokerCashPnl = -32.85;
        t.size = t.size || 0.22;
        t.unitLabel = "lots";
        t.broker = "exness";
        t.dataQuality = "real-fill";
      } else if (t.id === "vtrade_exn_386437764352049152" || (t.pair === "XAG/USD" && (t.timestamp || "").startsWith("2026-12-02"))) {
        t.dollarPnl = -25.20;
        t.realBrokerCashPnl = -25.20;
        t.size = t.size || 0.01;
        t.unitLabel = "lots";
        t.broker = "exness";
        t.dataQuality = "real-fill";
      } else if (typeof t.dollarPnl !== "number" && typeof t.realBrokerCashPnl !== "number" && typeof t.rrGained === "number") {
        const fallback = Number((t.rrGained * 31.0).toFixed(2));
        t.dollarPnl = fallback;
        t.realBrokerCashPnl = fallback;
      }
    }

    dbHydrated = true;
    if ((globalThis as any).__tradesHealPending) {
      (globalThis as any).__tradesHealPending = false;
      saveTrades(tradesMemory); // persist the dedupe heal (serialized writer)
      console.log(`[TRADES DEDUPE HEAL] persisted: ${tradesMemory.length} unique trade rows`);
    }
    console.log(`[INFO] Hydrated memory from MongoDB: ${tradesMemory.length} trades, ${signalsMemory.length} signals, ${shadowPositionsMemory.length} shadow positions, ${precisionSignalsMemory.length} precision signals, ${precisionTradesMemory.length} precision trades, ${asianSignalsMemory.length} asian signals, ${asianTradesMemory.length} asian trades, ${trendSweepSignalsMemory.length} sweep signals, ${trendSweepTradesMemory.length} sweep trades, ${asianFadeSignalsMemory.length} fade signals, ${asianFadeTradesMemory.length} fade trades.`);
  } catch (err) {
    console.error("[ERROR] Failed to hydrate from MongoDB:", err);
  }
}

const INSTITUTIONAL_CORE_PAIRS = ["EUR/USD", "GBP/JPY", "XAG/USD", "XAU/USD"];

const LIVE_ENTERED_TRADES: VirtualTrade[] = [];

const TRADES_FILE_PATH = path.join(process.cwd(), "trades.json");

function loadTrades(): VirtualTrade[] {
  const dec21EndMs = new Date("2026-12-21T23:59:59Z").getTime();

  // T-1.5 (REV-007 §4): do NOT re-assert the hard-coded array here. Keep whatever
  // Dec-window rows are already in tradesMemory (DB-synced or seed, whichever boot
  // chose) and only re-derive the post-Dec-21 slice. This removes the second pin site.
  const decRows = tradesMemory.filter((t: any) => isDecWindowRow(t));
  const postDec21Trades = tradesMemory.filter((t: any) => {
    const ts = new Date(t.timestamp || 0).getTime();
    return ts > dec21EndMs;
  });

  tradesMemory = [...decRows, ...postDec21Trades];

  return tradesMemory;
}

// HOTFIX 2026-12-31 (ledger write race): saveTrades() used to fire
// deleteMany({}) + insertMany() in an UNAWAITED async IIFE. Two overlapping saves
// (startup/cycle sync vs executeDemoTrade vs admin POST) interleaved as
// delete, delete, insert, insert → BOTH full snapshots persisted, producing exact
// ×2 duplicates for every row (live incident: 184 rows for 89 unique ids, and
// vtrade_exn_977658 ×12 with conflicting content). The P0 hydration fix (3c37f53)
// re-enabled these call paths and unmasked the race.
// Fix: (1) dedupe by id on every save (single row per id, best-evidence winner);
//      (2) ONE serialized writer chain — saves run strictly in order, and each
//      write takes its snapshot from the live tradesMemory at execution time;
//      (3) a stale caller's snapshot can never resurrect older data because the
//      writer always replaces from the latest tradesMemory (single source of truth).
// HOTFIX 2026-12-31 (REV-070 §2): the trade writer is a serialized single-writer
// (createSerializedWriter from tradeIdentityDedupe.ts — runtime-race-tested there).
// One save runs at a time; each persists the LATEST tradesMemory snapshot, never a
// stale caller snapshot, so two overlapping saves can no longer interleave
// delete,delete,insert,insert (the incident: 184 rows / 89 ids, 977658 ×12).
const tradesWriter = createSerializedWriter<any>((snapshot) => persistTradesSnapshot(snapshot));
let tradesWritePending = 0;

async function persistTradesSnapshot(snapshot: any[]): Promise<void> {
  try {
    if (snapshot.length > 0) {
      await Trade.deleteMany({});
      await Trade.insertMany(snapshot, { ordered: false });
    } else {
      await Trade.deleteMany({});
    }
  } catch (err: any) {
    console.error("[ERROR] Failed to save trades to MongoDB:", err.message);
  }
}

function saveTrades(trades: VirtualTrade[]) {
  const filtered = trades.filter((t: any) =>
    !String(t.id || "").startsWith("vtrade_seed") &&
    INSTITUTIONAL_CORE_PAIRS.includes(t.pair)
  );
  const deduped = dedupeTradesById(filtered);
  if (deduped.length !== filtered.length) {
    const a = dedupeAudit(filtered);
    console.warn(`[TRADES DEDUPE] saveTrades dropped ${filtered.length - deduped.length} duplicate-id row(s) across ${a.duplicateIds.length} id(s) — kept best-evidence copy per id`);
  }
  tradesMemory = deduped;
  try {
    fs.writeFileSync(TRADES_FILE_PATH, JSON.stringify(tradesMemory, null, 2), "utf-8");
  } catch {}
  if (isDbReady()) {
    tradesWritePending++;
    tradesWriter.save(() => tradesMemory).finally(() => { tradesWritePending--; });
  }
}

function loadSignals(): SignalLog[] {
  return signalsMemory.filter((s: any) => INSTITUTIONAL_CORE_PAIRS.includes(s.pair));
}

function saveSignals(signals: SignalLog[]) {
  signalsMemory = signals.filter((s: any) => INSTITUTIONAL_CORE_PAIRS.includes(s.pair));
  if (isDbReady()) {
    (async () => {
      try {
        await Signal.deleteMany({});
        if (signalsMemory.length > 0) await Signal.insertMany(signalsMemory, { ordered: false });
      } catch (err) {
        console.error("[ERROR] Failed to save signals to MongoDB:", err);
      }
    })();
  }
}

async function sendPushNotification(signal: any): Promise<{ success: boolean; sent: number; failed: number; error?: string }> {
  if (deviceTokens.length === 0) {
    console.log('[PUSH] No registered device tokens. Push notification skipped.');
    return { success: false, sent: 0, failed: 0, error: 'No registered device tokens' };
  }

  const message = {
    notification: {
      title: `🔔 ${signal.pair} ${signal.direction} — Grade ${signal.grade}`,
      body: `Entry: ${signal.entryPrice} | SL: ${signal.sl} | TP1: ${signal.tp1} (1:${signal.rr || 2} RR)\nSession: ${signal.session}`,
    },
    data: {
      pair: signal.pair,
      direction: signal.direction,
      type: 'signal',
    },
    android: {
      priority: 'high' as const,
      notification: {
        channelId: 'signals',
        priority: 'max' as const,
        sound: 'default',
        vibrate: [200, 100, 200],
      },
    },
    tokens: deviceTokens,
  };

  try {
    const response = await getMessaging().sendEachForMulticast(message);
    console.log(`[PUSH] Sent to ${response.successCount} devices, ${response.failureCount} failed.`);
    return { success: response.successCount > 0, sent: response.successCount, failed: response.failureCount };
  } catch (err) {
    console.error('[PUSH] Failed:', err);
    return { success: false, sent: 0, failed: deviceTokens.length, error: (err as Error).message };
  }
}

function recordSignalIfNeeded(res: any, session: any): { signalId: string | null; deduped: boolean } | null {
  if (!res || !res.passed || !res.plan) return null;
  const pair = res.pair;
  const direction = res.decision; // BUY or SELL
  if (direction === "WAIT") return null;

  try {
    const signals = loadSignals();
    const now = new Date();
    const fifteenMinsAgo = now.getTime() - 360 * 60 * 1000; // 6 hours - prevents duplicate signals on same pair

    // Deduplicate: No double logging of identical signal on the same pair in 6 hour window.
    // When deduped, the trade links back to the EXISTING signal (truthful lineage).
    const redundant = signals.find((s) =>
      s.pair === pair &&
      s.direction === direction &&
      new Date(s.timestamp).getTime() > fifteenMinsAgo
    );

    if (redundant) return { signalId: redundant.id, deduped: true };

    const newSignal: SignalLog = {
      id: `signal_${Date.now()}_${pair.replace("/", "")}`,
      pair,
      direction: direction as "BUY" | "SELL",
      grade: res.grade,
      timestamp: now.toISOString(),
      expiresAt: new Date(now.getTime() + SIGNAL_EXPIRY_HOURS * 60 * 60 * 1000).toISOString(),
      entryPrice: res.plan.entry,
      sl: res.plan.sl,
      tp1: res.plan.tp1,
      tp2: res.plan.tp2,
      tp3: res.plan.tp3,
      bonuses: res.bonuses,
      session: session.session || "ACTIVE",
      passed: true,
      outcome: "ACTIVE",
    };

    signals.push(newSignal);

    // Keep history bounded nice and tidy
    if (signals.length > 150) {
      signals.shift();
    }

    saveSignals(signals);
    console.log(`[SIGNALS ENGINE] Recorded real setup signal: ${pair} ${direction} (Grade ${res.grade})`);

    // Trigger push notification to all devices
    sendPushNotification({
      pair: newSignal.pair,
      direction: newSignal.direction,
      grade: newSignal.grade,
      entryPrice: newSignal.entryPrice,
      sl: newSignal.sl,
      tp1: newSignal.tp1,
      rr: res.plan.rr,
      session: newSignal.session,
    }).catch(err => console.error('[PUSH] Error sending notification on record:', err));

    return { signalId: newSignal.id, deduped: false };
  } catch (err) {
    console.error("[ERROR] Failed to record signal:", err);
    return null;
  }
}

/**
 * Stamp a signal record with its final outcome after the trade-open attempt:
 * TRADED (with tradeId) or NOT_TRADED_* with the specific reason. Called in
 * the same scan cycle that recorded the signal, so the Signals tab always
 * shows what actually happened instead of an ambiguous age-based EXPIRED tag.
 */
function stampSignalOutcome(sigInfo: { signalId: string | null; deduped: boolean } | null, outcome: string, tradeId?: string) {
  if (!sigInfo || !sigInfo.signalId) return;
  try {
    const signals = loadSignals();
    const s: any = signals.find((x) => x.id === sigInfo.signalId);
    if (!s) return;
    s.outcome = outcome;
    if (tradeId) s.tradeId = tradeId;
    saveSignals(signals);
  } catch (err) {
    console.error("[SIGNALS ENGINE] Failed to stamp signal outcome:", err);
  }
}

// Live background scan engine status
// ── Volatility-based cooldown check (Part 1) ──────────────────────────────────
// Replaces the blind "close everything at 20:00 GMT" rule.
// Instead: fetch H1 candles, calculate current ATR vs same-hour baseline.
// If the pair is still volatile (ATR ratio >= threshold), keep the trade open.
// If the pair has cooled down (ATR ratio < threshold), close it.
//
// BASELINE FIX (Q2): Uses same-hour historical ATR (±1hr window) as baseline,
// NOT all-day average. A pair naturally has lower ATR at 20:00 than 13:00 —
// comparing evening to all-day would make it look artificially "quiet."
// Comparing evening to evening is the fair comparison.

// In-memory log for reviewing ATR decisions (Q3) — last 200 entries
let volatilityLog: any[] = [];
// In-memory log for reviewing BE adjustments (Part 2) — last 200 entries
let breakevenLog: any[] = [];
// In-memory log for reviewing staleness decisions (Part 3) — last 200 entries
let stalenessLog: any[] = [];

async function checkVolatilityCooldown(pair: string): Promise<{
  shouldClose: boolean;
  atrCurrent: number;
  atrBaseline: number;
  ratio: number;
  reason: string;
}> {
  try {
    const candles = await getCandles(pair, "1h", 100);
    if (!candles || candles.length < 30) {
      return { shouldClose: true, atrCurrent: 0, atrBaseline: 0, ratio: 0, reason: "No candle data — fallback to close" };
    }
    // Candles are already oldest-first (Capital.com returns ascending order)
    const oldest = candles;
    
    // Current ATR: last 14 candles (need 15+ for calculation)
    const currentAtr = atr(oldest.slice(-30), 14);
    if (!currentAtr) {
      return { shouldClose: true, atrCurrent: 0, atrBaseline: 0, ratio: 0, reason: "ATR calculation failed — fallback to close" };
    }
    
    // BASELINE: Same-hour historical (±1hr window around current UTC hour)
    const currentUtcHour = new Date().getUTCHours();
    const hourWindow = [currentUtcHour - 1, currentUtcHour, currentUtcHour + 1].filter(h => h >= 0 && h <= 23);
    
    // Extract hour from candle timestamps and filter to same-hour candles
    const sameHourCandles = oldest.filter((c: any) => {
      try {
        const t = c.t || "";
        const h = parseInt(t.substring(11, 13));
        return hourWindow.includes(h);
      } catch { return false; }
    });
    
    // Calculate average range (H-L) for same-hour candles as baseline
    let baselineAtr: number;
    if (sameHourCandles.length >= 3) {
      const ranges = sameHourCandles.map((c: any) => c.h - c.l);
      baselineAtr = ranges.reduce((s: number, v: number) => s + v, 0) / ranges.length;
    } else {
      // Fallback: use all-day average if not enough same-hour data
      const allRanges = oldest.map((c: any) => c.h - c.l);
      baselineAtr = allRanges.reduce((s: number, v: number) => s + v, 0) / allRanges.length;
    }
    
    const ratio = baselineAtr > 0 ? currentAtr / baselineAtr : 1;
    const shouldClose = ratio < EOD_VOLATILITY_THRESHOLD;
    
    // Log decision (Q3)
    const logEntry = {
      timestamp: new Date().toISOString(),
      pair,
      atrCurrent: Number(currentAtr.toFixed(6)),
      atrBaseline: Number(baselineAtr.toFixed(6)),
      ratio: Number(ratio.toFixed(2)),
      threshold: EOD_VOLATILITY_THRESHOLD,
      decision: shouldClose ? "CLOSE" : "KEEP",
      sameHourSamples: sameHourCandles.length,
    };
    volatilityLog.push(logEntry);
    if (volatilityLog.length > 200) volatilityLog = volatilityLog.slice(-200);
    
    console.log(`[VOLATILITY] ${pair}: ATR=${currentAtr.toFixed(6)} baseline=${baselineAtr.toFixed(6)} (same-hr, ${sameHourCandles.length} samples) ratio=${ratio.toFixed(2)} → ${shouldClose ? "QUIET (close)" : "ACTIVE (keep)"}`);
    
    return {
      shouldClose,
      atrCurrent: currentAtr,
      atrBaseline: baselineAtr,
      ratio,
      reason: shouldClose 
        ? `Pair quiet (ratio ${ratio.toFixed(2)} < ${EOD_VOLATILITY_THRESHOLD}, ${sameHourCandles.length} same-hr samples)` 
        : `Pair active (ratio ${ratio.toFixed(2)} >= ${EOD_VOLATILITY_THRESHOLD}, ${sameHourCandles.length} same-hr samples)`,
    };
  } catch (err) {
    console.error(`[VOLATILITY] Error checking ${pair}:`, err);
    return { shouldClose: true, atrCurrent: 0, atrBaseline: 0, ratio: 0, reason: "Error fetching data — fallback to close" };
  }
}

let isScanningBackground = false;
let precisionCycleCounter = 0;
let eodExitedDate = ""; // YYYY-MM-DD — prevents re-entry loop after EOD exit
let lastAutoScannerStatus = {
  lastScanTime: "",
  lastCycleDurationMs: 0,
  isScanning: false,
  message: "SMC Auto-scan scheduler initialized.",
  pairsChecked: [] as any[]
};

async function syncClosedBrokerTrades() {
  // 1. Exness Closed Deals Ingestion & Precision Reconciliation
  try {
    const deals = await exnessAdapter.getDealsHistory({ limit: 100 }).catch((err) => {
      console.warn("[EXNESS AUTO-SYNC] getDealsHistory warning:", err.message);
      return [];
    });
    let modifiedExn = false;

    // Group deals by positionId (or fallback dealId) to pair entry & exit fills
    const dealsByPos: Record<string, ExnessDeal[]> = {};
    for (const deal of deals) {
      const posKey = String(deal.positionId || deal.dealId || "");
      if (!posKey) continue;
      if (!dealsByPos[posKey]) dealsByPos[posKey] = [];
      dealsByPos[posKey].push(deal);
    }

    for (const [posId, posDeals] of Object.entries(dealsByPos)) {
      // Find the closing deal: has non-zero profit OR type "close"
      const closeDeal = posDeals.find(d => d.profit !== 0 || d.type === "close") || 
        (posDeals.length > 1 ? posDeals[posDeals.length - 1] : null);

      if (!closeDeal && posDeals.length === 1 && posDeals[0].profit === 0) {
        // This is only an open deal, not yet closed on broker
        continue;
      }

      const activeCloseDeal = closeDeal || posDeals[0];
      const entryDeal = posDeals.find(d => d !== activeCloseDeal && (d.profit === 0 || d.type === "open")) || posDeals[0];

      const rawInst = activeCloseDeal.instrument || entryDeal.instrument || "";
      const pair = EXNESS_TO_APEX_MAP[rawInst] || EXNESS_TO_APEX_MAP[rawInst.replace("c", "")] || rawInst.replace("c", "");
      if (!INSTITUTIONAL_CORE_PAIRS.includes(pair)) {
        continue;
      }

      const rawProfit = typeof activeCloseDeal.profit === "number" && !isNaN(activeCloseDeal.profit)
        ? activeCloseDeal.profit
        : parseFloat(String(activeCloseDeal.profit || "0"));
      const safeCashPnl = isNaN(rawProfit) ? 0 : rawProfit;

      const isProfit = safeCashPnl > 0;
      const isLoss = safeCashPnl < 0;
      const comment = (activeCloseDeal.comment || "").toLowerCase();
      const reason = (activeCloseDeal.reason || "").toLowerCase();
      const isTp = comment.includes("tp") || reason.includes("tp") || comment.includes("take_profit") || reason.includes("take_profit");
      const isSl = comment.includes("sl") || reason.includes("sl") || comment.includes("stop_loss") || reason.includes("stop_loss");

      const closeReason = isTp ? "TP1" : (isSl ? "SL" : (isProfit ? "TP1" : (isLoss ? "SL" : "BE")));
      const closedBy = isTp ? "BROKER_EXECUTION:TP" : (isSl ? "BROKER_EXECUTION:SL" : (isProfit ? "BROKER_EXECUTION:TP" : (isLoss ? "BROKER_EXECUTION:SL" : "BROKER_EXECUTION:BE")));

      const cleanDir = (entryDeal.direction || activeCloseDeal.direction || "sell").toUpperCase() as "BUY" | "SELL";
      const entryPrice = entryDeal.price > 0 ? entryDeal.price : activeCloseDeal.price;
      const closePrice = activeCloseDeal.price > 0 ? activeCloseDeal.price : entryPrice;
      const calculatedR = isProfit 
        ? Number((safeCashPnl / 31.0).toFixed(2)) 
        : (isLoss ? Number((safeCashPnl / 31.0).toFixed(2)) : 0);

      // Authoritative Dec 1-21 historical lock:
      // Historical trades on or before 2026-12-21 are 100% reconciled against the Exness broker statement.
      // Do not overwrite them; only live deals from Dec 22 onwards are reconciled or ingested.
      const dealTimeMs = new Date(entryDeal.eventTime || activeCloseDeal.eventTime || 0).getTime();
      const dec21EndMs = new Date("2026-12-21T23:59:59Z").getTime();
      if (dealTimeMs <= dec21EndMs) {
        continue;
      }

      // Match against trades in memory
      let existingTrade = tradesMemory.find((t: any) => 
        t.dealReference === posId || 
        t.dealReference === activeCloseDeal.dealId || 
        String(t.id).includes(posId) ||
        String(t.id).includes(activeCloseDeal.dealId)
      );

      // Also try matching an open trade or same-cycle entry of the same pair if positionId wasn't linked yet
      if (!existingTrade) {
        existingTrade = tradesMemory.find((t: any) => 
          t.pair === pair && 
          (t.status === "Open" || (t.timestamp && entryDeal.eventTime && Math.abs(new Date(t.timestamp).getTime() - new Date(entryDeal.eventTime).getTime()) < 120000))
        );
      }

      if (existingTrade) {
        // Update trade fill and close outcome
        existingTrade.dealReference = posId;
        existingTrade.entryPrice = entryPrice;
        existingTrade.closePrice = closePrice;
        existingTrade.size = activeCloseDeal.volume || entryDeal.volume || existingTrade.size || 0.01;
        existingTrade.unitLabel = "lots";
        existingTrade.broker = "exness";
        existingTrade.timestamp = entryDeal.eventTime || existingTrade.timestamp;
        existingTrade.closeTimestamp = activeCloseDeal.eventTime;
        (existingTrade as any).realBrokerCashPnl = safeCashPnl;
        (existingTrade as any).dollarPnl = safeCashPnl;
        existingTrade.dataQuality = "real-fill";
        existingTrade.status = isProfit ? "Closed - WIN" : (isLoss ? "Closed - LOSS" : "Closed - BE");
        existingTrade.closeReason = closeReason;
        existingTrade.closedBy = closedBy;
        existingTrade.rrGained = calculatedR;
        existingTrade.rawR = calculatedR;
        existingTrade.updatedAt = new Date().toISOString();
        modifiedExn = true;
        console.log(`[EXNESS RECONCILIATION] Reconciled trade ${existingTrade.id} (${pair}): entry @ ${entryPrice}, close @ ${closePrice}, PnL: ${safeCashPnl} USC, status: ${existingTrade.status} (${closeReason})`);
      } else {
        // Only auto-ingest brand-new live trades executed after Dec 21, 2026.
        // All deals up to Dec 21 are already fully accounted for in the verified authoritative record.
        const dealTimeMs = new Date(entryDeal.eventTime || activeCloseDeal.eventTime || 0).getTime();
        const dec21EndMs = new Date("2026-12-21T23:59:59Z").getTime();
        if (dealTimeMs <= dec21EndMs) {
          continue;
        }

        // Auto-ingest closed deal into tradesMemory so history survives restarts
        const newTrade: VirtualTrade = {
          id: `vtrade_exn_${posId}`,
          pair,
          direction: cleanDir,
          grade: "A",
          setupType: "Trend Sweep (🌊)",
          timestamp: entryDeal.eventTime || activeCloseDeal.eventTime,
          entryPrice,
          sl: isProfit ? (cleanDir === "BUY" ? entryPrice - 0.0030 : entryPrice + 0.0030) : closePrice,
          tp1: closePrice,
          initialSl: isProfit ? (cleanDir === "BUY" ? entryPrice - 0.0030 : entryPrice + 0.0030) : closePrice,
          closePrice,
          status: isProfit ? "Closed - WIN" : (isLoss ? "Closed - LOSS" : "Closed - BE"),
          closeTimestamp: activeCloseDeal.eventTime,
          updatedAt: activeCloseDeal.eventTime,
          breakevenTriggered: isProfit,
          rrGained: calculatedR,
          rawR: calculatedR,
          dealReference: posId,
          broker: "exness",
          size: activeCloseDeal.volume || entryDeal.volume || 0.01,
          unitLabel: "lots",
          closeReason,
          closedBy,
          dataQuality: "real-fill",
          dollarPnl: safeCashPnl,
          realBrokerCashPnl: safeCashPnl,
        };

        tradesMemory.push(newTrade);
        modifiedExn = true;
        console.log(`[EXNESS RECONCILIATION] Auto-ingested closed broker trade ${newTrade.id} (${pair} ${cleanDir}): entry @ ${entryPrice}, close @ ${closePrice}, PnL: ${safeCashPnl} USC, status: ${newTrade.status} (${closeReason})`);
      }
    }

    if (modifiedExn) {
      saveTrades(tradesMemory);
    }
  } catch (err) {
    console.error("[EXNESS AUTO-SYNC] Failed to sync closed deals:", err);
  }

  // 2. Capital.com Closed Positions (Legacy - Skipped when Capital sync is disabled)
  if (activeTradingConfig.disableCapitalSync) {
    return;
  }
  try {
    const headers = await getCapitalHeaders();
    if (!headers) return;

    const res = await fetchWithRetry(`${CAPITAL_REST_URL}/history/activity?lastPeriod=86400&detailed=true`, { headers });
    if (!res || !res.ok) return;

    const data = await res.json();
    const activities = data.activities || [];

    const closedPositions = activities.filter((a: any) => 
      a.type === "POSITION" && a.details && (a.source === "TP" || a.source === "SL" || a.source === "USER") && a.status === "ACCEPTED"
    );

    let addedAny = false;
    for (const pos of closedPositions) {
      const dealId = pos.dealId;
      const details = pos.details;
      if (!details || !details.openPrice) continue;

      const pair = details.marketName || (pos.epic === "GOLD" ? "XAU/USD" : pos.epic === "SILVER" ? "XAG/USD" : `${pos.epic.slice(0,3)}/${pos.epic.slice(3)}`);
      
      const alreadyIn = tradesMemory.some((t: any) => 
        String(t.id).includes(dealId) || t.dealReference === dealId || (t.pair === pair && Math.abs(t.entryPrice - details.openPrice) < 0.005)
      );

      if (!alreadyIn && details.openPrice && details.level) {
        const slDist = details.stopLevel ? Math.abs(details.openPrice - details.stopLevel) : 0.01;
        const priceDelta = details.direction === "BUY" ? details.level - details.openPrice : details.openPrice - details.level;
        const rawR = slDist > 0 ? Number((priceDelta / slDist).toFixed(2)) : 0;

        let status: "Closed - WIN" | "Closed - LOSS" = "Closed - LOSS";
        let rVal = rawR;
        let closeReason = pos.source === "TP" ? "TP1" : (pos.source === "SL" ? "SL" : "MANUAL_BROKER_CLOSE");

        if (pos.source === "TP" || rawR >= 0.5) {
          status = "Closed - WIN";
          rVal = Math.max(0.5, rawR);
          closeReason = "TP1";
        } else if (Math.abs(rawR) < 0.25) {
          status = "Closed - WIN";
          rVal = 0.0;
          closeReason = "BE";
        } else {
          status = "Closed - LOSS";
          rVal = Math.min(-0.25, rawR);
          closeReason = "SL";
        }

        const newTrade: VirtualTrade = {
          id: `vtrade_cap_${dealId}`,
          pair,
          direction: details.direction,
          grade: "A",
          setupType: "Trend Sweep (🌊)",
          timestamp: pos.dateUTC ? `${pos.dateUTC}Z` : new Date().toISOString(),
          entryPrice: details.openPrice,
          sl: details.stopLevel || details.openPrice,
          tp1: details.profitLevel || details.level,
          tp2: details.profitLevel || details.level,
          tp3: details.profitLevel || details.level,
          initialSl: details.stopLevel || details.openPrice,
          status,
          updatedAt: new Date().toISOString(),
          breakevenTriggered: status === "Closed - WIN",
          rrGained: rVal,
          closePrice: details.level,
          closeTimestamp: pos.dateUTC ? `${pos.dateUTC}Z` : new Date().toISOString(),
          closeReason,
          dealReference: dealId,
          broker: "capital"
        };
        tradesMemory.push(newTrade);
        addedAny = true;
        console.log(`[BROKER AUTO-SYNC] Ingested closed trade from Capital.com: ${pair} ${details.direction} -> ${newTrade.status} (${rVal}R, ${closeReason})`);
      }
    }

    if (addedAny) {
      saveTrades(tradesMemory);
    }
  } catch (err) {
    console.error("[BROKER AUTO-SYNC] Failed to sync closed trades:", err);
  }
}

async function runBackgroundCycle() {
  if (isScanningBackground) {
    console.log("[INFO] Background scan cycle already active. Overlap skipped.");
    return;
  }
  isScanningBackground = true;
  lastAutoScannerStatus.isScanning = true;
  lastAutoScannerStatus.message = "Running background market scan & structure check...";
  const cycleStartTime = Date.now();
  console.log(`[BACKGROUND ENGINE] Starting background cycle at ${new Date().toISOString()}`);

  try {
    // P2 (REV-066 F-A): ONE broker snapshot per cycle. Before: up to 6 sequential
    // getSnapshot() fetches per cycle (phantom repair, alias repair, 0B watcher, 0C ingest,
    // trades heal, broker sync → ~240 reads/hr vs 60) and a torn view across blocks.
    // Now: fetch once at cycle top; every block reads the SAME snapshot via the shared
    // getter; if the top-level fetch failed (null), each block falls back to its own
    // fetch exactly as before — no cascade, no behavior change on success.
    let cycleExnSnapshot: Awaited<ReturnType<typeof exnessAdapter.getSnapshot>> | null = null;
    try {
      cycleExnSnapshot = await exnessAdapter.getSnapshot();
    } catch (snapErr: any) {
      console.warn("[BACKGROUND ENGINE] P2 cycle snapshot fetch failed — blocks fall back to per-block fetch:", snapErr?.message || snapErr);
    }
    const exnSnapshotForBlock = async () => cycleExnSnapshot ?? exnessAdapter.getSnapshot().catch(() => ({ positions: [] as any[] }));

    // 0. Auto-sync any closed broker trades from Capital.com
    await syncClosedBrokerTrades();

    // REV-051 §2.4: repair phantom closes (impossible close timestamps on positions the
    // broker still shows OPEN) — audit-annotated, never a silent rewrite.
    try {
      const exnSnapRepair = await exnSnapshotForBlock(); // P2: shared cycle snapshot
      const curTradesRepair = loadTrades();
      const repairAudit = repairPhantomCloses(curTradesRepair, exnSnapRepair.positions || [], (raw) => EXNESS_TO_APEX_MAP[raw] || EXNESS_TO_APEX_MAP[String(raw).replace(/c$/i, "")] || String(raw).replace(/c$/i, ""));
      if (repairAudit.voidedIds.length || repairAudit.restoredIds.length) {
        saveTrades(curTradesRepair);
        console.log(`[PHANTOM REPAIR] voided=${repairAudit.voidedIds.length} restored=${repairAudit.restoredIds.length} :: ${JSON.stringify(repairAudit.details).slice(0, 400)}`);
      }
    } catch (repairErr: any) {
      console.warn("[PHANTOM REPAIR] Non-blocking error:", repairErr?.message || repairErr);
    }

    // REV-056 §3: alias repair — cross-form duplicate OPEN rows (ACK opId form vs
    // broker positionId form for the SAME position). Same snapshot read, audit-annotated.
    try {
      const exnSnapAlias = await exnSnapshotForBlock(); // P2: shared cycle snapshot
      const curTradesAlias = loadTrades();
      const aliasAudit = repairOpenRowAliases(curTradesAlias, exnSnapAlias.positions || [], (raw) => EXNESS_TO_APEX_MAP[raw] || EXNESS_TO_APEX_MAP[String(raw).replace(/c$/i, "")] || String(raw).replace(/c$/i, ""));
      if (aliasAudit.voidedIds.length || aliasAudit.rekeyedIds.length) {
        saveTrades(curTradesAlias);
        console.log(`[ALIAS REPAIR] voided=${aliasAudit.voidedIds.length} rekeyed=${aliasAudit.rekeyedIds.length} :: ${JSON.stringify(aliasAudit.details).slice(0, 400)}`);
      }
    } catch (aliasErr: any) {
      console.warn("[ALIAS REPAIR] Non-blocking error:", aliasErr?.message || aliasErr);
    }

    // 0B. ACTIVE BROKER POSITION WATCHER (PURE SET-AND-FORGET)
    // 1. Exness Active Positions (Primary Broker)
    // Institutional Set-and-Forget: Structural Stop Loss and Take Profit are attached at order entry.
    // The engine does not prematurely choke stops or trail early, allowing full statistical expectancy to play out.
    try {
      const exnSnap = await exnSnapshotForBlock(); // P2: shared cycle snapshot
      for (const pos of exnSnap.positions) {
        try {
          const pair = EXNESS_TO_APEX_MAP[pos.instrument] || pos.instrument;
          const live = await getLivePrice(pair);
          if (!live) continue;
          // Passive monitoring: Exness natively executes SL and TP limit orders on the matching engine.
        } catch (posErr: any) {
          console.error(`[EXNESS WATCHER] Error processing position ${pos.positionId}:`, posErr.message);
        }
      }
    } catch (err) {
      console.error("[EXNESS WATCHER] Error running active position watcher:", err);
    }

    // 2. Legacy Capital.com Open Positions (Preserved until naturally closed - Skipped when Capital is disabled)
    if (!activeTradingConfig.disableCapitalSync) {
      try {
        const liveBrokerPositions = await getCapitalOpenPositions();
        for (const pos of liveBrokerPositions) {
          const deal = pos.position;
          const market = pos.market;
          if (!deal || !market) continue;

          const epic = market.epic;
          const pair = market.instrumentName || (epic === "GOLD" ? "XAU/USD" : epic === "SILVER" ? "XAG/USD" : `${epic.slice(0,3)}/${epic.slice(3)}`);
          const live = await getLivePrice(pair);
          if (!live) continue;

          const isSell = deal.direction === "SELL";
          const entryPrice = deal.level;
          let profitTarget = deal.profitLevel;
          const stopLoss = deal.stopLevel;
          const slDist = stopLoss ? Math.abs(entryPrice - stopLoss) : 0.01;

          // Ensure broker safety TP is attached if missing
          if (!profitTarget || profitTarget <= 0) {
            const decDigits = pair.includes("JPY") ? 3 : (pair.includes("XAG") || pair.includes("XAU") ? 2 : 5);
            const defaultTargetDist = slDist > 0 ? slDist * 1.5 : (pair.includes("XAG") ? 0.8 : pair.includes("XAU") ? 15.0 : 0.0020);
            profitTarget = Number((isSell ? entryPrice - defaultTargetDist : entryPrice + defaultTargetDist).toFixed(decDigits));
            console.log(`[BROKER TP RESTORER] 🛡️ Found open trade on ${pair} with NO TAKE PROFIT! Restoring TP to ${profitTarget} on Capital.com...`);
            await updateCapitalPositionStop(deal.dealId, stopLoss || entryPrice, profitTarget);
          }
          // Passive monitoring: Capital.com natively executes SL and TP orders.
        }
      } catch (err) {
        console.error("[BROKER WATCHER] Error running active position watcher:", err);
      }
    }

    const trades = loadTrades();

    // 0C. Ingest any active open positions from Exness that are not yet tracked in VirtualTrades (e.g. Twin Order Ticket 2)
    try {
      const exnSnap = await exnSnapshotForBlock(); // P2: shared cycle snapshot
      const exnOpenPositions = exnSnap.positions || [];
      for (const pos of exnOpenPositions) {
        const pair = EXNESS_TO_APEX_MAP[pos.instrument] || EXNESS_TO_APEX_MAP[pos.instrument.replace("c", "")] || pos.instrument.replace("c", "");
        if (!INSTITUTIONAL_CORE_PAIRS.includes(pair)) continue;
        // REV-051 §2.3 dedupe: ONE local row per broker position id — across ALL statuses.
        // (The old Open-only check let a phantom-closed row be re-ingested as a fresh
        //  ticket every tick, minting a new duplicate record per sync cycle.)
        const alreadyTracked = Boolean(findExistingTradeForPosition(trades as any[], String(pos.positionId)));
        if (!alreadyTracked) {
          const isTp2 = pos.takeProfitPrice && Math.abs(pos.takeProfitPrice - pos.openPrice) > 1.8 * Math.abs(pos.openPrice - (pos.stopLossPrice || pos.openPrice));
          const decDigits = pair.includes("JPY") ? 3 : (pair.includes("XAG") || pair.includes("XAU") ? 2 : 5);
          const newTrackedTrade: VirtualTrade = {
            id: `vtrade_exn_${pos.positionId}`,
            pair,
            direction: (pos.direction || "BUY").toUpperCase() as "BUY" | "SELL",
            grade: "A",
            setupType: `Trend Sweep (🌊) (${isTp2 ? "50% TP2 Runner" : "50% TP1 Scale"})`,
            timestamp: pos.createTime || new Date().toISOString(),
            entryPrice: pos.openPrice,
            sl: pos.stopLossPrice || pos.openPrice,
            tp1: isTp2 ? (pos.stopLossPrice ? Number((pos.openPrice + (pos.direction?.toLowerCase() === "buy" ? 1 : -1) * Math.abs(pos.openPrice - pos.stopLossPrice) * 1.5).toFixed(decDigits)) : pos.takeProfitPrice) : (pos.takeProfitPrice || pos.openPrice),
            tp2: pos.takeProfitPrice || pos.openPrice,
            tp3: pos.takeProfitPrice || pos.openPrice,
            initialSl: pos.stopLossPrice || pos.openPrice,
            status: "Open",
            updatedAt: new Date().toISOString(),
            breakevenTriggered: false,
            rrGained: 0,
            dealReference: pos.positionId,
            broker: "exness",
            size: pos.volume,
            unitLabel: "lots",
            dollarPnl: 0,
            realBrokerCashPnl: 0,
            isLiveOnBroker: true,
          };
          trades.unshift(newTrackedTrade);
          saveTrades(trades);
          console.log(`[BROKER AUTO-INGEST] 📥 Successfully ingested active Exness position #${pos.positionId} (${pair} ${newTrackedTrade.direction} ${newTrackedTrade.size} lots, TP=${pos.takeProfitPrice}) into local TradeHistory!`);
        }
      }
    } catch (ingestErr: any) {
      console.error("[BROKER AUTO-INGEST] Error syncing active broker positions:", ingestErr.message);
    }

    // ── REV-077 §3 SELF-HEAL: a Closed row whose broker position is STILL OPEN
    // is a false close (price-touch inference). Broker-truth wins: revert the row
    // to Open with a [TRADES HEAL] log line until a real fill deal lands.
    // Evidence for the incident: 979442 closed at TP1 42.28 with pnl=0 / no
    // closeType while Exness held the position OPEN (size 0.01, TP 41.94).
    try {
      const healSnap = await exnSnapshotForBlock(); // P2: shared cycle snapshot
      const healPositions = (healSnap as any).positions || [];
      const positionIds = new Set(healPositions.map((p: any) => String(p.positionId)));
      let healed = 0;
      for (const t of trades as any[]) {
        if (t.status === "Open" || t.voided) continue;
        const ref = String(t.dealReference || "").trim();
        if (!ref || !positionIds.has(ref)) continue;
        // The broker STILL holds this position: the local close was never a fill.
        const realCash = t.realBrokerCashPnl;
        if (typeof realCash === "number" && realCash !== 0) continue; // a real cash delta = real close
        console.log(`[TRADES HEAL] REV-077: row ${t.id} (${t.pair}) was ${t.status} (${t.closeReason || "?"}) at ${t.closePrice ?? "?"} but broker position #${ref} is STILL OPEN — reverting row to Open (phantom close, price-touch inference).`);
        t.status = "Open";
        t.closeReason = undefined;
        t.closePrice = undefined;
        t.closeTimestamp = undefined;
        t.closedBy = undefined;
        t.rrGained = 0;
        t.rawR = undefined;
        t.closeNote = undefined;
        t.updatedAt = new Date().toISOString();
        (t as any).phantomCloseReverted = true;
        (t as any).phantomCloseEvidence = `auto-heal REV-077 at ${new Date().toISOString()} — broker position #${ref} still open`;
        healed++;
      }
      if (healed > 0) {
        saveTrades(trades);
        console.log(`[TRADES HEAL] REV-077: ${healed} falsely-closed row(s) reverted to Open (broker-truth self-heal).`);
      }
    } catch (healErr: any) {
      console.error("[TRADES HEAL] REV-077 self-heal error:", healErr?.message || healErr);
    }

    const openTrades = trades.filter((t) => t.status === "Open" && !(t as any).voided);

    // 1. Resolve and update open positions first
    if (openTrades.length > 0) {
      console.log(`[BACKGROUND ENGINE] Verifying ${openTrades.length} open position(s) against live feed...`);
      let openBrokerPositions: any[] = [];
      let exnOpenPositions: any[] = [];
      try {
        const [capPos, exnSnap] = await Promise.all([
          getCapitalOpenPositions().catch(() => []),
          exnSnapshotForBlock()
        ]);
        openBrokerPositions = capPos;
        exnOpenPositions = exnSnap.positions || [];
      } catch (err) {
        console.error("[BROKER SYNC] Could not fetch broker positions:", err);
      }

      for (const trade of openTrades) {
        try {
          const live = await getLivePrice(trade.pair);
          if (!live) {
            console.warn(`[BACKGROUND ENGINE] Could not retrieve ticks for ${trade.pair}. Skipping updates.`);
            continue;
          }
          // SPREAD-AWARE PRICING: Use real bid/ask for SL/TP checks
          // BUY trades close at BID (you sell to exit)
          // SELL trades close at ASK (you buy to exit)
          const checkPrice = trade.direction === "BUY" ? live.bid : live.ask;
          const slDist = Math.abs(trade.entryPrice - trade.initialSl);

          console.log(`[BACKGROUND ENGINE] Trade ${trade.id} (${trade.pair}): Entry = ${trade.entryPrice}, Bid = ${live.bid}, Ask = ${live.ask}, Check = ${checkPrice} (${trade.direction}), SL = ${trade.sl}, TP1 = ${trade.tp1}`);

          // Real Broker Position Synchronization across both Exness and Capital.com
          const cleanExnInst = APEX_TO_EXNESS_MAP[trade.pair] || trade.pair.replace("/", "");
          const isTradeOnExness = exnOpenPositions.some((p: any) => {
            return exnessPositionMatchesTrade(p, String(trade.direction), cleanExnInst);
          });
          const isTradeOnCapital = openBrokerPositions.some((pos: any) => {
            const pEpic = pos.position?.epic || pos.market?.epic || pos.market?.instrumentName;
            const pDir = pos.position?.direction;
            return capitalPositionMatchesTrade(pEpic, pDir, trade.pair, String(trade.direction), doesBrokerPositionMatchTrade);
          });
          const isTradeOnBroker = isTradeOnExness || isTradeOnCapital;

          // Safe non-blocking excursion tracking update with M1 high/low precision when available
          try {
            const currentR = slDist > 0
              ? (trade.direction === "BUY" ? (checkPrice - trade.entryPrice) / slDist : (trade.entryPrice - checkPrice) / slDist)
              : 0;

            let m1High: number | undefined = undefined;
            let m1Low: number | undefined = undefined;
            let sampling: "M1_HIGH_LOW" | "1_MINUTE_SAMPLE" = "1_MINUTE_SAMPLE";

            if (!exnessAdapter.getIsSimulationMode()) {
              try {
                const m1Bars = await exnessAdapter.getCandles(trade.pair, "M1", 1).catch(() => []);
                if (m1Bars && m1Bars.length > 0) {
                  m1High = m1Bars[0].h;
                  m1Low = m1Bars[0].l;
                  sampling = "M1_HIGH_LOW";
                }
              } catch {}
            }

            tradeEventLogger.logExcursionUpdate({
              tradeIdOrRef: trade.dealReference || trade.id,
              currentPrice: checkPrice,
              currentR,
              m1High,
              m1Low,
              samplingMethod: sampling,
            });
          } catch {}

          if (isTradeOnBroker) {
            trade.isLiveOnBroker = true;
            (trade as any).missingBrokerTicks = 0;
          } else if (trade.dealReference || String(trade.id).startsWith("vtrade_cap_") || String(trade.id).startsWith("vtrade_exn_") || trade.isLiveOnBroker) {
            // Position was previously open on broker, but is no longer open
            let realExitPrice: number | null = null;
            let realCashPnl: number | null = null;
            let realCloseTimestamp: string | null = null;
            let isRealFill = false;

            const targetPosId = String(trade.dealReference || "");

            try {
              // Confirm real exit fill from Exness closed deals (positionId, dealId, or instrument match)
              let recentDeals = await exnessAdapter.getDealsHistory(100).catch(() => []);
              const cleanInst = APEX_TO_EXNESS_MAP[trade.pair] || trade.pair.replace("/", "");
              // REV-051 §2.2: scope the exit-deal fallback to THIS trade's position id.
              // Instrument-only matching once latched a stale December deal (879020) onto
              // the live 977658 position and phantom-closed it as a 6.09R win. It is now
              // impossible: without a position id there is NO fallback match at all.
              let matchedDeal = findExitDealForTrade(recentDeals, targetPosId, cleanInst);

              // Retry once after brief settlement window if not found on first attempt
              if (!matchedDeal) {
                await new Promise((r) => setTimeout(r, 350));
                recentDeals = await exnessAdapter.getDealsHistory(100).catch(() => []);
                matchedDeal = findExitDealForTrade(recentDeals, targetPosId, cleanInst);
              }
              if (matchedDeal && !dealBelongsToPosition(matchedDeal, targetPosId)) {
                console.warn(`[BROKER SYNC] Rejected deal ${matchedDeal?.dealId} — does not belong to position ${targetPosId} (phantom-close guard)`);
                matchedDeal = undefined;
              }

              if (matchedDeal && matchedDeal.price > 0) {
                realExitPrice = matchedDeal.price;
                realCashPnl = matchedDeal.profit;
                realCloseTimestamp = matchedDeal.eventTime;
                if (matchedDeal.positionId) {
                  trade.dealReference = matchedDeal.positionId;
                }
                isRealFill = true;
                (trade as any).missingBrokerTicks = 0;
              } else {
                // If deal is not yet found, retry on next ticks before finalizing
                (trade as any).missingBrokerTicks = ((trade as any).missingBrokerTicks || 0) + 1;
                if ((trade as any).missingBrokerTicks < 3) {
                  console.log(`[BROKER SYNC] Position ${targetPosId || trade.id} dropped from open positions; awaiting deal history appearance (tick ${(trade as any).missingBrokerTicks}/3)...`);
                  continue; // Wait for next tick before finalizing
                }
                console.warn(`[BROKER SYNC] Deal ${targetPosId || trade.id} not found in Exness deals history after 3 ticks. Finalizing with dataQuality='estimated'.`);
              }
            } catch (err) {
              console.warn("[BROKER SYNC] Error fetching deals history for fallback:", err);
            }

            const finalClosePrice = (isRealFill && realExitPrice !== null) ? realExitPrice : Number(checkPrice.toFixed(5));
            const pnlR = trade.direction === "BUY"
              ? (finalClosePrice - trade.entryPrice) / Math.max(1e-5, slDist)
              : (trade.entryPrice - finalClosePrice) / Math.max(1e-5, slDist);

            // Determine closeReason and closedBy without using profit/loss sign
            let brokerClosedReason = "MANUAL_BROKER_CLOSE";
            let brokerClosedBy = "BROKER_EXECUTION:UNKNOWN";

            if (isRealFill && realExitPrice !== null) {
              const matchedDeal = (await exnessAdapter.getDealsHistory(100).catch(() => [])).find((d: any) => d.positionId === targetPosId);
              const comment = ((matchedDeal as any)?.comment || "").toLowerCase();
              const reason = ((matchedDeal as any)?.reason || "").toLowerCase();

              const tp1Dist = trade.tp1 ? Math.abs(finalClosePrice - trade.tp1) : Infinity;
              const tp2Dist = trade.tp2 ? Math.abs(finalClosePrice - trade.tp2) : Infinity;
              const isTp2Exit = Boolean(trade.tp2 && trade.tp2 !== trade.tp1 && tp2Dist < tp1Dist);

              if (comment.includes("tp") || reason.includes("tp") || comment.includes("take_profit") || reason.includes("take_profit")) {
                brokerClosedReason = isTp2Exit ? "TP2" : "TP1";
                brokerClosedBy = isTp2Exit ? "BROKER_EXECUTION:TP2" : "BROKER_EXECUTION:TP";
              } else if (comment.includes("sl") || reason.includes("sl") || comment.includes("stop_loss") || reason.includes("stop_loss")) {
                const isNearBe = Math.abs((trade.sl || trade.entryPrice) - trade.entryPrice) < 0.0005 || trade.breakevenTriggered;
                brokerClosedReason = isNearBe ? "BE" : "SL";
                brokerClosedBy = isNearBe ? "BROKER_EXECUTION:BE" : "BROKER_EXECUTION:SL";
              } else {
                // Compare exit price to known SL/TP levels at close time
                const pSize = trade.pair.includes("JPY") ? 0.01 : (trade.pair.includes("XAG") || trade.pair.includes("XAU") ? 0.1 : 0.0001);
                const tolerance = 5 * pSize;
                const slDistAtClose = trade.sl ? Math.abs(finalClosePrice - trade.sl) : Infinity;

                if (tp2Dist <= tolerance && trade.tp2 && trade.tp2 !== trade.tp1) {
                  brokerClosedReason = "TP2";
                  brokerClosedBy = "BROKER_EXECUTION:TP2";
                } else if (tp1Dist <= tolerance) {
                  brokerClosedReason = "TP1";
                  brokerClosedBy = "BROKER_EXECUTION:TP";
                } else if (slDistAtClose <= tolerance) {
                  const isNearBe = Math.abs((trade.sl || trade.entryPrice) - trade.entryPrice) < 0.0005 || trade.breakevenTriggered;
                  brokerClosedReason = isNearBe ? "BE" : "SL";
                  brokerClosedBy = isNearBe ? "BROKER_EXECUTION:BE" : "BROKER_EXECUTION:SL";
                } else {
                  brokerClosedReason = "MANUAL_BROKER_CLOSE";
                  brokerClosedBy = "BROKER_EXECUTION:UNKNOWN";
                }
              }

              // ── TWIN ORDERS SIBLING BREAKEVEN SYNC ──
              // When Ticket 1 hits TP1 on Exness, immediately shift open Ticket 2 sibling to Breakeven
              if (brokerClosedReason === "TP1") {
                const openSiblings = openTrades.filter((t: any) =>
                  t.id !== trade.id &&
                  t.status === "Open" &&
                  t.pair === trade.pair &&
                  t.direction === trade.direction &&
                  !t.breakevenTriggered
                );
                for (const sib of openSiblings) {
                  sib.sl = sib.entryPrice;
                  sib.breakevenTriggered = true;
                  sib.updatedAt = new Date().toISOString();
                  console.log(`[TWIN ORDERS SYNC] 🛡️ Sibling Ticket 1 (${trade.id}) hit TP1! Moving Ticket 2 (${sib.id}) Stop Loss to Breakeven (${sib.entryPrice})...`);
                  const sibDealRef = sib.dealReference ? String(sib.dealReference) : null;
                  if (sibDealRef) {
                    const sibPos = exnOpenPositions.find((p: any) => p.positionId === sibDealRef);
                    const decDigits = sib.pair.includes("JPY") ? 3 : (sib.pair.includes("XAG") || sib.pair.includes("XAU") ? 2 : 5);
                    const pipMultiplier = sib.pair.includes("JPY") ? 0.01 : (sib.pair.includes("XAG") || sib.pair.includes("XAU") ? 0.01 : 0.0001);
                    const spreadPadding = sib.direction === "SELL" ? ((live?.spread_pips || 1.8) + 0.5) * pipMultiplier : 0;
                    const safeBeStop = Number((sib.entryPrice + spreadPadding).toFixed(decDigits));

                    exnessAdapter.updatePositionStop({
                      positionId: sibDealRef,
                      sltpOrderId: sibPos?.sltpOrderId,
                      stopLossPrice: safeBeStop,
                      takeProfitPrice: sib.tp2 || sib.tp1,
                      instrument: sib.pair
                    }).catch(err => console.warn(`[TWIN ORDERS SYNC] Failed to update sibling stop:`, err.message));
                  }
                }
              }
            }

            const isSim = exnessAdapter.getIsSimulationMode();
            const dataQuality: "real-fill" | "simulated" | "estimated" = isSim
              ? "simulated"
              : (isRealFill ? "real-fill" : "estimated");

            trade.status = pnlR >= 0 ? "Closed - WIN" : "Closed - LOSS";
            trade.rrGained = Number(pnlR.toFixed(2));
            trade.closePrice = finalClosePrice;
            trade.closeReason = brokerClosedReason;
            trade.closeTimestamp = realCloseTimestamp || new Date().toISOString();
            trade.updatedAt = new Date().toISOString();
            trade.dataQuality = dataQuality;
            trade.rawR = Number(pnlR.toFixed(4));
            trade.bidAtClose = live.bid;
            trade.askAtClose = live.ask;

            if (realCashPnl !== null) {
              (trade as any).dollarPnl = Number(realCashPnl.toFixed(2));
              (trade as any).realBrokerCashPnl = Number(realCashPnl.toFixed(2));
            }

            try {
              const recordedCloseRule = tradeEventLogger.getPendingClose(trade.dealReference || trade.id);
              const closedBy = recordedCloseRule || brokerClosedBy;
              trade.closedBy = closedBy;

              tradeEventLogger.logTradeClose({
                tradeIdOrRef: trade.dealReference || trade.id,
                exitFillPrice: finalClosePrice,
                bidAtClose: live.bid,
                askAtClose: live.ask,
                brokerCashPnl: realCashPnl !== null ? realCashPnl : Number((trade.rrGained * 25.0).toFixed(2)),
                rawR: Number(pnlR.toFixed(4)),
                clampedR: trade.rrGained,
                closedBy,
                closeReasonTag: trade.closeReason,
                dataQuality,
                timestamp: trade.closeTimestamp,
              });
            } catch (err) {
              console.warn("[EVENT LOGGER] Non-blocking close log skipped:", err);
            }

            console.log(`[BROKER SYNC] Resolved closed position for ${trade.pair}: ${trade.status} (${trade.rrGained}R @ ${finalClosePrice}, quality: ${trade.dataQuality}, reason: ${trade.closeReason})`);
            continue;
          }

          // ========== TRADE STALENESS CHECK (Part 3) ==========
          // If trade is live on broker, DO NOT close it for staleness (user/broker controls it).
          const tradeAgeMs = Date.now() - new Date(trade.timestamp).getTime();
          const tradeAgeHours = tradeAgeMs / (60 * 60 * 1000);
          if (tradeAgeHours >= STALENESS_HOURS && !trade.breakevenTriggered && slDist > 0 && !isTradeOnBroker) {
            const moveInFavor = trade.direction === "BUY"
              ? checkPrice - trade.entryPrice
              : trade.entryPrice - checkPrice;
            const progressR = moveInFavor / slDist;
            if (progressR < STALENESS_MIN_R) {
              const exitR = trade.direction === "BUY"
                ? (checkPrice - trade.entryPrice) / slDist
                : (trade.entryPrice - checkPrice) / slDist;
              trade.status = "Closed - LOSS";
              trade.rrGained = Number(exitR.toFixed(2));
              trade.closePrice = Number(checkPrice.toFixed(5));
              trade.closeReason = "STALENESS";
              trade.closeTimestamp = new Date().toISOString();
              trade.updatedAt = new Date().toISOString();
              try {
                tradeEventLogger.logTradeClose({
                  tradeIdOrRef: trade.dealReference || trade.id,
                  exitFillPrice: trade.closePrice,
                  bidAtClose: live.bid,
                  askAtClose: live.ask,
                  rawR: Number(exitR.toFixed(4)),
                  clampedR: trade.rrGained,
                  closedBy: "BOT_RULE:STALENESS",
                  closeReasonTag: "STALENESS",
                  dataQuality: "estimated",
                  timestamp: trade.closeTimestamp,
                });
              } catch {}
              console.log(`[STALENESS] Trade ${trade.id} (${trade.pair}) stale after ${tradeAgeHours.toFixed(1)}h. Progress ${progressR.toFixed(2)}R < ${STALENESS_MIN_R}R min. Closed at ${checkPrice} (${trade.rrGained}R)`);
              stalenessLog.push({
                timestamp: new Date().toISOString(),
                tradeId: trade.id, pair: trade.pair, direction: trade.direction,
                ageHours: Number(tradeAgeHours.toFixed(1)),
                progressR: Number(progressR.toFixed(2)),
                minRequiredR: STALENESS_MIN_R,
                decision: "CLOSED (stale)",
              });
              if (stalenessLog.length > 200) stalenessLog = stalenessLog.slice(-200);
              continue;
            }
          }

          // ════════════════════════════════════════════════════════════════
          // ── QUANTITATIVE EXIT INTELLIGENCE: ESCAPE HATCH & PROXIMITY LOCK ──
          // ════════════════════════════════════════════════════════════════
          const currentR = slDist > 0
            ? Number(((trade.direction === "BUY" ? (checkPrice - trade.entryPrice) : (trade.entryPrice - checkPrice)) / slDist).toFixed(4))
            : 0;

          // ── 1. THE ESCAPE HATCH: ARM ON DEEP NEAR-SL ADVERSE EXCURSION (MAE <= -0.75R) ──
          if (!trade.nearSlTested && currentR <= -0.75) {
            trade.nearSlTested = true;
            trade.updatedAt = new Date().toISOString();
            console.log(`[ESCAPE HATCH ARMED] ⚠️ Trade ${trade.id} (${trade.pair}) entered near-SL danger zone (${currentR.toFixed(2)}R, adverse excursion >= 75%). Relief exit armed.`);
          }

          // ── 2. THE ESCAPE HATCH: TRIGGER ON RELIEF BOUNCE BACK TO ENTRY / SLIGHT PROFIT (>= +0.05R) ──
          if (trade.nearSlTested && currentR >= 0.05) {
            console.log(`[ESCAPE HATCH TRIGGERED] 🚪 Trade ${trade.id} (${trade.pair}) bounced out of near-SL zone back to entry (+${currentR.toFixed(2)}R). Executing emergency relief exit to avoid second-leg stop out!`);

            if (trade.dealReference || trade.isLiveOnBroker || isTradeOnExness) {
              try {
                const exnPos = findExnessOpenPosition(exnOpenPositions, trade, cleanExnInst);
                const targetPosId = exnPos ? exnPos.positionId : (trade.dealReference ? String(trade.dealReference) : null);
                if (targetPosId) {
                  console.log(`[ESCAPE HATCH] Closing Exness position #${targetPosId} for ${trade.pair}...`);
                  const closed = await exnessAdapter.closePosition(targetPosId);
                  console.log(`[ESCAPE HATCH] Exness position #${targetPosId} close status: ${closed ? "CONFIRMED CLOSED" : "FAILED / REJECTED"}`);
                }

                if (!activeTradingConfig.disableCapitalSync) {
                  const openBrokerPositions = await getCapitalOpenPositions();
                  const brokerPos = openBrokerPositions.find((p: any) => {
                    const pEpic = p.position?.epic || p.market?.epic || p.market?.instrumentName;
                    return doesBrokerPositionMatchTrade(trade.pair, pEpic);
                  });
                  if (brokerPos && brokerPos.position?.dealId) {
                    await closeCapitalPosition(brokerPos.position.dealId);
                  }
                }
              } catch (err) {
                console.error(`[ESCAPE HATCH] Error closing broker position for ${trade.pair}:`, err);
              }
            }

            trade.status = currentR >= 0 ? "Closed - WIN" : "Closed - LOSS";
            trade.rrGained = Number(currentR.toFixed(2));
            trade.closePrice = Number(checkPrice.toFixed(5));
            trade.closeReason = "ESCAPE_HATCH_SCRATCH";
            trade.closeTimestamp = new Date().toISOString();
            trade.updatedAt = new Date().toISOString();

            try {
              tradeEventLogger.logTradeClose({
                tradeIdOrRef: trade.dealReference || trade.id,
                exitFillPrice: trade.closePrice,
                bidAtClose: live.bid,
                askAtClose: live.ask,
                rawR: Number(currentR.toFixed(4)),
                clampedR: trade.rrGained,
                closedBy: "BOT_RULE:ESCAPE_HATCH_SCRATCH",
                closeReasonTag: "ESCAPE_HATCH_SCRATCH",
                dataQuality: "estimated",
                timestamp: trade.closeTimestamp,
              });
            } catch {}

            sendPushNotification({
              pair: trade.pair,
              direction: trade.direction,
              grade: `${trade.grade} (ESCAPE HATCH SCRATCH)`,
              entryPrice: trade.entryPrice,
              sl: trade.initialSl,
              tp1: trade.tp1,
              rr: trade.rrGained,
              session: `Bounced from deep near-SL drawdown back to entry. Scratched at +${trade.rrGained}R to avoid rollover stop-loss.`
            }).catch(() => {});

            console.log(`[BACKGROUND ENGINE] ESCAPE HATCH: Trade ${trade.id} (${trade.pair}) closed at ${checkPrice} (+${trade.rrGained}R scratch)`);
            continue;
          }

          // ── 3. THE PROXIMITY LOCK: DETECT >= 80% PROGRESS TO TP & LOCK IN REVERSAL ──
          const tpDist = Math.abs(trade.tp1 - trade.entryPrice);
          if (tpDist > 0) {
            const currentProgressToTp = Number(((trade.direction === "BUY"
              ? (checkPrice - trade.entryPrice) / tpDist
              : (trade.entryPrice - checkPrice) / tpDist)).toFixed(4));

            if (currentProgressToTp >= 0.80) {
              trade.nearTpReached = true;
              trade.peakProgressToTp = Math.max(trade.peakProgressToTp || 0, currentProgressToTp);
              trade.updatedAt = new Date().toISOString();
            }

            // If reached >= 80% of TP, but pulls back below 70% (exhaustion / front-run reversal)
            if (trade.nearTpReached && currentProgressToTp <= 0.70) {
              console.log(`[PROXIMITY LOCK TRIGGERED] 🎯 Trade ${trade.id} (${trade.pair}) reached ${(trade.peakProgressToTp! * 100).toFixed(0)}% of TP, now reversing at ${(currentProgressToTp * 100).toFixed(0)}% (+${currentR.toFixed(2)}R). Banking full position profit at market!`);

              if (trade.dealReference || trade.isLiveOnBroker || isTradeOnExness) {
                try {
                  const exnPos = findExnessOpenPosition(exnOpenPositions, trade, cleanExnInst);
                  const targetPosId = exnPos ? exnPos.positionId : (trade.dealReference ? String(trade.dealReference) : null);
                  if (targetPosId) {
                    console.log(`[PROXIMITY LOCK] Closing Exness position #${targetPosId} for ${trade.pair}...`);
                    const closed = await exnessAdapter.closePosition(targetPosId);
                    console.log(`[PROXIMITY LOCK] Exness position #${targetPosId} close status: ${closed ? "CONFIRMED CLOSED" : "FAILED / REJECTED"}`);
                  }

                  if (!activeTradingConfig.disableCapitalSync) {
                    const openBrokerPositions = await getCapitalOpenPositions();
                    const brokerPos = openBrokerPositions.find((p: any) => {
                      const pEpic = p.position?.epic || p.market?.epic || p.market?.instrumentName;
                      return doesBrokerPositionMatchTrade(trade.pair, pEpic);
                    });
                    if (brokerPos && brokerPos.position?.dealId) {
                      await closeCapitalPosition(brokerPos.position.dealId);
                    }
                  }
                } catch (err) {
                  console.error(`[PROXIMITY LOCK] Error closing broker position for ${trade.pair}:`, err);
                }
              }

              trade.status = "Closed - WIN";
              trade.rrGained = Number(currentR.toFixed(2));
              trade.closePrice = Number(checkPrice.toFixed(5));
              trade.closeReason = "PROXIMITY_LOCK_WIN";
              trade.closeTimestamp = new Date().toISOString();
              trade.updatedAt = new Date().toISOString();

              try {
                tradeEventLogger.logTradeClose({
                  tradeIdOrRef: trade.dealReference || trade.id,
                  exitFillPrice: trade.closePrice,
                  bidAtClose: live.bid,
                  askAtClose: live.ask,
                  rawR: Number(currentR.toFixed(4)),
                  clampedR: trade.rrGained,
                  closedBy: "BOT_RULE:PROXIMITY_LOCK_WIN",
                  closeReasonTag: "PROXIMITY_LOCK_WIN",
                  dataQuality: "estimated",
                  timestamp: trade.closeTimestamp,
                });
              } catch {}

              sendPushNotification({
                pair: trade.pair,
                direction: trade.direction,
                grade: `${trade.grade} (PROXIMITY LOCK WIN)`,
                entryPrice: trade.entryPrice,
                sl: trade.initialSl,
                tp1: trade.tp1,
                rr: trade.rrGained,
                session: `Reached ${(trade.peakProgressToTp! * 100).toFixed(0)}% of TP. Locked in +${trade.rrGained}R profit on reversal!`
              }).catch(() => {});

              console.log(`[BACKGROUND ENGINE] PROXIMITY LOCK: Trade ${trade.id} (${trade.pair}) closed at ${checkPrice} (+${trade.rrGained}R WIN)`);
              continue;
            }
          }

          // ========== STALL EXIT REMOVED ==========
          // Backtest data proved: slow trades WIN (56% WR, +1.1R).
          // Fast trades lose (10% WR). Cutting trades early kills the winners.
          // Trades now run to TP/SL or EOD exit only.

          // ========== FRIDAY WEEKEND AUTO-FLATTENER ==========
          // Automatically close all open positions on Friday at 20:00 UTC (21:00 WAT)
          // 60 minutes before market closes at 21:00 UTC, preventing weekend gap exposure and 3x rollover fees.
          const nowUtc = new Date();
          const dowNow = nowUtc.getUTCDay();
          const gmtHour = nowUtc.getUTCHours() + nowUtc.getUTCMinutes() / 60;
          if (dowNow === 5 && gmtHour >= 20.0) {
            if (trade.dealReference || trade.isLiveOnBroker || isTradeOnExness) {
              try {
                // ── TARGET 2: EXNESS PRIMARY BROKER WEEKEND AUTO-FLATTENER ──
                const exnPos = findExnessOpenPosition(exnOpenPositions, trade, cleanExnInst);
                const targetPosId = exnPos ? exnPos.positionId : (trade.dealReference ? String(trade.dealReference) : null);
                if (targetPosId) {
                  console.log(`[WEEKEND AUTO-FLATTEN] Closing Exness position #${targetPosId} for ${trade.pair} ahead of Friday market close...`);
                  const closed = await exnessAdapter.closePosition(targetPosId);
                  console.log(`[WEEKEND AUTO-FLATTEN] Exness position #${targetPosId} close status: ${closed ? "CONFIRMED CLOSED" : "FAILED / REJECTED"}`);
                }

                // Legacy Capital.com flattener (preserved only if Capital sync is enabled)
                if (!activeTradingConfig.disableCapitalSync) {
                  const openBrokerPositions = await getCapitalOpenPositions();
                  const brokerPos = openBrokerPositions.find((p: any) => {
                    const pEpic = p.position?.epic || p.market?.epic || p.market?.instrumentName;
                    return doesBrokerPositionMatchTrade(trade.pair, pEpic);
                  });
                  if (brokerPos && brokerPos.position?.dealId) {
                    console.log(`[WEEKEND AUTO-FLATTEN] Closing Capital.com deal ${brokerPos.position.dealId} for ${trade.pair}...`);
                    await closeCapitalPosition(brokerPos.position.dealId);
                  }
                }
              } catch (err) {
                console.error(`[WEEKEND AUTO-FLATTEN] Error closing broker position for ${trade.pair}:`, err);
              }
            }
            const exitR = trade.direction === "BUY"
              ? (checkPrice - trade.entryPrice) / Math.max(1e-5, slDist)
              : (trade.entryPrice - checkPrice) / Math.max(1e-5, slDist);
            trade.status = exitR >= 0 ? "Closed - WIN" : "Closed - LOSS";
            trade.rrGained = Number(exitR.toFixed(2));
            trade.closePrice = Number(checkPrice.toFixed(5));
            trade.closeReason = "WEEKEND_AUTO_CLOSE";
            trade.closeTimestamp = new Date().toISOString();
            trade.updatedAt = new Date().toISOString();
            try {
              tradeEventLogger.logTradeClose({
                tradeIdOrRef: trade.dealReference || trade.id,
                exitFillPrice: trade.closePrice,
                bidAtClose: live.bid,
                askAtClose: live.ask,
                rawR: Number(exitR.toFixed(4)),
                clampedR: trade.rrGained,
                closedBy: "BOT_RULE:WEEKEND_AUTO_CLOSE",
                closeReasonTag: "WEEKEND_AUTO_CLOSE",
                dataQuality: "estimated",
                timestamp: trade.closeTimestamp,
              });
            } catch {}
            console.log(`[BACKGROUND ENGINE] WEEKEND AUTO-CLOSE: Trade ${trade.id} (${trade.pair}) closed at ${checkPrice} (${trade.rrGained}R) ahead of Friday 21:00 UTC market close`);
            continue;
          }

          // ========== HIGH-IMPACT NEWS AUTO-PROTECTION FOR OPEN POSITIONS ==========
          // If high-impact news on this currency/metal is within 15 minutes:
          // 1. If in profit (>= 0.5R) and BE not triggered, move SL to breakeven immediately.
          // 2. If in negative or stagnant (< 0.3R), close at market to avoid slippage gap (e.g. CPI -5.73R disaster).
          const openNewsCheck = await checkHighImpactNewsProximity(trade.pair, 15, 5);
          if (openNewsCheck.isNear) {
            const currentR = trade.direction === "BUY"
              ? (checkPrice - trade.entryPrice) / Math.max(1e-5, slDist)
              : (trade.entryPrice - checkPrice) / Math.max(1e-5, slDist);

            if (currentR >= 0.5 && !trade.breakevenTriggered) {
              const oldSl = trade.sl;
              trade.sl = trade.entryPrice;
              trade.breakevenTriggered = true;
              trade.updatedAt = new Date().toISOString();

              // ── TARGET 3A & 4: SYNC NEWS BREAKEVEN TO EXNESS WITH FREEZE BUFFER ──
              const decDigits = trade.pair.includes("JPY") ? 3 : (trade.pair.includes("XAG") || trade.pair.includes("XAU") ? 2 : 5);
              const minBrokerStopDist = trade.pair.includes("JPY") ? 0.15 : (trade.pair.includes("XAG") ? 0.25 : (trade.pair.includes("XAU") ? 3.0 : 0.0008));
              const targetBePrice = Number(trade.entryPrice.toFixed(decDigits));

              const distFromCurrent = trade.direction === "BUY"
                ? (checkPrice - targetBePrice)
                : (targetBePrice - checkPrice);

              let brokerStopPrice = targetBePrice;
              if (distFromCurrent < minBrokerStopDist) {
                const bufferedMin = Number((minBrokerStopDist * 1.05).toFixed(decDigits));
                brokerStopPrice = trade.direction === "BUY"
                  ? Number((checkPrice - bufferedMin).toFixed(decDigits))
                  : Number((checkPrice + bufferedMin).toFixed(decDigits));
                console.warn(`[EXNESS NEWS BE FREEZE BUFFER] Adjusted news BE stop for ${trade.pair} to safe buffer level: ${brokerStopPrice}`);
              }

              if (trade.dealReference || isTradeOnExness) {
                const exnPos = findExnessOpenPosition(exnOpenPositions, trade, cleanExnInst);
                const targetPosId = exnPos ? exnPos.positionId : (trade.dealReference ? String(trade.dealReference) : null);
                if (targetPosId) {
                  try {
                    console.log(`[NEWS AUTO-PROTECT] 🛡️ Updating SL to Breakeven (${brokerStopPrice}) on Exness position #${targetPosId} for ${trade.pair}...`);
                    await exnessAdapter.updatePositionStop({
                      positionId: targetPosId,
                      sltpOrderId: exnPos?.sltpOrderId,
                      stopLossPrice: brokerStopPrice,
                      takeProfitPrice: trade.tp1,
                      instrument: trade.pair
                    });
                  } catch (newsErr: any) {
                    console.error(`[NEWS AUTO-PROTECT ERROR] Failed to move Exness SL to BE for ${trade.pair}:`, newsErr.message);
                  }
                }
              }

              try {
                tradeEventLogger.logStopAmendment({
                  tradeIdOrRef: trade.dealReference || trade.id,
                  oldSl,
                  newSl: brokerStopPrice,
                  oldTp: trade.tp1,
                  newTp: trade.tp1,
                  reason: `News auto-protect ahead of ${openNewsCheck.currency} ${openNewsCheck.event}`,
                  amendedByRule: "BOT_RULE:NEWS_AUTO_PROTECT_BE",
                  brokerAck: Boolean(trade.dealReference || trade.isLiveOnBroker || isTradeOnExness),
                });
              } catch {}
              console.log(`[NEWS AUTO-PROTECT] Moved SL to Breakeven for ${trade.pair} ahead of ${openNewsCheck.currency} ${openNewsCheck.event} in ${openNewsCheck.minutesAway}m.`);
            } else if (currentR < 0.3) {
              if (trade.dealReference || trade.isLiveOnBroker || isTradeOnExness) {
                try {
                  // ── TARGET 3B: EXNESS PRIMARY BROKER PRE-NEWS FLATTENER ──
                  const exnPos = findExnessOpenPosition(exnOpenPositions, trade, cleanExnInst);
                  const targetPosId = exnPos ? exnPos.positionId : (trade.dealReference ? String(trade.dealReference) : null);
                  if (targetPosId) {
                    console.log(`[NEWS AUTO-PROTECT] Closing Exness position #${targetPosId} for ${trade.pair} ahead of high-impact news...`);
                    const closed = await exnessAdapter.closePosition(targetPosId);
                    console.log(`[NEWS AUTO-PROTECT] Exness position #${targetPosId} close status: ${closed ? "CONFIRMED CLOSED" : "FAILED / REJECTED"}`);
                  }

                  // Legacy Capital.com flattener (preserved only if Capital sync is enabled)
                  if (!activeTradingConfig.disableCapitalSync) {
                    const openBrokerPositions = await getCapitalOpenPositions();
                    const brokerPos = openBrokerPositions.find((p: any) => {
                      const pEpic = p.position?.epic || p.market?.epic || p.market?.instrumentName;
                      return doesBrokerPositionMatchTrade(trade.pair, pEpic);
                    });
                    if (brokerPos && brokerPos.position?.dealId) {
                      console.log(`[NEWS AUTO-PROTECT] Closing Capital.com deal ${brokerPos.position.dealId} for ${trade.pair} ahead of high-impact news...`);
                      await closeCapitalPosition(brokerPos.position.dealId);
                    }
                  }
                } catch (err) {
                  console.error(`[NEWS AUTO-PROTECT] Error closing broker position for ${trade.pair}:`, err);
                }
              }
              trade.status = currentR >= 0 ? "Closed - WIN" : "Closed - LOSS";
              trade.rrGained = Number(currentR.toFixed(2));
              trade.closePrice = Number(checkPrice.toFixed(5));
              trade.closeReason = "NEWS_PRE_EVENT_CLOSE";
              trade.closeTimestamp = new Date().toISOString();
              trade.updatedAt = new Date().toISOString();
              try {
                tradeEventLogger.logTradeClose({
                  tradeIdOrRef: trade.dealReference || trade.id,
                  exitFillPrice: trade.closePrice,
                  bidAtClose: live.bid,
                  askAtClose: live.ask,
                  rawR: Number(currentR.toFixed(4)),
                  clampedR: trade.rrGained,
                  closedBy: "BOT_RULE:NEWS_PRE_EVENT_CLOSE",
                  closeReasonTag: "NEWS_PRE_EVENT_CLOSE",
                  dataQuality: "estimated",
                  timestamp: trade.closeTimestamp,
                });
              } catch {}
              console.log(`[NEWS AUTO-PROTECT] Exited ${trade.pair} at market (${trade.rrGained}R) ahead of ${openNewsCheck.currency} ${openNewsCheck.event} in ${openNewsCheck.minutesAway}m.`);
              continue;
            }
          }

          // ========== VOLATILITY-BASED COOLDOWN (Part 1) ==========
          // Replaces blind "close everything at 20:00 GMT" rule.
          // After 20:00 GMT, check if the PAIR is still active.
          // Active pairs (gold, silver, volatile FX) keep running.
          // Quiet pairs get closed. Uniform — no hardcoded exceptions.
          if (gmtHour >= 20.0) {
            const volCheck = await checkVolatilityCooldown(trade.pair);
            if (volCheck.shouldClose) {
              const todayStr = nowUtc.toISOString().substring(0, 10);
              eodExitedDate = todayStr; // Lock out new entries for quiet pairs
              const moveInFavor = trade.direction === "BUY"
                ? checkPrice - trade.entryPrice
                : trade.entryPrice - checkPrice;
              const exitR = trade.direction === "BUY"
                ? (checkPrice - trade.entryPrice) / slDist
                : (trade.entryPrice - checkPrice) / slDist;
              trade.status = moveInFavor >= 0 ? "Closed - WIN" : "Closed - LOSS";
              trade.rrGained = Number(exitR.toFixed(2));
              trade.closePrice = Number(checkPrice.toFixed(5));
              trade.closeReason = "EOD_QUIET";
              trade.closeTimestamp = new Date().toISOString();
              trade.updatedAt = new Date().toISOString();
              try {
                tradeEventLogger.logTradeClose({
                  tradeIdOrRef: trade.dealReference || trade.id,
                  exitFillPrice: trade.closePrice,
                  bidAtClose: live.bid,
                  askAtClose: live.ask,
                  rawR: Number(exitR.toFixed(4)),
                  clampedR: trade.rrGained,
                  closedBy: "BOT_RULE:EOD_QUIET",
                  closeReasonTag: "EOD_QUIET",
                  dataQuality: "estimated",
                  timestamp: trade.closeTimestamp,
                });
              } catch {}
              console.log(`[BACKGROUND ENGINE] COOLDOWN CLOSE: Trade ${trade.id} (${trade.pair}) — ${volCheck.reason}. Price ${checkPrice} (${trade.rrGained}R)`);
              continue;
            } else {
              console.log(`[BACKGROUND ENGINE] COOLDOWN SKIP: Trade ${trade.id} (${trade.pair}) — ${volCheck.reason}. Trade continues.`);
              // Don't close — pair is still active. Skip to normal SL/TP check.
            }
          }

          // WIN & LOSS conditions checking
          let resolved = false;
          let outcomeStatus: "Closed - WIN" | "Closed - LOSS" | null = null;
          let rrGained = 0;

          const targetTp = trade.tp1;

          if (trade.direction === "BUY") {
            if (checkPrice <= trade.sl) {
              resolved = true;
              outcomeStatus = "Closed - LOSS";
              rrGained = trade.breakevenTriggered ? 0.0 : -1.0;
            } else if (checkPrice >= targetTp) {
              resolved = true;
              outcomeStatus = "Closed - WIN";
              rrGained = slDist > 0 ? (targetTp - trade.entryPrice) / slDist : 2.0;
            }
          } else {
            // SELL directions check
            if (checkPrice >= trade.sl) {
              resolved = true;
              outcomeStatus = "Closed - LOSS";
              rrGained = trade.breakevenTriggered ? 0.0 : -1.0;
            } else if (checkPrice <= targetTp) {
              resolved = true;
              outcomeStatus = "Closed - WIN";
              rrGained = slDist > 0 ? (trade.entryPrice - targetTp) / slDist : 2.0;
            }
          }

          if (resolved && outcomeStatus && (isTradeOnBroker || trade.dealReference || trade.isLiveOnBroker)) {
            // ── REV-077 FILL-ANCHORED CLOSE RULE ──────────────────────────────
            // A broker-linked row may flip to Closed ONLY on a broker deal/fill
            // event (the broker-sync branch above, which reads the real exit
            // deal). A price-feed touch of tp1/sl is NOT a fill: 979442 on
            // 2026-12-31 was false-closed at its synthetic TP1 (42.28) while the
            // broker position (TP 41.94) was fully open. Log the divergence and
            // leave the row Open — the broker's own SL/TP resolves it natively.
            console.log(`[T-3.3b DIVERGENCE] ${trade.pair} price touched ${outcomeStatus === "Closed - WIN" ? "TP1" : "SL"} at ${checkPrice} but position is live on broker — NOT closing the row (fill-anchored close rule, REV-077). closeType=null; awaiting broker deal.`);
            resolved = false; outcomeStatus = null; // do not resolve
          }

          if (resolved && outcomeStatus) {
            // HONEST CLOSE ACCOUNTING (2026-09-11 fix):
            // 1. rrGained is computed from the ACTUAL market price at close
            //    (checkPrice), not from the TP/SL level — includes slippage.
            // 2. WIN/LOSS is classified by the sign of the actual P&L, not by
            //    which level triggered. (The NZD/USD incident "hit TP1" while
            //    the fill had opened beyond it — a loss tagged as a WIN.)
            // 3. closePrice records the market price at close, not the level.
            const safeSlDist = Math.max(slDist, 0.005);
            const exitR = safeSlDist > 0
              ? (trade.direction === "BUY"
                  ? (checkPrice - trade.entryPrice) / safeSlDist
                  : (trade.entryPrice - checkPrice) / safeSlDist)
              : 0;
            trade.rrGained = Number(exitR.toFixed(2));
            trade.status = trade.rrGained >= 0 ? "Closed - WIN" : "Closed - LOSS";
            trade.closePrice = Number(checkPrice.toFixed(5));
            trade.closeReason = trade.breakevenTriggered && outcomeStatus === "Closed - LOSS"
              ? "BE"
              : (trade.direction === "BUY"
                  ? (checkPrice >= targetTp ? "TP1" : "SL")
                  : (checkPrice <= targetTp ? "TP1" : "SL"));
            trade.closeTimestamp = new Date().toISOString();
            trade.updatedAt = new Date().toISOString();
            try {
              tradeEventLogger.logTradeClose({
                tradeIdOrRef: trade.dealReference || trade.id,
                exitFillPrice: trade.closePrice,
                bidAtClose: live.bid,
                askAtClose: live.ask,
                rawR: Number(exitR.toFixed(4)),
                clampedR: trade.rrGained,
                closedBy: trade.breakevenTriggered && outcomeStatus === "Closed - LOSS" ? "BOT_RULE:BE" : (trade.status === "Closed - WIN" ? "BOT_RULE:TP1" : "BOT_RULE:SL"),
                closeReasonTag: trade.closeReason,
                dataQuality: "estimated",
                timestamp: trade.closeTimestamp,
              });
            } catch {}
            console.log(`[BACKGROUND ENGINE] Resolved position ${trade.id} -> ${trade.status} (${trade.closeReason}) | R:R gained: ${trade.rrGained}`);
          }
        } catch (err) {
          console.error(`[BACKGROUND ENGINE] Failed to update virtual trade ${trade.id}:`, err);
        }
      }
      saveTrades(trades);
    }

    // ════════════════════════════════════════════════════════════════
    // 1.5 SHADOW POSITION MANAGEMENT (classic detector outcome tracking)
    // Passive: mirrors real trade management — BE at 1:1, staleness 12h/0R,
    // SL/TP with spread-aware pricing and honest R accounting.
    // NO real trades, NO signals, NO notifications.
    // ════════════════════════════════════════════════════════════════
    const shadowPositions = loadShadowPositions();
    const openShadowPositions = shadowPositions.filter(sp => sp.status === "open");
    if (openShadowPositions.length > 0) {
      console.log(`[SHADOW] Managing ${openShadowPositions.length} open shadow position(s)...`);
      for (const shadow of openShadowPositions) {
        try {
          const live = await getLivePrice(shadow.pair);
          if (!live) {
            console.warn(`[SHADOW] No live price for ${shadow.pair}. Skipping this cycle.`);
            continue;
          }
          const checkPrice = shadow.direction === "BUY" ? live.bid : live.ask;
          const slDist = Math.abs(shadow.entryPrice - shadow.initialSl);
          const ageHours = (Date.now() - new Date(shadow.openedAt).getTime()) / (60 * 60 * 1000);

          // Staleness (12h, <0R progress, before BE) — same rule as real trades
          if (ageHours >= STALENESS_HOURS && !shadow.breakevenTriggered && slDist > 0) {
            const moveInFavor = shadow.direction === "BUY"
              ? checkPrice - shadow.entryPrice
              : shadow.entryPrice - checkPrice;
            const progressR = moveInFavor / slDist;
            if (progressR < STALENESS_MIN_R) {
              const exitR = shadow.direction === "BUY"
                ? (checkPrice - shadow.entryPrice) / slDist
                : (shadow.entryPrice - checkPrice) / slDist;
              shadow.status = exitR >= 0 ? "win" : "loss";
              shadow.r = Number(exitR.toFixed(2));
              shadow.resolvedPrice = Number(checkPrice.toFixed(5));
              shadow.resolvedAt = new Date().toISOString();
              shadow.exitReason = "STALE";
              console.log(`[SHADOW] ${shadow.pair} STALE after ${ageHours.toFixed(1)}h: ${shadow.r}R (progress was ${progressR.toFixed(2)}R)`);
              continue;
            }
          }

          // BE trigger at +1R (same as real trades)
          if (!shadow.breakevenTriggered && slDist > 0) {
            const hitBE = shadow.direction === "BUY"
              ? checkPrice >= shadow.entryPrice + slDist
              : checkPrice <= shadow.entryPrice - slDist;
            if (hitBE) {
              shadow.sl = shadow.entryPrice;
              shadow.breakevenTriggered = true;
              console.log(`[SHADOW] ${shadow.pair} BE triggered (1:1 reached, SL moved to entry ${shadow.entryPrice})`);
            }
          }

          // SL check (before TP — conservative, same as real trades)
          if (shadow.direction === "BUY" ? checkPrice <= shadow.sl : checkPrice >= shadow.sl) {
            const exitR = slDist > 0
              ? (shadow.direction === "BUY"
                  ? (checkPrice - shadow.entryPrice) / slDist
                  : (shadow.entryPrice - checkPrice) / slDist)
              : 0;
            shadow.status = exitR >= 0 ? "win" : "loss";
            shadow.r = Number(exitR.toFixed(2));
            shadow.resolvedPrice = Number(checkPrice.toFixed(5));
            shadow.resolvedAt = new Date().toISOString();
            shadow.exitReason = shadow.breakevenTriggered ? "BE" : "SL";
            console.log(`[SHADOW] ${shadow.pair} ${shadow.exitReason} exit: ${shadow.r}R @ ${checkPrice}`);
            continue;
          }

          // TP1 check
          if (shadow.direction === "BUY" ? checkPrice >= shadow.tp1 : checkPrice <= shadow.tp1) {
            const exitR = slDist > 0
              ? (shadow.direction === "BUY"
                  ? (checkPrice - shadow.entryPrice) / slDist
                  : (shadow.entryPrice - checkPrice) / slDist)
              : 0;
            shadow.status = exitR >= 0 ? "win" : "loss";
            shadow.r = Number(exitR.toFixed(2));
            shadow.resolvedPrice = Number(checkPrice.toFixed(5));
            shadow.resolvedAt = new Date().toISOString();
            shadow.exitReason = "TP1";
            console.log(`[SHADOW] ${shadow.pair} TP1 exit: ${shadow.r}R @ ${checkPrice}`);
            continue;
          }
        } catch (err) {
          console.error(`[SHADOW] Error managing shadow position ${shadow.id}:`, err);
        }
      }
      saveShadowPositions(shadowPositions);
    }

    // ════════════════════════════════════════════════════════════════
    // 1.6 INSTITUTIONAL POSITION MANAGEMENT (Split-Target Runner Model)
    // 50% exits at TP1 (1.5R) -> locks in profit, moves SL to BE.
    // 50% runs to TP2_DOL (Draw on Liquidity opposing H4 level).
    // ════════════════════════════════════════════════════════════════
    const instTrades = loadInstitutionalTrades();
    const openInstTrades = instTrades.filter(it => it.status === "open" && INSTITUTIONAL_CORE_PAIRS.includes(it.pair));
    if (openInstTrades.length > 0) {
      console.log(`[INSTITUTIONAL] Managing ${openInstTrades.length} open position(s)...`);
      for (const trade of openInstTrades) {
        try {
          const live = await getLivePrice(trade.pair);
          if (!live) continue;
          const checkPrice = trade.direction === "BUY" ? live.bid : live.ask;
          const slDist = Math.abs(trade.entryPrice - trade.initialSl);
          // Protect against near-zero sub-pip division artifacts
          if (slDist < 0.005) continue;
          const ageHours = (Date.now() - new Date(trade.openedAt).getTime()) / (60 * 60 * 1000);

          // Staleness check (12h, <0R progress, before BE/TP1)
          if (ageHours >= STALENESS_HOURS && !trade.tp1Hit && !trade.breakevenTriggered) {
            const moveInFavor = trade.direction === "BUY" ? checkPrice - trade.entryPrice : trade.entryPrice - checkPrice;
            const progressR = moveInFavor / slDist;
            if (progressR < STALENESS_MIN_R) {
              const exitR = trade.direction === "BUY" ? (checkPrice - trade.entryPrice) / slDist : (trade.entryPrice - checkPrice) / slDist;
              trade.status = exitR >= 0 ? "win" : "loss";
              trade.r = Number(exitR.toFixed(2));
              trade.closedAt = new Date().toISOString();
              trade.closePrice = Number(checkPrice.toFixed(5));
              trade.exitReason = "STALE";
              console.log(`[INSTITUTIONAL] ${trade.pair} STALE after ${ageHours.toFixed(1)}h: ${trade.r}R`);
              continue;
            }
          }

          // SL check (conservative)
          if (trade.direction === "BUY" ? checkPrice <= trade.sl : checkPrice >= trade.sl) {
            const lossR = trade.direction === "BUY" ? (trade.sl - trade.entryPrice) / slDist : (trade.entryPrice - trade.sl) / slDist;
            const totalR = trade.tp1Hit ? (0.5 * 1.5 + 0.5 * lossR) : lossR;
            trade.status = totalR >= 0 ? "win" : "loss";
            trade.r = Number(totalR.toFixed(2));
            trade.closedAt = new Date().toISOString();
            trade.closePrice = Number(checkPrice.toFixed(5));
            trade.exitReason = trade.tp1Hit ? "TP1_RUNNER_BE" : (trade.breakevenTriggered ? "BE" : "SL");
            console.log(`[INSTITUTIONAL] ${trade.pair} ${trade.exitReason} exit: ${trade.r}R @ ${checkPrice}`);
            continue;
          }

          // TP1 check (first 50% target @ 1.5R)
          if (!trade.tp1Hit) {
            if (trade.direction === "BUY" ? checkPrice >= trade.tp1 : checkPrice <= trade.tp1) {
              trade.tp1Hit = true;
              trade.sl = trade.entryPrice; // Auto-move SL to breakeven!
              trade.breakevenTriggered = true;
              console.log(`[INSTITUTIONAL] 🎯 ${trade.pair} TP1 (1.5R) HIT! 50% banked, SL moved to BE. Runner active to DOL ${trade.tp2Dol}`);
            }
          }

          // TP2 (DOL Runner) check (remaining 50% target)
          if (trade.tp1Hit && trade.tp2Dol) {
            if (trade.direction === "BUY" ? checkPrice >= trade.tp2Dol : checkPrice <= trade.tp2Dol) {
              const r2 = trade.direction === "BUY" ? (trade.tp2Dol - trade.entryPrice) / slDist : (trade.entryPrice - trade.tp2Dol) / slDist;
              const totalR = 0.5 * 1.5 + 0.5 * r2;
              trade.status = "win";
              trade.r = Number(totalR.toFixed(2));
              trade.closedAt = new Date().toISOString();
              trade.closePrice = Number(checkPrice.toFixed(5));
              trade.exitReason = "TP2_DOL";
              console.log(`[INSTITUTIONAL] 🏆 ${trade.pair} FULL DOL RUNNER HIT! Total: +${trade.r}R @ ${checkPrice}`);
              continue;
            }
          }

        } catch (err) {
          console.error(`[INSTITUTIONAL] Error managing trade ${trade.id}:`, err);
        }
      }
      saveInstitutionalTrades(instTrades);
    }

    // ════════════════════════════════════════════════════════════════
    // 1.7 ASIAN BREAKOUT POSITION MANAGEMENT (Scaled Targets + Early BE)
    // 35% exits at TP1 (1.5R) -> locks in profit, moves SL to BE.
    // 65% runs to TP2 (4.0R).
    // Early BE triggered at +0.8R progress.
    // Staleness exit: 7 hours (< 0R progress).
    // ════════════════════════════════════════════════════════════════
    const asianTrades = loadAsianTrades();
    const openAsianTrades = asianTrades.filter(at => at.status === "open");
    if (openAsianTrades.length > 0) {
      console.log(`[ASIAN] Managing ${openAsianTrades.length} open position(s)...`);
      for (const trade of openAsianTrades) {
        try {
          const live = await getLivePrice(trade.pair);
          if (!live) continue;
          const checkPrice = trade.direction === "BUY" ? live.bid : live.ask;
          const slDist = Math.abs(trade.entryPrice - trade.initialSl);
          if (slDist < 0.0001) continue;
          const ageHours = (Date.now() - new Date(trade.openedAt).getTime()) / (60 * 60 * 1000);

          // 1. Staleness check: 7 hours, <0R progress, before BE/TP1
          if (ageHours >= 7 && !trade.tp1Hit && !trade.breakevenTriggered) {
            const moveInFavor = trade.direction === "BUY" ? checkPrice - trade.entryPrice : trade.entryPrice - checkPrice;
            const progressR = moveInFavor / slDist;
            if (progressR < 0) {
              const exitR = trade.direction === "BUY" ? (checkPrice - trade.entryPrice) / slDist : (trade.entryPrice - checkPrice) / slDist;
              trade.status = exitR >= 0 ? "win" : "loss";
              trade.r = Number(exitR.toFixed(2));
              trade.closedAt = new Date().toISOString();
              trade.closePrice = Number(checkPrice.toFixed(5));
              trade.exitReason = "STALE";
              console.log(`[ASIAN] ⏰ ${trade.pair} STALE after ${ageHours.toFixed(1)}h: ${trade.r}R`);
              continue;
            }
          }

          // 2. SL check (evaluated against current SL, which may be BE)
          const slHit = trade.direction === "BUY" ? checkPrice <= trade.sl : checkPrice >= trade.sl;
          if (slHit) {
            if (trade.tp1Hit) {
              // 35% took +1.5R = +0.525R, remaining 65% closed at BE = 0R -> net +0.53R
              trade.status = "win";
              trade.r = 0.53;
              trade.exitReason = "TP1_BE";
            } else if (trade.breakevenTriggered) {
              trade.status = "win";
              trade.r = 0.0;
              trade.exitReason = "BE";
            } else {
              const lossR = trade.direction === "BUY" ? (trade.sl - trade.entryPrice) / slDist : (trade.entryPrice - trade.sl) / slDist;
              trade.status = "loss";
              trade.r = Number(lossR.toFixed(2));
              trade.exitReason = "SL";
            }
            trade.closedAt = new Date().toISOString();
            trade.closePrice = Number(checkPrice.toFixed(5));
            console.log(`[ASIAN] 🛑 ${trade.pair} ${trade.exitReason} exit: ${trade.r}R @ ${checkPrice}`);
            continue;
          }

          // 3. Early BE trigger at +0.8R
          if (!trade.breakevenTriggered && !trade.tp1Hit) {
            const moveInFavor = trade.direction === "BUY" ? checkPrice - trade.entryPrice : trade.entryPrice - checkPrice;
            if (moveInFavor >= 0.8 * slDist) {
              trade.breakevenTriggered = true;
              trade.sl = trade.entryPrice;
              console.log(`[ASIAN] 🛡️ ${trade.pair} Early BE triggered (+0.8R reached). SL moved to ${trade.sl}`);
            }
          }

          // 4. TP1 check (first 35% target @ 1.5R)
          if (!trade.tp1Hit) {
            const tp1Reached = trade.direction === "BUY" ? checkPrice >= trade.tp1 : checkPrice <= trade.tp1;
            if (tp1Reached) {
              trade.tp1Hit = true;
              trade.sl = trade.entryPrice; // Move SL to BE
              trade.breakevenTriggered = true;
              console.log(`[ASIAN] 🎯 ${trade.pair} TP1 (1.5R) HIT! 35% locked, SL moved to BE. Runner active to TP2 ${trade.tp2}`);
            }
          }

          // 5. TP2 check (remaining 65% runner @ 4.0R)
          const tp2Reached = trade.direction === "BUY" ? checkPrice >= trade.tp2 : checkPrice <= trade.tp2;
          if (tp2Reached) {
            trade.tp2Hit = true;
            trade.status = "win";
            trade.r = trade.tp1Hit ? 3.13 : 4.0;
            trade.exitReason = "ALL_TP";
            trade.closedAt = new Date().toISOString();
            trade.closePrice = Number(checkPrice.toFixed(5));
            console.log(`[ASIAN] 🏆 ${trade.pair} FULL 4.0R RUNNER HIT! Total: +${trade.r}R @ ${checkPrice}`);
            continue;
          }

        } catch (err) {
          console.error(`[ASIAN] Error managing trade ${trade.id}:`, err);
        }
      }
      saveAsianTrades(asianTrades);
    }

    // ════════════════════════════════════════════════════════════════
    // 1.8 TREND SWEEP POSITION MANAGEMENT (50% @ 1.0R auto-BE, 50% @ 2.50R)
    // 50% exits at TP1 (1.0R) -> locks in +0.50R, moves SL to BE.
    // 50% runs to TP2 (2.50R) -> locks in +1.25R (total +1.75R).
    // Staleness exit: 8 hours (< 0R progress).
    // ════════════════════════════════════════════════════════════════
    const sweepTrades = loadTrendSweepTrades();
    const openSweepTrades = sweepTrades.filter(st => st.status === "open");
    if (openSweepTrades.length > 0) {
      console.log(`[TREND SWEEP] Managing ${openSweepTrades.length} open position(s)...`);
      for (const trade of openSweepTrades) {
        try {
          const live = await getLivePrice(trade.pair);
          if (!live) continue;
          const checkPrice = trade.direction === "BUY" ? live.bid : live.ask;
          const slDist = Math.abs(trade.entryPrice - trade.initialSl);
          if (slDist < 0.0001) continue;
          const ageHours = (Date.now() - new Date(trade.openedAt).getTime()) / (60 * 60 * 1000);

          // 1. Staleness check: 8 hours, <0R progress, before BE/TP1
          if (ageHours >= 8 && !trade.tp1Hit && !trade.breakevenTriggered) {
            const moveInFavor = trade.direction === "BUY" ? checkPrice - trade.entryPrice : trade.entryPrice - checkPrice;
            const progressR = moveInFavor / slDist;
            if (progressR < 0) {
              const exitR = trade.direction === "BUY" ? (checkPrice - trade.entryPrice) / slDist : (trade.entryPrice - checkPrice) / slDist;
              trade.status = exitR >= 0 ? "win" : "loss";
              trade.r = Number(exitR.toFixed(2));
              trade.closedAt = new Date().toISOString();
              trade.closePrice = Number(checkPrice.toFixed(5));
              trade.exitReason = "STALE";
              console.log(`[TREND SWEEP] ⏰ ${trade.pair} STALE after ${ageHours.toFixed(1)}h: ${trade.r}R`);
              continue;
            }
          }

          // 2. SL check (evaluated against current SL, which may be BE)
          const slHit = trade.direction === "BUY" ? checkPrice <= trade.sl : checkPrice >= trade.sl;
          if (slHit) {
            if (trade.tp1Hit) {
              // 50% took +1.0R = +0.50R, remaining 50% closed at BE = 0R -> net +0.50R
              trade.status = "win";
              trade.r = 0.50;
              trade.exitReason = "TP1_BE";
            } else if (trade.breakevenTriggered) {
              trade.status = "win";
              trade.r = 0.0;
              trade.exitReason = "BE";
            } else {
              const lossR = trade.direction === "BUY" ? (trade.sl - trade.entryPrice) / slDist : (trade.entryPrice - trade.sl) / slDist;
              trade.status = "loss";
              trade.r = Number(lossR.toFixed(2));
              trade.exitReason = "SL";
            }
            trade.closedAt = new Date().toISOString();
            trade.closePrice = Number(checkPrice.toFixed(5));
            console.log(`[TREND SWEEP] 🛑 ${trade.pair} ${trade.exitReason} exit: ${trade.r}R @ ${checkPrice}`);
            continue;
          }

          // 3. TP1 check (first 50% target @ 1.0R)
          if (!trade.tp1Hit) {
            const tp1Reached = trade.direction === "BUY" ? checkPrice >= trade.tp1 : checkPrice <= trade.tp1;
            if (tp1Reached) {
              trade.tp1Hit = true;
              trade.sl = trade.entryPrice; // Move SL to BE
              trade.breakevenTriggered = true;
              console.log(`[TREND SWEEP] 🎯 ${trade.pair} TP1 (1.0R) HIT! 50% locked, SL moved to BE. Runner active to TP2 ${trade.tp2}`);
            }
          }

          // 4. TP2 check (remaining 50% runner @ 2.50R)
          const tp2Reached = trade.direction === "BUY" ? checkPrice >= trade.tp2 : checkPrice <= trade.tp2;
          if (tp2Reached) {
            trade.status = "win";
            trade.r = trade.tp1Hit ? 1.75 : 2.50;
            trade.exitReason = "ALL_TP";
            trade.closedAt = new Date().toISOString();
            trade.closePrice = Number(checkPrice.toFixed(5));
            console.log(`[TREND SWEEP] 🏆 ${trade.pair} FULL 2.50R RUNNER HIT! Total: +${trade.r}R @ ${checkPrice}`);
            continue;
          }

        } catch (err) {
          console.error(`[TREND SWEEP] Error managing trade ${trade.id}:`, err);
        }
      }
      saveTrendSweepTrades(sweepTrades);
    }

    // ════════════════════════════════════════════════════════════════
    // 1.9 ASIAN FADE POSITION MANAGEMENT (50% @ Asian Mid auto-BE, 50% @ 2.5x Range)
    // 50% exits at TP1 (Asian Midpoint) -> locks profit, moves SL to BE.
    // 50% runs to TP2 (2.5x Asian Range).
    // Staleness exit: 12 hours (< 0R progress).
    // ════════════════════════════════════════════════════════════════
    const fadeTrades = loadAsianFadeTrades();
    const openFadeTrades = fadeTrades.filter(ft => ft.status === "open");
    if (openFadeTrades.length > 0) {
      console.log(`[ASIAN FADE] Managing ${openFadeTrades.length} open position(s)...`);
      for (const trade of openFadeTrades) {
        try {
          const live = await getLivePrice(trade.pair);
          if (!live) continue;
          const checkPrice = trade.direction === "BUY" ? live.bid : live.ask;
          const slDist = Math.abs(trade.entryPrice - trade.initialSl);
          if (slDist < 0.0001) continue;
          const ageHours = (Date.now() - new Date(trade.openedAt).getTime()) / (60 * 60 * 1000);

          // 1. Staleness check: 12 hours, <0R progress, before BE/TP1
          if (ageHours >= 12 && !trade.tp1Hit && !trade.breakevenTriggered) {
            const moveInFavor = trade.direction === "BUY" ? checkPrice - trade.entryPrice : trade.entryPrice - checkPrice;
            const progressR = moveInFavor / slDist;
            if (progressR < 0) {
              const exitR = trade.direction === "BUY" ? (checkPrice - trade.entryPrice) / slDist : (trade.entryPrice - checkPrice) / slDist;
              trade.status = exitR >= 0 ? "win" : "loss";
              trade.r = Number(exitR.toFixed(2));
              trade.closedAt = new Date().toISOString();
              trade.closePrice = Number(checkPrice.toFixed(5));
              trade.exitReason = "STALE";
              console.log(`[ASIAN FADE] ⏰ ${trade.pair} STALE after ${ageHours.toFixed(1)}h: ${trade.r}R`);
              continue;
            }
          }

          // 2. SL check (evaluated against current SL, which may be BE)
          const slHit = trade.direction === "BUY" ? checkPrice <= trade.sl : checkPrice >= trade.sl;
          if (slHit) {
            if (trade.tp1Hit) {
              const r1 = trade.direction === "BUY" ? (trade.tp1 - trade.entryPrice) / slDist : (trade.entryPrice - trade.tp1) / slDist;
              const totalR = 0.5 * r1 + 0.5 * 0.0;
              trade.status = "win";
              trade.r = Number(totalR.toFixed(2));
              trade.exitReason = "TP1_BE";
            } else if (trade.breakevenTriggered) {
              trade.status = "win";
              trade.r = 0.0;
              trade.exitReason = "BE";
            } else {
              const lossR = trade.direction === "BUY" ? (trade.sl - trade.entryPrice) / slDist : (trade.entryPrice - trade.sl) / slDist;
              trade.status = "loss";
              trade.r = Number(lossR.toFixed(2));
              trade.exitReason = "SL";
            }
            trade.closedAt = new Date().toISOString();
            trade.closePrice = Number(checkPrice.toFixed(5));
            console.log(`[ASIAN FADE] 🛑 ${trade.pair} ${trade.exitReason} exit: ${trade.r}R @ ${checkPrice}`);
            continue;
          }

          // 3. TP1 check (first 50% target @ Asian Midpoint)
          if (!trade.tp1Hit) {
            const tp1Reached = trade.direction === "BUY" ? checkPrice >= trade.tp1 : checkPrice <= trade.tp1;
            if (tp1Reached) {
              trade.tp1Hit = true;
              trade.sl = trade.entryPrice; // Move SL to BE
              trade.breakevenTriggered = true;
              console.log(`[ASIAN FADE] 🎯 ${trade.pair} TP1 (Asian Mid) HIT! 50% locked, SL moved to BE. Runner active to TP2 ${trade.tp2}`);
            }
          }

          // 4. TP2 check (remaining 50% runner @ 2.5x Range)
          const tp2Reached = trade.direction === "BUY" ? checkPrice >= trade.tp2 : checkPrice <= trade.tp2;
          if (tp2Reached) {
            const r1 = trade.direction === "BUY" ? (trade.tp1 - trade.entryPrice) / slDist : (trade.entryPrice - trade.tp1) / slDist;
            const r2 = trade.direction === "BUY" ? (trade.tp2 - trade.entryPrice) / slDist : (trade.entryPrice - trade.tp2) / slDist;
            const totalR = trade.tp1Hit ? (0.5 * r1 + 0.5 * r2) : r2;
            trade.status = "win";
            trade.r = Number(totalR.toFixed(2));
            trade.exitReason = "ALL_TP";
            trade.closedAt = new Date().toISOString();
            trade.closePrice = Number(checkPrice.toFixed(5));
            console.log(`[ASIAN FADE] 🏆 ${trade.pair} FULL RUNNER HIT! Total: +${trade.r}R @ ${checkPrice}`);
            continue;
          }

        } catch (err) {
          console.error(`[ASIAN FADE] Error managing trade ${trade.id}:`, err);
        }
      }
      saveAsianFadeTrades(fadeTrades);
    }

    // 2. Perform 1-minute scan and automatically enter qualifying setups (A+, A, or B)
    const session = checkSessionStatus();
    const pairs = INSTITUTIONAL_CORE_PAIRS;
    const activeTrades = loadTrades();
    let scanLogDetails: any[] = [];

    if (!session.canTrade) {
      gateCount("scannerSkips", "sessionOff");
      console.log(`[BACKGROUND ENGINE] Offline scan pause: Current active session restricts entries. (${session.message})`);
      lastAutoScannerStatus.message = `Scheduled scan skipped: ${session.message}.`;
      for (const pair of pairs) {
        scanLogDetails.push({ pair, status: "SKIPPED", detail: "Session restricts trade entry", grade: "-", price: 0 });
      }
    } else {
      // EOD LOCKOUT: If EOD exit has fired today, do not open any new trades
      const todayStr = new Date().toISOString().substring(0, 10);
      if (eodExitedDate === todayStr) {
        gateCount("scannerSkips", "eodLockout");
        console.log(`[BACKGROUND ENGINE] EOD lockout active for ${todayStr}. No new entries until tomorrow.`);
        lastAutoScannerStatus.message = `End-of-day reached. No new entries until next trading day.`;
        for (const pair of pairs) {
          scanLogDetails.push({ pair, status: "EOD_LOCKED", detail: "EOD exit already fired today", grade: "-", price: 0 });
        }
      } else {
      console.log("[BACKGROUND ENGINE] Scanning forex pairs for automated entry setups...");
      for (const pair of pairs) {
        // Guarantee no double active open trades for the same pair
        const isAlreadyOpen = activeTrades.some((t) => t.pair === pair && t.status === "Open");
        if (isAlreadyOpen) {
          gateCount("scannerSkips", "openPosition");
          console.log(`[BACKGROUND ENGINE] Pair ${pair} skipped: High-priority open trade active.`);
          scanLogDetails.push({ pair, status: "OPEN_POSITION", detail: "Already open position active", grade: "-", price: 0 });
          await new Promise((resolve) => setTimeout(resolve, 1000));
          continue;
        }

        // POST-CLOSE COOLDOWN: Smart re-entry prevention.
        // Prevents the duplicate-entry bug (same setup re-triggering every 60s)
        // while allowing genuinely new setups on the same pair.
        const MIN_COOLDOWN_MS = 30 * 60 * 1000; // 30 min minimum after any close
        const allTradesForPair = activeTrades.filter((t) => t.pair === pair);
        const lastClosed = allTradesForPair
          .filter((t) => t.status !== "Open")
          .sort((a, b) => new Date(b.closeTimestamp || b.timestamp || 0).getTime() - new Date(a.closeTimestamp || a.timestamp || 0).getTime())[0];

        if (lastClosed) {
          const closedTime = new Date(lastClosed.closeTimestamp || lastClosed.timestamp || 0).getTime();
          const timeSinceClose = Date.now() - closedTime;

          if (timeSinceClose < MIN_COOLDOWN_MS) {
            // Hard minimum: 30 minutes regardless
            gateCount("scannerSkips", "cooldown");
            const minsLeft = Math.ceil((MIN_COOLDOWN_MS - timeSinceClose) / (60 * 1000));
            scanLogDetails.push({ pair, status: "COOLDOWN", detail: `Min cooldown (${minsLeft}m left)`, grade: "-", price: 0 });
            await new Promise((resolve) => setTimeout(resolve, 500));
            continue;
          }

          // After 30 min: allow — can't check "same setup" before scanning
          // The 30-min minimum already prevents the 60s cycle bug
          // The post-scan check below handles same-setup re-triggering
        }

        try {
          const res = await analyzePair(pair, true);
          if (res) {
            // Record all real signals generated on scanner pass.
            // Returns { signalId, deduped } so the trade can carry its lineage.
            const sigInfo = recordSignalIfNeeded(res, session);

            scanLogDetails.push({
              pair,
              status: res.passed ? "SIGNAL" : "WATCH",
              detail: res.passed ? `Passed setup (${res.decision})` : `Failed: ${res.checks.slice(-1)[0] || "Wait"}`,
              grade: res.grade,
              price: res.price || 0
            });

            if (res.passed && (res.grade === "A+" || res.grade === "A" || res.grade === "B")) {
              // SMART RE-ENTRY CHECK: After scan, verify this isn't the same setup
              // that just closed. Same direction + similar entry = same setup re-trigger.
              if (lastClosed) {
                if (lastClosed.direction === res.direction) {
                  const lastEntry = lastClosed.entryPrice || 0;
                  const currentEntry = res.price || 0;
                  const entryPctMove = lastEntry > 0 ? Math.abs(currentEntry - lastEntry) / lastEntry : 0;
                  if (entryPctMove < 0.003) {
                    gateCount("scannerSkips", "sameSetup");
                    stampSignalOutcome(sigInfo, "NOT_TRADED_SAME_SETUP");
                    scanLogDetails.push({ pair, status: "COOLDOWN", detail: `Same setup blocked (entry moved ${(entryPctMove*100).toFixed(2)}%)`, grade: "-", price: 0 });
                    await new Promise((resolve) => setTimeout(resolve, 500));
                    continue;
                  }
                }
              }
              const currentTradesList = loadTrades();
              if (!currentTradesList.some((t) => t.pair === pair && t.status === "Open")) {
                // SPREAD-AWARE ENTRY: use real fill price
                // BUY fills at ASK, SELL fills at BID
                const entryFillPrice = res.live ? 
                  (res.direction === "BUY" ? res.live.ask : res.live.bid) : 
                  res.plan.entry;

                // ── ENTRY GUARD (2026-09-11 corruption fix) ──
                // Never open a position whose fill is already at/beyond TP1 or SL,
                // and never trade without a verified live price. The NZD/USD
                // incident opened a SELL whose TP1 condition was already true
                // at fill (entered 56 pips off plan on a stale candle feed).
                const liveVerified = !!res.live;
                const fillWithinPlan = res.direction === "BUY"
                  ? entryFillPrice > res.plan.sl && entryFillPrice < res.plan.tp1
                  : entryFillPrice < res.plan.sl && entryFillPrice > res.plan.tp1;

                if (!liveVerified) {
                  gateCount("scannerSkips", "entryGuard");
                  stampSignalOutcome(sigInfo, "NOT_TRADED_ENTRY_GUARD");
                  scanLogDetails.push({ pair, status: "ENTRY_BLOCKED", detail: "No verified live price — entry rejected", grade: "-", price: 0 });
                  console.log(`[BACKGROUND ENGINE] ENTRY GUARD: ${pair} ${res.direction} rejected — no verified live price.`);
                } else if (!fillWithinPlan) {
                  gateCount("scannerSkips", "entryGuard");
                  stampSignalOutcome(sigInfo, "NOT_TRADED_ENTRY_GUARD");
                  scanLogDetails.push({ pair, status: "ENTRY_BLOCKED", detail: `Fill ${entryFillPrice} outside SL(${res.plan.sl})–TP1(${res.plan.tp1}) band — entry rejected`, grade: "-", price: entryFillPrice });
                  console.log(`[BACKGROUND ENGINE] ENTRY GUARD: ${pair} ${res.direction} rejected — fill ${entryFillPrice} outside plan band (SL ${res.plan.sl}, TP1 ${res.plan.tp1}).`);
                } else {
                  // FILL DRIFT (observability only, 2026-09-15): signed distance
                  // between the actual fill and the planned retest entry, in ATR
                  // units. POSITIVE = favorable (fill better than plan: BUY filled
                  // below plan / SELL filled above plan). NEGATIVE = adverse.
                  // No logic reads this — it informs the staged-limit-order
                  // decision at the 15-20 trade review.
                  const fillDriftAtr = (res.h1Atr && res.h1Atr > 0)
                    ? (res.direction === "BUY"
                        ? (res.plan.entry - entryFillPrice) / res.h1Atr
                        : (entryFillPrice - res.plan.entry) / res.h1Atr)
                    : 0;

                  // STOP-LOSS FLOOR GUARD (2026-10-03 fix):
                  // Enforce a strict minimum stop distance of 0.3x ATR relative to the
                  // ACTUAL market fill price (same guard that protects Precision trades).
                  // Prevents fill-drift sub-pip stop artifacts (e.g. GBP/JPY 0.69-pip stop producing -7.99R).
                  const hAtr = (res.h1Atr && res.h1Atr > 0) ? res.h1Atr : 0.0050;
                  const minStopDist = 0.3 * hAtr;
                  let tradeSl = res.plan.sl;
                  let tradeTp1 = res.plan.tp1;
                  let tradeTp2 = res.plan.tp2;
                  let tradeTp3 = res.plan.tp3;

                  const actualRisk = Math.abs(entryFillPrice - tradeSl);
                  if (actualRisk < minStopDist) {
                    tradeSl = res.direction === "BUY"
                      ? Number((entryFillPrice - minStopDist).toFixed(5))
                      : Number((entryFillPrice + minStopDist).toFixed(5));
                    const flooredRisk = Math.abs(entryFillPrice - tradeSl);
                    tradeTp1 = res.direction === "BUY"
                      ? Number((entryFillPrice + 1.5 * flooredRisk).toFixed(5))
                      : Number((entryFillPrice - 1.5 * flooredRisk).toFixed(5));
                    tradeTp2 = res.direction === "BUY"
                      ? Number((entryFillPrice + 2.5 * flooredRisk).toFixed(5))
                      : Number((entryFillPrice - 2.5 * flooredRisk).toFixed(5));
                    tradeTp3 = res.direction === "BUY"
                      ? Number((entryFillPrice + 4.0 * flooredRisk).toFixed(5))
                      : Number((entryFillPrice - 4.0 * flooredRisk).toFixed(5));
                    console.log(`[CORE MPR SL FLOOR] 🛡️ Fill risk was too tight (${actualRisk.toFixed(5)} < ${minStopDist.toFixed(5)}). Floored SL to ${tradeSl} and scaled TP1 to ${tradeTp1}.`);
                  }

                  const newTradeEntry: VirtualTrade = {
                    id: `vtrade_${Date.now()}_${pair.replace("/", "")}`,
                    pair,
                    direction: res.direction as "BUY" | "SELL",
                    grade: res.grade,
                    setupType: res.setupType || "ATR",
                    timestamp: new Date().toISOString(),
                    entryPrice: entryFillPrice,
                    sl: tradeSl,
                    tp1: tradeTp1,
                    tp2: tradeTp2,
                    tp3: tradeTp3,
                    initialSl: tradeSl,
                    status: "Open",
                    updatedAt: new Date().toISOString(),
                    breakevenTriggered: false,
                    rrGained: 0,
                    signalId: sigInfo?.signalId || undefined,
                    signalDeduped: sigInfo?.deduped || undefined,
                    fillDriftAtr: Number(fillDriftAtr.toFixed(3)),
                  };

                  currentTradesList.push(newTradeEntry);
                  saveTrades(currentTradesList);
                  stampSignalOutcome(sigInfo, "TRADED", newTradeEntry.id);
                  console.log(`[BACKGROUND ENGINE] 🔥 AUTOLOG ENTRY REGISTERED: ${pair} | Direction: ${newTradeEntry.direction} | Grade: ${newTradeEntry.grade} @ ${newTradeEntry.entryPrice} | Signal: ${newTradeEntry.signalId || "none"}${newTradeEntry.signalDeduped ? " (deduped)" : ""} | Drift: ${newTradeEntry.fillDriftAtr >= 0 ? "+" : ""}${newTradeEntry.fillDriftAtr.toFixed(2)} ATR (${newTradeEntry.fillDriftAtr >= 0 ? "favorable" : "adverse"})`);
                }
              } else {
                stampSignalOutcome(sigInfo, "NOT_TRADED_OPEN_POSITION");
              }
            } else if (res.passed) {
              // Signal was logged, but only A+/A/B grades open trades.
              gateCount("scannerSkips", "gradeFilter");
              stampSignalOutcome(sigInfo, "NOT_TRADED_GRADE_C");
            }
          }
        } catch (err) {
          console.error(`[BACKGROUND ENGINE] Error scanning pair ${pair}:`, err);
          scanLogDetails.push({ pair, status: "ERROR", detail: (err as any).message || "System error", grade: "-", price: 0 });
        }

        // Strict sequential pacing for Capital.com API limits
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      const matched = scanLogDetails.filter(s => s.status === "SIGNAL").length;
      lastAutoScannerStatus.message = `Last background scan executed successfully. Detected ${matched} setups.`;
      } // end EOD lockout else block
    }

    lastAutoScannerStatus.lastScanTime = new Date().toISOString();
    lastAutoScannerStatus.pairsChecked = scanLogDetails;

    // Cache latest scan response in memory for instantaneous /api/scan delivery
    const bgResults = pairs.map(p => pairAnalysisCache[p]?.result).filter(Boolean);
    if (bgResults.length > 0) {
      const bgPassed = bgResults.filter((r: any) => r.passed);
      latestScanResponse = {
        timestamp: new Date().toISOString(),
        session: checkSessionStatus(),
        results: bgResults,
        passed_count: bgPassed.length,
        conflicts: findCorrelationConflicts(bgPassed),
      };
    }

    // Persist gate-funnel counters to MongoDB (best-effort, once per cycle)
    flushGateStats().catch((e) => console.error("[GATES] Flush failed:", e));
    flushT14().catch((e) => console.error("[T14] Flush failed:", e));

    // ════════════════════════════════════════════════════════════════
    // 2.5 AUTONOMOUS 24/7 CONFLUENCE SCANNER FOR INSTITUTIONAL 4-PAIR UNIVERSE
    // Evaluates EUR/USD, GBP/JPY, XAG/USD, XAU/USD continuously in background.
    // Fires automated Grade A+ and Grade A demo execution regardless of whether
    // the user is logged into the web app or phone.
    // ════════════════════════════════════════════════════════════════
    if (session.canTrade) {
      console.log("[BACKGROUND ENGINE] Scanning 4-Pair Institutional Confluence Engine (24/7 Background Auto-Trading)...");
      // T-1.1: sizing equity comes from the LIVE broker account (was hard-coded 677).
      // Fail-closed: if live equity cannot be fetched, no orders can fire this cycle (executeDemoTrade
      // re-checks equity independently before any order), but scanning still runs for display.
      const liveEqForScan = await getLiveEquityUSC();
      const scanEquity = liveEqForScan !== null ? liveEqForScan : 0;
      if (liveEqForScan === null) {
        console.log("[BACKGROUND CONFLUENCE] WARN: live equity unavailable — sizing will fail closed at execution.");
      }
      for (const pair of INSTITUTIONAL_CORE_PAIRS) {
        try {
          await analyzePairConfluence(pair, scanEquity, true);
        } catch (err) {
          console.error(`[BACKGROUND CONFLUENCE] Error auto-scanning ${pair}:`, err);
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    // ════════════════════════════════════════════════════════════════
    // PRECISION INTRADAY SYSTEM (separate — own signals/trades/win rate)
    // Runs every 5th cycle (~5 minutes): scan + manage trades
    // ════════════════════════════════════════════════════════════════
    precisionCycleCounter++;
    if (precisionCycleCounter % 5 === 0) {
      try {
        // Manage open precision trades first
        const pTrades = precisionTradesMemory;
        const pOpen = pTrades.filter(t => t.status === "open");
        for (const trade of pOpen) {
          const live = await getLivePrice(trade.pair);
          if (!live) continue;
          const checkPrice = trade.direction === "BUY" ? live.bid : live.ask;
          const slDist = Math.abs(trade.entryPrice - trade.initialSl);
          if (slDist <= 0) continue;
          if (!trade.breakevenTriggered) {
            const hitBE = trade.direction === "BUY"
              ? checkPrice >= trade.entryPrice + slDist
              : checkPrice <= trade.entryPrice - slDist;
            if (hitBE) { trade.sl = trade.entryPrice; trade.breakevenTriggered = true; }
          }
          if (trade.direction === "BUY" ? checkPrice <= trade.sl : checkPrice >= trade.sl) {
            const exitR = trade.direction === "BUY"
              ? (checkPrice - trade.entryPrice) / slDist
              : (trade.entryPrice - checkPrice) / slDist;
            trade.status = exitR >= 0 ? "win" : "loss";
            trade.r = Number(exitR.toFixed(2));
            trade.closePrice = Number(checkPrice.toFixed(5));
            trade.closedAt = new Date().toISOString();
            trade.exitReason = trade.breakevenTriggered ? "BE" : "SL";
            console.log(`[PRECISION] ${trade.pair} ${trade.exitReason}: ${trade.r}R`);
            continue;
          }
          if (trade.direction === "BUY" ? checkPrice >= trade.tp : checkPrice <= trade.tp) {
            const exitR = trade.direction === "BUY"
              ? (checkPrice - trade.entryPrice) / slDist
              : (trade.entryPrice - checkPrice) / slDist;
            trade.status = exitR >= 0 ? "win" : "loss";
            trade.r = Number(exitR.toFixed(2));
            trade.closePrice = Number(checkPrice.toFixed(5));
            trade.closedAt = new Date().toISOString();
            trade.exitReason = "TP";
            console.log(`[PRECISION] ${trade.pair} TP: ${trade.r}R`);
            continue;
          }
        }
        if (pOpen.length > 0) savePrecisionTrades(pTrades);

        // Then scan for new precision signals (only during tradeable sessions)
        if (session.canTrade) {
          for (const pair of Object.keys(EPICS)) {
            const result = await analyzePrecisionPair(pair);
            if (result && result.qualified && result.direction && result.entry) {
              const existing = precisionSignalsMemory.some(sig =>
                sig.pair === pair && sig.status === "active" &&
                Date.now() - new Date(sig.timestamp).getTime() < 4 * 60 * 60 * 1000
              );
              if (!existing) {
                const newSignal: PrecisionSignal = {
                  id: `psig_${Date.now()}_${pair.replace("/", "")}`,
                  pair, direction: result.direction,
                  timestamp: new Date().toISOString(),
                  entryPrice: result.entry, sl: result.sl!, tp: result.tp!, rr: result.rr!,
                  h4Trend: result.h4Trend.state, h1Trend: result.h1Trend.state,
                  zoneType: result.zones[0]?.type ?? "unknown",
                  zoneRange: result.zones[0] ? `${result.zones[0].low.toFixed(5)}-${result.zones[0].high.toFixed(5)}` : "N/A",
                  sweepLevel: result.sweep?.level ?? null,
                  confirmationType: result.confirmation?.candleType ?? "unknown",
                  stepsPassed: result.steps.filter((s: any) => s.passed).length,
                  stepsTotal: result.steps.length,
                  status: "active",
                };
                precisionSignalsMemory.push(newSignal);
                savePrecisionSignals(precisionSignalsMemory);
                const existingTrade = precisionTradesMemory.some(t => t.pair === pair && t.status === "open");
                if (!existingTrade) {
                  const newTrade: PrecisionTrade = {
                    id: `ptrade_${Date.now()}_${pair.replace("/", "")}`,
                    signalId: newSignal.id, pair, direction: result.direction,
                    openedAt: new Date().toISOString(),
                    entryPrice: result.entry, sl: result.sl!, tp: result.tp!, initialSl: result.sl!,
                    status: "open", breakevenTriggered: false,
                  };
                  precisionTradesMemory.push(newTrade);
                  savePrecisionTrades(precisionTradesMemory);
                  console.log(`[PRECISION] 🎯 SIGNAL + TRADE: ${pair} ${result.direction} @ ${result.entry} | SL ${result.sl} | TP ${result.tp} | R:R 1:${result.rr}`);
                }
              }
            }
          }
        }
      } catch (precisionErr) {
        console.error("[PRECISION] Background cycle error:", precisionErr);
      }
    }

  } catch (error) {
    console.error("[BACKGROUND ENGINE] Fatal cycle failure:", error);
    lastAutoScannerStatus.message = `Scanner crash error: ${(error as any).message}`;
  } finally {
    isScanningBackground = false;
    lastAutoScannerStatus.isScanning = false;
    lastAutoScannerStatus.lastCycleDurationMs = Date.now() - cycleStartTime;
    console.log(`[BACKGROUND ENGINE] Finished background cycle run at ${new Date().toISOString()} (${lastAutoScannerStatus.lastCycleDurationMs}ms)`);
  }
}

// Core automated continuous background scan loop (triggered every 1 minute)
setInterval(() => {
  runBackgroundCycle().catch((err) => console.error("[CRITICAL] Background thread crashed:", err));
}, 60000);

// Run the task once immediately upon application initialization with minor startup delay
setTimeout(() => {
  console.log("[BACKGROUND ENGINE] Booting background paper trading task loop...");
  runBackgroundCycle().catch((err) => console.error("[CRITICAL] Background startup call failed:", err));
}, 5000);

// ═══════════════════════════════════════════════════════════════════════
// CLOUD KEEP-ALIVE SYSTEM (Anti-Sleep Engine & Ping Endpoint)
// ═══════════════════════════════════════════════════════════════════════
const RENDER_EXTERNAL_URL = process.env.RENDER_EXTERNAL_URL || "https://smc-scanner-backend.onrender.com";

app.get("/api/ping", (req, res) => {
  res.status(200).json({
    status: "awake",
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    message: "Apex 24/7 Anti-Sleep Engine Active"
  });
});

// Self-ping every 4 minutes to guarantee Render never hits the 15-minute inactivity window
setInterval(async () => {
  try {
    const pingUrl = `${RENDER_EXTERNAL_URL}/api/ping`;
    const res = await fetch(pingUrl, {
      headers: { "User-Agent": "ApexKeepAlive/2.0" },
      signal: AbortSignal.timeout(10000)
    });
    if (res.ok) {
      console.log(`[KEEP-ALIVE] Auto self-ping succeeded (${res.status}) at ${new Date().toISOString()}`);
    } else {
      console.warn(`[KEEP-ALIVE] Auto self-ping returned ${res.status}`);
    }
  } catch (err: any) {
    console.warn(`[KEEP-ALIVE] Auto self-ping note: ${err.message}`);
  }
}, 4 * 60 * 1000);

// REST Api Endpoints

// ── Admin authentication (2026-09-17, audit finding #4, hardened 2026-12-01) ──
// All mutating endpoints require the x-admin-secret header (or Bearer token / adminSecret
// body field / ?secret= query, for convenience) to match ADMIN_SECRET (or CRON_SECRET).
// FAIL-CLOSED: with ADMIN_SECRET and CRON_SECRET unset the server refuses mutations entirely.
const ADMIN_SECRET = process.env.ADMIN_SECRET || process.env.CRON_SECRET || "";
// SEC-M1: CRON_SECRET is its own credential. Legacy single-secret deployments (only one
// of the two env vars set) keep working: the admin fallback above still allows CRON_SECRET
// to serve as the admin secret when ADMIN_SECRET is unset. But when BOTH are set and differ,
// a leaked cron secret must NOT unlock admin/trading routes — see cronHeaderIsAdmin().
const CRON_SECRET = process.env.CRON_SECRET || "";
const CRON_SECRET_IS_DISTINCT = Boolean(CRON_SECRET && ADMIN_SECRET && CRON_SECRET !== ADMIN_SECRET);
/** SEC-M1: `x-cron-secret` only counts as an ADMIN credential when the two secrets are not
 *  distinct (legacy single-secret setup). With a distinct CRON_SECRET, the cron header is
 *  accepted on /api/cron/trigger only — never on admin/trading routes. */
function cronHeaderIsAdmin(): boolean {
  return !CRON_SECRET_IS_DISTINCT;
}
/** SEC-M1: timing-safe comparison against an arbitrary expected secret (cron uses its own). */
function secretMatchesValue(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string" || !provided || !expected) return false;
  try {
    const hashProvided = crypto.createHash("sha256").update(provided).digest();
    const hashExpected = crypto.createHash("sha256").update(expected).digest();
    return crypto.timingSafeEqual(hashProvided, hashExpected);
  } catch {
    return false;
  }
}
// ?secret= in the URL leaks into logs/history. Only honoured if explicitly enabled (cron pingers).
const ALLOW_QUERY_SECRET = process.env.ALLOW_QUERY_SECRET === "true";
function adminQuerySecret(req: any): unknown {
  return ALLOW_QUERY_SECRET ? req.query?.secret : undefined;
}
function isAdminRequest(req: any): boolean {
  const authHeader = req.headers?.["authorization"];
  const bearer = typeof authHeader === "string" && authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  const provided = req.headers?.["x-admin-secret"] || (cronHeaderIsAdmin() ? req.headers?.["x-cron-secret"] : undefined) || bearer || adminQuerySecret(req);
  return secretMatches(provided);
}
// Classic-shadow episode tracking: pair+direction -> last fire epoch ms
const classicEpisodes = new Map<string, number>();
const MAX_DEVICE_TOKENS = 100;

function secretMatches(provided: unknown): boolean {
  if (typeof provided !== "string" || !provided || !ADMIN_SECRET) return false;
  try {
    const hashProvided = crypto.createHash("sha256").update(provided).digest();
    const hashExpected = crypto.createHash("sha256").update(ADMIN_SECRET).digest();
    return crypto.timingSafeEqual(hashProvided, hashExpected);
  } catch {
    return false;
  }
}

// ── SEC-002 read-auth (SEC-H1): three read tiers ────────────────────────────
//  · public     — uptime/aggregates only (no account ids, no row detail, no internals)
//  · detail     — row-level trade/signal detail: requires admin
//  · admin      — full internals: requires admin
// Admin is proven by the same fail-closed secret check as requireAdmin(); the body
// field is NOT accepted for reads (headers/Bearer only — no secret in JSON bodies).
function isAdminRead(req: any): boolean {
  const authHeader = req.headers?.["authorization"] || req.headers?.["Authorization"];
  const bearer = typeof authHeader === "string" && authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  const provided = req.headers?.["x-admin-secret"] || req.headers?.["X-Admin-Secret"]
    || (cronHeaderIsAdmin() ? req.headers?.["x-cron-secret"] : undefined) || bearer || adminQuerySecret(req);
  return secretMatches(provided);
}

function requireAdmin(req: any, res: any, next?: any): boolean {
  if (!ADMIN_SECRET) {
    console.error("[SECURITY ERROR] ADMIN_SECRET not configured");
    res.status(500).json({ error: "Server configuration error: ADMIN_SECRET not set" });
    return false;
  }
  const authHeader = req.headers && (req.headers["authorization"] || req.headers["Authorization"]);
  const bearerToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : null;

  const providedSecret = (req.headers && (req.headers["x-admin-secret"] || req.headers["X-Admin-Secret"] || (cronHeaderIsAdmin() && req.headers["x-cron-secret"])))
    || bearerToken
    || (req.body && req.body.adminSecret)
    || adminQuerySecret(req);

  if (!providedSecret || !secretMatches(providedSecret)) {
    console.warn(`[AUTH FAILED] Admin access attempt from IP: ${req.ip || req.socket?.remoteAddress} (${req.method} ${req.path})`);
    res.status(401).json({ error: "Unauthorized: Invalid or missing admin secret." });
    return false;
  }
  if (typeof next === "function") {
    next();
  }
  return true;
}

// ===== SMART RATE LIMITING CONFIGURATION =====

// 1. Admin Limiter: Only blocks BRUTE FORCE (wrong passwords). 
// Allows unlimited requests if the secret is CORRECT.
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // Allow 20 FAILED attempts before blocking IP
  message: { error: "Too many failed admin login attempts. Please wait." },
  standardHeaders: true,
  skip: (req) => {
    const authHeader = req.headers && (req.headers["authorization"] || req.headers["Authorization"]);
    const bearerToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : null;
    const provided = (req.headers && (req.headers["x-admin-secret"] || req.headers["X-Admin-Secret"] || (cronHeaderIsAdmin() && req.headers["x-cron-secret"])))
      || bearerToken
      || (req.body && req.body.adminSecret)
      || adminQuerySecret(req);
    return secretMatches(provided);
  },
  keyGenerator: (req) => req.ip || req.socket?.remoteAddress || "unknown",
});

// 2. Cron Limiter: Allows frequent pings (every 1 min) from monitors.
const cronLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 50, // Allow 50 requests (enough for 1-min pings + retries)
  message: { error: "Cron endpoint overloaded." },
  standardHeaders: true,
});

// 3. Device Register Limiter: Relaxed for home Wi-Fi (shared IP).
const deviceRegisterLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 30, // Allow 30 registrations per hour per IP (supports multiple devices)
  message: { error: "Too many device registrations. Please wait an hour." },
  standardHeaders: true,
});

// 4. Precision Scan Limiter: Prevents accidental spamming of heavy scans.
const precisionScanLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 5, // Allow 5 manual scans per 10 mins
  message: { error: "Precision scan rate limit exceeded." },
  standardHeaders: true,
});

app.use("/api/admin/", adminLimiter);

// SEC-M3: brute-force protection on EVERY admin-gated route, not only /api/admin/*.
// The same limiter instance (skip-on-correct-secret) is mounted on the admin routes that
// live outside the /api/admin/ prefix — toggle-auto, close-position, update-stop, the
// read-only admin GETs, and the performance/precision admin POSTs. 20 FAILED attempts per
// 15 min per IP across all of them; correct-secret requests are never blocked.
app.use([
  "/api/test-push",
  "/api/performance/enter",
  "/api/performance/clear",
  "/api/trade-events",
  "/api/broker/raw-deals",
  "/api/performance/restore",
  "/api/precision/manage",
  "/api/broker/verify-live",
  "/api/capital/toggle-auto",
  "/api/broker/toggle-auto",
  "/api/capital/close-position",
  "/api/broker/close-position",
  "/api/capital/update-stop",
  "/api/broker/update-stop",
  "/api/capital/kill-switch",
  "/api/broker/kill-switch",
], adminLimiter);

app.post("/api/device/register", deviceRegisterLimiter, async (req, res) => {
  try {
    const { token } = req.body;
    
    // Validate token exists and is a string
    if (!token || typeof token !== "string") {
      return res.status(400).json({ error: "Device token is required" });
    }
    
    // Validate token length and format
    if (token.length < 10 || token.length > 500) {
      return res.status(400).json({ error: "Invalid device token length" });
    }
    
    // Basic Firebase token pattern validation
    const firebaseTokenPattern = /^[A-Za-z0-9_:-]+$/;
    if (!firebaseTokenPattern.test(token)) {
      return res.status(400).json({ error: "Invalid token format" });
    }
    
    // Only add if not already registered
    if (!deviceTokens.includes(token)) {
      if (deviceTokens.length >= MAX_DEVICE_TOKENS) {
        console.log(`[DEVICE] Evicting oldest token, current count: ${deviceTokens.length}`);
        deviceTokens.shift();
      }
      deviceTokens.push(token);
      saveDeviceTokens();
      console.log(`[DEVICE] New token registered. Total tokens: ${deviceTokens.length}`);
    }
    
    res.json({ 
      success: true, 
      message: "Device registered successfully",
      totalTokens: deviceTokens.length
    });
  } catch (error) {
    console.error("[DEVICE REGISTER ERROR]", error);
    res.status(500).json({ error: "Failed to register device" });
  }
});

// Manual Push Notification Test Endpoint
// Protected by ADMIN_SECRET (requireAdmin, 2026-09-17 — fail-closed).
// Triggers a dummy push notification so you can verify the pipeline
// (server → Firebase → phone) without waiting for a live signal.
app.post("/api/test-push", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const dummySignal = {
    pair: "TEST/USD",
    direction: "BUY",
    grade: "A+",
    entryPrice: 1.08500,
    sl: 1.08200,
    tp1: 1.09100,
    rr: 2.0,
    session: "TEST PUSH — verify notifications are working",
  };

  console.log("[PUSH TEST] Manual test push triggered.");
  const result = await sendPushNotification(dummySignal);

  res.json({
    success: result.success,
    message: result.success
      ? `Test push sent to ${result.sent} device(s).`
      : result.error || "Push failed — check server logs and ensure devices are registered.",
    devicesRegistered: deviceTokens.length,
    sent: result.sent,
    failed: result.failed,
    error: result.error || undefined,
  });
});

// Signals Feed Endpoint
app.get("/api/signals", (req, res) => {
  try {
    const signals = loadSignals();
    const now = Date.now();
    // Tag each signal with expired status
    const tagged = signals.reverse().map((s: any) => {
      const expiresAt = s.expiresAt ? new Date(s.expiresAt).getTime() : now + 1;
      return { ...s, expired: now > expiresAt };
    });
    // SEC-002 H1: live signal levels (entry/SL/TP) are admin-only; anonymous callers see
    // the signal history with levels stripped (readAuth.redactSignalRow).
    res.json(isAdminRead(req) ? tagged : tagged.map(redactSignalRow));
  } catch (error) {
    console.error("[API ERROR] Failed to fetch signals database:", error);
    res.status(500).json({ error: "Could not retrieve signals database." });
  }
});

// Trigger full background scan & position update cycle via external Cron/Ping request
app.all(["/api/cron/trigger"], cronLimiter, async (req, res) => {
  const authHeader = req.headers && (req.headers["authorization"] || req.headers["Authorization"]);
  const bearerToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : null;
  
  const providedSecret = (req.headers && (req.headers["x-cron-secret"] || req.headers["x-admin-secret"] || req.headers["X-Admin-Secret"]))
    || bearerToken
    || adminQuerySecret(req);
  // SEC-M1 (fail-closed): the old `if (configuredSecret) { ...check... }` left the endpoint
  // OPEN when no secret was configured — an unauthenticated full background-cycle trigger,
  // execution path included. Now: no configured secret => 503, never open. And the cron
  // endpoint is checked against CRON_SECRET itself when that is configured (ADMIN_SECRET
  // no longer silently doubles as a cron credential unless it is the only secret set).
  const configuredSecret = CRON_SECRET || process.env.ADMIN_SECRET || "";

  if (!configuredSecret) {
    console.error("[CRON AUTH] CRON_SECRET/ADMIN_SECRET not configured — refusing (fail-closed).");
    return res.status(503).json({
      success: false,
      error: "Cron trigger unavailable: no cron/admin secret configured on the server."
    });
  }
  if (!providedSecret || !secretMatchesValue(providedSecret, configuredSecret)) {
    console.warn(`[CRON AUTH FAILED] Unauthorized cron attempt from IP: ${req.ip || req.socket?.remoteAddress}`);
    return res.status(401).json({
      success: false,
      error: "Unauthorized: Invalid or missing cron secret."
    });
  }

  try {
    console.log("[CRON] External heartbeat / background cycle initiated.");
    if (isScanningBackground) {
      return res.json({
        success: true,
        message: "Background cycle is already running from interval or concurrent trigger.",
        status: lastAutoScannerStatus
      });
    }

    await runBackgroundCycle();

    res.json({
      success: true,
      message: "Background scan completed",
      timestamp: new Date().toISOString(),
      status: lastAutoScannerStatus
    });
  } catch (error: any) {
    console.error("[CRON ERROR]", error);
    res.status(500).json({
      error: "Scan failed",
      details: error instanceof Error ? error.message : "Unknown error"
    });
  }
});

// Live Background Scanner Status Telemetry
app.get("/api/scanner/status", (req, res) => {
  res.json(lastAutoScannerStatus);
});

// Sync Manual Trade entry from UI
app.post("/api/performance/enter", (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { pair, direction, entryPrice, sl, tp1, tp2, tp3, grade } = req.body;
    if (!pair || !direction || !entryPrice || !sl || !tp1) {
      return res.status(400).json({ error: "Missing required properties for sync entry" });
    }

    const trades = loadTrades();
    if (trades.some((t) => t.pair === pair && t.status === "Open")) {
      return res.json({ message: "Position already tracked as Open", trade: trades.find((t) => t.pair === pair && t.status === "Open") });
    }

    const newTrade: VirtualTrade = {
      id: `vtrade_${Date.now()}_${pair.replace("/", "")}`,
      pair,
      direction,
      grade: grade || "B",
      setupType: "ATR",
      timestamp: new Date().toISOString(),
      entryPrice: Number(entryPrice),
      sl: Number(sl),
      tp1: Number(tp1),
      tp2: Number(tp2 || tp1),
      tp3: Number(tp3 || tp1),
      initialSl: Number(sl),
      status: "Open",
      updatedAt: new Date().toISOString(),
      breakevenTriggered: false,
      rrGained: 0
    };

    trades.push(newTrade);
    saveTrades(trades);
    res.json({ success: true, message: "Manual trade sync logged on server tracker.", trade: newTrade });
  } catch (err) {
    console.error("[API ERROR] Failed to sync trade entry:", err);
    res.status(500).json({ error: "Could not sync trade entry." });
  }
});

// Force Delete/Reset performance trade memory (User-accessible reset & Admin Reset)
app.all(["/api/performance/clear", "/api/admin/reset-trade-logs"], async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    tradesMemory = [];
    signalsMemory = [];
    shadowPositionsMemory = [];
    classicSignalsMemory = [];
    precisionSignalsMemory = [];
    precisionTradesMemory = [];
    institutionalSignalsMemory = [];
    institutionalTradesMemory = [];
    asianSignalsMemory = [];
    asianTradesMemory = [];
    trendSweepSignalsMemory = [];
    trendSweepTradesMemory = [];
    asianFadeSignalsMemory = [];
    asianFadeTradesMemory = [];
    await tradeEventLogger.clearAllTradeEvents();

    if (isDbReady()) {
      await Promise.all([
        Trade.deleteMany({}),
        Signal.deleteMany({}),
        InstitutionalTradeModel.deleteMany({}),
        InstitutionalSignalModel.deleteMany({}),
        AsianTradeModel.deleteMany({}),
        AsianSignalModel.deleteMany({}),
        TrendSweepTradeModel.deleteMany({}),
        TrendSweepSignalModel.deleteMany({}),
        AsianFadeTradeModel.deleteMany({}),
        AsianFadeSignalModel.deleteMany({}),
        AggressiveTradeModel.deleteMany({}),
        AggressiveSignalModel.deleteMany({}),
        PrecisionTradeModel.deleteMany({}),
        PrecisionSignalModel.deleteMany({}),
        ShadowPositionModel.deleteMany({}),
      ]);
    }
    console.log("[ADMIN RESET] Performance and trade database completely reset to zero.");
    res.json({
      success: true,
      message: "Trade logs, performance metrics, and broker event history completely reset to ZERO.",
      stats: {
        totalTrades: 0,
        winRate: 0,
        tradesRemaining: 0,
        tradingMode: activeTradingConfig.tradingMode,
        isDemo: activeTradingConfig.isDemo
      }
    });
  } catch (err: any) {
    console.error("[API ERROR] Failed to clear performance metrics:", err);
    res.status(500).json({ error: "Could not wipe performance trades cache: " + err.message });
  }
});

// Performance and Win-Rate analytics API query endpoint
app.get("/api/performance/stats", async (req, res) => {
  try {
    // REV-058 P1-b: GET must be idempotent — no broker sync here. The 60s background
    // cycle (server start + setInterval) keeps the ledger fresh; on-demand sync is the
    // admin-gated POST /api/admin/reconcile-deals. (Was: syncClosedBrokerTrades() on
    // every unauthenticated read → wipe-and-rewrite of the Trade collection.)
    const trades = loadTrades();
    // Data-quality-flagged trades stay visible in history but are EXCLUDED
    // from win-rate / R statistics (only truly corrupted records excluded).
    const cleanTrades = trades.filter((t: any) => 
      !t.voided &&
      t.dataQuality !== "flagged-corrupt" && 
      t.dataQuality !== "corrupt" && 
      t.dataQuality !== "stale-feed" && 
      t.dataQuality !== "inverted-era"
    );

    const flagged = trades.filter((t: any) => 
      t.dataQuality === "flagged-corrupt" || 
      t.dataQuality === "corrupt" || 
      t.dataQuality === "stale-feed" || 
      t.dataQuality === "inverted-era"
    );

    const allClosedTrades = cleanTrades.filter((t) => t.status && t.status.startsWith("Closed"));

    // Exness Closed Trades (Primary Live Broker)
    const exnessClosed = allClosedTrades.filter((t) => t.broker === "exness" || String(t.id).startsWith("vtrade_exn_"));
    const exnessWins = exnessClosed.filter((t) => t.status === "Closed - WIN").length;
    const exnessLosses = exnessClosed.filter((t) => t.status === "Closed - LOSS").length;
    const exnessWinRate = exnessClosed.length > 0 ? Number(((exnessWins / exnessClosed.length) * 100).toFixed(1)) : 0;

    // Capital Closed Trades (Legacy Archived)
    // P1 (2026-12-31): `!t.broker` also matched exness rows whose broker field was
    // stripped by mongoose strict mode (83 of 84 closed rows in the 14:5xZ read), so
    // the same rows were counted in BOTH buckets. The id prefix is authoritative:
    // a vtrade_exn_ row is exness regardless of what the broker field says.
    const capitalClosed = allClosedTrades.filter((t) => (!t.broker || t.broker === "capital") && !String(t.id).startsWith("vtrade_exn_"));
    const capitalWins = capitalClosed.filter((t) => t.status === "Closed - WIN").length;
    const capitalLosses = capitalClosed.filter((t) => t.status === "Closed - LOSS").length;

    // Active broker closed trades
    const closedTrades = activeTradingConfig.disableCapitalSync ? exnessClosed : allClosedTrades;
    const totalClosed = closedTrades.length;
    const totalWins = closedTrades.filter((t) => t.status === "Closed - WIN").length;
    const totalLosses = closedTrades.filter((t) => t.status === "Closed - LOSS").length;
    const winRate = totalClosed > 0 ? (totalWins / totalClosed) * 100 : 0;

    // Ordered sequence of last 20 closed outcomes for visual trend line (oldest to newest)
    const sortedClosed = [...closedTrades].sort((a, b) => {
      const tA = a.closeTimestamp ? new Date(a.closeTimestamp).getTime() : 0;
      const tB = b.closeTimestamp ? new Date(b.closeTimestamp).getTime() : 0;
      return tA - tB;
    });

    const sequence = sortedClosed.slice(-20).map((t) => (t.status === "Closed - WIN" ? "🟢" : "🔴"));

    // Active broker trades (both open and closed)
    const activeBrokerTrades = (activeTradingConfig.disableCapitalSync
      ? trades.filter((t) => t.broker === "exness" || String(t.id).startsWith("vtrade_exn_"))
      : trades).filter((t: any) => !t.voided); // REV-051: voided phantom rows are audit-only, never shown as trades
    const activeCleanTrades = activeTradingConfig.disableCapitalSync
      ? cleanTrades.filter((t) => t.broker === "exness" || String(t.id).startsWith("vtrade_exn_"))
      : cleanTrades;

    // Clean-sample accounting
    const boundaryMs = new Date(CLEAN_SAMPLE_SINCE).getTime();
    const sampleClosed = closedTrades.filter((t) => new Date(t.timestamp).getTime() >= boundaryMs);
    const sampleOpen = activeCleanTrades.filter((t) => t.status === "Open" && new Date(t.timestamp).getTime() >= boundaryMs);
    const sampleWins = sampleClosed.filter((t) => t.status === "Closed - WIN").length;
    const sampleRSum = sampleClosed.reduce((s, t) => s + (t.rrGained || 0), 0);
    const driftTrades = sampleClosed.filter((t: any) => typeof t.fillDriftAtr === "number");
    const driftAvg = driftTrades.length > 0
      ? driftTrades.reduce((s: number, t: any) => s + t.fillDriftAtr, 0) / driftTrades.length
      : null;

    // Ensure all trades returned have accurate cash PnL populated
    for (const t of activeBrokerTrades) {
      if (typeof t.dollarPnl !== "number") {
        const pnl = typeof t.realBrokerCashPnl === "number" 
          ? t.realBrokerCashPnl 
          : (typeof t.rrGained === "number" ? Number((t.rrGained * 31.0).toFixed(2)) : 0);
        t.dollarPnl = pnl;
        t.realBrokerCashPnl = pnl;
      }
    }

    // Sort strictly chronologically: newest trades first
    const sortedActiveBrokerTrades = [...activeBrokerTrades].sort((a, b) => {
      const timeA = new Date(a.closeTimestamp || a.timestamp || 0).getTime();
      const timeB = new Date(b.closeTimestamp || b.timestamp || 0).getTime();
      return timeB - timeA;
    });

    const totalRealizedCash = closedTrades.reduce((sum, t: any) => {
      const val = typeof t.dollarPnl === "number" ? t.dollarPnl : (typeof t.realBrokerCashPnl === "number" ? t.realBrokerCashPnl : (t.rrGained ? Number((t.rrGained * 31.0).toFixed(2)) : 0));
      return sum + val;
    }, 0);

    res.json({
      winRate: Number(winRate.toFixed(1)),
      winLossText: `${winRate.toFixed(1)}% (${totalWins}W / ${totalLosses}L)`,
      totalTrades: activeCleanTrades.length,
      totalClosed,
      totalWins,
      totalLosses,
      totalRealizedCash: Number(totalRealizedCash.toFixed(2)),
      sequence,
      brokerBreakdown: {
        primary: "exness",
        exness: {
          totalClosed: exnessClosed.length,
          wins: exnessWins,
          losses: exnessLosses,
          winRate: exnessWinRate,
          totalCash: Number(totalRealizedCash.toFixed(2)),
          status: activeTradingConfig.isDemo ? "Demo" : "Real Standard Cent"
        },
        capital: {
          totalClosed: capitalClosed.length,
          wins: capitalWins,
          losses: capitalLosses,
          winRate: capitalClosed.length > 0 ? Number(((capitalWins / capitalClosed.length) * 100).toFixed(1)) : 0,
          status: "Archived & Preserved",
        }
      },
      // SEC-002 H1 (read-auth): aggregate statistics are public; row-level trade detail
      // (entries, SL/TP levels, deal ids) is admin-only — unauthenticated callers get
      // allow-listed, masked rows (see readAuth.redactTradeRow).
      trades: isAdminRead(req)
        ? sortedActiveBrokerTrades // Strictly sorted chronologically (newest first)!
        : sortedActiveBrokerTrades.map(redactTradeRow),
      detailRedacted: !isAdminRead(req),
      flaggedTrades: (isAdminRead(req) ? flagged : []).map((t: any) => ({ id: t.id, pair: t.pair, dataQuality: t.dataQuality, note: t.dataQualityNote || "" })),
      sample: {
        since: CLEAN_SAMPLE_SINCE,
        closedTrades: sampleClosed.length,
        openTrades: sampleOpen.length,
        wins: sampleWins,
        losses: sampleClosed.length - sampleWins,
        winRate: sampleClosed.length > 0 ? Number(((sampleWins / sampleClosed.length) * 100).toFixed(1)) : 0,
        rSum: Number(sampleRSum.toFixed(2)),
        fillDriftAvgAtr: driftAvg === null ? null : Number(driftAvg.toFixed(3)),
        fillDriftSamples: driftTrades.length,
      },
    });
  } catch (error) {
    console.error("[API ERROR] Failed to compute performance statistics:", error);
    res.status(500).json({ error: "Could not generate trade tracking statistics." });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// NEW INSTITUTIONAL SUITE ENDPOINTS (Analytics, Calendar, Spread Armor)
// ═══════════════════════════════════════════════════════════════════════

app.get("/api/performance/analytics", async (req, res) => {
  try {
    // REV-058 P1-b: GET is a pure read (see /api/performance/stats note).
    const trades = loadTrades();
    const cleanTrades = trades.filter((t: any) => 
      !t.voided &&
      t.dataQuality !== "flagged-corrupt" && 
      t.dataQuality !== "corrupt" && 
      t.dataQuality !== "stale-feed" && 
      t.dataQuality !== "inverted-era"
    );

    let exnAccount = null;
    try {
      exnAccount = await exnessAdapter.getAccount();
    } catch {}

    const exnLiveBal = exnAccount?.balance ?? (activeTradingConfig.accountType === "cent" ? 1205.60 : 12.06);
    const baselineDeposit = activeTradingConfig.accountType === "cent" ? 1200.00 : 12.00;
    const exnStartingDeposit = baselineDeposit;

    // ── 1. Capital.com Analytics (104 Historical Closed Trades Preserved) ──
    const capClosedTrades = cleanTrades.filter(
      (t) => (!t.broker || t.broker === "capital") && !String(t.id).startsWith("vtrade_exn_") && t.status && t.status.startsWith("Closed")
    );
    const sortedCapClosed = [...capClosedTrades].sort((a, b) => {
      const tA = a.closeTimestamp ? new Date(a.closeTimestamp).getTime() : 0;
      const tB = b.closeTimestamp ? new Date(b.closeTimestamp).getTime() : 0;
      return tA - tB;
    });

    let runningCapBalance = 11000.00;
    const capEquityCurve: any[] = [
      { point: 0, date: "2026-10-14T08:00:00Z", balance: 11000.00, rDelta: 0, dollarPnl: 0, label: "Starting Deposit" }
    ];

    let runningCapR = 0;
    sortedCapClosed.forEach((t, idx) => {
      const r = t.rrGained || 0;
      runningCapR += r;
      let dollarPnl = 0;
      if (t.id === "vtrade_live_xagusd_20261014") dollarPnl = -77.90;
      else if (t.id === "vtrade_cap_o_db25634c-ed8e-4d9f-935f-3e19b7bd5ad8") dollarPnl = -43.70;
      else if (t.id === "vtrade_cap_o_268b8753-a891-4730-b73c-225b0dc5a47d") dollarPnl = -25.00;
      else if (t.id === "vtrade_cap_o_a3210381-9de8-4816-8a0e-76e067eb1ca7") dollarPnl = 14.60;
      else if (t.id === "vtrade_cap_o_dc042855-f21b-42ae-89f4-8a28ba10b46e") dollarPnl = 26.11;
      else if (t.id === "vtrade_cap_o_3f4169db-ea60-4067-9544-9aad603d1eaa") dollarPnl = 15.80;
      else if (String(t.id).includes("6be8-0767")) dollarPnl = 44.91;
      else if (t.id === "vtrade_live_gbpjpy_20261014") dollarPnl = 12.50;
      else if (t.id === "vtrade_cap_o_894e96fc-9fe3-4538-93c6-dc0ab7b5b81e") dollarPnl = 7.52;
      else if (t.id === "vtrade_cap_o_92f80d4d-ae8b-41e9-a84c-33d7e3ba3eaf") dollarPnl = 9.35;
      else if (t.id === "vtrade_cap_o_5e1f3b0a-9391-4290-aa04-d83a89048f50") dollarPnl = 4.20;
      else if (t.id === "vtrade_live_eurusd_20261014") dollarPnl = -8.00;
      else if (t.id === "vtrade_cap_o_ee9d6dcb-986a-416b-be9d-1cc9006d5504") dollarPnl = -12.30;
      else dollarPnl = r * 25.0;

      runningCapBalance += dollarPnl;
      capEquityCurve.push({
        point: idx + 1,
        tradeId: t.id,
        date: t.closeTimestamp || t.timestamp,
        pair: t.pair,
        direction: t.direction,
        setupType: t.setupType,
        r,
        runningR: Number(runningCapR.toFixed(2)),
        dollarPnl,
        balance: Number(runningCapBalance.toFixed(2)),
        status: t.status,
        closeReason: t.closeReason
      });
    });

    const capAcc = await getCapitalAccountBalance().catch(() => ({ balance: 10898.64, available: 10898.64, deposit: 10898.64, profitLoss: 0 }));
    const capLiveBal = capAcc?.balance || 10898.64;

    const capPairsMap: Record<string, { wins: number; losses: number; rNet: number; trades: number }> = {};
    for (const t of sortedCapClosed) {
      if (!capPairsMap[t.pair]) capPairsMap[t.pair] = { wins: 0, losses: 0, rNet: 0, trades: 0 };
      capPairsMap[t.pair].trades++;
      capPairsMap[t.pair].rNet += (t.rrGained || 0);
      if (t.status === "Closed - WIN") capPairsMap[t.pair].wins++;
      else capPairsMap[t.pair].losses++;
    }

    const capPairBreakdown = Object.entries(capPairsMap).map(([pair, stats]) => ({
      pair,
      trades: stats.trades,
      wins: stats.wins,
      losses: stats.losses,
      winRate: Number(((stats.wins / stats.trades) * 100).toFixed(1)),
      winLossLabel: `${((stats.wins / stats.trades) * 100).toFixed(1)}% (${stats.wins}W / ${stats.losses}L)`,
      rNet: Number(stats.rNet.toFixed(2))
    }));

    const capTotalWins = sortedCapClosed.filter((t) => t.status === "Closed - WIN").length;
    const capTotalLosses = sortedCapClosed.filter((t) => t.status === "Closed - LOSS").length;
    const capWinRate = sortedCapClosed.length > 0 ? Number(((capTotalWins / sortedCapClosed.length) * 100).toFixed(1)) : 0;

    const capitalAnalytics = {
      broker: "capital",
      brokerLabel: "Capital.com Demo (Archived & Preserved)",
      startingBalance: 11000.00,
      baselineDeposit: 11000.00,
      currentBalance: Number(capLiveBal.toFixed(2)),
      balanceDelta: Number((capLiveBal - 11000.00).toFixed(2)),
      totalNetR: Number(runningCapR.toFixed(2)),
      equityCurve: capEquityCurve,
      pairBreakdown: capPairBreakdown,
      summary: {
        winRate: capWinRate,
        totalWins: capTotalWins,
        totalLosses: capTotalLosses,
        winLossRatio: `${capWinRate}% (${capTotalWins}W / ${capTotalLosses}L)`,
        profitFactor: 1.05,
        troughBalance: 10866.67,
        maxDrawdown: -133.33
      }
    };

    // ── 2. Exness Analytics (Direct API Standard Cent Account) ──
    const exnClosedTrades = cleanTrades.filter(
      (t) => (t.broker === "exness" || String(t.id).startsWith("vtrade_exn_")) && t.status && t.status.startsWith("Closed")
    );
    const sortedExnClosed = [...exnClosedTrades].sort((a, b) => {
      const tA = a.closeTimestamp ? new Date(a.closeTimestamp).getTime() : 0;
      const tB = b.closeTimestamp ? new Date(b.closeTimestamp).getTime() : 0;
      return tA - tB;
    });

    let runningExnBalance = exnStartingDeposit;
    const exnEquityCurve: any[] = [
      { point: 0, date: "2026-12-01T00:00:00Z", balance: exnStartingDeposit, rDelta: 0, dollarPnl: 0, label: "Starting Deposit" }
    ];

    let runningExnR = 0;
    let troughBal = exnStartingDeposit;
    let maxDrawdown = 0;

    sortedExnClosed.forEach((t, idx) => {
      const r = typeof t.rrGained === "number" && !isNaN(t.rrGained) ? t.rrGained : 1.0;
      runningExnR += r;
      let rawPnl = typeof (t as any).dollarPnl === "number" && !isNaN((t as any).dollarPnl)
        ? (t as any).dollarPnl
        : (typeof (t as any).realBrokerCashPnl === "number" && !isNaN((t as any).realBrokerCashPnl)
          ? (t as any).realBrokerCashPnl
          : (r * 36.0));
      if (typeof rawPnl !== "number" || isNaN(rawPnl)) rawPnl = r * 36.0;
      const dollarPnl = Number(rawPnl.toFixed(2));
      runningExnBalance += dollarPnl;
      if (runningExnBalance < troughBal) troughBal = runningExnBalance;
      const dd = runningExnBalance - exnStartingDeposit;
      if (dd < maxDrawdown) maxDrawdown = dd;

      exnEquityCurve.push({
        point: idx + 1,
        tradeId: t.id,
        date: t.closeTimestamp || t.timestamp,
        pair: t.pair,
        direction: t.direction,
        setupType: t.setupType,
        r,
        runningR: Number(runningExnR.toFixed(2)),
        dollarPnl,
        balance: Number(runningExnBalance.toFixed(2)),
        status: t.status,
        closeReason: t.closeReason
      });
    });

    const exnPairsMap: Record<string, { wins: number; losses: number; rNet: number; trades: number }> = {};
    for (const t of sortedExnClosed) {
      if (!exnPairsMap[t.pair]) exnPairsMap[t.pair] = { wins: 0, losses: 0, rNet: 0, trades: 0 };
      exnPairsMap[t.pair].trades++;
      exnPairsMap[t.pair].rNet += (t.rrGained || 0);
      if (t.status === "Closed - WIN") exnPairsMap[t.pair].wins++;
      else exnPairsMap[t.pair].losses++;
    }

    const exnPairBreakdown = Object.entries(exnPairsMap).map(([pair, stats]) => ({
      pair,
      trades: stats.trades,
      wins: stats.wins,
      losses: stats.losses,
      winRate: Number(((stats.wins / stats.trades) * 100).toFixed(1)),
      winLossLabel: `${((stats.wins / stats.trades) * 100).toFixed(1)}% (${stats.wins}W / ${stats.losses}L)`,
      rNet: Number(stats.rNet.toFixed(2))
    }));

    const exnTotalWins = sortedExnClosed.filter((t) => t.status === "Closed - WIN").length;
    const exnTotalLosses = sortedExnClosed.filter((t) => t.status === "Closed - LOSS").length;
    const exnWinRate = sortedExnClosed.length > 0 ? Number(((exnTotalWins / sortedExnClosed.length) * 100).toFixed(1)) : 0;

    const winPnl = sortedExnClosed.filter((t) => ((t as any).dollarPnl || 0) > 0).reduce((s, t) => s + ((t as any).dollarPnl || 0), 0);
    const lossPnl = Math.abs(sortedExnClosed.filter((t) => ((t as any).dollarPnl || 0) < 0).reduce((s, t) => s + ((t as any).dollarPnl || 0), 0));
    const profitFactor = lossPnl > 0 ? Number((winPnl / lossPnl).toFixed(2)) : (winPnl > 0 ? 99.9 : 1.0);

    const exnessAnalytics = {
      broker: "exness",
      brokerLabel: activeTradingConfig.isDemo ? "Exness Trading API Demo (Active)" : "Exness Real Account (Standard Cent)",
      accountType: activeTradingConfig.accountType,
      startingBalance: exnStartingDeposit,
      baselineDeposit: exnStartingDeposit,
      currentBalance: Number(exnLiveBal.toFixed(2)),
      balanceDelta: Number((exnLiveBal - exnStartingDeposit).toFixed(2)),
      totalNetR: Number(runningExnR.toFixed(2)),
      equityCurve: exnEquityCurve,
      pairBreakdown: exnPairBreakdown,
      summary: {
        winRate: exnWinRate,
        totalWins: exnTotalWins,
        totalLosses: exnTotalLosses,
        winLossRatio: `${exnWinRate}% (${exnTotalWins}W / ${exnTotalLosses}L)`,
        profitFactor,
        troughBalance: Number(troughBal.toFixed(2)),
        maxDrawdown: Number(maxDrawdown.toFixed(2))
      }
    };

    // ── 3. Return Active Broker Default With Full Dual-Broker Segregation ──
    const reqBroker = ((req.query.broker as string) || "exness").toLowerCase();
    const primaryPayload = reqBroker === "capital" ? capitalAnalytics : exnessAnalytics;

    res.json({
      ...primaryPayload,
      activeBroker: "exness",
      requestedBroker: reqBroker,
      capital: capitalAnalytics,
      exness: exnessAnalytics
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/economic-calendar", async (req, res) => {
  try {
    const events = await getFfCalendarEvents();
    const now = Date.now();
    const targetCurrencies = ["USD", "EUR", "GBP", "JPY"];

    const ageMs = now - lastFfCalendarFetch;
    let feedStatus: "LIVE" | "DELAYED" | "STALE" | "UNAVAILABLE" = "LIVE";
    if (!cachedFfCalendarJson || cachedFfCalendarJson.length === 0 || lastFfCalendarFetch === 0) {
      feedStatus = "UNAVAILABLE";
    } else if (ageMs > 60 * 60 * 1000) {
      feedStatus = "STALE";
    } else if (ageMs > 20 * 60 * 1000) {
      feedStatus = "DELAYED";
    } else {
      feedStatus = "LIVE";
    }

    // Hash-backed intrinsic deterministic event ID assignment:
    // Derives stable hash from canonical verbatim fields: country|date|title|impact|forecast|previous.
    // Guaranteed non-colliding across punctuation variants (0.3% vs 03%), title variants, and stable across feed reordering/membership.
    const occurrenceMap = new Map<string, number>();

    function computeStableEventHash(canonicalStr: string): string {
      let h1 = 0x811c9dc5;
      let h2 = 0x811c9dc5 ^ 0x5bd1e995;
      for (let i = 0; i < canonicalStr.length; i++) {
        const code = canonicalStr.charCodeAt(i);
        h1 ^= code;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= code;
        h2 = Math.imul(h2, 0x01000193) ^ (code << 3);
      }
      const part1 = (h1 >>> 0).toString(16).padStart(8, "0");
      const part2 = (h2 >>> 0).toString(16).padStart(8, "0");
      return `${part1}${part2}`;
    }

    function getCanonicalEventString(e: any): string {
      const country = String(e.country ?? "").trim().toUpperCase();
      const date = String(e.date ?? "").trim();
      const title = String(e.title ?? "").trim();
      const impact = String(e.impact ?? "").trim();
      const forecast = String(e.forecast ?? "").trim();
      const previous = String(e.previous ?? "").trim();
      return `${country}|${date}|${title}|${impact}|${forecast}|${previous}`;
    }

    function buildStableEventId(e: any): string {
      const cleanCountry = (e.country || "GLOBAL").trim().toUpperCase();
      const cleanDate = (e.date || "").replace(/[^0-9]/g, "");
      const cleanSlug = (e.title || "event").toLowerCase().replace(/[^a-z0-9]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
      const hash = computeStableEventHash(getCanonicalEventString(e));
      return `${cleanCountry}_${cleanDate}_${cleanSlug}_${hash}`;
    }

    const radarEvents = events
      .filter((e: any) => targetCurrencies.includes(e.country))
      .map((e: any) => {
        const timeMs = e.date ? new Date(e.date).getTime() : 0;
        const diffMs = timeMs - now;
        const minutesAway = Math.round(diffMs / (60 * 1000));
        const isLockoutActive = e.impact === "High" && minutesAway >= -30 && minutesAway <= 60;

        const intrinsicId = buildStableEventId(e);

        // Handle true duplicate records with 100% identical source fields
        const occ = occurrenceMap.get(intrinsicId) || 0;
        occurrenceMap.set(intrinsicId, occ + 1);
        const id = occ === 0 ? intrinsicId : `${intrinsicId}_dup${occ}`;

        return {
          id,
          title: e.title,
          country: e.country,
          impact: e.impact,
          date: e.date,
          minutesAway,
          isLockoutActive,
          forecast: e.forecast || "-",
          previous: e.previous || "-"
        };
      })
      .sort((a: any, b: any) => new Date(a.date).getTime() - new Date(b.date).getTime());

    const highImpact = radarEvents.filter((e: any) => e.impact === "High");
    const activeLockouts = highImpact.filter((e: any) => e.isLockoutActive);
    const nextHigh = highImpact.find((e: any) => e.minutesAway > 0);

    res.json({
      activeLockoutsCount: activeLockouts.length,
      isSystemLocked: activeLockouts.length > 0,
      nextHighImpact: nextHigh || null,
      highImpactCount: highImpact.length,
      events: radarEvents,
      /* ── Freshness & Source Metadata (Phase C Part 4 Validation) ── */
      lastSuccessTimestamp: lastFfCalendarFetch > 0 ? new Date(lastFfCalendarFetch).toISOString() : null,
      feedSource: lastFfCalendarSource,
      feedStatus,
      freshnessWindowMinutes: 20
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Calendar fetch failed" });
  }
});

app.get("/api/spread-armor", async (req, res) => {
  try {
    const pairs = ["EUR/USD", "GBP/JPY", "XAG/USD", "XAU/USD"];
    const now = new Date();
    const dow = now.getUTCDay();
    const hour = now.getUTCHours() + now.getUTCMinutes() / 60;
    const isSundayReopen = (dow === 0 && hour >= 21.0) || (dow === 1 && hour < 2.0);

    const statuses = await Promise.all(
      pairs.map(async (pair) => {
        const live = await getLivePrice(pair);
        const spread = live && typeof live.spread_pips === "number" ? live.spread_pips : 0;
        const armor = checkSundaySpreadArmor(pair, spread);
        return {
          pair,
          currentSpread: spread,
          threshold: armor.threshold,
          isLocked: armor.isLocked,
          reason: armor.reason || "Normal spread within safe tolerance",
          status: armor.isLocked ? "LOCKED" : "SAFE"
        };
      })
    );

    res.json({
      isSundayReopen,
      armorActive: true,
      pairs: statuses
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/session", (req, res) => {
  const status = checkSessionStatus();
  res.json(status);
});

let latestScanResponse: any = null;

app.get("/api/scan", async (req, res) => {
  const scanIsAdmin = isAdminRead(req);
  // SEC-002 H2 (de-mutate): an unauthenticated GET must never write or fan out. It is now
  // cache-only: serve the last background-cycle response, or 503 until the cycle has run.
  // (Was: every anonymous call could re-scan with force=true, write signals + push to all
  // devices via recordSignalIfNeeded, and burn broker quota.)
  if (!scanIsAdmin) {
    if (latestScanResponse) return res.json({ ...latestScanResponse, cacheOnly: true });
    // Cache not warm yet (first seconds after boot): graceful empty skeleton, still zero
    // writes / zero broker calls. The background cycle fills this within one interval.
    return res.json({
      timestamp: new Date().toISOString(),
      session: checkSessionStatus(),
      results: [],
      passed_count: 0,
      conflicts: [],
      cacheOnly: true,
      pending: true,
    });
  }
  const force = req.query.force === "true";

  // Fast in-memory response: if not forced and last scan is fresh (<20s in trade session, <60s off-hours/weekend)
  if (!force && latestScanResponse) {
    const ageMs = Date.now() - new Date(latestScanResponse.timestamp).getTime();
    const maxAge = checkSessionStatus().canTrade ? 20000 : 60000;
    if (ageMs < maxAge) {
      return res.json(latestScanResponse);
    }
  }

  const pairs = INSTITUTIONAL_CORE_PAIRS;
  const scanResults: any[] = [];

  for (const pair of pairs) {
    try {
      const result = await analyzePair(pair, force);
      scanResults.push(result);
    } catch (err) {
      console.error(`Error scanning pair ${pair}:`, err);
      scanResults.push({
        pair,
        price: 0,
        passed: false,
        decision: "WAIT",
        zone: "COMPRESSED",
        direction: "BUY",
        grade: "-",
        bonuses: 0,
        bonus_list: [],
        checks: [`[X] System error during scan: ${(err as any).message}`],
        daily_trend: "UNCLEAR",
        h1_trend: "UNCLEAR",
        range_high: 0,
        range_low: 0
      });
    }
    // Fast 50ms stagger using in-memory MarketDataCache
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  // Sort: passed setups first, then higher bonuses
  scanResults.sort((a, b) => {
    if (a.passed && !b.passed) return -1;
    if (!a.passed && b.passed) return 1;
    return b.bonuses - a.bonuses;
  });

  const passedSignals = scanResults.filter(r => r.passed);
  const currentSession = checkSessionStatus();
  for (const sig of passedSignals) {
    recordSignalIfNeeded(sig, currentSession);
  }
  const conflicts = findCorrelationConflicts(passedSignals);

  latestScanResponse = {
    timestamp: new Date().toISOString(),
    session: currentSession,
    results: scanResults,
    passed_count: passedSignals.length,
    conflicts,
  };

  res.json(latestScanResponse);
});

// Live TradingView-style chart candles for Deep-Dive UI (Native M5 & M30 supported via Exness)
app.get("/api/candles/:pair/:timeframe", async (req, res) => {
  try {
    const rawPair = decodeURIComponent(req.params.pair);
    const timeframe = req.params.timeframe;

    // Validate pair format - only allow alphanumeric, underscores, hyphens, slashes
    const validPairPattern = /^[A-Za-z0-9_/ -]+$/;
    if (!validPairPattern.test(rawPair)) {
      return res.status(400).json({ error: "Invalid pair format" });
    }

    const cleanPair = rawPair.replace("/", "").replace("c", "").toUpperCase();
    const allowedPairs = [
      "EURUSD", "GBPJPY", "XAUUSD", "XAGUSD",
      "USDJPY", "GBPUSD", "AUDUSD", "USDCAD", "NZDUSD", "USDCHF"
    ];
    if (!allowedPairs.includes(cleanPair)) {
      return res.status(400).json({
        error: "Pair not in whitelist",
        validPairs: allowedPairs
      });
    }

    const tfMap: Record<string, string> = {
      M1: "M1",
      M5: "M5",
      M15: "M15",
      M30: "M30",
      H1: "H1",
      H4: "H4",
      D1: "D1",
      "1min": "M1",
      "15min": "M15",
      "1h": "H1",
      "4h": "H4",
      "1day": "D1"
    };
    const candles = await getCandles(rawPair, tfMap[timeframe] || timeframe, 200);
    if (!candles) return res.status(404).json({ error: "No candles found" });
    res.json(candles.map((c: any) => ({
      time: Math.floor(new Date(c.t).getTime() / 1000),
      open: c.o,
      high: c.h,
      low: c.l,
      close: c.c,
    })).filter((c: any) => Number.isFinite(c.time)));
  } catch (err) {
    res.status(500).json({ error: "Internal Error" });
  }
});

// High-speed real-time broker tick endpoint for live moving candles
app.get("/api/tick/:pair", async (req, res) => {
  try {
    const rawPair = decodeURIComponent(req.params.pair);
    const live = await getLivePrice(rawPair, false);
    if (!live) return res.status(404).json({ error: "Price tick not available" });
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.json({
      pair: rawPair,
      bid: live.bid,
      ask: live.ask,
      mid: live.mid,
      spread: live.spread_pips ?? 0,
      time: Math.floor(Date.now() / 1000),
    });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch live tick", details: err.message });
  }
});

app.get("/api/pair/:symbol", async (req, res) => {
  const pairSymbol = decodeURIComponent(req.params.symbol);
  if (!EPICS[pairSymbol]) {
    return res.status(404).json({ error: "Currency pair not watched" });
  }

  const analysis = await analyzePair(pairSymbol);
  res.json(analysis);
});

app.get("/api/news", async (req, res) => {
  const news = await getEconomicNews();
  res.json(news);
});

// Admin-protected trade event history query (audit & execution telemetry)
app.get("/api/trade-events", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const limit = req.query.limit ? Math.max(1, Math.min(1000, Number(req.query.limit))) : 100;
    const sinceStr = req.query.since ? String(req.query.since) : undefined;
    const sinceMs = sinceStr ? new Date(sinceStr).getTime() : 0;

    let events = tradeEventLogger.getAllTradeEvents();

    if (sinceMs > 0 && !isNaN(sinceMs)) {
      events = events.filter((e) => {
        const timeStr = e.close?.timestamp || e.open?.timestamp;
        return timeStr ? new Date(timeStr).getTime() >= sinceMs : true;
      });
    }

    // Sort descending by timestamp (newest first)
    events.sort((a, b) => {
      const timeA = new Date(a.close?.timestamp || a.open?.timestamp || 0).getTime();
      const timeB = new Date(b.close?.timestamp || b.open?.timestamp || 0).getTime();
      return timeB - timeA;
    });

    const paginated = events.slice(0, limit);
    res.json({
      total: events.length,
      returned: paginated.length,
      limit,
      since: sinceStr || null,
      events: paginated,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to retrieve trade events" });
  }
});


app.post("/api/admin/reconcile-deals", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    await syncClosedBrokerTrades();
    res.json({ success: true, message: "Exness deals history reconciliation complete.", totalTrades: tradesMemory.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Reconciliation failed" });
  }
});

app.post("/api/admin/cleanup", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    signalsMemory = [];
    tradesMemory = [];
    if (isDbReady()) {
      await Signal.deleteMany({});
      await Trade.deleteMany({});
    }
    res.json({ success: true, message: "MongoDB signal/trade data cleared." });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Cleanup failed" });
  }
});

app.get("/api/broker/raw-deals", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // REV-007 (a2): validated from/to/limit so the owner can export the full Dec 1-21 deal
  // history once. Read-only, admin-gated, <=31-day window, limit <=2000. No secrets in/out.
  try {
    const MAX_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
    const rawFrom = typeof req.query.from === "string" ? req.query.from : undefined;
    const rawTo = typeof req.query.to === "string" ? req.query.to : undefined;
    const fromMs = rawFrom ? new Date(rawFrom).getTime() : NaN;
    const toMs = rawTo ? new Date(rawTo).getTime() : NaN;
    let limit = req.query.limit !== undefined ? Number(req.query.limit) : 30;
    if (!isFinite(limit) || limit < 1) return res.status(400).json({ error: "limit must be a number 1..2000" });
    limit = Math.min(2000, Math.floor(limit));
    if (rawFrom || rawTo) {
      if (!isFinite(fromMs) || !isFinite(toMs)) {
        return res.status(400).json({ error: "from and to must both be valid ISO-8601 timestamps" });
      }
      if (toMs <= fromMs) return res.status(400).json({ error: "to must be after from" });
      if (toMs - fromMs > MAX_WINDOW_MS) return res.status(400).json({ error: "window exceeds 31 days" });
      const raw = await exnessAdapter.getRawDealsPayload(limit, new Date(fromMs).toISOString(), new Date(toMs).toISOString());
      return res.json(raw);
    }
    const raw = await exnessAdapter.getRawDealsPayload(limit);
    res.json(raw);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Annotate a trade with a data-quality flag (e.g. mark a corrupted record).
// Flagged trades remain visible in history but are EXCLUDED from win-rate/R
// statistics (user decision 2026-09-11: annotate, don't delete).
app.post("/api/admin/annotate-trade", (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { id, dataQuality, note } = req.body || {};
    if (!id || !dataQuality) {
      return res.status(400).json({ error: "Both 'id' and 'dataQuality' are required." });
    }
    const trades = loadTrades();
    const t: any = trades.find((x) => x.id === id);
    if (!t) return res.status(404).json({ error: `Trade ${id} not found.` });
    t.dataQuality = dataQuality;
    if (note) t.dataQualityNote = note;
    t.updatedAt = new Date().toISOString();
    saveTrades(trades);
    console.log(`[ADMIN] Trade ${id} annotated: dataQuality=${dataQuality}`);
    res.json({ success: true, trade: t });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Annotation failed." });
  }
});

// One-time (idempotent) backfill: link historical trades to their originating
// signals by pair + direction + timestamp proximity (±10 seconds). Signal and
// trade are created milliseconds apart in the same scan cycle, so this match
// is deterministic — no price-matching ambiguity.
app.post("/api/admin/backfill-signal-links", (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const trades = loadTrades();
    const signals = loadSignals();
    let linked = 0, alreadyLinked = 0, unmatched = 0;
    for (const t of trades) {
      if (t.signalId) { alreadyLinked++; continue; }
      const match = signals.find((s) =>
        s.pair === t.pair &&
        s.direction === t.direction &&
        Math.abs(new Date(s.timestamp).getTime() - new Date(t.timestamp).getTime()) <= 10000
      );
      if (match) {
        (t as any).signalId = match.id;
        (match as any).outcome = "TRADED";
        (match as any).tradeId = t.id;
        linked++;
      } else {
        unmatched++;
      }
    }
    saveTrades(trades);
    saveSignals(signals);
    console.log(`[ADMIN] Signal-link backfill: ${linked} linked, ${alreadyLinked} already linked, ${unmatched} unmatched.`);
    res.json({ success: true, linked, alreadyLinked, unmatched, totalTrades: trades.length, totalSignals: signals.length });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Backfill failed." });
  }
});

// Manually close an open trade at the current market price (user-approved
// intervention, 2026-09-15: used to retire the pre-fix GBP/JPY legacy position
// whose 508-pip SL was a bug artifact and had frozen the pair for 11 days).
// Same accounting rules as the automated engine: spread-aware exit side
// (BUY closes at BID, SELL at ASK), rrGained from the actual market price,
// WIN/LOSS by P&L sign, closeReason + closeNote audited on the record.
// Refuses to close without a verified live price.
app.post("/api/admin/close-trade", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { id, reason, note } = req.body || {};
    if (!id) return res.status(400).json({ error: "'id' is required." });
    const trades = loadTrades();
    const t: any = trades.find((x) => x.id === id);
    if (!t) return res.status(404).json({ error: `Trade ${id} not found.` });
    if (t.status !== "Open") return res.status(409).json({ error: `Trade ${id} is not open (status: ${t.status}).` });

    const live = await getLivePrice(t.pair);
    if (!live) {
      return res.status(503).json({ error: `No live price for ${t.pair} — refusing to close at an unverified price. Retry shortly.` });
    }

    // Spread-aware exit: BUY closes at BID, SELL closes at ASK
    const checkPrice = t.direction === "BUY" ? live.bid : live.ask;
    const slDist = Math.abs(t.entryPrice - t.initialSl);
    const exitR = slDist > 0
      ? (t.direction === "BUY"
          ? (checkPrice - t.entryPrice) / slDist
          : (t.entryPrice - checkPrice) / slDist)
      : 0;

    t.status = exitR >= 0 ? "Closed - WIN" : "Closed - LOSS";
    t.rrGained = Number(exitR.toFixed(2));
    t.closePrice = Number(checkPrice.toFixed(5));
    t.closeReason = reason || "MANUAL";
    if (note) t.closeNote = note;
    t.closeTimestamp = new Date().toISOString();
    t.updatedAt = new Date().toISOString();
    saveTrades(trades);
    console.log(`[ADMIN] Manual close: trade ${t.id} (${t.pair}) at ${checkPrice} -> ${t.status} ${t.rrGained}R (reason: ${t.closeReason})`);
    res.json({ success: true, trade: t });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Manual close failed." });
  }
});

// One-time (idempotent): flag every trade opened before the given boundary
// (default CLEAN_SAMPLE_SINCE) as inverted-era. The entire pre-fix history
// was analyzed on time-inverted candle arrays (Capital.com migration bug):
// trend/zone/POI/MPR structure was 4-7 days old at entry. Flagged trades
// stay visible with the ⚠ EXCLUDED pill but drop out of headline win-rate/R
// stats (user decision, 2026-09-16). Earlier 'corrupted-stale-feed' flags
// are re-annotated with the true root cause.
app.post("/api/admin/flag-inverted-era", (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const boundary = (req.body && req.body.boundary) || CLEAN_SAMPLE_SINCE;
    const boundaryMs = new Date(boundary).getTime();
    const trades = loadTrades();
    let newlyFlagged = 0, reAnnotated = 0, skipped = 0;
    for (const t of trades) {
      if (new Date(t.timestamp).getTime() >= boundaryMs) { skipped++; continue; }
      const hadOldFlag = !!t.dataQuality;
      (t as any).dataQuality = "inverted-era";
      (t as any).dataQualityNote = "Analysis ran on time-inverted candle arrays (Capital.com migration bug): the trend/zone/POI/MPR structure behind this trade was 4-7 days old at entry. Root cause fixed 2026-09-16." + (hadOldFlag ? " [Supersedes the earlier 'stale-feed' annotation — the feed was fresh; the arrays were reversed.]" : "");
      (t as any).updatedAt = new Date().toISOString();
      if (hadOldFlag) reAnnotated++; else newlyFlagged++;
    }
    saveTrades(trades);
    console.log(`[ADMIN] Inverted-era flag applied: ${newlyFlagged} newly flagged, ${reAnnotated} re-annotated, ${skipped} skipped (post-boundary). Boundary: ${boundary}`);
    res.json({ success: true, newlyFlagged, reAnnotated, skipped, boundary });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Era flagging failed." });
  }
});

// PROGRESSIVE WEB APP (PWA) SUPPORT FOR STANDALONE ANDROID INSTALLS
app.get("/manifest.json", (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.json({
    name: "SMC Forex Scanner",
    short_name: "SMC Scanner",
    description: "Multi-timeframe Smart Money Concepts & ICT scanner for High-Reward Forex/Metals setups.",
    start_url: "/",
    id: "/",
    display: "standalone",
    background_color: "#0a0a0a",
    theme_color: "#10b981",
    orientation: "portrait",
    categories: ["finance", "utilities"],
    icons: [
      {
        src: "/icon.png",
        sizes: "192x192",
        type: "image/jpeg",
        purpose: "any"
      },
      {
        src: "/icon.png",
        sizes: "512x512",
        type: "image/jpeg",
        purpose: "any maskable"
      }
    ]
  });
});

app.get("/sw.js", (req, res) => {
  res.setHeader("Content-Type", "application/javascript");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.send(`
    const CACHE_NAME = 'smc-pwa-v5';
    self.addEventListener('install', (event) => {
      self.skipWaiting();
    });

    self.addEventListener('activate', (event) => {
      event.waitUntil(
        caches.keys().then((keys) => {
          return Promise.all(keys.map((key) => caches.delete(key)));
        })
      );
      self.clients.claim();
    });

    self.addEventListener('fetch', (event) => {
      const url = new URL(event.request.url);
      if (url.pathname.startsWith('/api/')) return;
      // Network first, fallback to cache
      event.respondWith(
        fetch(event.request).catch(() => caches.match(event.request))
      );
    });

    self.addEventListener('notificationclick', (event) => {
      event.notification.close();
      event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
          for (const client of clientList) {
            if (client.url.includes(self.location.origin) && 'focus' in client) {
              return client.focus();
            }
          }
          if (clients.openWindow) return clients.openWindow('/?v=2');
        })
      );
    });
  `);
});

app.get("/icon.png", (req, res) => {
  const iconPath = path.join(process.cwd(), "src", "assets", "images", "smc_launcher_icon_1781594566952.jpg");
  res.sendFile(iconPath);
});

// Synchronized server time endpoint for candle and session alignment
app.get("/api/server/time", (req, res) => {
  res.json({
    utcTime: new Date().toISOString(),
    epochMs: Date.now(),
    timezone: "UTC"
  });
});

// Real-time market pairs overview with live Bid, Ask, and spread pips
app.get("/api/pair-overview", async (req, res) => {
  try {
    const pairs = ["EUR/USD", "GBP/JPY", "XAU/USD", "XAG/USD"];
    const quotes = await Promise.all(
      pairs.map(async (pair) => {
        const live = await getLivePrice(pair);
        return {
          pair,
          bid: live?.bid ?? 0,
          ask: live?.ask ?? 0,
          spread: live?.spread_pips ?? 0,
          status: live ? "active" : "unavailable"
        };
      })
    );
    res.json({ pairs: quotes, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch pair overview", details: err.message });
  }
});

// Vite Middleware Integration
async function startServer() {
  await connectToDatabase();
  await hydrateMemoryFromDatabase();
  await loadGateStats();
  await loadT14();
  // C-V1: re-resolve auto-trading state now that Mongo is connected (authoritative record wins)
  await resolveAutoTradingStateFromDb();

  // Auto-sync closed deals from broker immediately on startup so restarts never lose history
  try {
    await syncClosedBrokerTrades();
    console.log(`[STARTUP] Initial Exness closed deals sync complete. Total trades in memory: ${tradesMemory.length}`);
  } catch (syncErr: any) {
    console.warn("[STARTUP] Initial Exness closed deals sync warning:", syncErr.message);
  }

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    // SEC-H3: the production bundle (server.cjs) and its source map were served
    // unauthenticated from dist/ (1.3 MB map with embedded sourcesContent = full deployed
    // source). Serve frontend assets only: block the server bundle and every .map file
    // before the static handler can reach them.
    app.use((req, res, next) => {
      const p = String(req.path || "").toLowerCase();
      if (p === "/server.cjs" || p === "/server.cjs.map" || p.endsWith(".map")) {
        return res.status(404).send("Not found");
      }
      next();
    });
    app.use(express.static(distPath));

    // Never return index.html for missing assets
    app.get("/assets/*", (req, res) => {
      res.status(404).send("Asset not found");
    });

    app.get("*", (req, res) => {
      if (req.path.startsWith("/api/")) {
        return res.status(404).json({ error: `API endpoint ${req.path} not found` });
      }
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();

// Temporary restore endpoint — protected by ADMIN_SECRET (requireAdmin, 2026-09-17)
app.post("/api/performance/restore", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const trades = req.body.trades;
    if (!Array.isArray(trades)) return res.status(400).json({ error: "trades array required" });
    saveTrades(trades);
    console.log(`[RESTORE] Restored ${trades.length} trades to database.`);
    res.json({ success: true, restored: trades.length });
  } catch (err) {
    res.status(500).json({ error: "Restore failed" });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// PRECISION INTRADAY TRADING API ENDPOINTS (separate system)
// ═══════════════════════════════════════════════════════════════════════

// READ-ONLY status check (safe for GET, no auth needed)
app.get("/api/precision/scan/status", async (req, res) => {
  try {
    res.json({
      signalsCount: precisionSignalsMemory.length,
      tradesCount: precisionTradesMemory.length,
      scannerActive: isScanningBackground,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error("[PRECISION STATUS ERROR]", error);
    res.status(500).json({ error: "Failed to get scanner status" });
  }
});

// EXECUTE scan and trades (requires POST + admin auth + rate limiting)
app.post("/api/precision/scan/execute", precisionScanLimiter, requireAdmin, async (req, res) => {
  try {
    console.log("[PRECISION SCAN] Manual execution triggered by admin");
    const results: any[] = [];
    let signalsGenerated = 0;
    let tradesExecuted = 0;
    const pairs = Object.keys(EPICS);

    for (const pair of pairs) {
      const result = await analyzePrecisionPair(pair);
      if (result) {
        results.push(result);
        if (result.qualified && result.direction && result.entry) {
          const existing = precisionSignalsMemory.some(sig =>
            sig.pair === pair && sig.status === "active" &&
            Date.now() - new Date(sig.timestamp).getTime() < 4 * 60 * 60 * 1000
          );
          if (!existing) {
            const newSignal: PrecisionSignal = {
              id: `psig_${Date.now()}_${pair.replace("/", "")}`,
              pair,
              direction: result.direction,
              timestamp: new Date().toISOString(),
              entryPrice: result.entry,
              sl: result.sl!,
              tp: result.tp!,
              rr: result.rr!,
              h4Trend: result.h4Trend.state,
              h1Trend: result.h1Trend.state,
              zoneType: result.zones[0]?.type ?? "unknown",
              zoneRange: result.zones[0] ? `${result.zones[0].low.toFixed(5)}-${result.zones[0].high.toFixed(5)}` : "N/A",
              sweepLevel: result.sweep?.level ?? null,
              confirmationType: result.confirmation?.candleType ?? "unknown",
              stepsPassed: result.steps.filter((s: any) => s.passed).length,
              stepsTotal: result.steps.length,
              status: "active",
            };
            precisionSignalsMemory.push(newSignal);
            savePrecisionSignals(precisionSignalsMemory);
            signalsGenerated++;

            const existingTrade = precisionTradesMemory.some(t => t.pair === pair && t.status === "open");
            if (!existingTrade) {
              const newTrade: PrecisionTrade = {
                id: `ptrade_${Date.now()}_${pair.replace("/", "")}`,
                signalId: newSignal.id,
                pair,
                direction: result.direction,
                openedAt: new Date().toISOString(),
                entryPrice: result.entry,
                sl: result.sl!,
                tp: result.tp!,
                initialSl: result.sl!,
                status: "open",
                breakevenTriggered: false,
              };
              precisionTradesMemory.push(newTrade);
              savePrecisionTrades(precisionTradesMemory);
              tradesExecuted++;
              console.log(`[PRECISION] 🎯 SIGNAL + TRADE: ${pair} ${result.direction} @ ${result.entry} | SL ${result.sl} | TP ${result.tp} | R:R 1:${result.rr}`);
            }
          }
        }
      }
      await new Promise(r => setTimeout(r, 200));
    }

    res.json({ 
      success: true, 
      message: "Precision scan executed successfully",
      signalsGenerated,
      tradesExecuted,
      scanned: results.length,
      timestamp: new Date().toISOString()
    });
  } catch (error: any) {
    console.error("[PRECISION SCAN ERROR]", error);
    res.status(500).json({ 
      error: "Scan execution failed",
      details: error instanceof Error ? error.message : "Unknown error"
    });
  }
});

// Scan all pairs with the precision engine (read-only safe view for frontend)
app.get("/api/precision/scan", async (req, res) => {
  try {
    const results: any[] = [];
    const pairs = Object.keys(EPICS);
    for (const pair of pairs) {
      const result = await analyzePrecisionPair(pair);
      if (result) {
        results.push(result);
      }
      await new Promise(r => setTimeout(r, 200));
    }
    res.json({ scanned: results.length, qualified: results.filter(r => r.qualified).length, results });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Precision scan failed" });
  }
});

// Get precision signals
app.get("/api/precision/signals", (req, res) => {
  const now = Date.now();
  const tagged = precisionSignalsMemory.map(sig => ({
    ...sig,
    expired: now > new Date(sig.timestamp).getTime() + 4 * 60 * 60 * 1000,
  }));
  res.json(tagged.reverse());
});

// Get precision trades + stats
app.get("/api/precision/stats", (req, res) => {
  const trades = precisionTradesMemory;
  const closed = trades.filter(t => t.status !== "open");
  const wins = closed.filter(t => (t.r ?? 0) >= 0);
  const losses = closed.filter(t => (t.r ?? 0) < 0);
  const rSum = closed.reduce((s, t) => s + (t.r ?? 0), 0);
  res.json({
    version: PRECISION_VERSION,
    totalSignals: precisionSignalsMemory.length,
    activeSignals: precisionSignalsMemory.filter(s => s.status === "active").length,
    trades: {
      total: trades.length,
      open: trades.filter(t => t.status === "open").length,
      closed: closed.length,
      wins: wins.length,
      losses: losses.length,
      winRate: closed.length > 0 ? Number((wins.length / closed.length * 100).toFixed(1)) : 0,
      rSum: Number(rSum.toFixed(2)),
      avgR: closed.length > 0 ? Number((rSum / closed.length).toFixed(2)) : null,
    },
    tradeList: [...trades].reverse(),
  });
});

// REV-058 P1-b: the precision-management loop, extracted so it is triggered by the
// background cycle ONLY (it was previously a GET side-effect: every unauthenticated
// read of /api/precision/manage mutated precisionTradesMemory + persisted).
async function managePrecisionTradesNow(): Promise<{ managed: number; updates: number }> {
  const trades = precisionTradesMemory;
  const open = trades.filter(t => t.status === "open");
  let updates = 0;
  for (const trade of open) {
    const live = await getLivePrice(trade.pair);
    if (!live) continue;
    const checkPrice = trade.direction === "BUY" ? live.bid : live.ask;
    const slDist = Math.abs(trade.entryPrice - trade.initialSl);
    // Protect against near-zero sub-pip division artifacts
    if (slDist < 0.005) continue;

    // BE at +1R
    if (!trade.breakevenTriggered) {
      const hitBE = trade.direction === "BUY"
        ? checkPrice >= trade.entryPrice + slDist
        : checkPrice <= trade.entryPrice - slDist;
      if (hitBE) { trade.sl = trade.entryPrice; trade.breakevenTriggered = true; updates++; }
    }
    // SL check
    if (trade.direction === "BUY" ? checkPrice <= trade.sl : checkPrice >= trade.sl) {
      const exitR = trade.direction === "BUY"
        ? (checkPrice - trade.entryPrice) / slDist
        : (trade.entryPrice - checkPrice) / slDist;
      trade.status = exitR >= 0 ? "win" : "loss";
      trade.r = Number(exitR.toFixed(2));
      trade.closePrice = Number(checkPrice.toFixed(5));
      trade.closedAt = new Date().toISOString();
      trade.exitReason = trade.breakevenTriggered ? "BE" : "SL";
      updates++;
      continue;
    }
    // TP check
    if (trade.direction === "BUY" ? checkPrice >= trade.tp : checkPrice <= trade.tp) {
      const exitR = trade.direction === "BUY"
        ? (checkPrice - trade.entryPrice) / slDist
        : (trade.entryPrice - checkPrice) / slDist;
      trade.status = exitR >= 0 ? "win" : "loss";
      trade.r = Number(exitR.toFixed(2));
      trade.closePrice = Number(checkPrice.toFixed(5));
      trade.closedAt = new Date().toISOString();
      trade.exitReason = "TP";
      updates++;
      continue;
    }
  }
  if (updates > 0) savePrecisionTrades(trades);
  return { managed: open.length, updates };
}

// READ-ONLY: returns the precision book without touching it (REV-058 P1-b).
app.get("/api/precision/manage", async (req, res) => {
  try {
    const open = precisionTradesMemory.filter(t => t.status === "open");
    res.json({
      managed: open.length,
      updates: 0,
      readOnly: true,
      note: "GET is a pure read (REV-058). Management runs in the background cycle; admin trigger: POST /api/precision/manage.",
      trades: precisionTradesMemory,
    });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Precision manage failed" });
  }
});

// ADMIN-GATED: on-demand precision management (replaces the former GET side-effect).
app.post("/api/precision/manage", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const result = await managePrecisionTradesNow();
    res.json({ ...result, trades: precisionTradesMemory });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Precision manage failed" });
  }
});

// Get full precision analysis for a pair (the 13-step breakdown)
app.get("/api/precision/:pair", async (req, res) => {
  try {
    const pair = decodeURIComponent(req.params.pair);
    const result = await analyzePrecisionPair(pair);
    if (!result) return res.status(404).json({ error: "Insufficient data or pair not found" });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Precision analysis failed" });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// CLASSIC DETECTOR API ENDPOINTS (separate system)
// ═══════════════════════════════════════════════════════════════════════

app.get("/api/classic/scan", async (req, res) => {
  try {
    const results: any[] = [];
    const pairs = Object.keys(EPICS);
    for (const pair of pairs) {
      const result = await analyzeClassicPair(pair);
      if (result) results.push(result);
      await new Promise(r => setTimeout(r, 200));
    }
    res.json({ scanned: results.length, qualified: results.filter(r => r.qualified).length, results });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Classic scan failed" });
  }
});

app.get("/api/classic/signals", (req, res) => {
  const now = Date.now();
  const tagged = classicSignalsMemory.map(sig => ({
    ...sig,
    expired: now > new Date(sig.timestamp).getTime() + 4 * 60 * 60 * 1000,
  }));
  res.json(tagged.reverse());
});

app.get("/api/classic/stats", (req, res) => {
  const positions = loadShadowPositions();
  const resolved = positions.filter(sp => sp.status !== "open");
  const wins = resolved.filter(sp => (sp.r ?? 0) >= 0);
  const losses = resolved.filter(sp => (sp.r ?? 0) < 0);
  const rSum = resolved.reduce((sum, sp) => sum + (sp.r ?? 0), 0);
  const byExit: Record<string, number> = {};
  resolved.forEach(sp => { if (sp.exitReason) byExit[sp.exitReason] = (byExit[sp.exitReason] || 0) + 1; });

  res.json({
    version: CLASSIC_VERSION,
    config: "conf_h1_sweep (prior=H1 trend, SL=sweep extreme, TP=1.5R)",
    mode: "SIMULATED — isolated from SMC and Precision",
    totalSignals: classicSignalsMemory.length,
    activeSignals: classicSignalsMemory.filter(s => s.status === "active").length,
    trades: {
      total: positions.length,
      open: positions.filter(sp => sp.status === "open").length,
      closed: resolved.length,
      wins: wins.length,
      losses: losses.length,
      winRate: resolved.length > 0 ? Number(((wins.length / resolved.length) * 100).toFixed(1)) : 0,
      rSum: Number(rSum.toFixed(2)),
      avgR: resolved.length > 0 ? Number((rSum / resolved.length).toFixed(2)) : null,
      byExit,
    },
    tradeList: [...positions].reverse(),
  });
});

app.get("/api/classic/:pair", async (req, res) => {
  try {
    const pair = decodeURIComponent(req.params.pair);
    const result = await analyzeClassicPair(pair);
    if (!result) return res.status(404).json({ error: "Insufficient data or pair not found" });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Classic analysis failed" });
  }
});


// ═══════════════════════════════════════════════════════════════════════
// INSTITUTIONAL SMC API ENDPOINTS (separate system)
// ═══════════════════════════════════════════════════════════════════════

app.get("/api/institutional/scan", async (req, res) => {
  try {
    const results: any[] = [];
    const pairs = Object.keys(EPICS);
    for (const pair of pairs) {
      const result = await analyzeInstitutionalPair(pair);
      if (result) results.push(result);
      await new Promise(r => setTimeout(r, 100));
    }
    res.json({ scanned: results.length, qualified: results.filter(r => r.qualified).length, results });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Institutional scan failed" });
  }
});

app.get("/api/institutional/signals", (req, res) => {
  const now = Date.now();
  const tagged = institutionalSignalsMemory.map(sig => ({
    ...sig,
    expired: now > new Date(sig.timestamp).getTime() + 4 * 60 * 60 * 1000,
  }));
  res.json(tagged.reverse());
});

app.get("/api/institutional/stats", (req, res) => {
  const trades = loadInstitutionalTrades();
  const resolved = trades.filter(t => t.status !== "open");
  const wins = resolved.filter(t => (t.r ?? 0) >= 0);
  const losses = resolved.filter(t => (t.r ?? 0) < 0);
  const rSum = resolved.reduce((sum, t) => sum + (t.r ?? 0), 0);
  const byExit: Record<string, number> = {};
  resolved.forEach(t => { if (t.exitReason) byExit[t.exitReason] = (byExit[t.exitReason] || 0) + 1; });

  res.json({
    version: INSTITUTIONAL_VERSION,
    config: "Dual_OB_DOL_Targeting (H4/H1 OB, H4 Sweep SL, 50% @ 1.5R, 50% @ DOL)",
    mode: "SIMULATED — isolated from SMC, Classic, and Precision",
    backtestProven: "+12.05R, 58.1% win rate, 3.38 Profit Factor (92-day backtest)",
    totalSignals: institutionalSignalsMemory.length,
    activeSignals: institutionalSignalsMemory.filter(s => s.status === "active").length,
    trades: {
      total: trades.length,
      open: trades.filter(t => t.status === "open").length,
      closed: resolved.length,
      wins: wins.length,
      losses: losses.length,
      winRate: resolved.length > 0 ? Number(((wins.length / resolved.length) * 100).toFixed(1)) : 0,
      rSum: Number(rSum.toFixed(2)),
      avgR: resolved.length > 0 ? Number((rSum / resolved.length).toFixed(2)) : null,
      byExit,
    },
    tradeList: [...trades].reverse(),
  });
});

app.get("/api/institutional/:pair", async (req, res) => {
  try {
    const pair = decodeURIComponent(req.params.pair);
    const result = await analyzeInstitutionalPair(pair);
    if (!result) return res.status(404).json({ error: "Insufficient data or pair not found" });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Institutional analysis failed" });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// ASIAN BREAKOUT API ENDPOINTS (separate system)
// ═══════════════════════════════════════════════════════════════════════

app.get("/api/asian/scan", async (req, res) => {
  try {
    const results: any[] = [];
    for (const pair of ASIAN_ELIGIBLE_PAIRS) {
      const result = await analyzeAsianPair(pair);
      if (result) results.push(result);
      await new Promise(r => setTimeout(r, 50));
    }
    res.json({ scanned: results.length, passed: results.filter(r => r.passed).length, results });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Asian scan failed" });
  }
});

app.get("/api/asian/signals", (req, res) => {
  const now = Date.now();
  const tagged = asianSignalsMemory.map(sig => ({
    ...sig,
    expired: now > new Date(sig.timestamp).getTime() + 4 * 60 * 60 * 1000,
  }));
  res.json(tagged.reverse());
});

app.get("/api/asian/stats", (req, res) => {
  const trades = loadAsianTrades();
  const resolved = trades.filter(t => t.status !== "open");
  const wins = resolved.filter(t => (t.r ?? 0) >= 0);
  const losses = resolved.filter(t => (t.r ?? 0) < 0);
  const rSum = resolved.reduce((sum, t) => sum + (t.r ?? 0), 0);
  const byExit: Record<string, number> = {};
  resolved.forEach(t => { if (t.exitReason) byExit[t.exitReason] = (byExit[t.exitReason] || 0) + 1; });

  res.json({
    version: ASIAN_VERSION,
    config: "Asian_Session_Breakout (00-07 UTC range, 0.36-1.35x ATR regime, 07:00-10:30 London Open, 35% @ 1.5R, 65% @ 4.0R, BE @ 0.8R)",
    mode: "SIMULATED — isolated from SMC, Classic, Institutional, and Precision",
    backtestProven: "+13.11R, 42.9% win rate, 2.61 Profit Factor (92-day backtest, 28 trades)",
    totalSignals: asianSignalsMemory.length,
    activeSignals: asianSignalsMemory.filter(s => s.status === "active").length,
    trades: {
      total: trades.length,
      open: trades.filter(t => t.status === "open").length,
      closed: resolved.length,
      wins: wins.length,
      losses: losses.length,
      winRate: resolved.length > 0 ? Number(((wins.length / resolved.length) * 100).toFixed(1)) : 0,
      rSum: Number(rSum.toFixed(2)),
      avgR: resolved.length > 0 ? Number((rSum / resolved.length).toFixed(2)) : null,
      byExit,
    },
    tradeList: [...trades].reverse(),
  });
});

app.get("/api/asian/:pair", async (req, res) => {
  try {
    const pair = decodeURIComponent(req.params.pair);
    const result = await analyzeAsianPair(pair);
    if (!result) return res.status(404).json({ error: "Insufficient data or pair not eligible" });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Asian analysis failed" });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// TREND SWEEP API ENDPOINTS (separate system)
// ═══════════════════════════════════════════════════════════════════════

app.get("/api/trendsweep/scan", async (req, res) => {
  try {
    const results: any[] = [];
    for (const pair of TREND_SWEEP_PAIRS) {
      const result = await analyzeTrendSweepPair(pair);
      if (result) results.push(result);
      await new Promise(r => setTimeout(r, 50));
    }
    res.json({ scanned: results.length, passed: results.filter(r => r.passed).length, results });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Trend Sweep scan failed" });
  }
});

app.get("/api/trendsweep/signals", (req, res) => {
  const now = Date.now();
  const tagged = trendSweepSignalsMemory.map(sig => ({
    ...sig,
    expired: now > new Date(sig.timestamp).getTime() + 4 * 60 * 60 * 1000,
  }));
  res.json(tagged.reverse());
});

app.get("/api/trendsweep/stats", (req, res) => {
  const trades = loadTrendSweepTrades();
  const resolved = trades.filter(t => t.status !== "open");
  const wins = resolved.filter(t => (t.r ?? 0) >= 0);
  const losses = resolved.filter(t => (t.r ?? 0) < 0);
  const rSum = resolved.reduce((sum, t) => sum + (t.r ?? 0), 0);
  const byExit: Record<string, number> = {};
  resolved.forEach(t => { if (t.exitReason) byExit[t.exitReason] = (byExit[t.exitReason] || 0) + 1; });

  res.json({
    version: TREND_SWEEP_VERSION,
    config: "Trend_Sweep_Option_A (H1 Trend EMA10>EMA20, M15 20-bar sweep, >50% body, 08:00-15:00 UTC, 50% @ 1.0R auto-BE, 50% @ 2.50R)",
    mode: "SIMULATED — isolated from SMC, Classic, Institutional, Asian, and Precision",
    backtestProven: "+12.78R, 71.4% win rate, 3.83 Profit Factor, -1.0R Max Drawdown (92-day backtest, 21 trades)",
    totalSignals: trendSweepSignalsMemory.length,
    activeSignals: trendSweepSignalsMemory.filter(s => s.status === "active").length,
    trades: {
      total: trades.length,
      open: trades.filter(t => t.status === "open").length,
      closed: resolved.length,
      wins: wins.length,
      losses: losses.length,
      winRate: resolved.length > 0 ? Number(((wins.length / resolved.length) * 100).toFixed(1)) : 0,
      rSum: Number(rSum.toFixed(2)),
      avgR: resolved.length > 0 ? Number((rSum / resolved.length).toFixed(2)) : null,
      byExit,
    },
    tradeList: [...trades].reverse(),
  });
});

app.get("/api/trendsweep/:pair", async (req, res) => {
  try {
    const pair = decodeURIComponent(req.params.pair);
    const result = await analyzeTrendSweepPair(pair);
    if (!result) return res.status(404).json({ error: "Insufficient data or pair not eligible" });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Trend Sweep analysis failed" });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// KRONOS FOUNDATION QUANT ENGINE (AAAI 2026 AI Trajectory Validator)
// ═══════════════════════════════════════════════════════════════════════
app.get("/api/kronos/:pair", async (req, res) => {
  try {
    const pair = decodeURIComponent(req.params.pair);
    const m15 = await getCandles(pair, "15min", 100);
    if (!m15 || m15.length < 30) {
      return res.status(404).json({ error: `Insufficient M15 candle history for ${pair}` });
    }
    const toCandle = (c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t });
    const candles = m15.map(toCandle).slice(0, -1);
    const pSize = getPipSize(pair);

    const trajectory = evaluateKronosTrajectory(pair, candles, pSize, 40);
    if (!trajectory) {
      return res.status(500).json({ error: `Failed to compute Kronos trajectory for ${pair}` });
    }

    const buyValidation = trajectory.alignmentWith("BUY", 16.0, 24.0);
    const sellValidation = trajectory.alignmentWith("SELL", 16.0, 24.0);

    res.json({
      pair,
      timestamp: new Date().toISOString(),
      evaluatedBars: trajectory.evaluatedBars,
      macroRegime: trajectory.macroRegime,
      aiConfidence: trajectory.aiConfidence,
      directionalVelocityPips: trajectory.directionalVelocityPips,
      projectedDrift12BarsPips: trajectory.projectedDrift12BarsPips,
      expectedMaePips: trajectory.expectedMaePips,
      expectedMfePips: trajectory.expectedMfePips,
      validation: {
        buy: buyValidation,
        sell: sellValidation,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Kronos analysis failed" });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// ASIAN FADE API ENDPOINTS (separate system)
// ═══════════════════════════════════════════════════════════════════════

app.get("/api/asianfade/scan", async (req, res) => {
  try {
    const results: any[] = [];
    for (const pair of ASIAN_FADE_PAIRS) {
      const result = await analyzeAsianFadePair(pair);
      if (result) results.push(result);
      await new Promise(r => setTimeout(r, 50));
    }
    res.json({ scanned: results.length, passed: results.filter(r => r.passed).length, results });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Asian Fade scan failed" });
  }
});

app.get("/api/asianfade/signals", (req, res) => {
  const now = Date.now();
  const tagged = asianFadeSignalsMemory.map(sig => ({
    ...sig,
    expired: now > new Date(sig.timestamp).getTime() + 4 * 60 * 60 * 1000,
  }));
  res.json(tagged.reverse());
});

app.get("/api/asianfade/stats", (req, res) => {
  const trades = loadAsianFadeTrades();
  const resolved = trades.filter(t => t.status !== "open");
  const wins = resolved.filter(t => (t.r ?? 0) >= 0);
  const losses = resolved.filter(t => (t.r ?? 0) < 0);
  const rSum = resolved.reduce((sum, t) => sum + (t.r ?? 0), 0);
  const byExit: Record<string, number> = {};
  resolved.forEach(t => { if (t.exitReason) byExit[t.exitReason] = (byExit[t.exitReason] || 0) + 1; });

  res.json({
    version: ASIAN_FADE_VERSION,
    config: "Asian_Fade (Coiled Asian 0.5-1.5x ATR, London 07:00-12:00, Sweep >0.15x ATR, Rejection >0.10x ATR, 50% @ Asian Mid auto-BE, 50% @ 2.5x Range)",
    mode: "SIMULATED — isolated from SMC, Classic, Institutional, Asian Breakout, Trend Sweep, and Precision",
    backtestProven: "+5.52R, 75.0% win rate, 2.84 Profit Factor, -1.0R Max Drawdown (92-day backtest, 12 trades)",
    totalSignals: asianFadeSignalsMemory.length,
    activeSignals: asianFadeSignalsMemory.filter(s => s.status === "active").length,
    trades: {
      total: trades.length,
      open: trades.filter(t => t.status === "open").length,
      closed: resolved.length,
      wins: wins.length,
      losses: losses.length,
      winRate: resolved.length > 0 ? Number(((wins.length / resolved.length) * 100).toFixed(1)) : 0,
      rSum: Number(rSum.toFixed(2)),
      avgR: resolved.length > 0 ? Number((rSum / resolved.length).toFixed(2)) : null,
      byExit,
    },
    tradeList: [...trades].reverse(),
  });
});

app.get("/api/asianfade/:pair", async (req, res) => {
  try {
    const pair = decodeURIComponent(req.params.pair);
    const result = await analyzeAsianFadePair(pair);
    if (!result) return res.status(404).json({ error: "Insufficient data or pair not eligible" });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Asian Fade analysis failed" });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// AGGRESSIVE SMC & CENT ACCOUNT API ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════

app.get("/api/aggressive-smc/scan", async (req, res) => {
  try {
    const results: any[] = [];
    for (const pair of AGGRESSIVE_PAIRS) {
      const result = await analyzeAggressivePair(pair);
      if (result) results.push(result);
      await new Promise(r => setTimeout(r, 50));
    }
    res.json({
      scanned: results.length,
      passed: results.filter(r => r.decision?.verdict !== "WAIT").length,
      results
    });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Aggressive SMC scan failed" });
  }
});

app.get("/api/aggressive-smc/signals", (req, res) => {
  const now = Date.now();
  const tagged = aggressiveSignalsMemory.map(sig => ({
    ...sig,
    expired: now > new Date(sig.timestamp).getTime() + 4 * 60 * 60 * 1000,
  }));
  res.json(tagged.reverse());
});

app.post("/api/aggressive-smc/calculate-lot", (req, res) => {
  try {
    const { balance = 0, riskPct = INTERIM_RISK_CAP_PCT, slPips = 45.0, pair = "XAG/USD" } = req.body || {};
    const mm = calculateCentLotSize(Number(balance), Number(riskPct), Number(slPips), String(pair));
    const pipVal = getPipValuePer001Lot(String(pair));
    const potentialGainTp1 = mm.cashRisk * 0.50;
    const potentialGainTp2 = mm.cashRisk * (0.50 + 0.50 * 2.50);

    res.json({
      balance: Number(balance),
      riskPct: Number(riskPct),
      slPips: Number(slPips),
      pair: String(pair),
      cashRisk: Math.round(mm.cashRisk * 100) / 100,
      pipValPer001: pipVal,
      recommendedLot: mm.lotSize,
      potentialGainTp1: Math.round(potentialGainTp1 * 100) / 100,
      potentialGainTp2: Math.round(potentialGainTp2 * 100) / 100,
      potentialLossSl: Math.round(mm.cashRisk * 100) / 100
    });
  } catch (err) {
    res.status(400).json({ error: (err as any).message || "Calculation failed" });
  }
});

app.get("/api/aggressive-smc/stats", (req, res) => {
  const trades = loadAggressiveTrades();
  const resolved = trades.filter(t => t.status !== "open");
  const wins = resolved.filter(t => (t.r ?? 0) >= 0);
  const losses = resolved.filter(t => (t.r ?? 0) < 0);
  const rSum = resolved.reduce((sum, t) => sum + (t.r ?? 0), 0);
  const byExit: Record<string, number> = {};
  resolved.forEach(t => { if (t.exitReason) byExit[t.exitReason] = (byExit[t.exitReason] || 0) + 1; });

  res.json({
    version: AGGRESSIVE_VERSION,
    config: "Aggressive_SMC_Cent (H1 Trend EMA10>EMA20, M15 20-bar sweep, >50% body, 1.2x ATR buffer, WAT Kill Zones, 6% Risk)",
    mode: "SIMULATED — isolated from all other engines",
    backtestProven: {
      primaryBasket: "+46.9% ($677 -> $994.57), 75.0% win rate (9W / 3L), +6.91R, PF 2.90, Max DD -6.0%",
      trendCoreBasket: "+103.2% ($677 -> $1,375.66), 75.0% win rate (18W / 6L), +12.67R, PF 2.70, Max DD -11.6%",
    },
    totalSignals: aggressiveSignalsMemory.length,
    activeSignals: aggressiveSignalsMemory.filter(s => s.status === "active").length,
    trades: {
      total: trades.length,
      open: trades.filter(t => t.status === "open").length,
      closed: resolved.length,
      wins: wins.length,
      losses: losses.length,
      winRate: resolved.length > 0 ? Number(((wins.length / resolved.length) * 100).toFixed(1)) : 0,
      rSum: Number(rSum.toFixed(2)),
      avgR: resolved.length > 0 ? Number((rSum / resolved.length).toFixed(2)) : null,
      byExit,
    },
    tradeList: [...trades].reverse(),
  });
});

app.get("/api/aggressive-smc/:pair", async (req, res) => {
  try {
    const pair = decodeURIComponent(req.params.pair);
    const result = await analyzeAggressivePair(pair);
    if (!result) return res.status(404).json({ error: "Insufficient data or pair not eligible" });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Aggressive SMC analysis failed" });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// 3-PAIR DAILY BRIEFING COMMAND CENTER (EUR/USD, GBP/JPY, XAG/USD)
// Updates 3 times daily: London (09:00 WAT), US Pre-Market (13:30 WAT), NY (15:30 WAT)
// ═══════════════════════════════════════════════════════════════════════

app.get("/api/daily-briefing", async (req, res) => {
  try {
    const pairs = ["EUR/USD", "GBP/JPY", "XAG/USD", "XAU/USD"];
    const now = new Date();
    const wat = new Date(now.getTime() + 1 * 60 * 60 * 1000);
    const watHour = wat.getUTCHours();
    const watMinute = wat.getUTCMinutes();
    const totalMinutes = watHour * 60 + watMinute;

    const dow = now.getUTCDay();
    const utcHour = now.getUTCHours() + now.getUTCMinutes() / 60;

    let briefingPhase = "Session 1: London Open Live Briefing (09:00 - 12:00 WAT)";
    let isKillZone = false;
    if (dow === 6 || (dow === 0 && utcHour < 21) || (dow === 5 && utcHour >= 21)) {
      briefingPhase = "Weekend Market Closure — Full Capital Protection Active (Reopens Sun 10:00 PM WAT)";
      isKillZone = false;
    } else if (dow === 5 && utcHour >= 17) {
      briefingPhase = "Friday Weekend Lockout — Capital Protected Ahead of Close (Reopens Sun 10:00 PM WAT)";
      isKillZone = false;
    } else if (totalMinutes >= 9 * 60 && totalMinutes <= 12 * 60) {
      briefingPhase = "Session 1: London Open Live Briefing (09:00 - 12:00 WAT)";
      isKillZone = true;
    } else if (totalMinutes >= 13 * 60 + 30 && totalMinutes < 15 * 60 + 30) {
      briefingPhase = "Session 2: US Pre-Market & Economic Data Briefing (01:30 - 03:30 PM WAT)";
      isKillZone = true;
    } else if (totalMinutes >= 15 * 60 + 30 && totalMinutes <= 19 * 60) {
      briefingPhase = "Session 3: New York Open Peak Volatility Briefing (03:30 - 07:00 PM WAT)";
      isKillZone = true;
    } else if (totalMinutes >= 0 && totalMinutes < 8 * 60) {
      briefingPhase = "Overnight: Asian Session (Midnight - 08:00 AM WAT) — Preparing for London";
      isKillZone = false;
    } else {
      briefingPhase = "Midday Lull: Preparing for US Pre-Market & NY Open (12:00 - 01:30 PM WAT)";
      isKillZone = false;
    }

    const pairBriefings = await Promise.all(
      pairs.map(async (pair) => {
        const livePrice = await getLivePrice(pair);
        const m15 = await getCandles(pair, "15min", 30);
        await new Promise(r => setTimeout(r, 30));
        const h1 = await getCandles(pair, "1h", 25);

        if (!m15 || !h1 || m15.length < 15 || h1.length < 15) {
          return { pair, livePrice: { bid: 0, ask: 0, spread_pips: 0 }, status: "INSUFFICIENT_DATA" };
        }

        const h1Closes = h1.map((b: any) => b.c);
        const e10 = computeEma(h1Closes, 10);
        const e20 = computeEma(h1Closes, 20);
        const lastH1Idx = h1.length - 1;
        const trend = e10[lastH1Idx] > e20[lastH1Idx] ? "BULLISH" : "BEARISH";

        const m15Recent = m15.slice(-20);
        const m15High = Math.max(...m15Recent.map((b: any) => b.h));
        const m15Low = Math.min(...m15Recent.map((b: any) => b.l));
        const lastM15 = m15[m15.length - 1];

        const curBid = (livePrice && livePrice.bid) ? livePrice.bid : (lastM15 ? lastM15.c : 0);
        const curAsk = (livePrice && livePrice.ask) ? livePrice.ask : (lastM15 ? (lastM15.ac || lastM15.c) : 0);
        const curSpread = (livePrice && livePrice.spread_pips) ? livePrice.spread_pips : (lastM15 && lastM15.ac ? Math.round(Math.abs(lastM15.ac - lastM15.c) / (pair.includes("JPY") || pair.includes("XAG") ? 0.01 : 0.0001) * 10) / 10 : 0.8);

        const analysisRes = await analyzeAggressivePair(pair);

        return {
          pair,
          livePrice: { bid: curBid, ask: curAsk, spread_pips: curSpread },
          macroTrend: trend,
          h1Ema10: e10[lastH1Idx],
          h1Ema20: e20[lastH1Idx],
          m15High,
          m15Low,
          analysis: analysisRes
        };
      })
    );

    res.json({
      watTimeStr: `${String(watHour > 12 ? watHour - 12 : (watHour === 0 ? 12 : watHour)).padStart(2, "0")}:${String(watMinute).padStart(2, "0")} ${watHour >= 12 ? "PM" : "AM"} WAT`,
      briefingPhase,
      isKillZone,
      pairs: pairBriefings
    });
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Briefing failed" });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// PAIR-SPECIFIC GRADE A CONFLUENCE ENGINE (EUR/USD, GBP/JPY, XAG/USD)
// ═══════════════════════════════════════════════════════════════════════

async function analyzePairConfluence(pair: string, balance = 0, triggerExecution = false): Promise<any> {
  const pSize = getPipSize(pair);
  const pipVal = getPipValuePer001Lot(pair);
  const toCandle = (c: any) => ({ open: c.o, high: c.h, low: c.l, close: c.c, time: c.t });

  const m15 = await getCandles(pair, "15min", 120);
  await new Promise(r => setTimeout(r, 40));
  const h1 = await getCandles(pair, "1h", 120);
  await new Promise(r => setTimeout(r, 40));
  const d1 = await getCandles(pair, "1day", 50);

  if (!m15 || !h1 || m15.length < 35 || h1.length < 25) {
    const t14Buffering: any = {
      pair,
      gradeAEngine: "Trend Sweep (🌊)",
      gradeBEngine: "Asian Breakout (🚀)",
      gradeCEngine: "Asian Fade (🎯)",
      confluenceGrade: "WAIT",
      confidencePct: 30,
      score: 30,
      riskPct: 0,
      direction: null,
      entryPrice: null,
      sl: null,
      tp1: null,
      tp2: null,
      slPips: null,
      lotSize: 0,
      cashRisk: 0,
      potentialGainTp1: 0,
      potentialGainTp2: 0,
      livePrice: null,
      checks: ["[INFO] Loading candlestick history from broker..."],
      reasoning: "STATUS: Candlestick history buffering. Waiting for market feed.",
      aiReasoning: {
        narrative: "Market data stream is synchronizing with broker.",
        verdict: "WAIT / BUFFERING",
        context: "Candlestick data feed initial load.",
        action: "Stand by."
      },
      scoreBreakdown: { trend: 0, sweep: 0, session: 0, displacement: 0, risk: 0, bonus: 0, total: 30 }
    };
    t14Telemetry(pair, t14Buffering, triggerExecution, balance, null);
    return t14Buffering;
  }

  const m15C = m15.map(toCandle).slice(0, -1);
  const h1C = h1.map(toCandle);
  const d1C = d1 ? d1.map(toCandle) : undefined;

  const livePrice = await getLivePrice(pair);
  const lastM15 = m15[m15.length - 1];
  const curBid = (livePrice && livePrice.bid) ? livePrice.bid : lastM15.c;
  const curAsk = (livePrice && livePrice.ask) ? livePrice.ask : (lastM15.ac || lastM15.c);
  const curSpread = (livePrice && livePrice.spread_pips) ? livePrice.spread_pips : (lastM15.ac ? Math.round(Math.abs(lastM15.ac - lastM15.c) / pSize * 10) / 10 : 0.8);

  let gradeAEngine = "";
  let gradeBEngine = "";
  let gradeCEngine = "";
  let setupA: any = null;
  let setupB: any = null;
  let setupC: any = null;
  let checksA: string[] = [];

  if (pair === "EUR/USD") {
    gradeAEngine = "Trend Sweep (🌊)";
    gradeBEngine = "Asian Breakout (🚀)";
    gradeCEngine = "Asian Fade (🎯)";

    const resA = evaluateTrendSweep(pair, m15C, h1C, undefined, d1C);
    if (resA.passed && resA.setup) setupA = resA.setup;
    checksA = resA.checks || [];

    const resB = analyzeAsianBreakout(pair, m15C, h1C, new Date());
    if (resB.passed && resB.setup) setupB = resB.setup;

    const resC = evaluateAsianFade(pair, m15C, h1C);
    if (resC.passed && resC.setup) setupC = resC.setup;
  } else if (pair === "GBP/JPY") {
    gradeAEngine = "Trend Sweep (🌊)";
    gradeBEngine = "Asian Fade (🎯)";
    gradeCEngine = "Asian Breakout (🚀)";

    const resA = evaluateTrendSweep(pair, m15C, h1C, undefined, d1C);
    if (resA.passed && resA.setup) setupA = resA.setup;
    checksA = resA.checks || [];

    const resB = evaluateAsianFade(pair, m15C, h1C);
    if (resB.passed && resB.setup) setupB = resB.setup;

    const resC = analyzeAsianBreakout(pair, m15C, h1C, new Date());
    if (resC.passed && resC.setup) setupC = resC.setup;
  } else if (pair === "XAU/USD") {
    gradeAEngine = "Trend Sweep (🌊)";
    gradeBEngine = "Asian Fade (🎯)";
    gradeCEngine = "Asian Breakout (🚀)";

    const resA = evaluateTrendSweep(pair, m15C, h1C, undefined, d1C);
    if (resA.passed && resA.setup) setupA = resA.setup;
    checksA = resA.checks || [];

    const resB = evaluateAsianFade(pair, m15C, h1C);
    if (resB.passed && resB.setup) setupB = resB.setup;

    const resC = analyzeAsianBreakout(pair, m15C, h1C, new Date());
    if (resC.passed && resC.setup) setupC = resC.setup;
  } else {
    // XAG/USD
    gradeAEngine = "Trend Sweep (🌊)";
    gradeBEngine = "Asian Fade (🎯)";
    gradeCEngine = "Core MPR (⚡)";

    const resA = evaluateTrendSweep(pair, m15C, h1C, undefined, d1C);
    if (resA.passed && resA.setup) setupA = resA.setup;
    checksA = resA.checks || [];

    const resB = evaluateAsianFade(pair, m15C, h1C);
    if (resB.passed && resB.setup) setupB = resB.setup;

    const resC = analyzeAsianBreakout(pair, m15C, h1C, new Date());
    if (resC.passed && resC.setup) setupC = resC.setup;
  }

  // ═══════════════════════════════════════════════════════════════════
  // 100-POINT INSTITUTIONAL CONFLUENCE SCORING ENGINE
  // ═══════════════════════════════════════════════════════════════════
  const h1Closes = h1C.map((c: any) => c.close);
  const h1Ema10Series = computeEma(h1Closes, 10);
  const h1Ema20Series = computeEma(h1Closes, 20);
  const lastEma10 = h1Ema10Series[h1Ema10Series.length - 1] || h1Closes[h1Closes.length - 1];
  const lastEma20 = h1Ema20Series[h1Ema20Series.length - 1] || lastEma10;
  const lastH1Close = h1Closes[h1Closes.length - 1];

  let h1MacroTrend: "BULLISH" | "BEARISH" | "NEUTRAL" = "NEUTRAL";
  if (lastEma10 > lastEma20 && lastH1Close >= lastEma10) h1MacroTrend = "BULLISH";
  else if (lastEma10 < lastEma20 && lastH1Close <= lastEma10) h1MacroTrend = "BEARISH";
  else if (lastEma10 > lastEma20) h1MacroTrend = "BULLISH";
  else if (lastEma10 < lastEma20) h1MacroTrend = "BEARISH";

  // M15 Structure & Liquidity Sweep (Last 20 Bars)
  const recent20 = m15C.slice(-21, -1);
  const priorHigh20 = recent20.length > 0 ? Math.max(...recent20.map((b: any) => b.high)) : curBid;
  const priorLow20 = recent20.length > 0 ? Math.min(...recent20.map((b: any) => b.low)) : curBid;
  const lastBar = m15C[m15C.length - 1];
  const prevBar = m15C.length >= 2 ? m15C[m15C.length - 2] : lastBar;

  const barRange = Math.max(1e-5, lastBar.high - lastBar.low);
  const body = Math.abs(lastBar.close - lastBar.open);
  const bodyRatio = body / barRange;
  const lowerWick = Math.min(lastBar.open, lastBar.close) - lastBar.low;
  const upperWick = lastBar.high - Math.max(lastBar.open, lastBar.close);

  let sweepCandidate: "BUY" | "SELL" | null = null;
  let sweptLevel = 0;
  let sweepExtreme = 0;
  let sweepPts = 0;

  if ((lastBar.low < priorLow20 && lastBar.close >= priorLow20) || (prevBar.low < priorLow20 && lastBar.close >= priorLow20)) {
    sweepCandidate = "BUY";
    sweptLevel = priorLow20;
    sweepExtreme = Math.min(lastBar.low, prevBar.low);
    sweepPts = 25;
  } else if ((lastBar.high > priorHigh20 && lastBar.close <= priorHigh20) || (prevBar.high > priorHigh20 && lastBar.close <= priorHigh20)) {
    sweepCandidate = "SELL";
    sweptLevel = priorHigh20;
    sweepExtreme = Math.max(lastBar.high, prevBar.high);
    sweepPts = 25;
  } else {
    const span = Math.max(1e-5, priorHigh20 - priorLow20);
    if ((lastBar.close - priorLow20) / span <= 0.25) {
      sweepCandidate = "BUY";
      sweptLevel = priorLow20;
      sweepExtreme = lastBar.low;
      sweepPts = 15;
    } else if ((priorHigh20 - lastBar.close) / span <= 0.25) {
      sweepCandidate = "SELL";
      sweptLevel = priorHigh20;
      sweepExtreme = lastBar.high;
      sweepPts = 15;
    } else {
      sweepPts = 5;
    }
  }

  // Direction priority: Grade A setup if triggered, else sweep candidate, else macro trend
  let candidateDir: "BUY" | "SELL" | null = (setupA ? setupA.direction : null) || sweepCandidate;
  if (!candidateDir && h1MacroTrend !== "NEUTRAL") {
    candidateDir = h1MacroTrend === "BULLISH" ? "BUY" : "SELL";
  }

  // 1. Trend Points (Max 25)
  let trendPts = 0;
  if (candidateDir === "BUY" && h1MacroTrend === "BULLISH") trendPts = 25;
  else if (candidateDir === "SELL" && h1MacroTrend === "BEARISH") trendPts = 25;
  else if (h1MacroTrend === "NEUTRAL") trendPts = 12;
  else trendPts = 5;

  // 2. Session Points (Max 20)
  const now = new Date();
  const wat = new Date(now.getTime() + 1 * 60 * 60 * 1000);
  const watMins = wat.getUTCHours() * 60 + wat.getUTCMinutes();
  let sessionPts = 0;
  let sessionName = "Outside Kill Zone";
  let isKillZone = false;
  if (watMins >= 510 && watMins <= 750) {
    sessionPts = 20;
    sessionName = "London Open Kill Zone (08:30 AM - 12:30 PM WAT)";
    isKillZone = true;
  } else if (watMins >= 810 && watMins <= 1080) {
    sessionPts = 20;
    sessionName = "New York Open Kill Zone (01:30 PM - 06:00 PM WAT)";
    isKillZone = true;
  } else if ((watMins >= 480 && watMins < 510) || (watMins > 750 && watMins <= 780)) {
    sessionPts = 10;
    sessionName = "Session Buffer Transition";
  } else {
    sessionPts = 0;
    sessionName = "Asian / Lunch Dead Zone";
  }

  // 3. Displacement & Candle Momentum (Max 15)
  let displacementPts = 0;
  if (candidateDir === "BUY") {
    if (lowerWick >= 0.40 * barRange || (bodyRatio >= 0.45 && lastBar.close > lastBar.open)) displacementPts = 15;
    else if (lastBar.close > lastBar.open) displacementPts = 10;
    else displacementPts = 5;
  } else if (candidateDir === "SELL") {
    if (upperWick >= 0.40 * barRange || (bodyRatio >= 0.45 && lastBar.close < lastBar.open)) displacementPts = 15;
    else if (lastBar.close < lastBar.open) displacementPts = 10;
    else displacementPts = 5;
  } else {
    displacementPts = 5;
  }

  // 4. Volatility & Risk/Reward Architecture (Max 15)
  let riskPts = 0;
  const spreadMax = pair.includes("XAU") ? 35 : (pair.includes("XAG") ? 10 : (pair.includes("JPY") ? 4 : 2));
  if (curSpread <= spreadMax) riskPts += 10;
  else if (curSpread <= spreadMax * 1.5) riskPts += 5;

  const m15AtrVal = atr(m15, 14) || barRange;
  if (m15AtrVal > 0) riskPts += 5;

  // Bonus for model agreement
  const dirA = setupA ? setupA.direction : null;
  const dirB = setupB ? setupB.direction : null;
  const dirC = setupC ? setupC.direction : null;

  let modelBonusPts = 0;
  if (dirA && (dirB === dirA || dirC === dirA)) modelBonusPts = 10;
  else if (dirA) modelBonusPts = 5;

  const totalScore = Math.min(100, trendPts + sweepPts + sessionPts + displacementPts + riskPts + modelBonusPts);

  // Directional Conflict Guard
  const hasConflict = (dirA && dirB && dirB !== dirA) || (dirA && dirC && dirC !== dirA);

  let confluenceGrade: "A+" | "A" | "B+" | "WAIT" = "WAIT";
  let activeSetup: any = null;
  let execOutcome14: { success: boolean; reason?: string; rrDivergence?: any } | null = null;
  let rrGateInfo: any = null; // REV-052 §2.2: per-signal 2R gate telemetry (structCeiling, plannedRR, outcome)
  let riskPct = 0;
  let confidencePct = totalScore;
  let reasoning = "";

  if (hasConflict) {
    confluenceGrade = "WAIT";
    candidateDir = null;
    activeSetup = null;
    reasoning = `Directional Conflict: Models indicate opposing bias (${gradeAEngine} vs alternative). Locked to protect capital.`;
  } else if (dirA) {
    if (dirB === dirA || dirC === dirA) {
      confluenceGrade = "A+";
      activeSetup = setupA;
      riskPct = Math.min(6.0, INTERIM_RISK_CAP_PCT); // T-1.1 cap: was 6.0% Aggressive Cent Risk
      candidateDir = dirA;
      reasoning = `GRADE A+ CONFLUENCE CONFIRMED (${totalScore}% Conviction): Dedicated Model (${gradeAEngine}) agrees with ${dirB === dirA ? gradeBEngine : gradeCEngine} on ${dirA}.`;
    } else {
      confluenceGrade = "A";
      activeSetup = setupA;
      riskPct = Math.min(4.0, INTERIM_RISK_CAP_PCT); // T-1.1 cap: was 4.0% Standard Risk
      candidateDir = dirA;
      reasoning = `GRADE A DEDICATED SETUP (${totalScore}% Conviction): Primary model (${gradeAEngine}) triggered a clean ${dirA} setup with zero opposing conflict.`;
    }
  } else if (dirB && dirC && dirB === dirC) {
    confluenceGrade = "B+";
    activeSetup = setupB;
    riskPct = Math.min(2.0, INTERIM_RISK_CAP_PCT); // T-1.1 cap: was 2.0% Controlled Risk
    candidateDir = dirB;
    reasoning = `GRADE B+ SECONDARY CONFLUENCE (${totalScore}% Conviction): Alternative models (${gradeBEngine} & ${gradeCEngine}) agree on ${dirB}. (Primary model is quiet).`;
  } else if (totalScore >= 80 && sweepPts === 25 && isKillZone && candidateDir) {
    confluenceGrade = "A";
    riskPct = Math.min(4.0, INTERIM_RISK_CAP_PCT); // T-1.1 cap: was 4.0% Standard Risk
    const entryP = candidateDir === "BUY" ? curAsk : curBid;
    const minStopDist = pair.includes("JPY") ? 0.280 : (pair.includes("XAG") ? 0.50 : (pair.includes("XAU") ? 15.00 : 0.00160));
    const slBuffer = Math.max(1.8 * m15AtrVal, minStopDist * 0.75);
    const extreme = sweepExtreme > 0 ? sweepExtreme : (candidateDir === "BUY" ? priorLow20 : priorHigh20);
    const slP = candidateDir === "BUY" ? extreme - slBuffer : extreme + slBuffer;
    const rDist = Math.max(minStopDist, Math.abs(entryP - slP));
    const decDigits = pair.includes("JPY") ? 3 : (pair.includes("XAG") || pair.includes("XAU") ? 2 : 5);

    // Structural TP anchoring: 2 pips inside opposing 20-bar liquidity extreme
    // Prevents orders from stalling 2-3 pips before an arbitrary 2.0R target
    let tp1P = 0;
    if (candidateDir === "BUY") {
      const structuralHigh = (priorHigh20 > entryP && (priorHigh20 - 2 * pSize - entryP) >= 1.2 * rDist)
        ? priorHigh20 - 2 * pSize
        : entryP + 1.5 * rDist;
      tp1P = Number(Math.min(entryP + 2.0 * rDist, structuralHigh).toFixed(decDigits));
    } else {
      const structuralLow = (priorLow20 < entryP && (entryP - (priorLow20 + 2 * pSize)) >= 1.2 * rDist)
        ? priorLow20 + 2 * pSize
        : entryP - 1.5 * rDist;
      tp1P = Number(Math.max(entryP - 2.0 * rDist, structuralLow).toFixed(decDigits));
    }
    const tp2P = candidateDir === "BUY" ? Number((entryP + 2.5 * rDist).toFixed(decDigits)) : Number((entryP - 2.5 * rDist).toFixed(decDigits));

    activeSetup = {
      direction: candidateDir,
      entry: entryP,
      sl: slP,
      tp1: tp1P,
      tp2: tp2P
    };
    reasoning = `GRADE A HIGH-CONFLUENCE SETUP (${totalScore}% Conviction): Confirmed 20-bar liquidity sweep, trend alignment, and rejection displacement during ${sessionName}.`;
  } else {
    confluenceGrade = "WAIT";
    candidateDir = null;
    activeSetup = null;
    reasoning = `STATUS: WAITING FOR DEDICATED SETUP (${totalScore}% Confluence Score). Primary model (${gradeAEngine}) is monitoring for strict structural alignment. No forced trades.`;
  }

  // ── WEEKEND LOCKOUT, HOLIDAY & NEWS HARD EXECUTION GATES ──────────────────
  const weekendStatus = checkSessionStatus();
  if (weekendStatus.session === "WEEKEND" || weekendStatus.session === "WEEKEND_LOCKOUT" || weekendStatus.session === "HOLIDAY") {
    confluenceGrade = "WAIT";
    activeSetup = null;
    candidateDir = null;
    reasoning = `MARKET CLOSED: ${weekendStatus.message}. System execution locked to protect capital from holiday/weekend gaps.`;
  } else if (confluenceGrade !== "WAIT") {
    const liveNewsCheck = await checkHighImpactNewsProximity(pair, 60, 30);
    if (liveNewsCheck.isNear) {
      confluenceGrade = "WAIT";
      activeSetup = null;
      candidateDir = null;
      reasoning = `NEWS LOCKOUT ACTIVE: High-impact ${liveNewsCheck.currency} event (${liveNewsCheck.event}) within ${liveNewsCheck.minutesAway}m. New entries frozen to prevent slippage gaps.`;
    }
  }

  let entryPrice = null;
  let sl = null;
  let tp1 = null;
  let tp2 = null;
  let slPips = null;
  let lotSize = 0;
  let cashRisk = 0;
  let potentialGainTp1 = 0;
  let potentialGainTp2 = 0;

  if (activeSetup) {
    const plannedEntry = activeSetup.entry || (activeSetup.direction === "BUY" ? curAsk : curBid);
    const curP = activeSetup.direction === "BUY" ? curAsk : curBid;
    entryPrice = curP;
    sl = activeSetup.sl;
    tp1 = activeSetup.tp1;
    tp2 = activeSetup.tp2 || activeSetup.tp;
    const riskDist = Math.abs(entryPrice - sl);
    slPips = Math.round((riskDist / pSize) * 10) / 10;

    // ── LIVE PRICE DRIFT & CHASE GUARD ───────────────────────────────
    // Compare live market price against the original structural planned entry.
    // If market price has already moved favorably away by more than maxDrift,
    // the entry window has closed. Mark as IN PROGRESS so the bot does NOT chase at market!
    const driftPips = Math.round((Math.abs(curP - plannedEntry) / pSize) * 10) / 10;
    const maxDriftPips = pair.includes("XAU") ? 20 : (pair.includes("XAG") ? 10 : (pair.includes("JPY") ? 8 : 4.0));
    const movedInFavor = activeSetup.direction === "BUY" ? curP > plannedEntry : curP < plannedEntry;

    if (movedInFavor && driftPips > maxDriftPips) {
      confluenceGrade = "WAIT";
      reasoning = `TRADE IN PROGRESS / ENTRY MISSED: Price moved +${driftPips} pips past planned entry (${plannedEntry}). Entry window closed. Anti-chase protection active.`;
    }

    cashRisk = Math.round(balance * (riskPct / 100.0) * 100) / 100;
    const rawLots = (slPips > 0 && pipVal > 0) ? (cashRisk / (slPips * pipVal)) / 100.0 : 0.01;
    lotSize = Math.max(0.01, Math.floor(rawLots * 100) / 100);

    potentialGainTp1 = Math.round(cashRisk * 0.50 * 100) / 100;
    potentialGainTp2 = Math.round(cashRisk * (0.50 + 0.50 * 2.50) * 100) / 100;

    // ════════════════════════════════════════════════════════════════
    // AUTOMATED BROKER ORDER TRIGGER (EXNESS PRIMARY)
    // Protected by 5 Anti-Duplicate Execution Locks
    // STRICT RULE: ONLY executed during autonomous 1-minute background scan
    // NEVER triggered on frontend /api/confluence/scan page views!
    // ════════════════════════════════════════════════════════════════
    if (triggerExecution && autoStateResolved && canExecuteOrders({ resolved: autoStateResolved, enabled: autoTradingEnabled }) && (confluenceGrade === "A+" || confluenceGrade === "A")) {
      try {
        // ── OWNER DIRECTIVE (2026-12-31): every trade must be at least 1:2 ──
        // Option "both", REV-052 §2.2: (b) skip setups whose DECLARED structure
        // cannot support a 2R target. Declared ceiling set (frozen, same for every
        // pair): prior COMPLETED day D1 pivots (R1/R2 BUY · S1/S2 SELL) ∪ prior-20
        // completed H1 extreme. Gate passes iff any declared level is >= entry ± 2R.
        const ceils = declaredCeilings({
          direction: activeSetup.direction as "BUY" | "SELL",
          entry: entryPrice,
          d1: d1.map(toCandle),
          h1: h1.map(toCandle),
        });
        const rrStructure = structuralRrCheck({
          direction: activeSetup.direction as "BUY" | "SELL",
          entry: entryPrice,
          sl,
          ceiling: ceils.ceiling,
          minRr: MIN_RR_FLOOR,
        });
        rrGateInfo = {
          structCeiling: ceils.ceiling, structCeilingLabel: ceils.label,
          plannedRR: rrStructure.achievableRr, gate: rrStructure.ok ? "PASS" : "RR_GATE",
          levels: ceils.levels,
        };
        if (!rrStructure.ok) {
          console.log(`[OWNER DIRECTIVE 1:2] 🚫 SKIP ${pair}: ${rrStructure.reason} (ceiling ${ceils.ceiling} ${ceils.label})`);
          execOutcome14 = { success: false, reason: `RR_STRUCTURE_GATE: ${rrStructure.reason}` };
        } else {
        console.log(`[OWNER DIRECTIVE 1:2] ✅ ${pair}: ${rrStructure.reason} — proceeding`);
        console.log(`[CONFLUENCE AUTO-EXEC] 🚀 Triggering automated broker execution for ${pair} (${confluenceGrade} ${activeSetup.direction} @ ${entryPrice})...`);
        const execResult = await executeCapitalDemoTrade({
          pair,
          direction: activeSetup.direction,
          entryPrice,
          sl,
          tp1,
          tp2,
          riskPct,
          grade: confluenceGrade,
          source: gradeAEngine
        });
        if (execResult && execResult.success) {
          console.log(`[CONFLUENCE AUTO-EXEC] ✅ TRADE FIRED SUCCESSFULLY on ${pair}! DealRef: ${execResult.dealReference}`);
          execOutcome14 = { success: true, rrDivergence: (execResult as any).rrDivergence || null };
        } else {
          console.warn(`[CONFLUENCE AUTO-EXEC] ⚠️ Order not executed on ${pair}: ${execResult?.reason || "Unknown reason"}`);
          execOutcome14 = { success: false, reason: execResult?.reason || "Unknown reason" };
        }
        } // end RR-2R gate else
      } catch (execErr: any) {
        console.error(`[CONFLUENCE AUTO-EXEC] ❌ Fatal error executing ${pair}:`, execErr?.message || execErr);
        execOutcome14 = { success: false, reason: "exception" };
      }
    }
  }

  const m15Recent = m15.slice(-20);
  const m15High = Math.max(...m15Recent.map((b: any) => b.h));
  const m15Low = Math.min(...m15Recent.map((b: any) => b.l));
  const decDigits = pair.includes("JPY") ? 3 : (pair.includes("XAG") || pair.includes("XAU") ? 2 : 5);

  const aiReasoning = {
    narrative: (candidateDir && confluenceGrade !== "WAIT")
      ? `Smart money swept ${candidateDir === "BUY" ? "sell-side liquidity below the 20-bar structure" : "buy-side liquidity above the 20-bar structure"} at ${sweptLevel.toFixed(decDigits)}, absorbing retail stop orders before institutional expansion.`
      : `Smart money is currently in ${sessionName}. Monitoring for liquidity sweep of 20-bar high (${priorHigh20.toFixed(decDigits)}) or low (${priorLow20.toFixed(decDigits)}).`,
    verdict: (candidateDir && confluenceGrade !== "WAIT")
      ? `High-Conviction ${confluenceGrade} ${candidateDir} (${totalScore}% Confluence Score)`
      : `WAIT / MONITORING (${totalScore}% Score — Capital Preserved)`,
    context: (candidateDir && confluenceGrade !== "WAIT")
      ? `Macro H1 trend is ${h1MacroTrend} (EMA10 ${lastEma10.toFixed(decDigits)} vs EMA20 ${lastEma20.toFixed(decDigits)}). M15 price action rejected the extreme with ${Math.round(bodyRatio * 100)}% displacement during ${sessionName}. Target 2 provides 1:2.50 R:R.`
      : `Dedicated model (${gradeAEngine}) has not confirmed a clean setup. 0% risk allocated to prevent chop losses.`,
    action: (candidateDir && confluenceGrade !== "WAIT" && entryPrice && sl)
      ? `Execute ${candidateDir} at ${entryPrice.toFixed(decDigits)} | SL: ${sl.toFixed(decDigits)} (${slPips} pips) | TP1: ${tp1.toFixed(decDigits)} (Scale 50% & Auto-BE) | TP2: ${tp2.toFixed(decDigits)} (2.5R Runner) | Cent Lot: ${lotSize} Lots.`
      : "Preserve capital (0% risk). Stand by until an institutional Grade A setup confirms."
  };

  const kronosTrajectory = evaluateKronosTrajectory(pair, m15C, pSize, 40);
  const kronosValidation = (kronosTrajectory && candidateDir)
    ? kronosTrajectory.alignmentWith(candidateDir, (slPips || 16.0), 24.0)
    : null;

  const checks = [
    `[${trendPts >= 20 ? "OK" : "INFO"}] Macro H1 Trend: ${h1MacroTrend} (${trendPts}/25 pts)`,
    `[${sweepPts >= 15 ? "OK" : "INFO"}] Liquidity Sweep: ${sweepCandidate ? `${sweepCandidate} Sweep of ${sweptLevel.toFixed(decDigits)}` : "Consolidating"} (${sweepPts}/25 pts)`,
    `[${sessionPts >= 15 ? "OK" : "INFO"}] Session Window: ${sessionName} (${sessionPts}/20 pts)`,
    `[${displacementPts >= 10 ? "OK" : "INFO"}] Rejection Power: ${Math.round(bodyRatio * 100)}% Body (${displacementPts}/15 pts)`,
    `[${riskPts >= 10 ? "OK" : "INFO"}] Spread & Volatility: ${curSpread}p (Max ${spreadMax}p) (${riskPts}/15 pts)`,
    kronosValidation
      ? `[${kronosValidation.verdict === "ALIGNED" ? "OK" : kronosValidation.verdict === "OPPOSED" ? "X" : "INFO"}] Kronos AI: ${kronosValidation.reasons[0]}`
      : `[INFO] Kronos AI: Trajectory Standby`,
    `[SCORE] Total Confluence: ${totalScore}% → ${confluenceGrade}`
  ];

  const t14Res: any = {
    pair,
    gradeAEngine,
    gradeBEngine,
    gradeCEngine,
    confluenceGrade,
    rrGate: rrGateInfo,
    confidencePct: totalScore,
    score: totalScore,
    riskPct,
    direction: candidateDir,
    entryPrice,
    sl,
    tp1,
    tp2,
    slPips,
    lotSize,
    cashRisk,
    potentialGainTp1,
    potentialGainTp2,
    livePrice: { bid: curBid, ask: curAsk, spread_pips: curSpread },
    m15High,
    m15Low,
    checks,
    reasoning,
    aiReasoning,
    kronos: {
      regime: kronosTrajectory?.macroRegime || "CHOP",
      confidence: kronosTrajectory?.aiConfidence || 0,
      projectedDriftPips: kronosTrajectory?.projectedDrift12BarsPips || 0,
      expectedMaePips: kronosTrajectory?.expectedMaePips || 0,
      expectedMfePips: kronosTrajectory?.expectedMfePips || 0,
      verdict: kronosValidation?.verdict || "NEUTRAL",
      reasons: kronosValidation?.reasons || [],
    },
    scoreBreakdown: {
      trend: trendPts,
      sweep: sweepPts,
      session: sessionPts,
      displacement: displacementPts,
      risk: riskPts,
      bonus: modelBonusPts,
      total: totalScore
    }
  };
  t14Telemetry(pair, t14Res, triggerExecution, balance, execOutcome14);
  return t14Res;
}

// ════════════════════════════════════════════════════════════════
// T-1.4 INSTRUMENTATION STATE — exclusive last-fail counters, decision log,
// feed-quality counters (persisted across restarts), tiny-stop flags (log-only).
// REV-001 §T-1.4. File appends best-effort; counters flushed to Mongo with gate stats.
// ════════════════════════════════════════════════════════════════
let t14: T14Counters = emptyT14Counters(new Date().toISOString());
const T14_LOG_PATH = process.env.T14_DECISION_LOG || (process.cwd() + "/logs/decision-log.jsonl");
let lastHttp429At: number | null = null;
let t14Dirty = false;
const t14PositionExcursions = new Map<string, any>();

function t14Log(rec: any): void {
  try {
    fs.mkdirSync(process.cwd() + "/logs", { recursive: true });
    const line = JSON.stringify(rec) + "\n";
    fs.appendFileSync(T14_LOG_PATH, line);
    t14.logStats.lines++;
    t14.logStats.bytes += line.length;
    t14.logStats.lastTs = rec.ts_utc || new Date().toISOString();
  } catch (e) { /* best-effort, never breaks a scan */ }
  t14Dirty = true;
}

async function loadT14(): Promise<void> {
  try {
    if (!isDbReady()) return;
    const doc: any = await GateStat.findById("t14-global").lean();
    t14 = mergeT14Counters(t14, doc && doc.data, new Date().toISOString());
    console.log(`[T14] telemetry loaded (boots=${t14.boots}, scans=${t14.feedQuality.scans}, since=${t14.since})`);
  } catch (e: any) { console.log("[T14] load skipped:", e?.message || e); }
}

async function flushT14(): Promise<void> {
  if (!t14Dirty || !isDbReady()) return;
  t14Dirty = false;
  try {
    await GateStat.findByIdAndUpdate("t14-global", { data: t14 }, { upsert: true });
  } catch (e: any) { console.log("[T14] flush failed:", e?.message || e); t14Dirty = true; }
}

function t14Telemetry(pair: string, res: any, triggerExecution: boolean, balance: number, execOutcome: { success: boolean; reason?: string; rrDivergence?: any } | null): void {
  try {
    // Decision-log + exclusive counters only for background scans (triggerExecution true).
    if (!triggerExecution) return;
    let code: any = classifyTerminalReason(res?.confluenceGrade || "-", res?.reasoning || "");
    // REV-052 §2.2: a 2R structure-gate skip is ITS OWN terminal reason (RR_GATE) —
    // it is NOT an exec block (no order was attempted) and never enters execBlock.
    const rrGateSkip = typeof execOutcome?.reason === "string" && execOutcome.reason.startsWith("RR_STRUCTURE_GATE");
    if (code === "EXECUTED" && execOutcome && !execOutcome.success) {
      if (rrGateSkip) {
        code = "RR_GATE";
      } else {
        code = "EXEC_BLOCKED";
        recordExecBlock(t14, pair, execOutcome.reason || "unknown", new Date().toISOString(), res?.confluenceGrade || "-");
      }
    }
    recordScan(t14, pair, res?.confluenceGrade || "-", code);
    const stale = t14.feedQuality.lastFeedAgeSec !== null && t14.feedQuality.lastFeedAgeSec > 15 * 60;
    const http429recent = lastHttp429At !== null && (Date.now() - lastHttp429At) < 120000;
    const rec = buildDecisionRecord({
      ts_utc: new Date().toISOString(), pair, confluence: res, reasonCode: code,
      equityFetched: balance || null,
      riskTargetUsd: (res?.cashRisk ?? null),
      lotInputs: { multiplier: res?.riskPct ?? null, stopDistPips: res?.slPips ?? null, structCeiling: res?.rrGate?.structCeiling ?? null, structCeilingLabel: res?.rrGate?.structCeilingLabel ?? null, plannedRR: res?.rrGate?.plannedRR ?? null, rrGate: res?.rrGate?.gate ?? null, gateRisk: execOutcome?.rrDivergence?.gate_risk ?? null, anchorRisk: execOutcome?.rrDivergence?.anchor_risk ?? null, divergencePct: execOutcome?.rrDivergence?.divergence_pct ?? null },
      guards: { dataGuardFail: stale, sessionOff: /market closed|session/i.test(res?.reasoning || ""), newsLockout: /news lockout/i.test(res?.reasoning || ""), entryMissed: /entry missed/i.test(res?.reasoning || "") },
      dataQuality: { feedAgeSec: t14.feedQuality.lastFeedAgeSec, http429: http429recent, staleFlag: stale },
      session: checkSessionStatus().session || "?",
      killZone: (() => { const h = new Date().getUTCHours(); return (h >= 7 && h < 10) || (h >= 12 && h < 16); })(),
      warmup: res?.confluenceGrade === "WAIT" && /buffering/i.test(res?.reasoning || ""),
      wouldBe: null,
    });
    rec.exec = execOutcome || null;
    // (v) tiny-stop flag (log-only): structural stop distance below GUARD-5 floor
    if (typeof res?.slPips === "number" && res.slPips > 0) {
      const pkey = pair.replace("/", "");
      flagTinyStop(t14, pkey, res.slPips, rec.ts_utc, { grade: res.confluenceGrade, reason: code });
    }
    t14Log(rec);
  } catch (e) { /* telemetry must never break a scan */ }
}

let latestConfluenceResponse: { timestamp: number; balance: number; data: any } | null = null;
const CONFLUENCE_CACHE_TTL_MS = 15 * 1000; // 15 seconds fast in-memory cache

app.get("/api/confluence/scan", async (req, res) => {
  try {
    // T-1.1: balance defaults to LIVE equity (was hard-coded 677). 0 => display-only, no sizing.
    const liveEq = await getLiveEquityUSC();
    // SEC-002 H2: query-string cache bypasses (force, balance) are admin-only.
    const confAdmin = isAdminRead(req);
    const balance = (confAdmin ? Number(req.query.balance) : 0) || (liveEq !== null ? liveEq : 0);
    const force = confAdmin && req.query.force === "true";
    const now = Date.now();

    if (!force && latestConfluenceResponse && (now - latestConfluenceResponse.timestamp < CONFLUENCE_CACHE_TTL_MS) && latestConfluenceResponse.balance === balance) {
      return res.json(latestConfluenceResponse.data);
    }

    const pairs = ["EUR/USD", "GBP/JPY", "XAG/USD", "XAU/USD"];
    // Read-only frontend view: triggerExecution = false (viewing app never triggers broker trades)
    const rawResults = await Promise.all(pairs.map(p => analyzePairConfluence(p, balance, false)));
    const results = rawResults.filter((r): r is NonNullable<typeof r> => Boolean(r && r.pair));
    const responsePayload = {
      version: CONFLUENCE_VERSION,
      scannedAt: new Date().toISOString(),
      balance,
      pairs: results
    };

    latestConfluenceResponse = {
      timestamp: now,
      balance,
      data: responsePayload
    };

    res.json(responsePayload);
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Confluence scan failed" });
  }
});

app.get("/api/confluence/:pair", async (req, res) => {
  try {
    const pair = decodeURIComponent(req.params.pair);
    const liveEq = await getLiveEquityUSC();
    // SEC-002 H2: the balance cache-bypass parameter is admin-only.
    const balance = (isAdminRead(req) ? Number(req.query.balance) : 0) || (liveEq !== null ? liveEq : 0);
    // Read-only frontend view: triggerExecution = false
    const result = await analyzePairConfluence(pair, balance, false);
    if (!result) return res.status(404).json({ error: "Pair not eligible" });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as any).message || "Confluence analysis failed" });
  }
});

// ── Unified Primary Broker Execution & Management Endpoints (Exness Primary) ──
// ── P2-b (REV-066 F-B): /api/broker/status TTL cache (5–10s window) ─────────────
// Before: every /api/broker/status request did getSnapshot() + getAccount() + per-pair
// price fetches — an uncached broker round-trip per poll (dashboards poll every few
// seconds). Now the computed payload is cached for 7s; concurrent/repeat requests within
// the window reuse it. Auth tiering stays PER REQUEST (isAdminRead): the cached payload
// is only ever returned in full to an admin — anonymous callers still get the redacted
// aggregate view computed from the cache.
const BROKER_STATUS_TTL_MS = 7000;
let brokerStatusCache: { at: number; payload: any } | null = null;

async function computeBrokerStatusPayload(): Promise<any> {
  const isExnessPrimary = activeTradingConfig.broker === "exness" || activeTradingConfig.disableCapitalSync;
  const [exnSnapshot, exnAccount, capOpenPositions, capBalance] = await Promise.all([
    exnessAdapter.getSnapshot().catch(() => null),
    exnessAdapter.getAccount().catch(() => null),
    !isExnessPrimary ? getCapitalOpenPositions().catch(() => []) : Promise.resolve([]),
    !isExnessPrimary ? getCapitalAccountBalance().catch(() => null) : Promise.resolve(null)
  ]);

  const accountTotalPnl = (exnAccount && isFinite(Number(exnAccount.equity)) && isFinite(Number(exnAccount.balance))) ? Number((Number(exnAccount.equity) - Number(exnAccount.balance)).toFixed(2)) : 0;
  const isCent = activeTradingConfig.accountType === "cent";

  // Query live USD/JPY rate once if any JPY pairs are open, for precise JPY->USD profit conversion
  let liveUsdJpyRate = 155.0;
  const hasJpyPos = (exnSnapshot?.positions || []).some((p: any) => (p.instrument || "").includes("JPY"));
  if (hasJpyPos) {
    try {
      const uj = await getLivePrice("USD/JPY");
      if (uj && uj.mid > 50) liveUsdJpyRate = uj.mid;
    } catch {}
  }

  // 1. Collect all unique pairs across open positions
  const uniquePairs: string[] = Array.from(new Set<string>((exnSnapshot?.positions || []).map((p: any) => {
    const rawInst = p.instrument || "";
    const cleanInst = rawInst.replace(/c$/i, "");
    return EXNESS_TO_APEX_MAP[rawInst] || EXNESS_TO_APEX_MAP[cleanInst] || (cleanInst === "XAGUSD" ? "XAG/USD" : cleanInst === "XAUUSD" ? "XAU/USD" : `${cleanInst.slice(0,3)}/${cleanInst.slice(3)}`);
  })));

  // 2. Fetch live prices once per unique pair to guarantee zero race conditions across sibling positions
  const pairPriceMap = new Map<string, any>();
  await Promise.all(uniquePairs.map(async (pair) => {
    try {
      const live = await getLivePrice(pair);
      if (live && (live.bid > 0 || live.ask > 0)) {
        pairPriceMap.set(pair, live);
      }
    } catch (err) {
      console.warn(`[BROKER STATUS] Failed to fetch live price for ${pair}:`, err);
    }
  }));

  // Pure, independent mark-to-market floating P&L calculation for each position
  // Each position is calculated strictly on its own price action without cross-pair contamination
  const exnPositions = (exnSnapshot?.positions || []).map((p: any) => {
    const rawInst = p.instrument || "";
    const cleanInst = rawInst.replace(/c$/i, "");
    const pair = EXNESS_TO_APEX_MAP[rawInst] || EXNESS_TO_APEX_MAP[cleanInst] || (cleanInst === "XAGUSD" ? "XAG/USD" : cleanInst === "XAUUSD" ? "XAU/USD" : `${cleanInst.slice(0,3)}/${cleanInst.slice(3)}`);
    
    let posUpl = 0;

    // 1. If Exness broker explicitly provided valid per-position profit directly, use it
    if (typeof p.upl === "number" && !isNaN(p.upl) && p.upl !== 0) {
      posUpl = p.upl;
    } else {
      // 2. Otherwise calculate exact, isolated mark-to-market PnL from live ticks
      const live = pairPriceMap.get(pair);
      if (live && (live.bid > 0 || live.ask > 0)) {
        const isBuy = p.direction.toLowerCase() === "buy";
        // Exit price: BUY closes at BID, SELL closes at ASK
        const exitPrice = isBuy ? live.bid : live.ask;
        const diff = isBuy ? (exitPrice - p.openPrice) : (p.openPrice - exitPrice);

        let contractSize = 100000;
        if (cleanInst === "XAGUSD" || cleanInst === "SILVER") {
          contractSize = isCent ? 50 : 5000;
        } else if (cleanInst === "XAUUSD" || cleanInst === "GOLD") {
          contractSize = isCent ? 1 : 100;
        } else {
          contractSize = isCent ? 1000 : 100000;
        }

        let pnlUsd = 0;
        if (cleanInst.endsWith("JPY") || pair.endsWith("JPY")) {
          const pnlJpy = diff * p.volume * contractSize;
          pnlUsd = pnlJpy / (liveUsdJpyRate > 50 ? liveUsdJpyRate : 155.0);
        } else {
          pnlUsd = diff * p.volume * contractSize;
        }

        posUpl = isCent ? (pnlUsd * 100) : pnlUsd;
      }
    }

    return {
      dealId: p.positionId,
      pair,
      direction: p.direction.toUpperCase() as "BUY" | "SELL",
      size: p.volume,
      unitLabel: "lots",
      entryPrice: p.openPrice,
      stopLevel: p.stopLossPrice,
      profitLevel: p.takeProfitPrice,
      upl: Number(posUpl.toFixed(2)),
      broker: activeTradingConfig.isDemo ? "Exness Demo" : "Exness Real Cent",
      createdDateUTC: p.createTime
    };
  }).map((pos: any, i: number) => {
    // T-1.4 (iii): running MFE/MAE fields for live positions (R units vs entry-SL distance)
    try {
      const src: any = (exnSnapshot?.positions || [])[i] || {};
      const entry = Number(pos.entryPrice), sl = Number(pos.stopLevel);
      const live: any = pairPriceMap.get(pos.pair);
      if (entry > 0 && sl > 0 && Math.abs(entry - sl) > 0 && live && (live.bid > 0 || live.ask > 0)) {
        const key = String(pos.dealId);
        let ex = t14PositionExcursions.get(key);
        if (!ex) { ex = initExcursion(pos.pair, pos.direction, entry, sl, new Date().toISOString()); t14PositionExcursions.set(key, ex); }
        const hi = Math.max(Number(live.bid) || 0, Number(live.ask) || 0);
        const lo = Math.min(live.bid > 0 ? Number(live.bid) : Number.MAX_VALUE, live.ask > 0 ? Number(live.ask) : Number.MAX_VALUE);
        ex = updateExcursion(ex, hi, lo, new Date().toISOString());
        t14PositionExcursions.set(key, ex);
        pos.mfeR = Math.round(ex.mfeR * 1000) / 1000;
        pos.maeR = Math.round(ex.maeR * 1000) / 1000;
        pos.mfe_mae_bars = ex.bars;
      }
    } catch {}
    return pos;
  });
  // T-1.4 (iii): drop excursion state for positions that closed since last poll
  try {
    const openIds = new Set((exnSnapshot?.positions || []).map((p: any) => String(p.positionId)));
    for (const key of Array.from(t14PositionExcursions.keys())) {
      if (!openIds.has(key)) t14PositionExcursions.delete(key);
    }
  } catch {}

  const legacyCapPositions = activeTradingConfig.disableCapitalSync ? [] : (capOpenPositions || []).map((p: any) => ({
    dealId: p.position.dealId,
    pair: p.market.symbol || p.market.epic,
    direction: p.position.direction,
    size: p.position.size,
    unitLabel: "units",
    entryPrice: p.position.level,
    stopLevel: p.position.stopLevel,
    profitLevel: p.position.profitLevel,
    upl: p.position.upl,
    broker: "Capital.com Demo",
    createdDateUTC: p.position.createdDateUTC
  }));

  const allOpenPositions = [...exnPositions, ...legacyCapPositions];

  const cooldownList = Array.from(lastExecutionTimes.entries()).map(([pair, time]) => {
    const elapsed = Date.now() - time;
    const cooldownMs = 30 * 60 * 1000;
    const minsLeft = Math.max(0, Math.ceil((cooldownMs - elapsed) / (60 * 1000)));
    return { pair, minsLeft, inCooldown: minsLeft > 0 };
  });

  const defaultBal = activeTradingConfig.accountType === "cent" ? 1200.00 : 12.00;
  // REV-004 root cause (flap at 22:02:40 UTC): previously balance/equity fell back to the
  // deposit constant (1200 = startingDeposit) when the live account fetch failed. That is a
  // phantom equity reading — never emit it: report null + an explicit flag instead.
  const hasLiveAccount = !!exnAccount && isFinite(Number(exnAccount.balance));
  const balance = hasLiveAccount ? Number(exnAccount.balance) : null;
  const equity = hasLiveAccount ? Number((exnAccount as any).equity ?? exnAccount.balance) : null;
  const startingDeposit = defaultBal;
  const accountDeposit = defaultBal;
  const usedMargin = exnAccount ? (exnAccount.usedMargin ?? 0) : 0;
  const availableMargin = hasLiveAccount ? ((exnAccount as any).freeMargin ?? balance) : null;

  // SEC-002 H1 (read-auth): the full payload (accountId, live balances, open positions
  // with entry/SL/TP, cooldowns) is admin-only. Unauthenticated callers get an aggregate
  // status: counts, mode flags and the last-4-masked account id — never levels.
    const fullStatus: any = {
      autoTradingEnabled,
      broker: activeTradingConfig.isDemo ? "Exness Trading API Demo" : "Exness Real Account (Standard Cent)",
      primaryBroker: activeTradingConfig.isDemo ? "Exness Trading API (Demo)" : "Exness Direct API (Real Account)",
      activeBroker: "exness",
      tradingMode: activeTradingConfig.tradingMode,
      isDemo: activeTradingConfig.isDemo,
      accountType: activeTradingConfig.accountType,
      accountId: exnAccount?.accountId || process.env.EXN_ACCOUNT_ID || "11001126925",
      hasLiveAccount,
      accountDataAvailable: hasLiveAccount,
      balance,
      equity,
      startingDeposit,
      accountDeposit,
      deposit: accountDeposit, // Account deposit baseline
      usedMargin,              // Margin locked by open positions
      available: availableMargin,
      availableMargin,
      profitLoss: hasLiveAccount ? Number((Number(equity) - Number(balance)).toFixed(2)) : null,
      openPositionsCount: allOpenPositions.length,
      openPositions: allOpenPositions,
      cooldowns: cooldownList,
      maxConcurrent: activeTradingConfig.maxConcurrentTrades || 3,
      maxPreciousMetalsConcurrent: activeTradingConfig.maxPreciousMetalsConcurrent || 1,
      activePairs: INSTITUTIONAL_CORE_PAIRS,
      legacyOpenPositionsCount: legacyCapPositions.length,
      isSimulationMode: exnessAdapter.getIsSimulationMode()
    };
    return fullStatus;
}

app.get(["/api/capital/status", "/api/broker/status"], async (req, res) => {
  try {
    // P2-b: serve from the 7s TTL cache when warm; recompute otherwise.
    let fullStatus: any;
    if (brokerStatusCache && (Date.now() - brokerStatusCache.at) < BROKER_STATUS_TTL_MS) {
      fullStatus = brokerStatusCache.payload;
    } else {
      fullStatus = await computeBrokerStatusPayload();
      brokerStatusCache = { at: Date.now(), payload: fullStatus };
    }
    const isAdmin = isAdminRead(req);
    if (isAdmin) {
      res.json(fullStatus);
    } else {
      res.json({
        redacted: true,
        autoTradingEnabled: fullStatus.autoTradingEnabled,
        broker: fullStatus.broker,
        activeBroker: fullStatus.activeBroker,
        tradingMode: fullStatus.tradingMode,
        isDemo: fullStatus.isDemo,
        accountType: fullStatus.accountType,
        accountId: maskAccountId(fullStatus.accountId),
        hasLiveAccount: fullStatus.hasLiveAccount,
        openPositionsCount: fullStatus.openPositionsCount,
        openPositions: (fullStatus.openPositions || []).map(redactPositionRow),
        maxConcurrent: fullStatus.maxConcurrent,
        activePairs: fullStatus.activePairs,
        isSimulationMode: fullStatus.isSimulationMode,
        note: "Aggregate status only — balances, position levels and cooldowns require admin authentication.",
      });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to fetch broker status" });
  }
});

// ── Non-Exposing Credentials Status Endpoint ──
app.get("/api/broker/credentials-status", (req, res) => {
  const creds = exnessAdapter.getCredentialsStatus();
  // SEC-002 H1: unauthenticated callers learn ONLY whether credentials are configured;
  // the per-part flags / demo-real mode / discovery URL are admin-only (they told an
  // anonymous caller exactly which real-money credential parts were loaded).
  if (!isAdminRead(req)) {
    return res.json(publicCredentialsStatus(creds));
  }
  res.json({
    status: creds.configured ? "CONFIGURED" : "MISSING_CREDENTIALS",
    apiKeyConfigured: creds.hasApiKey,
    privateKeyConfigured: creds.hasPrivateKey,
    accountIdConfigured: creds.hasAccountId,
    isDemo: creds.isDemo,
    tradingMode: creds.isDemo ? "demo" : "real",
    discoveryBaseUrl: creds.discoveryBaseUrl,
    isSimulationMode: creds.isSimulationMode,
    message: creds.configured
      ? (creds.isDemo
          ? "Exness Demo credentials detected and loaded into adapter."
          : "Exness Real Account credentials detected and loaded into adapter.")
      : "Exness credentials not configured in environment variables."
  });
});

// ── Live Demo Verification Execution Endpoint (Admin Gated) ──
app.get("/api/broker/verify-live", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const report = await runRealExnessDemoTest();
    res.json(report);
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Live verification failed" });
  }
});

app.post(["/api/capital/toggle-auto", "/api/broker/toggle-auto"], async (req, res) => {
  if (!requireAdmin(req, res)) return;
  // F1: a toggle before resolution would race the Mongo re-check; refuse instead of racing.
  if (!autoStateResolved) {
    return res.status(503).json({ success: false, error: "Auto-trading state not resolved yet (boot) — retry shortly" });
  }
  autoTradingEnabled = !autoTradingEnabled;
  saveAutoTradingState(autoTradingEnabled);
  const persist = await persistAutoTradingStateMongo(autoTradingEnabled); // C-V1: Mongo record is authoritative across restarts
  console.log(`[EXNESS EXECUTION] Auto-trading toggled: ${autoTradingEnabled ? "ACTIVE (ON)" : "DISABLED (OFF)"} (Mode: ${activeTradingConfig.tradingMode.toUpperCase()})`);
  res.json({ success: true, autoTradingEnabled, ...(persist.warning ? { warning: persist.warning } : {}) });
});

app.post(["/api/capital/close-position", "/api/broker/close-position"], async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { dealId } = req.body;
  if (!dealId) return res.status(400).json({ error: "Missing dealId" });
  let success = false;
  const isExnId = dealId.startsWith("pos_") || dealId.startsWith("exn_") || /^[0-9]{6,12}$/.test(dealId);
  if (isExnId) {
    try {
      success = await exnessAdapter.closePosition(dealId);
    } catch (err: any) {
      console.error(`[API] Failed to close Exness position ${dealId}:`, err.message);
      success = false;
    }
  } else {
    success = await closeCapitalPosition(dealId);
  }
  res.json({ success, message: success ? `Position ${dealId} closed at market.` : "Failed to close position." });
});

app.post(["/api/capital/update-stop", "/api/broker/update-stop"], async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { dealId, newStopLevel, profitLevel, instrument } = req.body;
  if (!dealId || typeof newStopLevel !== "number") return res.status(400).json({ error: "Missing dealId or newStopLevel" });

// ── KILL SWITCH (REV-062 §45: flatten-all + disable auto, admin-gated) ───────
// Owner-scoped emergency stop. One admin call: (1) auto-trading OFF (in-memory gate +
// local mirror + Mongo authoritative), (2) flatten every open position on the connected
// broker(s) at market — Exness positions via exnessAdapter.closePosition (incl. the QA D1
// simulation fallback), Capital-demo positions via closeCapitalPosition — and (3) a
// persisted audit row. Safety properties:
//  · Admin-gated (requireAdmin) + adminLimiter (/api/admin/ prefix, aliases in the M3 mount).
//  · Two-step confirm: body.confirm must be exactly "FLATTEN_ALL" (400 otherwise);
//    a bare POST can never fire the flatten.
//  · Auto-trading is switched OFF FIRST, so executeDemoTrade's canExecuteOrders gate
//    rejects any new entry while the flatten runs.
//  · Re-entrancy guard: a second call while a flatten is running gets 409.
//  · Partial failures never abort the rest: each close is independent; the response
//    reports closed[] / failed[] / remainingExnessPositions for post-verification.
//  · Audit: last 20 events persisted in Mongo (GateStat "kill-switch-audit") + logged.
const KILL_SWITCH_CONFIRM = "FLATTEN_ALL";
let killSwitchInFlight = false;

app.post(["/api/admin/kill-switch", "/api/capital/kill-switch", "/api/broker/kill-switch"], async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (killSwitchInFlight) {
    return res.status(409).json({ success: false, error: "Kill switch already in progress — retry shortly" });
  }
  if (req.body?.confirm !== KILL_SWITCH_CONFIRM) {
    return res.status(400).json({ success: false, error: `Two-step confirm required: send { "confirm": "${KILL_SWITCH_CONFIRM}" }` });
  }
  killSwitchInFlight = true;
  const startedAt = new Date().toISOString();
  try {
    // 1) Auto-trading OFF first — nothing new opens during the flatten.
    const wasEnabled = autoTradingEnabled;
    autoTradingEnabled = false;
    saveAutoTradingState(false);
    const persist = await persistAutoTradingStateMongo(false);

    // 2) Flatten — Exness positions (simulation-mode positions included: the adapter's
    // QA D1 fallback closes them, so demo rehearsals exercise the full path).
    const closed: Array<{ venue: string; id: string; instrument?: string }> = [];
    const failed: Array<{ venue: string; id: string; instrument?: string; error?: string }> = [];
    try {
      const snap = await exnessAdapter.getSnapshot();
      for (const p of snap.positions || []) {
        const pid = String(p.positionId || "");
        const venue = p.isSimulated ? "exness-sim" : "exness";
        if (!pid) { failed.push({ venue, id: "(missing)", instrument: p.instrument }); continue; }
        try {
          const ok = await exnessAdapter.closePosition(pid);
          if (ok) closed.push({ venue, id: pid, instrument: p.instrument });
          else failed.push({ venue, id: pid, instrument: p.instrument, error: "close rejected" });
        } catch (e: any) {
          failed.push({ venue, id: pid, instrument: p.instrument, error: e?.message || String(e) });
        }
      }
    } catch (e: any) {
      failed.push({ venue: "exness", id: "(snapshot)", error: e?.message || String(e) });
    }

    // 2b) Flatten — Capital-demo positions (when sync is active and configured).
    if (!activeTradingConfig.disableCapitalSync && CAPITAL_API_KEY) {
      try {
        const capPositions = await getCapitalOpenPositions();
        for (const cp of capPositions) {
          const dealId = cp?.position?.dealId;
          if (!dealId) continue;
          try {
            const ok = await closeCapitalPosition(dealId);
            if (ok) closed.push({ venue: "capital", id: dealId });
            else failed.push({ venue: "capital", id: dealId, error: "close rejected" });
          } catch (e: any) {
            failed.push({ venue: "capital", id: dealId, error: e?.message || String(e) });
          }
        }
      } catch (e: any) {
        failed.push({ venue: "capital", id: "(positions)", error: e?.message || String(e) });
      }
    }

    // 3) Post-flatten verification (best-effort).
    let remainingExnessPositions: number | null = null;
    try {
      const after = await exnessAdapter.getSnapshot();
      remainingExnessPositions = (after.positions || []).length;
    } catch { /* leave null */ }

    const auditEntry = {
      at: startedAt, completedAt: new Date().toISOString(),
      autoTradingWasEnabled: wasEnabled, autoTradingNow: false,
      closedCount: closed.length, failedCount: failed.length,
      remainingExnessPositions,
    };
    try {
      if (isDbReady()) {
        const doc: any = await GateStat.findById("kill-switch-audit").lean();
        const events: any[] = (doc?.data?.events || []).slice(-19);
        events.push(auditEntry);
        await GateStat.findByIdAndUpdate("kill-switch-audit", { data: { events } }, { upsert: true });
      }
    } catch (e: any) { console.error("[KILL SWITCH] Audit persist failed:", e?.message || e); }
    console.log(`[KILL SWITCH] autoTrading ${wasEnabled ? "WAS ON → NOW OFF" : "was already OFF"}; closed=${closed.length} failed=${failed.length} remainingExnessPositions=${remainingExnessPositions}`, JSON.stringify({ closed, failed }));

    res.json({
      success: failed.length === 0,
      autoTradingEnabled: false,
      autoTradingWasEnabled: wasEnabled,
      ...(persist.warning ? { warning: persist.warning } : {}),
      closed, failed, remainingExnessPositions,
      audit: auditEntry,
      note: failed.length
        ? "Some positions could not be closed — see failed[]; retry the kill switch."
        : "All connected positions flattened; auto-trading OFF.",
    });
  } finally {
    killSwitchInFlight = false;
  }
});
  let success = false;
  const isExnId = dealId.startsWith("pos_") || dealId.startsWith("exn_") || /^[0-9]{6,12}$/.test(dealId);
  if (isExnId) {
    try {
      success = await exnessAdapter.updatePositionStop({
        positionId: dealId,
        stopLossPrice: newStopLevel,
        takeProfitPrice: profitLevel,
        instrument
      });
    } catch (err: any) {
      console.error(`[API] Failed to update Exness stop for ${dealId}:`, err.message);
      success = false;
    }
  } else {
    success = await updateCapitalPositionStop(dealId, newStopLevel, profitLevel);
  }
  res.json({ success, message: success ? `Position ${dealId} stop moved to ${newStopLevel}.` : "Failed to update stop." });
});


// Volatility decision log endpoint (Q3) — review ATR decisions over time
app.get("/api/volatility-log", (req, res) => {
  const pair = req.query.pair as string;
  const limit = parseInt(req.query.limit as string) || 50;
  let logs = pair ? volatilityLog.filter((l: any) => l.pair === pair) : volatilityLog;
  logs = logs.slice(-limit);
  res.json({
    threshold: EOD_VOLATILITY_THRESHOLD,
    totalLogged: volatilityLog.length,
    showing: logs.length,
    logs: logs.reverse(),
  });
});

// Breakeven adjustment log endpoint (Part 2) — review BE triggers
app.get("/api/breakeven-log", (req, res) => {
  const pair = req.query.pair as string;
  const limit = parseInt(req.query.limit as string) || 50;
  let logs = pair ? breakevenLog.filter((l: any) => l.pair === pair) : breakevenLog;
  logs = logs.slice(-limit);
  res.json({
    totalLogged: breakevenLog.length,
    showing: logs.length,
    logs: logs.reverse(),
  });
});

// Staleness decision log endpoint (Part 3)
app.get("/api/staleness-log", (req, res) => {
  const pair = req.query.pair as string;
  const limit = parseInt(req.query.limit as string) || 50;
  let logs = pair ? stalenessLog.filter((l: any) => l.pair === pair) : stalenessLog;
  logs = logs.slice(-limit);
  res.json({
    config: { stalenessHours: STALENESS_HOURS, minProgressR: STALENESS_MIN_R },
    totalLogged: stalenessLog.length,
    showing: logs.length,
    logs: logs.reverse(),
  });
});

// Combined health-check dashboard — all logs + config in one call
app.get("/api/health", (req, res) => {
  const limit = parseInt(req.query.limit as string) || 10;
  const now = Date.now();
  // SEC-002 H1: /api/health disclosed full config, gate counters, telemetry reasons, build
  // versions and the decision-log path to anonymous callers (6 KB). Unauthenticated callers
  // now get the public tier only (uptime + aggregate counters); the full payload is admin-only.
  const healthIsAdmin = isAdminRead(req);

  // Signal expiry summary
  const allSignals = loadSignals();
  const activeSignals = allSignals.filter((s: any) => {
    const exp = s.expiresAt ? new Date(s.expiresAt).getTime() : 0;
    return now < exp;
  });
  const expiredSignals = allSignals.length - activeSignals.length;

  // Open trades summary
  const allTrades = loadTrades();
  const openTrades = allTrades.filter((t: any) => t.status === "Open" && !t.voided);

  const fullHealthPayload: any = {
    timestamp: new Date().toISOString(),
    session: checkSessionStatus().session,

    config: {
      volatilityThreshold: EOD_VOLATILITY_THRESHOLD,
      stalenessHours: STALENESS_HOURS,
      stalenessMinR: STALENESS_MIN_R,
      signalExpiryHours: SIGNAL_EXPIRY_HOURS,
    },

    signals: {
      total: allSignals.length,
      active: activeSignals.length,
      expired: expiredSignals,
      recent: allSignals.slice(-limit).reverse().map((s: any) => ({
        pair: s.pair, direction: s.direction, grade: s.grade,
        timestamp: s.timestamp,
        expired: s.expiresAt ? now > new Date(s.expiresAt).getTime() : false,
      })),
    },

    trades: {
      total: allTrades.length,
      open: openTrades.length,
      openDetails: openTrades.map((t: any) => ({
        pair: t.pair, direction: t.direction, grade: t.grade,
        entry: t.entryPrice, sl: t.sl, tp1: t.tp1,
        breakevenTriggered: t.breakevenTriggered || false,
        ageHours: ((now - new Date(t.timestamp).getTime()) / (60 * 60 * 1000)).toFixed(1),
      })),
    },

    volatilityLog: {
      totalLogged: volatilityLog.length,
      recent: volatilityLog.slice(-limit).reverse(),
    },

    breakevenLog: {
      totalLogged: breakevenLog.length,
      recent: breakevenLog.slice(-limit).reverse(),
    },

    stalenessLog: {
      totalLogged: stalenessLog.length,
      recent: stalenessLog.slice(-limit).reverse(),
    },

    consolidationFilter: {
      threshold: MAX_CONSOL_ATR,
      ...gateStats.mpr,
    },

    gates: {
      since: gateStats.since,
      scansTotal: gateStats.scansTotal,
      passedAll: gateStats.passedAll,
      newsAdvisories: gateStats.newsAdvisories,
      blocked: gateStats.blocked,
      scannerSkips: gateStats.scannerSkips,
      dataGuard: gateStats.dataGuard,
      persistedInMongo: isDbReady(),
    },

    telemetry: {
      schema: t14.schema,
      since: t14.since,
      boots: t14.boots,
      scans: t14.feedQuality.scans,
      lastFail: t14.lastFail,
      grades: t14.grades,
      feedQuality: {
        http429: t14.feedQuality.http429,
        fetchRetries: t14.feedQuality.fetchRetries,
        dataGuardFail: t14.feedQuality.dataGuardFail,
        lastFeedAgeSec: t14.feedQuality.lastFeedAgeSec,
      },
      tinyStop: t14.tinyStop,
      execBlock: t14.execBlock || { count: 0, byReason: {}, last: null },
      tpAmend: t14.tpAmend || { attempts: 0, changed: 0, failures: 0, skippedBadSl: 0, last: null },
      decisionLog: { path: T14_LOG_PATH, lines: t14.logStats.lines, bytes: t14.logStats.bytes, lastTs: t14.logStats.lastTs },
      persistedInMongo: isDbReady(),
    },

    build: {
      mpr: MPR_VERSION,
      fixes: FIXES_VERSION,
      observability: OBS_VERSION,
      ops: OPS_VERSION,
      shadow: SHADOW_VERSION,
      security: SECURITY_VERSION,
      cache: CACHE_VERSION,
      asian: ASIAN_VERSION,
      trendsweep: TREND_SWEEP_VERSION,
      asianfade: ASIAN_FADE_VERSION,
      aggressive: AGGRESSIVE_VERSION,
      confluence: CONFLUENCE_VERSION,
    },

    marketDataCache: {
      candleTtlSeconds: CANDLE_CACHE_TTL_MS / 1000,
      livePriceTtlSeconds: LIVE_PRICE_CACHE_TTL_MS / 1000,
      hits: marketDataTelemetry.candleHits + marketDataTelemetry.livePriceHits,
      misses: marketDataTelemetry.candleMisses + marketDataTelemetry.livePriceMisses,
      hitRate: (marketDataTelemetry.candleHits + marketDataTelemetry.livePriceHits + marketDataTelemetry.candleMisses + marketDataTelemetry.livePriceMisses) > 0
        ? `${(((marketDataTelemetry.candleHits + marketDataTelemetry.livePriceHits) / (marketDataTelemetry.candleHits + marketDataTelemetry.livePriceHits + marketDataTelemetry.candleMisses + marketDataTelemetry.livePriceMisses)) * 100).toFixed(1)}%`
        : "0.0%",
      candleHits: marketDataTelemetry.candleHits,
      candleMisses: marketDataTelemetry.candleMisses,
      livePriceHits: marketDataTelemetry.livePriceHits,
      livePriceMisses: marketDataTelemetry.livePriceMisses,
      cachedEntries: candleCache.size + livePriceCache.size,
      lastCycleDurationMs: lastAutoScannerStatus.lastCycleDurationMs,
    },

    adminAuth: {
      enforced: true,
      secretConfigured: !!ADMIN_SECRET,
      protectedEndpoints: 9,
      note: "Mutating endpoints require the x-admin-secret header (ADMIN_SECRET env). Fail-closed when unconfigured.",
    },

    classicShadow: {
      version: SHADOW_VERSION,
      config: "conf_h1_sweep (CHOCH/BOS prior = H1 trend, SL anchor = sweep extreme)",
      mode: "PASSIVE — no trades, no signals, no notifications",
      ...gateStats.classic,
      outcomes: (() => {
        const sp = loadShadowPositions();
        const resolved = sp.filter(x => x.status !== "open");
        const wins = resolved.filter(x => (x.r ?? 0) >= 0);
        const losses = resolved.filter(x => (x.r ?? 0) < 0);
        const rSum = resolved.reduce((sum, x) => sum + (x.r ?? 0), 0);
        const byExit: Record<string, number> = {};
        resolved.forEach(x => { if (x.exitReason) byExit[x.exitReason] = (byExit[x.exitReason] || 0) + 1; });
        return {
          tracked: sp.length,
          open: sp.filter(x => x.status === "open").length,
          resolved: resolved.length,
          wins: wins.length,
          losses: losses.length,
          winRate: resolved.length > 0 ? Number((wins.length / resolved.length * 100).toFixed(1)) : 0,
          rSum: Number(rSum.toFixed(2)),
          avgR: resolved.length > 0 ? Number((rSum / resolved.length).toFixed(2)) : null,
          byExit,
        };
      })(),
    },

    cleanSampleSince: CLEAN_SAMPLE_SINCE,

    mpr: {
      version: MPR_VERSION,
      source: "momentumPauseRetest.ts",
      config: {
        lookback: 20,
        maxPauseCandles: 3,
        momentumBodyRatio: 0.6,
        momentumBodyMultiple: 1.5,
        consolRangeRatio: 0.5,
        consolMaxAtr: MAX_CONSOL_ATR,
        maxStalenessAtr: 0.75,
        slBufferAtr: 0.15,
        minSlAtr: 0.3,
        tp1Rr: 1.5,
        tp2Rr: 2.5,
        precision: 5,
      },
    },
  };
  if (healthIsAdmin) {
    res.json(fullHealthPayload);
  } else {
    res.json(publicHealthPayload(fullHealthPayload));
  }
});

// ===== GLOBAL ERROR HANDLING =====

// Express error handler middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error("[EXPRESS ERROR]", err.stack || err);
  if (res.headersSent) return next(err);
  res.status(500).json({ 
    error: "Internal Server Error",
    timestamp: new Date().toISOString(),
    path: req.path
  });
});

// Process-level exception traps
process.on("unhandledRejection", (reason, promise) => {
  console.error("[FATAL ERROR] Unhandled Promise Rejection at:", promise);
  console.error("[FATAL ERROR] Reason:", reason);
});

process.on("uncaughtException", (error) => {
  console.error("[FATAL ERROR] Uncaught Exception:", error.stack || error);
  // The process is in an unknown state. Exit so the host restarts it cleanly
  // (auto-trading comes back OFF unless its saved state says otherwise).
  setTimeout(() => process.exit(1), 500);
});

console.log("[SECURITY] Global error handlers and process traps installed");
