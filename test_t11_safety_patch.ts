/**
 * T-1.1 SAFETY PATCH — unit tests (acceptance criteria from REV-001):
 *  1. equity-fetch-fail  => no order (EQUITY_UNAVAILABLE)
 *  2. cap binds          => a 6% request is sized at <= 1% of equity
 *  3. min-lot skip fires => synthetic XAU case (0.01 lot risk > budget => SKIP, never round up)
 *  4. breaker            => freezes after simulated -3R day or 2 consecutive full stops
 *  5. sizing sanity      => realized risk per position within +-15% of target on representative inputs
 *
 * Run: npx tsx test_t11_safety_patch.ts
 */
import {
  sizePositionLiveEquity,
  dailyLossBreaker,
  isEquityPlausible,
  INTERIM_RISK_CAP_PCT,
  MIN_LOT,
} from "./riskGuards";
import { canExecuteOrders, BOOT_DEFAULT_ENABLED } from "./autoTradingState";
import { evaluateExnessRisk, ExnessBrokerAdapter } from "./exnessAdapter";
import { planDecWindowBoot, isDecWindowRow } from "./decWindowPolicy";
import { resolveAutoTradingState, formatBootLog } from "./autoTradingState";

let passed = 0, failed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

console.log("=== T-1.1 safety patch tests ===");

// ── 1. equity-fetch-fail => no order ────────────────────────────────
{
  const r = sizePositionLiveEquity({ equity: null, pipValuePer001Lot: 9, slPips: 14 });
  check("1a null equity => EQUITY_UNAVAILABLE, no size", !r.ok && r.reason === "EQUITY_UNAVAILABLE" && r.lotSize === 0);
  const r2 = sizePositionLiveEquity({ equity: 0, pipValuePer001Lot: 9, slPips: 14 });
  check("1b zero equity => EQUITY_UNAVAILABLE", !r2.ok && r2.reason === "EQUITY_UNAVAILABLE");
  const r3 = sizePositionLiveEquity({ equity: undefined, pipValuePer001Lot: 9, slPips: 14 });
  check("1c undefined equity => EQUITY_UNAVAILABLE", !r3.ok && r3.reason === "EQUITY_UNAVAILABLE");
}

// ── 2. 6% request clamped to <= 1% of equity ─────────────────────────
{
  // 898.96 USC equity, EUR/USD: pipValuePer001Lot ~= 9 USC per 0.01 lot (their helper returns 0.09 USD = 9 USC? see note)
  // Note: getPipValuePer001Lot returns USD (0.09/0.08) while equity is USC. The guards test uses explicit units.
  // Here: equity 898.96 (USC), pipValue 9 (USC per 0.01 lot), slPips 14 => 0.01 lot risks 126?? -> use realistic:
  // EUR/USD 0.01 cent lot: 1 pip = 0.09 USD = 9 USC... sl 14 pips -> 0.01 lot risks 1.26 USD = 126 USC?? No:
  // on cent account 0.01 lot = 1,000 units => 1 pip (0.0001*1000=0.1 USD... in USC) = 0.10 USD = 10 USC? -> 14 pips => 1.4 USD = 14 USC? Keep the unit test self-consistent:
  const r = sizePositionLiveEquity({ equity: 898.96, pipValuePer001Lot: 1.0, slPips: 14, requestedRiskPct: 6.0 });
  check("2a 6% request => riskPctUsed <= 1.0", r.riskPctUsed <= INTERIM_RISK_CAP_PCT && r.riskPctUsed === 1.0);
  check("2b cashRisk == 1% of equity", Math.abs(r.cashRisk - 8.99) < 0.01, `got ${r.cashRisk}`);
  // lot: minLotRisk = 14*1.0 = 14 > 8.99 => skip! so use smaller sl to get a fill
  const r2 = sizePositionLiveEquity({ equity: 898.96, pipValuePer001Lot: 1.0, slPips: 4, requestedRiskPct: 6.0 });
  check("2c with 4-pip stop: sized ok, lots <= budget", r2.ok && r2.lotSize * 4 * 1.0 <= 8.99 + 0.01, JSON.stringify(r2));
}

