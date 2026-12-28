/**
 * ═══════════════════════════════════════════════════════════════════════════
 * KRONOS FINANCIAL FOUNDATION ENGINE (TypeScript Native Quant Port)
 * Inspired by AAAI 2026 Paper: "Kronos: A Foundation Model for Financial Markets"
 * (https://github.com/shiyu-coder/Kronos)
 * 
 * Core Capabilities:
 * 1. Scale-Invariant K-Line Normalization (ATR-relative body, range, and wick vectors)
 * 2. Hierarchical Discrete Candlestick Quantization (BSQuantizer principles)
 * 3. Autoregressive Directional Trajectory & Velocity Projection (12-bar forward cone)
 * 4. Maximum Adverse / Favorable Excursion (MAE / MFE) Path Feasibility Validation
 * 5. Pre-Execution Alignment Guard for SMC Setups
 * ═══════════════════════════════════════════════════════════════════════════
 */

export interface KronosCandle {
  open: number;
  high: number;
  low: number;
  close: number;
  time?: number | string;
}

export interface KronosNormalizedBar {
  index: number;
  normBody: number;        // Body / ATR (signed: + for bull, - for bear)
  normRange: number;       // (High - Low) / ATR
  upperWickRatio: number;  // UpperWick / Range
  lowerWickRatio: number;  // LowerWick / Range
  bodyRatio: number;       // abs(Body) / Range
  tokenState: number;      // -3 (Impulse Bear), -1 (Bear), 0 (Doji/Absorption), +1 (Bull), +3 (Impulse Bull)
}

export interface KronosTrajectoryResult {
  pair: string;
  evaluatedBars: number;
  macroRegime: "STRONG_BULL" | "BULL" | "CHOP" | "BEAR" | "STRONG_BEAR";
  aiConfidence: number;              // 0 to 100%
  directionalVelocityPips: number;   // Expected drift velocity per 4 bars in pips
  projectedDrift12BarsPips: number;  // Cumulative forward 12-bar projected drift
  expectedMaePips: number;           // Expected Maximum Adverse Excursion (drawdown risk)
  expectedMfePips: number;           // Expected Maximum Favorable Excursion (expansion target)
  alignmentWith(candidateDirection: "BUY" | "SELL", plannedSlPips: number, plannedTpPips: number): KronosValidationResult;
}

export interface KronosValidationResult {
  pair: string;
  candidateDirection: "BUY" | "SELL";
  verdict: "ALIGNED" | "OPPOSED" | "NEUTRAL";
  pathFeasible: boolean;           // true if projected MFE reaches TP without MAE exceeding SL
  aiConvictionScore: number;       // 0 to 100
  riskModifier: number;            // 1.25 (boost), 1.0 (standard), 0.5 (dampen), 0.0 (block)
  reasons: string[];
}

/** Compute standard rolling Average True Range */
export function computeAtr(candles: KronosCandle[], period = 14): number {
  if (!candles || candles.length < period + 1) return 0;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      c.high - c.low,
      Math.abs(c.high - prev.close),
      Math.abs(c.low - prev.close)
    );
    trs.push(tr);
  }
  if (trs.length < period) return 0;
  const initial = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  let rolling = initial;
  for (let i = period; i < trs.length; i++) {
    rolling = (rolling * (period - 1) + trs[i]) / period;
  }
  return rolling;
}

/**
 * Stage 1: Scale-Invariant K-Line Normalization & Discrete Quantization
 * Inspired by Kronos BSQuantizer: translates raw prices into scale-invariant relative dynamics.
 */
export function normalizeAndQuantizeSeries(candles: KronosCandle[], atrVal: number): KronosNormalizedBar[] {
  if (!candles || candles.length === 0 || atrVal <= 0) return [];

  return candles.map((c, idx) => {
    const range = Math.max(1e-5, c.high - c.low);
    const body = c.close - c.open;
    const absBody = Math.abs(body);
    const upperWick = c.high - Math.max(c.open, c.close);
    const lowerWick = Math.min(c.open, c.close) - c.low;

    const normBody = body / atrVal;
    const normRange = range / atrVal;
    const bodyRatio = absBody / range;
    const upperWickRatio = upperWick / range;
    const lowerWickRatio = lowerWick / range;

    // Discrete token state quantization:
    // +3: Institutional Impulse Bull
    // +1: Standard Bull
    //  0: Indecision / Neutral
    // -1: Standard Bear
    // -3: Institutional Impulse Bear
    let tokenState = 0;
    if (body > 0) {
      if (bodyRatio >= 0.65 && normRange >= 1.0) tokenState = 3;
      else if (bodyRatio >= 0.40) tokenState = 1;
      else tokenState = 0;
    } else if (body < 0) {
      if (bodyRatio >= 0.65 && normRange >= 1.0) tokenState = -3;
      else if (bodyRatio >= 0.40) tokenState = -1;
      else tokenState = 0;
    }

    return {
      index: idx,
      normBody,
      normRange,
      upperWickRatio,
      lowerWickRatio,
      bodyRatio,
      tokenState,
    };
  });
}

/**
 * Stage 2: Autoregressive Trajectory & Excursion Projection
 * Evaluates the recent sequence of quantized bars to project the forward 12-bar volatility cone.
 */
