/**
 * ═══════════════════════════════════════════════════════════════════════════
 * APEX EXNESS TRADING API BROKER ADAPTER (TypeScript)
 * ═══════════════════════════════════════════════════════════════════════════
 * Authoritative Direct Integration with Exness Trading API v1.0.2
 * https://www.exness-api.com/
 *
 * Core Features:
 *  - Native Ed25519 Request Signing with SHA-256 Body Hash & EXN-* Headers
 *  - Automatic Access Point Discovery & Caching via DNS Gateway
 *  - High-Resolution Candlesticks (including native M5 and M30)
 *  - Direct Market Order Placement with attached SL/TP
 *  - Asynchronous ACK & Operation Correlation
 *  - Position SL/TP Modification (Breakeven & Trailing stops)
 *  - Deals and Orders Historical Ingestion
 *  - High-Fidelity Simulation Fallback for Zero-Credential Sandbox / Demo Testing
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { slIsValidForDirection } from "./rrPolicy";
import fs from "node:fs";
import path from "node:path";

export interface ExnessCredentials {
  apiKey: string;
  privateKey: string;
  accountId: string;
  discoveryBaseUrl: string;
  isDemo?: boolean;
  isCent?: boolean;
  accountType?: "standard" | "cent";
}

export interface ExnessAccount {
  accountId: string;
  currency: string;
  leverage: string;
  accountName: string;
  balance: number;
  equity: number;
  usedMargin: number;
  freeMargin: number;
  tradeMode: string;
  marginCallLevel?: string;
  stopoutLevel?: string;
  isDemo?: boolean;
  isSimulated?: boolean;
}

export interface ExnessCandle {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
  isSimulated?: boolean;
}

export interface ExnessPosition {
  positionId: string;
  instrument: string;
  direction: "buy" | "sell";
  volume: number;
  openPrice: number;
  stopLossPrice?: number;
  takeProfitPrice?: number;
  sltpOrderId?: string;
  upl?: number;
  createTime: string;
  comment?: string;
  isSimulated?: boolean;
}

export interface ExnessOrder {
  orderId: string;
  positionId?: string;
  orderType: string; // "market" | "stop" | "limit" | "sltp"
  state: string; // "placed" | "filled" | "cancelled" | "rejected"
  direction?: "buy" | "sell";
  instrument?: string;
  price?: number;
  stopLossPrice?: number;
  takeProfitPrice?: number;
  volume?: number;
  createTime?: string;
  updateTime?: string;
  isSimulated?: boolean;
}

export interface ExnessDeal {
  dealId: string;
  positionId: string;
  instrument: string;
  /** QA D4: "unknown" when the broker payload carried no direction — never silently "buy". */
  direction: "buy" | "sell" | "unknown";
  volume: number;
  price: number;
  profit: number;
  commission: number;
  swap: number;
  eventTime: string;
  comment?: string;
  reason?: string;
  type?: string;
  isSimulated?: boolean;
}

export interface ExnessInstrumentCondition {
  instrument: string;
  pointDigits: number;
  contractSize: number;
  volumeMin: number;
  volumeMax: number;
  volumeStep: number;
  marginPercent?: number;
  swapLong?: number;
  swapShort?: number;
}

export interface ExnessAckResponse {
  operationId: string;
  clientRequestId: string;
  status: string;
}

// Standard Exness Instrument Specifications
export const EXNESS_INSTRUMENT_SPECS: Record<string, ExnessInstrumentCondition> = {
  EURUSD: {
    instrument: "EURUSD",
    pointDigits: 5,
    contractSize: 100000,
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
    marginPercent: 1.0,
  },
  GBPJPY: {
    instrument: "GBPJPY",
    pointDigits: 3,
    contractSize: 100000,
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
    marginPercent: 1.0,
  },
  XAUUSD: {
    instrument: "XAUUSD",
    pointDigits: 2,
    contractSize: 100, // 100 oz per 1 lot
    volumeMin: 0.01,
    volumeMax: 50,
    volumeStep: 0.01,
    marginPercent: 1.0,
  },
  XAGUSD: {
    instrument: "XAGUSD",
    pointDigits: 3,
    contractSize: 5000, // 5,000 oz per 1 lot
    volumeMin: 0.01,
    volumeMax: 20,
    volumeStep: 0.01,
    marginPercent: 1.0,
  },
  // Exness Standard Cent Account Specifications (USC)
  EURUSDc: {
    instrument: "EURUSDc",
    pointDigits: 5,
    contractSize: 1000, // 1,000 units per cent lot
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
    marginPercent: 1.0,
  },
  GBPJPYc: {
    instrument: "GBPJPYc",
    pointDigits: 3,
    contractSize: 1000,
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
    marginPercent: 1.0,
  },
  XAUUSDc: {
    instrument: "XAUUSDc",
    pointDigits: 2,
    contractSize: 1, // 1 oz per cent lot
    volumeMin: 0.01,
    volumeMax: 50,
    volumeStep: 0.01,
    marginPercent: 1.0,
  },
  XAGUSDc: {
    instrument: "XAGUSDc",
    pointDigits: 3,
    contractSize: 50, // 50 oz per cent lot
    volumeMin: 0.01,
    volumeMax: 20,
    volumeStep: 0.01,
    marginPercent: 1.0,
  },
};

// Instrument mapping between APEX format and Exness API format
export const APEX_TO_EXNESS_MAP: Record<string, string> = {
  "EUR/USD": "EURUSD",
  "GBP/JPY": "GBPJPY",
  "XAU/USD": "XAUUSD",
  "XAG/USD": "XAGUSD",
  "GBP/USD": "GBPUSD",
  "USD/JPY": "USDJPY",
  "USD/CHF": "USDCHF",
  "USD/CAD": "USDCAD",
  "AUD/USD": "AUDUSD",
  "NZD/USD": "NZDUSD",
  "EUR/JPY": "EURJPY",
};

export const EXNESS_TO_APEX_MAP: Record<string, string> = {
  EURUSD: "EUR/USD",
  EURUSDc: "EUR/USD",
  GBPJPY: "GBP/JPY",
  GBPJPYc: "GBP/JPY",
  XAUUSD: "XAU/USD",
  XAUUSDc: "XAU/USD",
  XAGUSD: "XAG/USD",
  XAGUSDc: "XAG/USD",
  GBPUSD: "GBP/USD",
  USDJPY: "USD/JPY",
  USDCHF: "USD/CHF",
  USDCAD: "USD/CAD",
  AUDUSD: "AUD/USD",
  NZDUSD: "NZD/USD",
  EURJPY: "EUR/JPY",
};

// Timeframe mapping
export const APEX_TO_EXNESS_TIMEFRAMES: Record<string, string> = {
  "1min": "M1",
  M1: "M1",
  M5: "M5",
  "15min": "M15",
  M15: "M15",
  M30: "M30",
  "1h": "H1",
  H1: "H1",
  "4h": "H4",
  H4: "H4",
  "1day": "D1",
  D1: "D1",
  "1week": "W1",
  W1: "W1",
};

/**
 * Loads and validates an Ed25519 signing key from any standard format:
 * - 64-hex character seed (32 bytes)
 * - 128-hex character string (32-byte seed + 32-byte public key)
 * - 44-character Base64 seed
 * - PKCS#8 PEM string
 */