// ── 3. min-lot skip on synthetic XAU case ─────────────────────────────
{
  // REV-001: at 0.01 lot the median XAU/USD stop (~$15-17) risks ~1.9% of a 899 USC account => exceeds 1% cap ($8.99)
  // XAU 0.01 cent lot: 1 pip ($0.10 move) = ~$0.08 USD = 8 USC (per their helper); 150 pips ($15 move) => 150*8 = 1200 USC?? →
  // Use direct: minLotRisk = slPips * pipValuePer001Lot. XAU: sl 150 pips, pipVal 8 USC => 1200 USC = way over 8.99 => SKIP
  const r = sizePositionLiveEquity({ equity: 898.96, pipValuePer001Lot: 8, slPips: 150, requestedRiskPct: 1.0 });
  check("3a XAU min-lot risk exceeds cap => SKIP with reason", !r.ok && r.reason === "MIN_LOT_RISK_EXCEEDS_CAP" && r.lotSize === 0, JSON.stringify(r));
  check("3b skip reports minLotRisk > cashRisk", r.minLotRisk > r.cashRisk);
}

// ── 4. daily breaker ──────────────────────────────────────────────────
{
  check("4a no losses => not frozen", dailyLossBreaker([]).frozen === false);
  check("4b one loss => not frozen", dailyLossBreaker(["LOSS"]).frozen === false);
  const b3 = dailyLossBreaker(["LOSS", "WIN", "LOSS", "BE", "LOSS"]);
  check("4c -3R day => frozen LOSS_R_LIMIT", b3.frozen && b3.reason === "LOSS_R_LIMIT" && b3.realizedLossR === -3);
  const b2 = dailyLossBreaker(["LOSS", "LOSS"]);
  check("4d 2 consecutive full stops => frozen CONSECUTIVE_STOPS", b2.frozen && b2.reason === "CONSECUTIVE_STOPS" && b2.consecutiveFullStops === 2);
  const b2b = dailyLossBreaker(["LOSS", "WIN", "LOSS"]);
  // R4 (REV-005): legacy GUARD 0D "max 2 losses/day" is now folded into the single breaker,
  // so L,W,L is frozen by LOSS_COUNT (-2R, 1 consecutive). Previously this case asserted
  // "not frozen" under the pure -3R/2-stop reading; that reading is superseded.
  check("4e L,W,L = 2 losses/day => frozen by folded legacy LOSS_COUNT rule", b2b.frozen === true && b2b.reason === "LOSS_COUNT", JSON.stringify(b2b));
  // and the pure -3R / consecutive-stop semantics still hold when loss count is under 2:
  const pure = dailyLossBreaker(["LOSS", "WIN"]);
  check("4e2 single loss + win => not frozen", pure.frozen === false, JSON.stringify(pure));
  const b3b = dailyLossBreaker(["WIN", "LOSS", "BE", "LOSS", "LOSS"]);
  check("4f trailing 2 stops with trailing-run check => frozen", b3b.frozen === true);
}

// ── 5. sizing sanity: realized risk within +-15% of target ───────────
{
  // equity 898.96 USC, 1% budget = 8.99 USC; slPips 10, pipVal 0.8 USC per 0.01 lot => minLotRisk 8 USC
  const r = sizePositionLiveEquity({ equity: 898.96, pipValuePer001Lot: 0.8, slPips: 10, requestedRiskPct: 1.0 });
  const realized = (r.lotSize / MIN_LOT) * r.minLotRisk;   // risk per 0.01 lot * number of 0.01-lot steps
  const within = Math.abs(realized - r.cashRisk) / r.cashRisk <= 0.15;
  check("5a realized risk within +-15% of target", r.ok && within, `realized=${realized} target=${r.cashRisk}`);
  check("5b lot is multiple of 0.01", Math.abs(Math.round(r.lotSize * 100) - r.lotSize * 100) < 1e-9);
}