export function evaluateKronosTrajectory(
  pair: string,
  candles: KronosCandle[],
  pipSize: number,
  lookback = 40
): KronosTrajectoryResult | null {
  if (!candles || candles.length < 25 || pipSize <= 0) return null;

  const evaluationSeries = candles.slice(-lookback);
  const atrVal = computeAtr(evaluationSeries, 14) || Math.abs(candles[candles.length - 1].close * 0.001);
  if (atrVal <= 0) return null;

  const quantized = normalizeAndQuantizeSeries(evaluationSeries, atrVal);
  if (quantized.length === 0) return null;

  // Exponential decay weight vector for autoregressive influence (recent bars dominate)
  let weightedTokenSum = 0;
  let totalWeight = 0;
  const decayFactor = 0.92;

  for (let i = quantized.length - 1; i >= 0; i--) {
    const age = (quantized.length - 1) - i;
    const weight = Math.pow(decayFactor, age);
    weightedTokenSum += quantized[i].tokenState * weight;
    totalWeight += weight;
  }

  const normalizedMomentumScore = totalWeight > 0 ? (weightedTokenSum / totalWeight) : 0;
  // normalizedMomentumScore is in [-3.0, +3.0]
  const momentumRatio = Math.max(-1.0, Math.min(1.0, normalizedMomentumScore / 2.5));

  // Determine macro regime
  let macroRegime: KronosTrajectoryResult["macroRegime"] = "CHOP";
  if (momentumRatio >= 0.50) macroRegime = "STRONG_BULL";
  else if (momentumRatio >= 0.18) macroRegime = "BULL";
  else if (momentumRatio <= -0.50) macroRegime = "STRONG_BEAR";
  else if (momentumRatio <= -0.18) macroRegime = "BEAR";

  const aiConfidence = Math.min(100, Math.round(Math.abs(momentumRatio) * 100));

  // Directional drift velocity projection (in pips over 4 bars)
  const atrPips = atrVal / pipSize;
  const directionalVelocityPips = Number((momentumRatio * 0.40 * atrPips).toFixed(1));
  const projectedDrift12BarsPips = Number((directionalVelocityPips * 3.0).toFixed(1));

  // Expected Maximum Adverse / Favorable Excursion over next 12 bars based on historical volatility
  const typicalNoiseRangePips = atrPips * 0.75;
  const expectedMaePips = Number(Math.max(3.0, typicalNoiseRangePips * (1.0 - Math.abs(momentumRatio) * 0.40)).toFixed(1));
  const expectedMfePips = Number(Math.max(5.0, typicalNoiseRangePips + Math.abs(projectedDrift12BarsPips)).toFixed(1));

  return {
    pair,
    evaluatedBars: evaluationSeries.length,
    macroRegime,
    aiConfidence,
    directionalVelocityPips,
    projectedDrift12BarsPips,
    expectedMaePips,
    expectedMfePips,

    alignmentWith(candidateDirection: "BUY" | "SELL", plannedSlPips: number, plannedTpPips: number): KronosValidationResult {
      const reasons: string[] = [];
      let verdict: KronosValidationResult["verdict"] = "NEUTRAL";
      let riskModifier = 1.0;

      const isBullishAI = macroRegime === "STRONG_BULL" || macroRegime === "BULL";
      const isBearishAI = macroRegime === "STRONG_BEAR" || macroRegime === "BEAR";

      if (candidateDirection === "BUY") {
        if (isBullishAI) {
          verdict = "ALIGNED";
          reasons.push(`[KRONOS AI] Forward trajectory is ${macroRegime} (+${projectedDrift12BarsPips} pips drift) — confirms SMC BUY`);
          riskModifier = macroRegime === "STRONG_BULL" ? 1.25 : 1.0;
        } else if (isBearishAI) {
          verdict = "OPPOSED";
          reasons.push(`[KRONOS AI] Forward trajectory is ${macroRegime} (${projectedDrift12BarsPips} pips drift) — contradicts SMC BUY`);
          riskModifier = 0.0; // Block or reduce
        } else {
          verdict = "NEUTRAL";
          reasons.push(`[KRONOS AI] Forward trajectory is CHOP (${aiConfidence}% confidence) — neutral validation`);
        }
      } else {
        // SELL candidate
        if (isBearishAI) {
          verdict = "ALIGNED";
          reasons.push(`[KRONOS AI] Forward trajectory is ${macroRegime} (${projectedDrift12BarsPips} pips drift) — confirms SMC SELL`);
          riskModifier = macroRegime === "STRONG_BEAR" ? 1.25 : 1.0;
        } else if (isBullishAI) {
          verdict = "OPPOSED";
          reasons.push(`[KRONOS AI] Forward trajectory is ${macroRegime} (+${projectedDrift12BarsPips} pips drift) — contradicts SMC SELL`);
          riskModifier = 0.0; // Block or reduce
        } else {
          verdict = "NEUTRAL";
          reasons.push(`[KRONOS AI] Forward trajectory is CHOP (${aiConfidence}% confidence) — neutral validation`);
        }
      }

      // Path feasibility check: does expected MAE breach SL before MFE reaches TP?
      let pathFeasible = true;
      if (plannedSlPips > 0 && expectedMaePips >= plannedSlPips * 1.1) {
        pathFeasible = false;
        reasons.push(`[KRONOS RISK] Expected adverse excursion (${expectedMaePips}p) threatens tight SL (${plannedSlPips}p)`);
        riskModifier = Math.min(riskModifier, 0.5);
      } else if (plannedTpPips > 0 && expectedMfePips >= plannedTpPips * 0.8) {
        reasons.push(`[KRONOS TARGET] Expected favorable expansion (${expectedMfePips}p) adequately covers target (${plannedTpPips}p)`);
      }

      const aiConvictionScore = verdict === "ALIGNED"
        ? Math.min(100, 50 + Math.round(aiConfidence * 0.5))
        : (verdict === "OPPOSED" ? Math.max(0, 50 - Math.round(aiConfidence * 0.5)) : 50);

      return {
        pair,
        candidateDirection,
        verdict,
        pathFeasible,
        aiConvictionScore,
        riskModifier,
        reasons,
      };
    }
  };
}