export function loadSigningKey(text: string): KeyObject {
  const clean = text.trim().replace(/^["']+|["']+$/g, '');
  let key: KeyObject;

  if (clean.includes("-----BEGIN")) {
    key = createPrivateKey(clean);
  } else if (/^[0-9a-fA-F]{64}$/.test(clean)) {
    const raw = Buffer.from(clean, "hex");
    key = createPrivateKey({
      key: Buffer.concat([
        Buffer.from("302e020100300506032b657004220420", "hex"),
        raw,
      ]),
      format: "der",
      type: "pkcs8",
    });
  } else if (/^[0-9a-fA-F]{128}$/.test(clean)) {
    const raw = Buffer.from(clean, "hex");
    key = createPrivateKey({
      key: Buffer.concat([
        Buffer.from("302e020100300506032b657004220420", "hex"),
        raw.subarray(0, 32),
      ]),
      format: "der",
      type: "pkcs8",
    });
  } else if (/^[A-Za-z0-9+/=]{44}$/.test(clean)) {
    const raw = Buffer.from(clean, "base64");
    key = createPrivateKey({
      key: Buffer.concat([
        Buffer.from("302e020100300506032b657004220420", "hex"),
        raw,
      ]),
      format: "der",
      type: "pkcs8",
    });
  } else {
    throw new Error("Invalid Ed25519 private key format. Expected 64 hex chars, 128 hex chars, Base64, or PKCS#8 PEM.");
  }

  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Expected an Ed25519 private key");
  }

  return key;
}

/**
 * Verifies that the internal Ed25519 signing implementation exactly reproduces
 * the official RFC 8032 test vector from the Exness Developer Portal.
 */
export function verifySigningImplementation(): boolean {
  const testHex = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
  const key = loadSigningKey(testHex);
  const timestamp = 1773656070123;
  const apiKey = "exnsk-synthetic-example";
  const path = "/v1/trading/access-point?account_id=123456";
  const method = "GET";
  const idempotencyKey = "";

  const headers = generateSignedHeaders({
    apiKey,
    privateKey: key,
    method,
    pathWithQuery: path,
    timestamp,
    idempotencyKey,
  });

  const expectedData = "eyJhcGlfa2V5IjoiZXhuc2stc3ludGhldGljLWV4YW1wbGUiLCJpZGVtcG90ZW5jeV9rZXkiOiIiLCJ0aW1lc3RhbXAiOjE3NzM2NTYwNzAxMjMsInNpZ25fdmVyc2lvbiI6MSwibWV0aG9kIjoiR0VUIiwicGF0aCI6Ii92MS90cmFkaW5nL2FjY2Vzcy1wb2ludD9hY2NvdW50X2lkPTEyMzQ1NiIsImJvZHlfaGFzaCI6IjQ3REVRcGo4SEJTYS1fVEltVy01SkNldVFlUmttNU5NcEpXWkczaFN1RlUifQ";
  const expectedSign = "l-H_Acia8YoTjKFMg-3fon3NOEX8TalNVA7c01DQ9dHb7pVBJC4y06qC-DbpETzh1KToiOprqEV6uzN3t69ICQ";

  const matchesData = headers["EXN-DATA"] === expectedData;
  const matchesSign = headers["EXN-SIGN"] === expectedSign;

  return matchesData && matchesSign;
}

/**
 * Generates signed EXN-* request headers according to the Exness specification.
 */
export function generateSignedHeaders(options: {
  apiKey: string;
  privateKey: KeyObject;
  method: string;
  pathWithQuery: string;
  bodyJsonStr?: string;
  idempotencyKey?: string;
  timestamp?: number;
}): Record<string, string> {
  const ts = options.timestamp ?? Date.now();
  const method = options.method.toUpperCase();
  const idempotencyKey = method === "GET" ? "" : (options.idempotencyKey || `apex-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`);

  // Body hash: SHA-256 base64url without '=' padding
  let bodyHash: string;
  if (!options.bodyJsonStr || options.bodyJsonStr.length === 0) {
    // Empty body constant hash
    bodyHash = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU";
  } else {
    bodyHash = createHash("sha256").update(Buffer.from(options.bodyJsonStr, "utf8")).digest("base64url");
  }

  const payloadObj = {
    api_key: options.apiKey,
    idempotency_key: idempotencyKey,
    timestamp: ts,
    sign_version: 1,
    method,
    path: options.pathWithQuery,
    body_hash: bodyHash,
  };

  const payloadBytes = Buffer.from(JSON.stringify(payloadObj), "utf8");
  const exnData = payloadBytes.toString("base64url");
  const exnSign = sign(null, payloadBytes, options.privateKey).toString("base64url");

  return {
    "EXN-API-KEY": options.apiKey,
    "EXN-IDEMPOTENCY-KEY": idempotencyKey,
    "EXN-TIMESTAMP": String(ts),
    "EXN-SIGN-VERSION": "1",
    "EXN-DATA": exnData,
    "EXN-SIGN": exnSign,
  };
}

/**
 * Comprehensive risk evaluation result for Exness position sizing.
 */
export interface ExnessRiskEvaluation {
  pair: string;
  cleanInstrument: string;
  entryPrice: number;
  slPrice: number;
  stopDistance: number;
  contractSize: number;
  targetRiskUsd: number;
  volumeStep: number;
  volumeMin: number;
  volumeMax: number;
  riskPerLotUsd: number;
  spreadCostPerLotUsd: number;
  commissionPerLotUsd: number;
  totalCostPerLotUsd: number;
  rawTheoreticalLots: number;
  permittedLots: number; // Strictly floored so that estimatedAllInRiskUsd <= targetRiskUsd
  theoreticalStopRiskUsd: number; // Exact USD risk if stopped out at SL
  estimatedSpreadCostUsd: number;
  estimatedCommissionUsd: number;
  estimatedAllInRiskUsd: number; // Stop risk + spread cost + commission (strictly <= targetRiskUsd)
  permittedLotsStopLossOnly: number; // Sizing considering theoretical stop-loss alone
  theoreticalStopOnlyRiskUsd: number;
  isRejected: boolean;
  rejectionReason?: string;
  /** OWNER-DIRECTED (2026-12-31): true when the min-lot (0.01) all-in risk exceeds the target
   *  budget and the trade was taken anyway at volumeMin (never bigger). Log-only signal. */
  minLotOverBudget?: boolean;
  /** How far over budget the min-lot all-in risk is (ratio, e.g. 2.4 = 2.4x target). */
  minLotOvershootX?: number;
}

/**
 * Authoritative default spreads in price units for Exness Standard and Cent accounts.
 */
export const EXNESS_DEFAULT_SPREADS: Record<string, number> = {
  EURUSD: 0.00010, // 1.0 pip
  EURUSDc: 0.00010,
  GBPJPY: 0.015,   // 1.5 pips
  GBPJPYc: 0.015,
  XAUUSD: 0.20,    // $0.20 / oz
  XAUUSDc: 0.20,
  XAGUSD: 0.015,   // $0.015 / oz
  XAGUSDc: 0.015,
};

/**
 * Evaluates trade risk against Exness trading specifications, enforcing:
 * 1. Authoritative instrument contract size and base/quote currency.
 * 2. Exchange rate conversion (e.g. JPY cross via USD/JPY).
 * 3. Minimum lot size and volume step increment (0.01).
 * 4. Strict flooring (never rounding upward) so monetary risk never exceeds targetRiskUsd.
 * 5. Distinct reporting of theoretical stop-loss risk vs estimated all-in trading cost (spread + commission).
 * 6. Dynamic target risk ceiling support (Standard $25.00, Cent $0.30 / 30 USC).
 * 7. Trade rejection when minimum permitted volume would exceed target risk ceiling.
 */
export function evaluateExnessRisk(
  pair: string,
  entryPrice: number,
  slPrice: number,
  targetRiskUsd = 25.0,
  liveUsdJpy?: number,
  customSpreadPrice?: number,
  commissionPerLot = 0.0,
  isCentAccount = false,
  allowMinLotOvershoot = false
): ExnessRiskEvaluation {
  const stopDist = Math.abs(entryPrice - slPrice);
  const cleanInstrument = APEX_TO_EXNESS_MAP[pair] || pair.replace("/", "");
  const baseSpec = EXNESS_INSTRUMENT_SPECS[cleanInstrument] || {
    contractSize: 100000,
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
  };

  // QA D8 (double-division fix): a cent-suffixed instrument (XAUUSDc / EURUSDc etc.) ALREADY
  // carries the cent contract size in EXNESS_INSTRUMENT_SPECS (1 oz gold, 1,000 FX units).
  // Dividing it again because the account is cent made XAUUSDc 0.01 oz -> 100x over-size.
  // Rule: the 100x cent adjustment applies ONLY to standard-suffixed specs; a `c` spec is
  // authoritative as shipped.
  const isCentSuffixedInstrument = /c$/i.test(cleanInstrument) && !!EXNESS_INSTRUMENT_SPECS[cleanInstrument];
  const contractSize = (isCentAccount && !isCentSuffixedInstrument)
    ? (baseSpec.contractSize / 100)
    : baseSpec.contractSize;
  const spec = {
    ...baseSpec,
    contractSize,
  };

  const spreadPrice = customSpreadPrice ?? (EXNESS_DEFAULT_SPREADS[cleanInstrument] || 0.00010);

  if (!stopDist || stopDist <= 0) {
    return {
      pair,
      cleanInstrument,
      entryPrice,
      slPrice,
      stopDistance: 0,
      contractSize: spec.contractSize,
      targetRiskUsd,
      volumeStep: spec.volumeStep,
      volumeMin: spec.volumeMin,
      volumeMax: spec.volumeMax,
      riskPerLotUsd: 0,
      spreadCostPerLotUsd: 0,
      commissionPerLotUsd: commissionPerLot,
      totalCostPerLotUsd: 0,
      rawTheoreticalLots: 0,
      permittedLots: 0,
      theoreticalStopRiskUsd: 0,
      estimatedSpreadCostUsd: 0,
      estimatedCommissionUsd: 0,
      estimatedAllInRiskUsd: 0,
      permittedLotsStopLossOnly: 0,
      theoreticalStopOnlyRiskUsd: 0,
      isRejected: true,
      rejectionReason: "Invalid stop distance: Entry and Stop Loss prices are identical or invalid",
    };
  }

  // 1. Calculate Risk per 1.00 standard or cent lot in USD
  let riskPerLotUsd = 0;
  let spreadCostPerLotUsd = 0;

  if (cleanInstrument === "XAUUSD" || cleanInstrument === "XAUUSDc") {
    // 1 lot = 100 oz (standard) or 1 oz (cent)
    riskPerLotUsd = stopDist * spec.contractSize;
    spreadCostPerLotUsd = spreadPrice * spec.contractSize;
  } else if (cleanInstrument === "XAGUSD" || cleanInstrument === "XAGUSDc") {
    // 1 lot = 5,000 oz (standard) or 50 oz (cent)
    riskPerLotUsd = stopDist * spec.contractSize;
    spreadCostPerLotUsd = spreadPrice * spec.contractSize;
  } else if (cleanInstrument.endsWith("JPY") || cleanInstrument.endsWith("JPYc") || pair.includes("JPY")) {
    // JPY quote currency: requires a verified fresh USD/JPY rate. Reject trade if unavailable.
    if (!liveUsdJpy || typeof liveUsdJpy !== "number" || liveUsdJpy <= 0 || isNaN(liveUsdJpy)) {
      return {
        pair,
        cleanInstrument,
        entryPrice,
        slPrice,
        stopDistance: stopDist,
        contractSize: spec.contractSize,
        targetRiskUsd,
        volumeStep: spec.volumeStep,
        volumeMin: spec.volumeMin,
        volumeMax: spec.volumeMax,
        riskPerLotUsd: 0,
        spreadCostPerLotUsd: 0,
        commissionPerLotUsd: commissionPerLot,
        totalCostPerLotUsd: 0,
        rawTheoreticalLots: 0,
        permittedLots: 0,
        theoreticalStopRiskUsd: 0,
        estimatedSpreadCostUsd: 0,
        estimatedCommissionUsd: 0,
        estimatedAllInRiskUsd: 0,
        permittedLotsStopLossOnly: 0,
        theoreticalStopOnlyRiskUsd: 0,
        isRejected: true,
        rejectionReason: `Trade rejected: Fresh USD/JPY conversion rate is required to calculate risk for ${pair} but could not be retrieved. Stale rate fallback prohibited.`,
      };
    }
    // Convert to USD using fresh live USD/JPY rate
    riskPerLotUsd = (stopDist * spec.contractSize) / liveUsdJpy;
    spreadCostPerLotUsd = (spreadPrice * spec.contractSize) / liveUsdJpy;
  } else {
    // USD quote currency (EUR/USD, GBP/USD, etc.)
    riskPerLotUsd = stopDist * spec.contractSize;
    spreadCostPerLotUsd = spreadPrice * spec.contractSize;
  }

  const totalCostPerLotUsd = riskPerLotUsd + spreadCostPerLotUsd + commissionPerLot;

  // Minimum tradable risk at volumeMin (0.01 lots) including spread & commission
  const minVolAllInRiskUsd = Number((spec.volumeMin * totalCostPerLotUsd).toFixed(2));

  // Requirement 1 & 8: Reject trades when minimum permitted volume would exceed risk limit ($25.00)
  // OWNER-DIRECTED CHANGE (2026-12-31): when allowMinLotOvershoot is set, the smallest possible
  // lot (volumeMin) is taken ANYWAY instead of skipping — never any size above volumeMin.
  if (minVolAllInRiskUsd > targetRiskUsd && allowMinLotOvershoot && spec.volumeMin > 0) {
    const overshootLots = spec.volumeMin;
    const overshootStopRisk = Number((overshootLots * riskPerLotUsd).toFixed(2));
    const overshootSpread = Number((overshootLots * spreadCostPerLotUsd).toFixed(2));
    const overshootComm = Number((overshootLots * commissionPerLot).toFixed(2));
    const overshootAllIn = Number((overshootStopRisk + overshootSpread + overshootComm).toFixed(2));
    return {
      pair,
      cleanInstrument,
      entryPrice,
      slPrice,
      stopDistance: stopDist,
      contractSize: spec.contractSize,
      targetRiskUsd,
      volumeStep: spec.volumeStep,
      volumeMin: spec.volumeMin,
      volumeMax: spec.volumeMax,
      riskPerLotUsd: Number(riskPerLotUsd.toFixed(2)),
      spreadCostPerLotUsd: Number(spreadCostPerLotUsd.toFixed(2)),
      commissionPerLotUsd: commissionPerLot,
      totalCostPerLotUsd: Number(totalCostPerLotUsd.toFixed(2)),
      rawTheoreticalLots: targetRiskUsd / totalCostPerLotUsd,
      permittedLots: overshootLots,
      theoreticalStopRiskUsd: overshootStopRisk,
      estimatedSpreadCostUsd: overshootSpread,
      estimatedCommissionUsd: overshootComm,
      estimatedAllInRiskUsd: overshootAllIn,
      permittedLotsStopLossOnly: Number((Math.floor((targetRiskUsd / riskPerLotUsd) / spec.volumeStep) * spec.volumeStep).toFixed(2)),
      theoreticalStopOnlyRiskUsd: Number((Math.floor((targetRiskUsd / riskPerLotUsd) / spec.volumeStep) * spec.volumeStep * riskPerLotUsd).toFixed(2)),
      isRejected: false,
      minLotOverBudget: true,
      minLotOvershootX: targetRiskUsd > 0 ? Number((overshootAllIn / targetRiskUsd).toFixed(2)) : undefined,
    };
  }
  if (minVolAllInRiskUsd > targetRiskUsd) {
    return {
      pair,
      cleanInstrument,
      entryPrice,
      slPrice,
      stopDistance: stopDist,
      contractSize: spec.contractSize,
      targetRiskUsd,
      volumeStep: spec.volumeStep,
      volumeMin: spec.volumeMin,
      volumeMax: spec.volumeMax,
      riskPerLotUsd: Number(riskPerLotUsd.toFixed(2)),
      spreadCostPerLotUsd: Number(spreadCostPerLotUsd.toFixed(2)),
      commissionPerLotUsd: commissionPerLot,
      totalCostPerLotUsd: Number(totalCostPerLotUsd.toFixed(2)),
      rawTheoreticalLots: targetRiskUsd / totalCostPerLotUsd,
      permittedLots: 0,
      theoreticalStopRiskUsd: 0,
      estimatedSpreadCostUsd: 0,
      estimatedCommissionUsd: 0,
      estimatedAllInRiskUsd: 0,
      permittedLotsStopLossOnly: 0,
      theoreticalStopOnlyRiskUsd: 0,
      isRejected: true,
      rejectionReason: `Trade rejected: Minimum tradable volume (${spec.volumeMin} lots) all-in risk is $${minVolAllInRiskUsd.toFixed(2)} USD, which exceeds maximum target risk limit of $${targetRiskUsd.toFixed(2)} USD`,
    };
  }

  // 2. Strict All-In Sizing: Floored to volumeStep (0.01) ensuring All-In Risk <= targetRiskUsd
  const rawAllInLots = targetRiskUsd / totalCostPerLotUsd;
  const flooredAllInLots = Math.floor(rawAllInLots / spec.volumeStep) * spec.volumeStep;
  const permittedLots = Number(Math.min(spec.volumeMax, Math.max(0, flooredAllInLots)).toFixed(2));

  const theoreticalStopRiskUsd = Number((permittedLots * riskPerLotUsd).toFixed(2));
  const estimatedSpreadCostUsd = Number((permittedLots * spreadCostPerLotUsd).toFixed(2));
  const estimatedCommissionUsd = Number((permittedLots * commissionPerLot).toFixed(2));
  const estimatedAllInRiskUsd = Number((theoreticalStopRiskUsd + estimatedSpreadCostUsd + estimatedCommissionUsd).toFixed(2));

  // 3. Stop-Loss Only Sizing for Reference
  const rawStopOnlyLots = targetRiskUsd / riskPerLotUsd;
  const flooredStopOnlyLots = Math.floor(rawStopOnlyLots / spec.volumeStep) * spec.volumeStep;
  const permittedLotsStopLossOnly = Number(Math.min(spec.volumeMax, Math.max(0, flooredStopOnlyLots)).toFixed(2));
  const theoreticalStopOnlyRiskUsd = Number((permittedLotsStopLossOnly * riskPerLotUsd).toFixed(2));

  return {
    pair,
    cleanInstrument,
    entryPrice,
    slPrice,
    stopDistance: stopDist,
    contractSize: spec.contractSize,
    targetRiskUsd,
    volumeStep: spec.volumeStep,
    volumeMin: spec.volumeMin,
    volumeMax: spec.volumeMax,
    riskPerLotUsd: Number(riskPerLotUsd.toFixed(2)),
    spreadCostPerLotUsd: Number(spreadCostPerLotUsd.toFixed(2)),
    commissionPerLotUsd: commissionPerLot,
    totalCostPerLotUsd: Number(totalCostPerLotUsd.toFixed(2)),
    rawTheoreticalLots: rawAllInLots,
    permittedLots,
    theoreticalStopRiskUsd,
    estimatedSpreadCostUsd,
    estimatedCommissionUsd,
    estimatedAllInRiskUsd,
    permittedLotsStopLossOnly,
    theoreticalStopOnlyRiskUsd,
    isRejected: false,
  };
}

/**
 * Calculates standard lot deal size for Exness ensuring strict $25 flat risk parity
 * inclusive of stop loss risk, spread friction, and commission.
 * Never rounds upward. Returns 0 if trade is rejected by risk rules.
 */
export function calculateExnessLots(
  pair: string,
  entryPrice: number,
  slPrice: number,
  targetRiskUsd = 25.0,
  liveUsdJpy?: number,
  stopLossOnly = false
): number {
  const evalResult = evaluateExnessRisk(pair, entryPrice, slPrice, targetRiskUsd, liveUsdJpy);
  if (evalResult.isRejected) {
    return 0;
  }
  return stopLossOnly ? evalResult.permittedLotsStopLossOnly : evalResult.permittedLots;
}

function loadTradingConfigFile(): any {
  try {
    const configPath = path.join(process.cwd(), "trading_config.json");
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, "utf-8"));
    }
  } catch {}
  return {};
}