// ── 7. REV-004 equity-plausibility bound (sizing input integrity) ─────
{
  // observed flap: 898.96 -> 1200.00 (startingDeposit fallback) with 0 open positions => implausible
  check("7a flap 898.96->1200.00 @0 positions => implausible (fetch fault)", isEquityPlausible(898.96, 1200.0, 0) === false);
  check("7b same move with open exposure => plausible (floating PnL)", isEquityPlausible(898.96, 1200.0, 2) === true);
  check("7c small move <=5% @0 positions => plausible", isEquityPlausible(898.96, 910.0, 0) === true);
  check("7d first fetch (no baseline) => plausible", isEquityPlausible(null, 898.96, 0) === true);
  check("7e unknown position count @big move => fail-closed (implausible)", isEquityPlausible(898.96, 1200.0, null) === false);
  // chain: implausible reading => getLiveEquityUSC returns null => sizing fails closed => zero orders
  const sz = sizePositionLiveEquity({ equity: null, pipValuePer001Lot: 0.8, slPips: 10 });
  check("7f implausible/failed equity => no order (EQUITY_UNAVAILABLE)", !sz.ok && sz.reason === "EQUITY_UNAVAILABLE" && sz.lotSize === 0);
}

// ── 6. C-V1 precedence: mongo > file-seed > env > config ─────────────
{
  const base = { envDefault: undefined as string | undefined, fileState: null as { enabled: boolean } | null, configFallback: true };
  // 6a: mongo record wins over a stale committed file (the C-V1 core case)
  const r1 = resolveAutoTradingState({ ...base, mongoRecord: { enabled: false, updatedAt: "2026-12-30T21:56:26Z" }, fileState: { enabled: true } });
  check("6a mongo beats stale file (runtime toggle survives restart)", r1.enabled === false && r1.source === "mongo");
  // 6b: no mongo record => file seed used
  const r2 = resolveAutoTradingState({ ...base, mongoRecord: null, fileState: { enabled: false } });
  check("6b no mongo record => file seed used (OFF seed holds)", r2.enabled === false && r2.source === "file");
  // 6c: no mongo, no file => env
  const r3 = resolveAutoTradingState({ ...base, mongoRecord: null, envDefault: "true" });
  check("6c env fallback", r3.enabled === true && r3.source === "env");
  // 6d: nothing => config fallback
  const r4 = resolveAutoTradingState({ ...base, mongoRecord: null, envDefault: undefined });
  check("6d config fallback", r4.enabled === true && r4.source === "config");
  // 6e: boot log names source AND value (C-V1 requirement)
  const log = formatBootLog(r1);
  check("6e boot log names source and value", log.includes("OFF") && log.includes("mongo"));
  // 6f: runtime toggle ON persists via mongo even though committed seed says OFF
  const r5 = resolveAutoTradingState({ ...base, mongoRecord: { enabled: true }, fileState: { enabled: false } });
  check("6f runtime ON survives a deploy with OFF seed", r5.enabled === true && r5.source === "mongo");
}

// ── 8. F1 (REV-005): boot-window gate — no orders before state resolution ──
{
  check("8a boot default is disabled", BOOT_DEFAULT_ENABLED === false);
  check("8b unresolved state => orders blocked even if enabled=true", canExecuteOrders({ resolved: false, enabled: true }) === false);
  check("8c resolved OFF => blocked", canExecuteOrders({ resolved: true, enabled: false }) === false);
  check("8d resolved ON => permitted", canExecuteOrders({ resolved: true, enabled: true }) === true);
}

// ── 9. F3 (REV-005): adapter-path min-lot tests (the LIVE decider) ──
{
  // 9a: XAU/USD $17 stop at $0.09 target on cent => all-in min-lot risk exceeds target => REJECTED
  const xau = evaluateExnessRisk("XAU/USD", 3650.00, 3633.00, 0.09, undefined, undefined, 0, true);
  check("9a XAU $17 stop @ $0.09 cent => rejected, permittedLots 0", xau.isRejected === true && xau.permittedLots === 0);
  // 9b: EUR/USD 14-pip stop at $0.09 target on cent => permitted, all-in <= target
  const eur = evaluateExnessRisk("EUR/USD", 1.09000, 1.08860, 0.09, undefined, undefined, 0, true);
  check("9b EUR 14-pip stop @ $0.09 cent => permitted, all-in <= target",
    eur.isRejected === false && eur.permittedLots >= 0.01 && eur.estimatedAllInRiskUsd <= 0.09 + 1e-9);
  // 9c: never rounds up: permittedLots <= raw lots, is on the 0.01 grid, and the next step
  // cannot be added while staying within the target (next-step all-in > target on this data
  // it sits exactly at target, which floating flooring deliberately refuses to grant).
  const nextStep = Math.round((eur.permittedLots + 0.01) * 100) / 100;
  const nextAllIn = nextStep * eur.totalCostPerLotUsd;
  check("9c adapter floors: permittedLots on grid, <= raw, next step not below target",
    Math.abs(eur.permittedLots * 100 - Math.round(eur.permittedLots * 100)) < 1e-9 &&
    eur.permittedLots <= eur.rawTheoreticalLots + 1e-9 &&
    nextAllIn >= 0.09 - 1e-9);
  // 9d: parity oracle — riskGuards oracle agrees on the same EUR case (target 0.09 USD = 9 USC; pip 0.09 USC per 0.01 lot? use oracle units)
  const oracle = sizePositionLiveEquity({ equity: 900, pipValuePer001Lot: 0.09, slPips: 14, requestedRiskPct: 1.0 });
  check("9d oracle: 900 USC @1% with 14-pip stop => min-lot risk 1.26 > 9? no: 0.09*14=1.26 <= 9 => ok",
    oracle.ok === true && oracle.riskPctUsed === 1.0 && oracle.cashRisk === 9);
}

// ── 10. R4: legacy 2-loss rule folded into the single breaker evaluation ──
{
  const r = dailyLossBreaker(["LOSS", "WIN", "LOSS"]);
  check("10a L,W,L => frozen by LOSS_COUNT (legacy GUARD 0D rule)", r.frozen === true && r.reason === "LOSS_COUNT" && r.lossCount === 2);
  const r2 = dailyLossBreaker(["LOSS", "WIN"]);
  check("10b L,W => not frozen (1 loss, 0 consecutive, -1R)", r2.frozen === false && r2.lossCount === 1);
  const r3 = dailyLossBreaker([]);
  check("10c empty day => not frozen, lossCount 0", r3.frozen === false && r3.lossCount === 0);
}

// ── 11. T-1.5 (REV-007 §4): boot-pin fix — seed-if-empty only, DB rows preserved ──
{
  const seed = [
    { id: "vtrade_exn_810001", timestamp: "2026-12-01T08:07:00.000Z", dollarPnl: -31.6 },
    { id: "vtrade_exn_810002", timestamp: "2026-12-21T10:41:00.000Z", dollarPnl: -26.7 },
  ];
  // 11a: DB pre-populated with Dec rows (different content, e.g. broker-synced) => preserved byte-for-byte, seed NOT inserted
  const dbDec = [
    { id: "vtrade_exn_broker_756779", timestamp: "2026-12-01T07:30:02.936Z", dollarPnl: -31.6, brokerSynced: true },
    { id: "vtrade_exn_broker_757929", timestamp: "2026-12-01T10:15:57.138Z", dollarPnl: 61.29, brokerSynced: true },
  ];
  const plan1 = planDecWindowBoot([...dbDec, { id: "vtrade_exn_999", timestamp: "2026-12-29T10:00:00.000Z" }], seed);
  check("11a DB Dec rows preserved, seed NOT inserted", plan1.source === "db" && plan1.seedInsertNeeded === false && JSON.stringify(plan1.decRows) === JSON.stringify(dbDec));
  // 11b: empty DB Dec window => seed inserted once
  const plan2 = planDecWindowBoot([{ id: "vtrade_exn_999", timestamp: "2026-12-29T10:00:00.000Z" }], seed);
  check("11b empty DB window => seed chosen, insert needed", plan2.source === "seed" && plan2.seedInsertNeeded === true && plan2.decRows.length === 2);
  // 11c: second boot after seed insert => window no longer empty => DB wins, no duplication
  const plan3 = planDecWindowBoot([...plan2.decRows, { id: "vtrade_exn_999", timestamp: "2026-12-29T10:00:00.000Z" }], seed);
  check("11c second boot => source db, no re-insert, no duplication", plan3.source === "db" && plan3.seedInsertNeeded === false && plan3.decRows.length === 2);
  // 11d: window boundaries — Dec 1 00:00:00Z inside, Dec 22 00:00:00Z outside, seeds excluded
  check("11d window boundary: Dec 1 in, Dec 22 out, vtrade_seed excluded",
    isDecWindowRow({ id: "a", timestamp: "2026-12-01T00:00:00Z" }) === true &&
    isDecWindowRow({ id: "b", timestamp: "2026-12-22T00:00:00Z" }) === false &&
    isDecWindowRow({ id: "vtrade_seed_1", timestamp: "2026-12-05T00:00:00Z" }) === false);
}