/**
 * QA D3/D4 (truth-of-record) — pure Exness-deal normaliser, extracted from the
 * getDealsHistory inline closure so the fixes are runtime-testable with no broker call.
 *  · D3: a zero-profit close with no explicit `type` is no longer labelled "open";
 *        evidence order = explicit type → close-shaped comment/reason → profit sign →
 *        "unknown" (never a guess).
 *  · D4: a missing direction is "unknown", never defaulted to "buy".
 */
export function normalizeExnessDeal(d: any): ExnessDeal {
    const dealObj = d.deal || d;
    let profitVal = 0;
    if (typeof dealObj.profit === "object" && dealObj.profit !== null) {
      profitVal = parseFloat(String(dealObj.profit.amount ?? "0"));
    } else if (typeof dealObj.profit === "number") {
      profitVal = dealObj.profit;
    } else if (typeof dealObj.profit === "string") {
      profitVal = parseFloat(dealObj.profit);
    }
    if (isNaN(profitVal)) profitVal = 0;

    let commVal = 0;
    if (typeof dealObj.commission === "object" && dealObj.commission !== null) {
      commVal = parseFloat(String(dealObj.commission.amount ?? "0"));
    } else if (typeof dealObj.commission === "number") {
      commVal = dealObj.commission;
    } else if (typeof dealObj.commission === "string") {
      commVal = parseFloat(dealObj.commission);
    }
    if (isNaN(commVal)) commVal = 0;

    let swapVal = 0;
    if (typeof dealObj.swap === "object" && dealObj.swap !== null) {
      swapVal = parseFloat(String(dealObj.swap.amount ?? "0"));
    } else if (typeof dealObj.swap === "number") {
      swapVal = dealObj.swap;
    } else if (typeof dealObj.swap === "string") {
      swapVal = parseFloat(dealObj.swap);
    }
    if (isNaN(swapVal)) swapVal = 0;

    const rawType = String(dealObj.type || dealObj.deal_type || "").toLowerCase();
    // QA D3 (truth-of-record): a zero-profit close with no explicit `type` was being
    // labelled "open" via a profit-sign ternary — a BE close then counted as
    // still-open exposure and was excluded from win/loss. Order of evidence: explicit
    // type → a close-shaped comment/reason (tp/sl/close) → profit sign → "unknown".
    // "open" is only concluded when there is a matching opposite-side deal for the same
    // position (i.e. this deal is part of a pair whose other leg closes it) — otherwise
    // the truthful value is "unknown", never a guess.
    const closeShaped = /(^|[^a-z])(tp|sl|take[ _]?profit|stop[ _]?loss|close|so|be)([^a-z]|$)/i
      .test(String(dealObj.comment || "") + " " + String(dealObj.reason || ""));
    const type = rawType
      || (profitVal !== 0 ? "close" : (closeShaped ? "close" : "unknown"));

    return {
      dealId: String(dealObj.deal_id || dealObj.id || ""),
      positionId: String(dealObj.position_id || ""),
      instrument: String(dealObj.instrument || ""),
      // QA D4 (truth-of-record): a missing direction defaulted to "buy" — systematically
      // mis-labelling SELL deals as BUY and inverting direction-conditional statistics.
      // No default: an absent direction is "unknown" and downstream consumers must treat
      // it as unusable evidence rather than a fact.
      direction: ((dealObj.direction || dealObj.side || "unknown") as string).toLowerCase() as "buy" | "sell" | "unknown",
      volume: parseFloat(String(dealObj.volume || "0")),
      price: parseFloat(String(dealObj.price || "0")),
      profit: profitVal,
      commission: commVal,
      swap: swapVal,
      eventTime: d.event_time || dealObj.create_time || dealObj.created_at || new Date().toISOString(),
      comment: String(dealObj.comment || ""),
      reason: String(dealObj.reason || ""),
      type,
      isSimulated: false,
    };
}