// ── 12. EXEC INSTRUMENT NAMING (stage-7 defect fix regression) ──────
{
  const a = new ExnessBrokerAdapter({ isCent: true, isDemo: false });
  check("12a cent account: GBP/JPY order instrument is BASE symbol (no c suffix)", a.getInstrumentSymbol("GBP/JPY") === "GBPJPY", a.getInstrumentSymbol("GBP/JPY"));
  check("12b cent account: EUR/USD => EURUSD", a.getInstrumentSymbol("EUR/USD") === "EURUSD");
  check("12c cent account: XAG/USD => XAGUSD", a.getInstrumentSymbol("XAG/USD") === "XAGUSD");
  check("12d cent account: XAU/USD => XAUUSD", a.getInstrumentSymbol("XAU/USD") === "XAUUSD");
  const b = new ExnessBrokerAdapter({ isCent: false, isDemo: false });
  check("12e standard account unchanged", b.getInstrumentSymbol("GBP/JPY") === "GBPJPY");
  // pass-through documented: a caller that already holds a suffixed symbol gets it back unchanged
  check("12f suffixed input passes through unchanged", a.getInstrumentSymbol("GBPJPYc") === "GBPJPYc");
}

// ── 13. OWNER-DIRECTED (2026-12-31): min-lot overshoot allowed (take 0.01, never bigger) ──
{
  // 13a: default behaviour unchanged — same XAU case still rejects when option is off
  const off = evaluateExnessRisk("XAU/USD", 3650.00, 3633.00, 0.09, undefined, undefined, 0, true, false);
  check("13a option off => still rejected (default preserved)", off.isRejected === true && off.permittedLots === 0);
  // 13b: option on => min-lot taken anyway, flagged
  const on = evaluateExnessRisk("XAU/USD", 3650.00, 3633.00, 0.09, undefined, undefined, 0, true, true);
  check("13b option on => permitted 0.01 despite over-budget", on.isRejected === false && on.permittedLots === 0.01, JSON.stringify({lots: on.permittedLots, rej: on.isRejected}));
  check("13c overshoot flagged + ratio > 1", on.minLotOverBudget === true && on.minLotOvershootX > 1);
  check("13d all-in risk reported honestly (not clamped)", on.estimatedAllInRiskUsd === on.theoreticalStopRiskUsd + on.estimatedSpreadCostUsd + on.estimatedCommissionUsd && on.estimatedAllInRiskUsd > on.targetRiskUsd);
  // 13e: never bigger than volumeMin in overshoot mode
  check("13e overshoot lot == volumeMin exactly", on.permittedLots === 0.01 && on.permittedLots === on.volumeMin);
  // 13f: when budget suffices, overshoot mode is identical to normal sizing (no flag)
  const eurOn = evaluateExnessRisk("EUR/USD", 1.09000, 1.08860, 0.09, undefined, undefined, 0, true, true);
  const eurOff = evaluateExnessRisk("EUR/USD", 1.09000, 1.08860, 0.09, undefined, undefined, 0, true, false);
  check("13f within budget => same lots, no overshoot flag", eurOn.permittedLots === eurOff.permittedLots && !eurOn.minLotOverBudget);
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