/**
 * Main Exness Adapter Class
 */
export class ExnessBrokerAdapter {
  private config: ExnessCredentials;
  private privateKeyObj: KeyObject | null = null;
  private cachedAccessPoint: string | null = null;
  private accessPointCachedAt = 0;
  private isSimulationMode = false;
  private isCent = false;

  private simPositions: ExnessPosition[] = [];
  // QA D1: simulated cash balance = seed deposit + realized simulated deal profit.
  // Seed mirrors the repo convention: 1200.00 (cent/USC) or 12.00 (standard/USD).
  private getSimBalance(): number {
    const seed = this.isCent ? 1200.0 : 12.0;
    const realized = this.simDeals.reduce((s, d) => s + (Number(d.profit) || 0), 0);
    return Number((seed + realized).toFixed(2));
  }
  private simOrders: ExnessOrder[] = [];
  private simDeals: ExnessDeal[] = [];

  constructor(config?: Partial<ExnessCredentials>) {
    let baseUrl = config?.discoveryBaseUrl || process.env.EXN_DISCOVERY_BASE_URL || "https://api.exness-api.com";
    if (baseUrl.includes("gateway.exness.com")) {
      baseUrl = "https://api.exness-api.com";
    }

    const fileCfg = loadTradingConfigFile();
    // SAFETY: real mode only when EXN_IS_DEMO=false is set explicitly (or passed in code).
    // A missing env var or trading_config.json can never switch this adapter to real money.
    const resolvedIsDemo = config?.isDemo !== undefined
      ? config.isDemo
      : (process.env.EXN_IS_DEMO === "false" ? false : true);

    const resolvedIsCent = config?.isCent !== undefined
      ? config.isCent
      : (process.env.EXN_ACCOUNT_TYPE === "cent" || fileCfg.accountType === "cent" || Boolean(fileCfg.isCent));

    this.isCent = Boolean(resolvedIsCent);

    this.config = {
      apiKey: config?.apiKey || process.env.EXN_API_KEY || "",
      privateKey: config?.privateKey || process.env.EXN_PRIVATE_KEY || "",
      accountId: config?.accountId || process.env.EXN_ACCOUNT_ID || "",
      discoveryBaseUrl: baseUrl,
      isDemo: resolvedIsDemo,
      isCent: this.isCent,
      accountType: this.isCent ? "cent" : "standard",
    };

    if (this.config.apiKey && this.config.privateKey && this.config.accountId) {
      try {
        this.privateKeyObj = loadSigningKey(this.config.privateKey);
        this.isSimulationMode = false;
      } catch (err) {
        console.warn("[EXNESS ADAPTER] Warning loading private key, running in simulation mode:", err);
        this.isSimulationMode = true;
      }
    } else {
      this.isSimulationMode = true;
    }
  }

  public getIsSimulationMode(): boolean {
    return this.isSimulationMode;
  }

  public setSimulationMode(enabled: boolean): void {
    this.isSimulationMode = enabled;
  }

  public getIsCent(): boolean {
    return this.isCent;
  }

  public setIsCent(enabled: boolean): void {
    this.isCent = enabled;
  }

  public getInstrumentSymbol(pairOrInstrument: string): string {
    // FIX (stage-7, 2026-12-31): this broker account trades BASE symbols on the
    // cent account (broker deal history: EURUSD/GBPJPY/XAGUSD/XAUUSD — no "c").
    // The 7320c0b cent-suffix logic made every order fail 404 MARKET_INSTRUMENT_NOT_FOUND.
    return APEX_TO_EXNESS_MAP[pairOrInstrument] || pairOrInstrument.replace("/", "");
  }

  public getCredentialsStatus(): {
    configured: boolean;
    hasApiKey: boolean;
    hasPrivateKey: boolean;
    hasAccountId: boolean;
    isDemo: boolean;
    isCent: boolean;
    accountType: "standard" | "cent";
    discoveryBaseUrl: string;
    isSimulationMode: boolean;
  } {
    const hasApiKey = Boolean(this.config.apiKey && this.config.apiKey.length > 5);
    const hasPrivateKey = Boolean(this.privateKeyObj);
    const hasAccountId = Boolean(this.config.accountId && this.config.accountId.length > 2);
    return {
      configured: hasApiKey && hasPrivateKey && hasAccountId,
      hasApiKey,
      hasPrivateKey,
      hasAccountId,
      isDemo: Boolean(this.config.isDemo),
      isCent: this.isCent,
      accountType: this.isCent ? "cent" : "standard",
      discoveryBaseUrl: this.config.discoveryBaseUrl || "https://gateway.exness.com",
      isSimulationMode: this.isSimulationMode,
    };
  }

  /**
   * Resolves and caches the account Access Point from the Gateway.
   */
  public async resolveAccessPoint(forceRefresh = false): Promise<string> {
    if (this.isSimulationMode) {
      return "https://ap-simulated.exness.com";
    }

    const now = Date.now();
    // Cache Access Point for 60 minutes
    if (!forceRefresh && this.cachedAccessPoint && now - this.accessPointCachedAt < 60 * 60 * 1000) {
      return this.cachedAccessPoint;
    }

    if (!this.privateKeyObj) {
      throw new Error("Private key not loaded for Exness Access Point discovery");
    }

    const path = `/v1/trading/access-point?account_id=${this.config.accountId}`;
    const headers = generateSignedHeaders({
      apiKey: this.config.apiKey,
      privateKey: this.privateKeyObj,
      method: "GET",
      pathWithQuery: path,
    });

    // Support candidate discovery endpoints with automatic fallback
    const rawCandidates = [
      this.config.discoveryBaseUrl,
      "https://api.exness-api.com",
      "https://api.exness.com",
    ].filter(Boolean);

    // Filter out known non-resolving mock hosts
    const candidateHosts = rawCandidates.filter((h) => !h.includes("gateway.exness.com"));
    if (candidateHosts.length === 0) {
      candidateHosts.push("https://api.exness-api.com");
    }
    const uniqueHosts = Array.from(new Set(candidateHosts));

    let lastError: any = null;
    for (const host of uniqueHosts) {
      try {
        const url = `${host.replace(/\/+$/, "")}${path}`;
        const res = await fetch(url, {
          method: "GET",
          headers: {
            ...headers,
            "User-Agent": "ApexTradingSystem/1.0",
          },
          signal: AbortSignal.timeout(15000),
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          throw new Error(`HTTP ${res.status}: ${errText}`);
        }

        const data = (await res.json()) as { access_point?: string };
        if (!data.access_point) {
          throw new Error("Exness discovery response missing access_point URL");
        }

        this.cachedAccessPoint = data.access_point;
        this.accessPointCachedAt = now;
        return this.cachedAccessPoint;
      } catch (err: any) {
        lastError = err;
        console.warn(`[EXNESS DISCOVERY] Candidate host ${host} failed: ${err.message}. Trying next candidate...`);
      }
    }

    throw new Error(`Exness Access Point discovery failed across all endpoints: ${lastError?.message || "Unknown error"}`);
  }

  /**
   * Fetches account details and balances.
   */
  public async getAccount(): Promise<ExnessAccount> {
    // QA D1 (simulation fallback completeness): openMarketPosition/closePosition/getDealsHistory
    // already simulate without credentials; getAccount/getSnapshot used to throw. The adapter's
    // advertised zero-credential simulation mode now covers account state too — every read
    // returns SIMULATED data flagged isSimulated:true. The live path (credentials present,
    // isSimulationMode=false) is unchanged and still fails closed on HTTP errors.
    if (this.isSimulationMode) {
      const bal = this.getSimBalance();
      const equity = Number((bal + this.simPositions.reduce((s, p) => s + (p.upl || 0), 0)).toFixed(2));
      return {
        accountId: "SIM-" + (this.config.accountId || "0000"),
        currency: this.isCent ? "USC" : "USD",
        leverage: "1:2000",
        accountName: "Simulation (no credentials)",
        balance: bal,
        equity,
        usedMargin: 0,
        freeMargin: equity,
        tradeMode: "trading_enabled",
        isDemo: true,
        isSimulated: true,
      };
    }
    if (!this.config.apiKey || !this.config.accountId || !this.privateKeyObj) {
      throw new Error("Exness credentials are incomplete or invalid. Please check your API Key, Private Key, and Account ID.");
    }

    const accessPoint = await this.resolveAccessPoint();
    const snapshotPath = `/v1/trading/accounts/${this.config.accountId}/snapshot`;
    const headers = generateSignedHeaders({
      apiKey: this.config.apiKey,
      privateKey: this.privateKeyObj!,
      method: "GET",
      pathWithQuery: snapshotPath,
    });

    const res = await fetch(`${accessPoint}${snapshotPath}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      throw new Error(`Exness snapshot failed: HTTP ${res.status}`);
    }

    const snapshot = (await res.json()) as any;
    const accState = snapshot.account_state || {};
    const balance = parseFloat(accState.balance || "0");
    const equity = parseFloat(accState.equity || "0");
    const usedMargin = parseFloat(accState.used_margin || "0");

    return {
      accountId: this.config.accountId,
      currency: this.isCent ? "USC" : "USD",
      leverage: "1:2000",
      accountName: this.config.isDemo 
        ? (this.isCent ? "Standard Cent Demo" : "Standard Demo") 
        : (this.isCent ? "Exness Real Standard Cent" : "Exness Real Standard Account"),
      balance,
      equity,
      usedMargin,
      freeMargin: equity - usedMargin,
      tradeMode: "trading_enabled",
      isDemo: Boolean(this.config.isDemo),
      isSimulated: false,
    };
  }

  /**
   * Fetches official trading conditions and specifications for an instrument.
   */
  public async getInstrumentConditions(pairOrInstrument: string): Promise<ExnessInstrumentCondition> {
    const cleanInstrument = this.getInstrumentSymbol(pairOrInstrument);
    if (this.isSimulationMode) {
      return EXNESS_INSTRUMENT_SPECS[cleanInstrument] || {
        instrument: cleanInstrument,
        pointDigits: 5,
        contractSize: 100000,
        volumeMin: 0.01,
        volumeMax: 200,
        volumeStep: 0.01,
      };
    }

    const accessPoint = await this.resolveAccessPoint();
    const path = `/v1/configuration/accounts/${this.config.accountId}/instruments/${cleanInstrument}/conditions`;
    const headers = generateSignedHeaders({
      apiKey: this.config.apiKey,
      privateKey: this.privateKeyObj!,
      method: "GET",
      pathWithQuery: path,
    });

    const res = await fetch(`${accessPoint}${path}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      throw new Error(`Exness getInstrumentConditions failed for ${cleanInstrument}: HTTP ${res.status}`);
    }

    const data = (await res.json()) as any;
    return {
      instrument: data.instrument || cleanInstrument,
      pointDigits: data.point_digits ?? 5,
      contractSize: parseFloat(data.contract_size || "100000"),
      volumeMin: parseFloat(data.volume_min || "0.01"),
      volumeMax: parseFloat(data.volume_max || "200"),
      volumeStep: parseFloat(data.volume_step || "0.01"),
      marginPercent: data.margin_percent ? parseFloat(data.margin_percent) : 1.0,
      swapLong: data.swap_long ? parseFloat(data.swap_long) : undefined,
      swapShort: data.swap_short ? parseFloat(data.swap_short) : undefined,
    };
  }

  /**
   * Fetches current snapshot containing open positions, pending orders, and monetary state.
   */
  public async getSnapshot(): Promise<{
    accountState: { balance: number; equity: number; usedMargin: number; freeMargin: number };
    positions: ExnessPosition[];
    orders: ExnessOrder[];
    isSimulated?: boolean;
  }> {
    // QA D1: simulation fallback — mirrors openMarketPosition()/closePosition(). Zero-credential
    // runs (demo rehearsal, isolated tests) now get a coherent simulated snapshot instead of a
    // throw. Marked isSimulated:true so callers can tell simulated state from broker truth.
    if (this.isSimulationMode) {
      const bal = this.getSimBalance();
      const equity = Number((bal + this.simPositions.reduce((s, p) => s + (p.upl || 0), 0)).toFixed(2));
      return {
        accountState: { balance: bal, equity, usedMargin: 0, freeMargin: equity },
        positions: this.simPositions.map((p) => ({ ...p, isSimulated: true })),
        orders: [],
        isSimulated: true,
      };
    }
    if (!this.config.apiKey || !this.config.accountId || !this.privateKeyObj) {
      throw new Error("Exness credentials are incomplete or invalid. Please check your API Key, Private Key, and Account ID.");
    }

    const accessPoint = await this.resolveAccessPoint();
    const path = `/v1/trading/accounts/${this.config.accountId}/snapshot`;
    const headers = generateSignedHeaders({
      apiKey: this.config.apiKey,
      privateKey: this.privateKeyObj!,
      method: "GET",
      pathWithQuery: path,
    });

    const res = await fetch(`${accessPoint}${path}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      throw new Error(`Exness snapshot retrieval failed: HTTP ${res.status}`);
    }

    const data = (await res.json()) as any;
    const accState = data.account_state || {};
    const balance = parseFloat(accState.balance || "0");
    const equity = parseFloat(accState.equity || "0");
    const usedMargin = parseFloat(accState.used_margin || "0");

    const rawOrders: any[] = data.orders || [];
    const orders: ExnessOrder[] = rawOrders.map((o) => ({
      orderId: String(o.order_id),
      positionId: o.position_id ? String(o.position_id) : undefined,
      orderType: o.order_type,
      state: o.state,
      direction: o.direction,
      instrument: o.instrument,
      price: o.price ? parseFloat(o.price) : undefined,
      stopLossPrice: o.stop_loss_price ? parseFloat(o.stop_loss_price) : undefined,
      takeProfitPrice: o.take_profit_price ? parseFloat(o.take_profit_price) : undefined,
      volume: o.volume ? parseFloat(o.volume) : undefined,
      createTime: o.create_time,
      updateTime: o.update_time,
    }));

    // Find attached sltp orders linked to positions
    const sltpOrdersByPosId = new Map<string, ExnessOrder>();
    for (const ord of orders) {
      if (ord.orderType === "sltp" && ord.positionId) {
        sltpOrdersByPosId.set(ord.positionId, ord);
      }
    }

    const rawPositions: any[] = data.positions || [];
    const positions: ExnessPosition[] = rawPositions.map((p) => {
      const posId = String(p.position_id);
      const linkedOrder = sltpOrdersByPosId.get(posId);
      const rawProfit = p.profit ?? p.floating_profit ?? p.unrealized_profit ?? p.pnl ?? p.upl;
      let uplVal: number | undefined = rawProfit !== undefined && rawProfit !== null && rawProfit !== ""
        ? parseFloat(String(rawProfit))
        : undefined;

      // Fallback: If Exness snapshot does not populate individual position profit, but account equity - balance has floating PnL:
      if ((uplVal === undefined || uplVal === 0) && rawPositions.length === 1 && !isNaN(equity) && !isNaN(balance)) {
        uplVal = Number((equity - balance).toFixed(2));
      }

      return {
        positionId: posId,
        instrument: p.instrument,
        direction: p.direction,
        volume: parseFloat(p.volume || "0"),
        openPrice: parseFloat(p.open_price || "0"),
        stopLossPrice: linkedOrder?.stopLossPrice,
        takeProfitPrice: linkedOrder?.takeProfitPrice,
        sltpOrderId: linkedOrder?.orderId,
        upl: uplVal,
        createTime: p.create_time,
      };
    });

    return {
      accountState: {
        balance,
        equity,
        usedMargin,
        freeMargin: equity - usedMargin,
      },
      positions,
      orders,
    };
  }

  /**
   * Fetches historical candlestick data from Exness Market Data API.
   */
  public async getCandles(
    pair: string,
    timeframe: string,
    count = 120
  ): Promise<ExnessCandle[]> {
    // Market data candlestick feeds on Exness are indexed by standard symbols (EURUSD, GBPJPY, XAGUSD, XAUUSD)
    // rather than Cent symbols (EURUSDc, GBPJPYc). Using the base symbol directly eliminates redundant 400/404 failures and rate limits.
    const baseInstrument = APEX_TO_EXNESS_MAP[pair] || pair.replace("/", "").replace(/c$/i, "");
    const cleanInstrument = this.getInstrumentSymbol(pair);
    const exnTimeframe = APEX_TO_EXNESS_TIMEFRAMES[timeframe] || "H1";

    if (this.isSimulationMode) {
      // Return high-fidelity synthetic candlesticks based on real baseline levels
      return this.generateSimulatedCandles(cleanInstrument, exnTimeframe, count);
    }

    const accessPoint = await this.resolveAccessPoint();
    // Exness endpoint: GET /v1/market-data/accounts/{account_id}/candles?instrument=EURUSD&timeframe=H1&from=...&count=-120
    // Note: Exness API hard-caps candle requests to a maximum count of 200. Values > 200 return HTTP 400 Bad Request.
    const safeCount = Math.min(Math.max(Math.abs(count), 1), 200);
    const nowIso = new Date().toISOString();
    const pathWithQuery = `/v1/market-data/accounts/${this.config.accountId}/candles?instrument=${baseInstrument}&timeframe=${exnTimeframe}&from=${encodeURIComponent(nowIso)}&count=${-safeCount}&price_type=bid`;

    const headers = generateSignedHeaders({
      apiKey: this.config.apiKey,
      privateKey: this.privateKeyObj!,
      method: "GET",
      pathWithQuery,
    });

    let res = await fetch(`${accessPoint}${pathWithQuery}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15000),
    });

    // Auto-retry on rate limit (HTTP 429)
    if (res.status === 429) {
      await new Promise(r => setTimeout(r, 200));
      res = await fetch(`${accessPoint}${pathWithQuery}`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(15000),
      });
    }

    // Fallback: If base instrument failed, try clean instrument symbol
    if (!res.ok && cleanInstrument !== baseInstrument) {
      const altPathWithQuery = `/v1/market-data/accounts/${this.config.accountId}/candles?instrument=${cleanInstrument}&timeframe=${exnTimeframe}&from=${encodeURIComponent(nowIso)}&count=${-safeCount}&price_type=bid`;
      const altHeaders = generateSignedHeaders({
        apiKey: this.config.apiKey,
        privateKey: this.privateKeyObj!,
        method: "GET",
        pathWithQuery: altPathWithQuery,
      });
      let altRes = await fetch(`${accessPoint}${altPathWithQuery}`, {
        method: "GET",
        headers: altHeaders,
        signal: AbortSignal.timeout(15000),
      });
      if (altRes.status === 429) {
        await new Promise(r => setTimeout(r, 200));
        altRes = await fetch(`${accessPoint}${altPathWithQuery}`, {
          method: "GET",
          headers: altHeaders,
          signal: AbortSignal.timeout(15000),
        });
      }
      if (altRes.ok) {
        res = altRes;
      }
    }

    if (!res.ok) {
      throw new Error(`Exness candle fetch failed for ${pair}: HTTP ${res.status}`);
    }

    const data = (await res.json()) as { candles?: any[] };
    const rawCandles = data.candles || [];

    const candles: ExnessCandle[] = rawCandles
      .filter((c: any) => c && typeof c.open === "number" && typeof c.high === "number" && typeof c.low === "number" && typeof c.close === "number" && c.high >= Math.max(c.open, c.close) && c.low <= Math.min(c.open, c.close) && c.open > 0 && !isNaN(new Date(c.time).getTime()))
      .map((c: any) => ({
        t: c.time,
        o: c.open,
        h: c.high,
        l: c.low,
        c: c.close,
        v: c.volume,
        isSimulated: false,
      }));

    // Ensure strictly oldest-first ordering
    candles.sort((a, b) => new Date(a.t).getTime() - new Date(b.t).getTime());

    // Deduplicate identical timestamps
    const deduped: ExnessCandle[] = [];
    const seenTimes = new Set<string>();
    for (const c of candles) {
      if (!seenTimes.has(c.t)) {
        seenTimes.add(c.t);
        deduped.push(c);
      }
    }

    return deduped;
  }

  /**
   * Confirms actual broker position existence, volume, and open price after order ACK.
   */
  public async confirmPositionFill(
    instrument: string,
    direction: "buy" | "sell",
    expectedVolume: number,
    timeoutMs = 4000
  ): Promise<ExnessPosition | null> {
    const cleanInstrument = APEX_TO_EXNESS_MAP[instrument] || instrument.replace("/", "");
    if (this.isSimulationMode) {
      const pos = this.simPositions.find(
        (p) => p.instrument === cleanInstrument && p.direction === direction && Math.abs(p.volume - expectedVolume) < 0.001
      );
      return pos || null;
    }
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      try {
        const snapshot = await this.getSnapshot();
        const pos = snapshot.positions.find(
          (p) => p.instrument === cleanInstrument && p.direction === direction && Math.abs(p.volume - expectedVolume) < 0.001
        );
        if (pos) {
          return pos;
        }
      } catch {
        // Retry next poll cycle
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return null;
  }

  /**
   * Opens an immediate market position on Exness with optional Stop Loss and Take Profit.
   */
  public async openMarketPosition(params: {
    instrument: string;
    side: "buy" | "sell";
    volume: number;
    stopLossPrice?: number;
    takeProfitPrice?: number;
    comment?: string;
    idempotencyKey?: string;
    /** QA D2: signal-time reference price — enables the pre-sign wrong-side stop/TP guard. */
    referencePrice?: number;
  }): Promise<ExnessAckResponse> {
    const cleanInstrument = this.getInstrumentSymbol(params.instrument);
    const spec = EXNESS_INSTRUMENT_SPECS[cleanInstrument];
    if (!spec) {
      throw new Error(`Exness order rejected: Unknown instrument '${cleanInstrument}'. Fallback prohibited.`);
    }

    if (!this.config.isDemo) {
      console.log(`[EXNESS REAL BROKER] 🚀 REAL ACCOUNT LIVE EXECUTION (#${this.config.accountId || "REAL"}). Submitting order for ${cleanInstrument} ${params.side} ${params.volume} lots...`);
    }

    if (params.side !== "buy" && params.side !== "sell") {
      throw new Error(`Exness order rejected: Invalid side '${params.side}'. Must be 'buy' or 'sell'.`);
    }

    if (typeof params.volume !== "number" || params.volume <= 0 || isNaN(params.volume) || !isFinite(params.volume)) {
      throw new Error(`Exness order rejected: Invalid volume '${params.volume}'.`);
    }

    if (params.volume < spec.volumeMin) {
      throw new Error(`Exness order rejected: Volume ${params.volume} is below minimum allowed volume of ${spec.volumeMin} lots.`);
    }

    if (params.volume > spec.volumeMax) {
      throw new Error(`Exness order rejected: Volume ${params.volume} exceeds maximum allowed volume of ${spec.volumeMax} lots.`);
    }

    const steps = Math.round(params.volume / spec.volumeStep);
    const alignedVolume = Number((steps * spec.volumeStep).toFixed(2));
    if (Math.abs(params.volume - alignedVolume) > 1e-5) {
      throw new Error(`Exness order rejected: Volume ${params.volume} is not a valid multiple of step ${spec.volumeStep}.`);
    }

    // A position must never be opened without a protective stop.
    if (params.stopLossPrice === undefined || params.stopLossPrice === null) {
      throw new Error("Exness order rejected: stopLossPrice is required (no naked positions).");
    }
    if (params.stopLossPrice !== undefined && (params.stopLossPrice <= 0 || isNaN(params.stopLossPrice) || !isFinite(params.stopLossPrice))) {
      throw new Error("Exness order rejected: Stop loss price must be a valid positive number.");
    }

    // ── QA D2 (REV-069 §5 / REV-075 §4) — WRONG-SIDE STOP GUARD, ENTRY PATH ──
    // Pre-sign rejection: a BUY must have its stop BELOW and its target ABOVE
    // the reference price; a SELL the mirror. No wrong-side stop may ever reach
    // the broker (a negative risk distance corrupts every derived R).
    // The reference is the live price when available, else the stop/target
    // geometry relative to each other is validated by the caller's final check.
    const entrySide = params.side === "buy" ? "BUY" : "SELL";
    const entryRef = params.referencePrice;
    if (typeof entryRef === "number" && Number.isFinite(entryRef) && entryRef > 0) {
      const slCheck = slIsValidForDirection(entrySide, entryRef, params.stopLossPrice as number);
      if (!slCheck.ok) {
        throw new Error(`Exness order rejected (QA D2 wrong-side stop guard): ${slCheck.reason}`);
      }
      if (params.takeProfitPrice !== undefined && params.takeProfitPrice !== null) {
        // TP must sit on the opposite side of the reference: BUY tp > ref; SELL tp < ref
        const tpOk = entrySide === "BUY" ? params.takeProfitPrice > entryRef : params.takeProfitPrice < entryRef;
        if (!Number.isFinite(params.takeProfitPrice) || params.takeProfitPrice <= 0 || !tpOk) {
          throw new Error(`Exness order rejected (QA D2 wrong-side TP guard): ${entrySide} tp ${params.takeProfitPrice} on the wrong side of ref ${entryRef}.`);
        }
      }
    }

    const volumeStr = params.volume.toFixed(2);

    const idempotencyKey = params.idempotencyKey || `apex-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

    if (this.isSimulationMode) {
      const mockOpId = `op_${Date.now()}`;
      const newPos: ExnessPosition = {
        positionId: `pos_${Date.now()}`,
        instrument: cleanInstrument,
        direction: params.side,
        volume: params.volume,
        openPrice: cleanInstrument === "EURUSD" ? 1.10250 : cleanInstrument === "GBPJPY" ? 210.500 : 2400.0,
        stopLossPrice: params.stopLossPrice,
        takeProfitPrice: params.takeProfitPrice,
        createTime: new Date().toISOString(),
        comment: params.comment,
        upl: 0,
        isSimulated: true,
      };
      this.simPositions.push(newPos);
      return {
        operationId: mockOpId,
        clientRequestId: idempotencyKey,
        status: "accepted",
      };
    }

    const accessPoint = await this.resolveAccessPoint();
    const path = `/v1/trading/accounts/${this.config.accountId}/positions`;

    const bodyObj: any = {
      instrument: cleanInstrument,
      side: params.side,
      volume: volumeStr,
    };

    if (params.stopLossPrice) {
      bodyObj.stop_loss_price = params.stopLossPrice.toFixed(spec.pointDigits);
    }
    if (params.takeProfitPrice) {
      bodyObj.take_profit_price = params.takeProfitPrice.toFixed(spec.pointDigits);
    }
    if (params.comment) {
      bodyObj.comment = params.comment;
    }

    const bodyJsonStr = JSON.stringify(bodyObj);

    const headers = generateSignedHeaders({
      apiKey: this.config.apiKey,
      privateKey: this.privateKeyObj!,
      method: "POST",
      pathWithQuery: path,
      bodyJsonStr,
      idempotencyKey,
    });

    const res = await fetch(`${accessPoint}${path}`, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body: bodyJsonStr,
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Exness open position failed: HTTP ${res.status} - ${errText}`);
    }

    const ack = (await res.json()) as any;
    return {
      operationId: String(ack.operation_id || ""),
      clientRequestId: String(ack.client_request_id || idempotencyKey),
      status: ack.status || "accepted",
    };
  }

  /**
   * Modifies an attached Stop Loss or Take Profit order on an open position.
   */
  public async updatePositionStop(params: {
    positionId: string;
    sltpOrderId?: string;
    stopLossPrice?: number;
    takeProfitPrice?: number;
    instrument?: string;
  }): Promise<boolean> {
    const cleanInstrument = params.instrument ? this.getInstrumentSymbol(params.instrument) : "EURUSD";
    const spec = EXNESS_INSTRUMENT_SPECS[cleanInstrument] || { pointDigits: 5 };

    if (!this.config.isDemo) {
      console.log(`[EXNESS REAL BROKER] 🛡️ Updating SL/TP on real position #${params.positionId}...`);
    }

    if (this.isSimulationMode) {
      const pos = this.simPositions.find((p) => p.positionId === params.positionId);
      if (pos) {
        if (params.stopLossPrice !== undefined) pos.stopLossPrice = params.stopLossPrice;
        if (params.takeProfitPrice !== undefined) pos.takeProfitPrice = params.takeProfitPrice;
        return true;
      }
      return false;
    }

    const accessPoint = await this.resolveAccessPoint();

    // If an SLTP order exists, modify it via PATCH /orders/{order_id}
    if (params.sltpOrderId) {
      const path = `/v1/trading/accounts/${this.config.accountId}/orders/${params.sltpOrderId}`;
      const bodyObj: any = {};
      if (params.stopLossPrice !== undefined) {
        bodyObj.stop_loss_price = params.stopLossPrice ? params.stopLossPrice.toFixed(spec.pointDigits) : null;
      }
      if (params.takeProfitPrice !== undefined) {
        bodyObj.take_profit_price = params.takeProfitPrice ? params.takeProfitPrice.toFixed(spec.pointDigits) : null;
      }

      const bodyJsonStr = JSON.stringify(bodyObj);
      const idempotencyKey = `apex-mod-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

      const headers = generateSignedHeaders({
        apiKey: this.config.apiKey,
        privateKey: this.privateKeyObj!,
        method: "PATCH",
        pathWithQuery: path,
        bodyJsonStr,
        idempotencyKey,
      });

      const res = await fetch(`${accessPoint}${path}`, {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: bodyJsonStr,
        signal: AbortSignal.timeout(15000),
      });

      return res.ok;
    } else {
      // Attach new SLTP order via POST /orders
      const path = `/v1/trading/accounts/${this.config.accountId}/orders`;
      const bodyObj: any = {
        type: "sltp",
        position_id: params.positionId,
      };
      if (params.stopLossPrice) {
        bodyObj.stop_loss_price = params.stopLossPrice.toFixed(spec.pointDigits);
      }
      if (params.takeProfitPrice) {
        bodyObj.take_profit_price = params.takeProfitPrice.toFixed(spec.pointDigits);
      }

      const bodyJsonStr = JSON.stringify(bodyObj);
      const idempotencyKey = `apex-sltp-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

      const headers = generateSignedHeaders({
        apiKey: this.config.apiKey,
        privateKey: this.privateKeyObj!,
        method: "POST",
        pathWithQuery: path,
        bodyJsonStr,
        idempotencyKey,
      });

      const res = await fetch(`${accessPoint}${path}`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: bodyJsonStr,
        signal: AbortSignal.timeout(15000),
      });

      return res.ok;
    }
  }

  /**
   * Closes an open position at market.
   */
  public async closePosition(positionId: string, volume?: number): Promise<boolean> {
    if (!this.config.isDemo) {
      console.log(`[EXNESS REAL BROKER] 💥 Closing position #${positionId} at market on real account...`);
    }

    if (this.isSimulationMode) {
      const idx = this.simPositions.findIndex((p) => p.positionId === positionId);
      if (idx >= 0) {
        // QA D5 (partial-close validation): a partial close must leave either NOTHING or a
        // residual that is still a tradable position (>= volumeMin, step-aligned). Closing
        // 0.099 of 0.10 used to leave a 0-lot residual and still return true.
        if (volume !== undefined && volume > 0 && volume < this.simPositions[idx].volume) {
          const posSpec = EXNESS_INSTRUMENT_SPECS[this.simPositions[idx].instrument];
          const vMin = posSpec?.volumeMin ?? 0.01;
          const vStep = posSpec?.volumeStep ?? 0.01;
          const rawResidual = Number((this.simPositions[idx].volume - volume).toFixed(2));
          if (rawResidual > 0 && rawResidual < vMin) {
            console.log(`[EXNESS SIM] Rejected partial close of ${volume} on #${positionId}: residual ${rawResidual} < volumeMin ${vMin} would be a 0-lot ghost`);
            return false;
          }
          const stepAligned = Math.abs(Math.round(volume / vStep) * vStep - volume) < 1e-9;
          if (!stepAligned) {
            console.log(`[EXNESS SIM] Rejected partial close of ${volume} on #${positionId}: volume not aligned to step ${vStep}`);
            return false;
          }
          const closedVol = volume;
          this.simPositions[idx].volume = rawResidual;
          this.simDeals.push({
            dealId: `deal_${Date.now()}`,
            positionId: this.simPositions[idx].positionId,
            instrument: this.simPositions[idx].instrument,
            direction: this.simPositions[idx].direction,
            volume: closedVol,
            price: this.simPositions[idx].openPrice,
            profit: 0,
            commission: 0,
            swap: 0,
            eventTime: new Date().toISOString(),
          });
          return true;
        }
        const closed = this.simPositions.splice(idx, 1)[0];
        this.simDeals.push({
          dealId: `deal_${Date.now()}`,
          positionId: closed.positionId,
          instrument: closed.instrument,
          direction: closed.direction,
          volume: closed.volume,
          price: closed.openPrice,
          profit: closed.upl || 0,
          commission: 0,
          swap: 0,
          eventTime: new Date().toISOString(),
        });
        return true;
      }
      return false;
    }

    const accessPoint = await this.resolveAccessPoint();
    let path = `/v1/trading/accounts/${this.config.accountId}/positions/${positionId}`;
    if (volume !== undefined && volume > 0) {
      path += `?volume=${volume.toFixed(2)}`;
    }

    const idempotencyKey = `apex-close-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

    const headers = generateSignedHeaders({
      apiKey: this.config.apiKey,
      privateKey: this.privateKeyObj!,
      method: "DELETE",
      pathWithQuery: path,
      idempotencyKey,
    });

    const res = await fetch(`${accessPoint}${path}`, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(15000),
    });

    return res.ok;
  }

  /**
   * Fetches historical closed deals for reconciliation.
   * Parameter query rules strictly conform to Exness OpenAPI specification:
   * 1. 'from' (ISO 8601 UTC) is required when 'cursor' is not provided.
   * 2. Limit must be between 1 and 200 (clamped).
   * 3. Signed path in EXN-DATA must strictly match transmitted URL query encoding.
   */
  public async getDealsHistory(
    optionsOrLimit: number | { limit?: number; from?: string; to?: string; dealType?: string } = 50
  ): Promise<ExnessDeal[]> {
    const limit = typeof optionsOrLimit === "number"
      ? Math.min(200, Math.max(1, optionsOrLimit))
      : Math.min(200, Math.max(1, optionsOrLimit.limit || 50));

    if (this.isSimulationMode) {
      return [...this.simDeals].slice(-limit);
    }

    // Exness requires 'from' in UTC (ISO 8601) when cursor is not provided.
    // Default to 14 days ago to capture all recent trades.
    const defaultFrom = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    const fromStr = typeof optionsOrLimit === "object" && optionsOrLimit.from
      ? optionsOrLimit.from
      : defaultFrom;

    const accessPoint = await this.resolveAccessPoint();

    // Query parameters must be strictly percent-encoded so that the signed path
    // in EXN-DATA matches the transmitted HTTP request path byte-for-byte.
    const queryParts = [
      `from=${encodeURIComponent(fromStr)}`,
      `limit=${limit}`,
    ];

    if (typeof optionsOrLimit === "object" && optionsOrLimit.to) {
      queryParts.push(`to=${encodeURIComponent(optionsOrLimit.to)}`);
    }

    const pathWithQuery = `/v1/history/accounts/${this.config.accountId}/deals?${queryParts.join("&")}`;

    const headers = generateSignedHeaders({
      apiKey: this.config.apiKey,
      privateKey: this.privateKeyObj!,
      method: "GET",
      pathWithQuery,
    });

    const res = await fetch(`${accessPoint}${pathWithQuery}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Exness deals history retrieval failed: HTTP ${res.status} - ${errText}`);
    }

    const data = (await res.json()) as any;
    const rawDeals = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.deals)
      ? data.deals
      : [];

    return rawDeals.map((d: any) => normalizeExnessDeal(d));
  }

  public async getRawDealsPayload(limit: number = 20, from?: string, to?: string): Promise<any> {
    if (this.isSimulationMode) return { simulation: true };
    const accessPoint = await this.resolveAccessPoint();
    const fromStr = from || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const queryParts = [`from=${encodeURIComponent(fromStr)}`, `limit=${limit}`];
    if (to) queryParts.push(`to=${encodeURIComponent(to)}`);
    const pathWithQuery = `/v1/history/accounts/${this.config.accountId}/deals?${queryParts.join("&")}`;
    const headers = generateSignedHeaders({
      apiKey: this.config.apiKey,
      privateKey: this.privateKeyObj!,
      method: "GET",
      pathWithQuery,
    });
    const res = await fetch(`${accessPoint}${pathWithQuery}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15000),
    });
    return await res.json();
  }

  /**
   * Generates realistic simulated candles for sandbox testing without network calls.
   */
  private generateSimulatedCandles(instrument: string, timeframe: string, count: number): ExnessCandle[] {
    const candles: ExnessCandle[] = [];
    const basePrice = instrument === "EURUSD" ? 1.10250 : instrument === "GBPJPY" ? 210.500 : instrument === "XAUUSD" ? 2400.00 : 31.500;
    const tfMinutes = timeframe === "M1" ? 1 : timeframe === "M5" ? 5 : timeframe === "M15" ? 15 : timeframe === "M30" ? 30 : timeframe === "H1" ? 60 : timeframe === "H4" ? 240 : 1440;

    let curPrice = basePrice;
    const nowMs = Date.now();

    for (let i = count; i >= 1; i--) {
      const candleTime = new Date(nowMs - i * tfMinutes * 60 * 1000).toISOString();
      const drift = (Math.sin(i * 0.15) * 0.001) + ((Math.random() - 0.49) * 0.0005);
      const open = curPrice;
      const close = curPrice + drift;
      const high = Math.max(open, close) + Math.random() * 0.0004;
      const low = Math.min(open, close) - Math.random() * 0.0004;
      curPrice = close;

      const dec = instrument.includes("JPY") ? 3 : instrument.includes("XAU") ? 2 : instrument.includes("XAG") ? 3 : 5;
      candles.push({
        t: candleTime,
        o: Number(open.toFixed(dec)),
        h: Number(high.toFixed(dec)),
        l: Number(low.toFixed(dec)),
        c: Number(close.toFixed(dec)),
        v: Math.round(100 + Math.random() * 500),
        isSimulated: true,
      });
    }

    return candles;
  }
}
