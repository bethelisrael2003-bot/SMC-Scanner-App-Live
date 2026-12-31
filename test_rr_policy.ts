/**
 * test_rr_policy.ts — OWNER DIRECTIVE 1:2 tests (2026-12-31, "both" option).
 *  A. anchorTpAtMinRr: TP is always >= 2R from the ACTUAL fill; never tightens
 *  B. structuralRrCheck: setup refused when structure can't reach 2R
 *  C. breakEvenTriggerPrice: BE at +1R
 *  D. the exact 2026-12-31 trade geometry (977658) as a worked example
 *
 * Run: npx tsx test_rr_policy.ts
 */
import { anchorTpAtMinRr, structuralRrCheck, declaredCeilings, breakEvenTriggerPrice, realizedR, MIN_RR_FLOOR, compensateTpForFill, computeRrDivergence, slIsValidForDirection } from "./rrPolicy";

let passed = 0, failed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

console.log("=== owner directive 1:2 R:R policy tests ===");

// ── A. TP anchoring at >= 2R from the fill ──
{
  // BUY, structural TP is only 1.001R → floor must lift it to 2R
  const r = anchorTpAtMinRr({ direction: "BUY", entry: 3555.195, sl: 3536.09, structuralTp: 3574.32, precision: 2 });
  check("A1 the 977658 geometry (1.001R) is lifted to exactly 2R", r.tp === 3593.41, `tp=${r.tp}`);
  check("A1b rr reported 2.0", r.rr === 2.0 || r.rr === MIN_RR_FLOOR);
  check("A2 note describes exact placement incl. prior TP", /exact 2\.0R placement/.test(r.note), r.note);

  // REV-053 §3: placement is EXACT 2R regardless of an existing further structural TP
  const ok = anchorTpAtMinRr({ direction: "BUY", entry: 100, sl: 99, structuralTp: 102.5, precision: 5 });
  check("A3 exact 2R placement even when prior TP was 2.5R", ok.tp === 102 && ok.rr === 2, `tp=${ok.tp} rr=${ok.rr}`);

  // SELL mirror
  const s = anchorTpAtMinRr({ direction: "SELL", entry: 100, sl: 101, structuralTp: 99.2, precision: 5 });
  check("A4 SELL floor = entry - 2*risk", s.tp === 98, `tp=${s.tp}`);
  const s2 = anchorTpAtMinRr({ direction: "SELL", entry: 100, sl: 101, structuralTp: 97.5, precision: 5 });
  check("A5 SELL exact 2R placement (prior 2.5R replaced)", s2.tp === 98 && s2.rr === 2);

  // no structural TP → pure floor
  const n = anchorTpAtMinRr({ direction: "BUY", entry: 50, sl: 49, precision: 5 });
  check("A6 missing structural TP → exact 2R 52", n.tp === 52 && n.rr === 2);

  // degenerate: zero risk distance → no change, no crash
  const z = anchorTpAtMinRr({ direction: "BUY", entry: 50, sl: 50, structuralTp: 55 });
  check("A7 zero risk → entry returned with rr 0 (no crash)", z.rr === 0 && z.tp === 50);
}

// ── B. structural gate: refuse setups that cannot reach 2R ──
{
  // 977658: ceiling = today's R1 3590.29 → 1.84R < 2R → WOULD HAVE BEEN SKIPPED
  const g = structuralRrCheck({ direction: "BUY", entry: 3555.195, sl: 3536.09, ceiling: 3590.29 });
  check("B1 the live trade's structure (R1 1.84R) fails the 2R gate", g.ok === false, JSON.stringify(g));
  check("B1b achievableRr reported 1.84", g.achievableRr === 1.84, `${g.achievableRr}`);

  // 2R exactly = pass (>= floor)
  const p = structuralRrCheck({ direction: "BUY", entry: 100, sl: 99, ceiling: 102 });
  check("B2 ceiling exactly 2R passes", p.ok === true && p.achievableRr === 2);

  // prior-day R2 3595.16 → 2.09R → pass
  const p2 = structuralRrCheck({ direction: "BUY", entry: 3555.195, sl: 3536.09, ceiling: 3595.16 });
  check("B3 ceiling at prior-day R2 (2.09R) passes", p2.ok === true);

  // SELL mirror
  const s = structuralRrCheck({ direction: "SELL", entry: 100, sl: 101, ceiling: 98.5 });
  check("B4 SELL ceiling 1.5R fails", s.ok === false);
  const s2 = structuralRrCheck({ direction: "SELL", entry: 100, sl: 101, ceiling: 97 });
  check("B5 SELL ceiling 3R passes", s2.ok === true);

  // no ceiling → fail closed
  const nc = structuralRrCheck({ direction: "BUY", entry: 100, sl: 99, ceiling: null });
  check("B6 no ceiling → fails closed", nc.ok === false);
  check("B7 zero risk → fails closed", structuralRrCheck({ direction: "BUY", entry: 100, sl: 100, ceiling: 110 }).ok === false);
}

// ── C. break-even at +1R ──
{
  check("C1 BUY BE trigger = entry + risk", breakEvenTriggerPrice({ direction: "BUY", entry: 3555.195, sl: 3536.09 }) === 3574.30);
  check("C2 SELL BE trigger = entry - risk", breakEvenTriggerPrice({ direction: "SELL", entry: 100, sl: 101 }) === 99);
  check("C3 zero risk → null", breakEvenTriggerPrice({ direction: "BUY", entry: 1, sl: 1 }) === null);
}

// ── D. realized R maths ──
{
  check("D1 BUY full 2R win ~ +2R (tick-rounded TP rounds up)", Math.abs(realizedR("BUY", 3555.195, 3536.09, 3593.41) - 2) < 0.01);
  check("D2 BUY stop out = -1R", realizedR("BUY", 3555.195, 3536.09, 3536.09) === -1);
  check("D3 current 1R TP = +1R", Math.abs(realizedR("BUY", 3555.195, 3536.09, 3574.32) - 1.001) < 0.01);
  check("D4 SELL 2R win", Math.abs(realizedR("SELL", 100, 101, 98) - 2) < 1e-9);
}

// ── E. declared ceiling set (REV-052 §2.2) ──
{
  // 977658 replay at ~11:40Z Dec 31: prior day Dec 30 H 3572.83 L 3513.47 C 3521.10
  // D1 pivots: P=(H+L+C)/3=3535.80; R1=2P-L=3558.13; R2=P+(H-L)=3595.16
  const d1 = [
    { high: 3600, low: 3550, close: 3570, time: "2026-12-29T00:00:00Z" },
    { high: 3572.83, low: 3513.47, close: 3521.10, time: "2026-12-30T00:00:00Z" },
    { high: 3579.58, low: 3508.94, close: 3560.32, time: "2026-12-31T00:00:00Z" }, // today (forming) → must be skipped
  ];
  const h1: any[] = [];
  for (let i = 0; i < 25; i++) h1.push({ high: 3565 + i * 0.1, low: 3550, close: 3560 });
  h1.push({ high: 9999, low: 1, close: 5000 }); // forming bar — must be excluded from the 20-bar extreme
  const c = declaredCeilings({ direction: "BUY", entry: 3555.195, d1, h1, nowMs: new Date("2026-12-31T11:40:00Z").getTime() });
  check("E1 BUY ceiling uses prior COMPLETED day (not today's forming bar)", c.label === "D1_R2", `${c.label} ${c.ceiling}`);
  check("E2 ceiling = prior-day R2 3595.16", Math.abs((c.ceiling ?? 0) - 3595.16) < 0.01, `${c.ceiling}`);
  const g = structuralRrCheck({ direction: "BUY", entry: 3555.195, sl: 3536.09, ceiling: c.ceiling });
  check("E3 with R2 ceiling the 977658 entry PASSES the 2R gate (2.09R)", g.ok === true && g.achievableRr === 2.09, JSON.stringify(g));

  // with ONLY the R1 pivot reachable (a day where R2 is too far) the gate must fail
  const c1 = declaredCeilings({ direction: "BUY", entry: 3555.195, d1: d1.slice(0, 2), h1: [], nowMs: new Date("2026-12-31T11:40:00Z").getTime() });
  check("E4a BUY only pivots → furthest is R2 (labelled)", c1.label === "D1_R2");
  // now simulate a low ceiling: flat prior day, price just above entry
  const flatDay = [
    { high: 100.5, low: 99.5, close: 100, time: "2026-12-30T00:00:00Z" },
    { high: 100.5, low: 99.5, close: 100, time: "2026-12-31T00:00:00Z" },
  ];
  const c2 = declaredCeilings({ direction: "BUY", entry: 101.0, d1: flatDay, h1: [], nowMs: new Date("2026-12-31T11:40:00Z").getTime() });
  // all declared levels (R1=101.0, R2=101.5) — R2=101.5 is above entry → ceiling 101.5
  const g2 = structuralRrCheck({ direction: "BUY", entry: 101.0, sl: 100.0, ceiling: c2.ceiling });
  check("E4b flat prior day → ceiling is R2 101.5 → 0.5R → gate FAILS", g2.ok === false, JSON.stringify({c2, g2}));

  // SELL mirror uses S1/S2
  const cS = declaredCeilings({ direction: "SELL", entry: 3555.195, d1, h1: [], nowMs: new Date("2026-12-31T11:40:00Z").getTime() });
  check("E5 SELL uses S1/S2 labels", cS.label === "D1_S2" || cS.label === "D1_S1", cS.label);
  const P = 3535.80, S2 = P - (3572.83 - 3513.47);
  check("E6 SELL ceiling = prior-day S2 3476.44", Math.abs((cS.ceiling ?? 0) - S2) < 0.01, `${cS.ceiling} vs ${S2}`);

  // the H1 20-bar extreme can bind when pivots are missing
  const cH = declaredCeilings({ direction: "BUY", entry: 3555.195, d1: [], h1, nowMs: new Date("2026-12-31T11:40:00Z").getTime() });
  check("E7 H1_20_HIGH used when no pivots (forming bar excluded)", cH.label === "H1_20_HIGH" && cH.ceiling! < 9999, `${cH.label} ${cH.ceiling}`);
  // nothing above entry → null ceiling → gate fails closed
  const cN = declaredCeilings({ direction: "BUY", entry: 99999, d1, h1, nowMs: new Date("2026-12-31T11:40:00Z").getTime() });
  check("E8 no declared level beyond entry → null ceiling → gate fails closed", cN.ceiling === null && structuralRrCheck({ direction: "BUY", entry: 99999, sl: 99998, ceiling: cN.ceiling }).ok === false);
}

// ── F. REV-056 §2 post-fill TP compensation ──
{
  // F1 — the exact 2026-12-31 EUR/USD deal 978955 geometry:
  // anchored from signal quote 1.05777 → TP 1.06155; broker filled 1.05783;
  // realized distance was 1.908R. Compensation must lift TP to 1.06173 (2.0R from fill).
  const eur = compensateTpForFill({ direction: "BUY", fill: 1.05783, sl: 1.05588, placedTp: 1.06155, precision: 5 });
  check("F1 978955 geometry: 1.908R is detected and lifted to exact 2R from the fill",
    eur.changed === true && eur.tp === 1.06173, JSON.stringify(eur));
  check("F1b realizedRr reported 1.908", Math.abs(eur.realizedRr - 1.908) < 0.002, String(eur.realizedRr));

  // F2 — a TP already >= 2R from the fill is never touched (no churn)
  const ok = compensateTpForFill({ direction: "BUY", fill: 1.05783, sl: 1.05588, placedTp: 1.06173, precision: 5 });
  check("F2 already-2R TP → changed=false, tp unchanged", ok.changed === false && ok.tp === 1.06173, JSON.stringify(ok));

  // F3 — tolerance: half a tick shave must NOT trigger a rewrite
  const edge = compensateTpForFill({ direction: "BUY", fill: 1.05783, sl: 1.05588, placedTp: 1.0617285, precision: 5 });
  check("F3 half-tick tolerance: 1.99999R+ treated as 2R (no churn)", edge.changed === false, JSON.stringify(edge));

  // F4 — SELL mirror
  const sell = compensateTpForFill({ direction: "SELL", fill: 100.02, sl: 101.02, placedTp: 98.03, precision: 5 });
  // risk=1.0; placedTp realizes (100.02-98.03)/1 = 1.99R < 2 → corrected 100.02 - 2 = 98.02
  check("F4 SELL: 1.99R lifted to exact 2R (98.02)", sell.changed === true && sell.tp === 98.02, JSON.stringify(sell));

  // F5 — invalid inputs are inert
  const bad = compensateTpForFill({ direction: "BUY", fill: 1.05783, sl: 1.05783, placedTp: 1.06155 });
  check("F5 zero risk → invalid-input, no change", bad.changed === false && bad.note === "invalid-input", JSON.stringify(bad));

  // F6 — a favorable fill (price improved) needs no change and reports > 2R
  const fav = compensateTpForFill({ direction: "BUY", fill: 1.05773, sl: 1.05588, placedTp: 1.06155, precision: 5 });
  check("F6 favorable fill → already >= 2R, no change", fav.changed === false && fav.realizedRr >= 2, JSON.stringify(fav));
}

// ── G. REV-064 T-3.3b: Gate-R vs Anchor-R divergence (log-only) ──
{
  // G1 — no widening: gate sl == anchor sl → divergence 0, widened false
  const same = computeRrDivergence({ direction: "BUY", entry: 1.05783, gateSl: 1.05588, anchorSl: 1.05588 });
  check("G1 gate==anchor → divergence 0%, not widened", same.divergence_pct === 0 && same.widened === false, JSON.stringify(same));

  // G2 — REV-059 worked case: EUR raw stop 0.0008 widened to floor 0.00160 → factor 2.0
  const widened = computeRrDivergence({ direction: "BUY", entry: 1.10000, gateSl: 1.09920, anchorSl: 1.09840 });
  check("G2 widened 0.0008→0.0016: anchor_risk 2× gate_risk, divergence +100%", widened.widened === true && widened.divergence_pct === 100 && widened.gate_risk === 0.0008 && widened.anchor_risk === 0.0016, JSON.stringify(widened));

  // G3 — SELL mirror: widened stop above entry
  const sell = computeRrDivergence({ direction: "SELL", entry: 43.113, gateSl: 43.313, anchorSl: 43.613 });
  check("G3 SELL widened: anchor_risk 0.5 vs gate 0.2 → +150%", sell.widened === true && sell.divergence_pct === 150 && sell.gate_risk === 0.2 && sell.anchor_risk === 0.5, JSON.stringify(sell));

  // G4 — anchor risk smaller than gate risk (impossible path) → 0, not widened
  const narrower = computeRrDivergence({ direction: "BUY", entry: 1.1, gateSl: 1.09, anchorSl: 1.095 });
  check("G4 anchor risk < gate risk → 0 divergence, not widened", narrower.divergence_pct === 0 && narrower.widened === false, JSON.stringify(narrower));

  // G5 — invalid basis (sl on wrong side of entry) → nulls, no crash
  const bad = computeRrDivergence({ direction: "BUY", entry: 1.1, gateSl: 1.2, anchorSl: 1.09 });
  check("G5 gate sl above BUY entry → gate_risk null, divergence null", bad.gate_risk === null && bad.divergence_pct === null, JSON.stringify(bad));
}

// ── H. REV-064 F-1a ext: SL side-assertion before any amend ──
{
  check("H1 BUY sl below fill → ok", slIsValidForDirection("BUY", 1.05783, 1.05588).ok === true);
  check("H2 BUY sl above fill → blocked", slIsValidForDirection("BUY", 1.05783, 1.06).ok === false);
  check("H3 BUY sl == fill → blocked", slIsValidForDirection("BUY", 1.05783, 1.05783).ok === false);
  check("H4 SELL sl above fill → ok", slIsValidForDirection("SELL", 43.113, 43.67).ok === true);
  check("H5 SELL sl below fill → blocked", slIsValidForDirection("SELL", 43.113, 42.5).ok === false);
  check("H6 sl <= 0 → blocked", slIsValidForDirection("BUY", 1.05783, 0).ok === false && slIsValidForDirection("BUY", 1.05783, -1).ok === false);
  check("H7 invalid fill → blocked", slIsValidForDirection("BUY", 0, 1).ok === false && slIsValidForDirection("BUY", NaN, 1).ok === false);
  // H8 — the actual 978955 amend would have passed: stopLossPrice 1.05588 vs fill 1.05783
  check("H8 978955 amend SL check passes (1.05588 < fill 1.05783)", slIsValidForDirection("BUY", 1.05783, 1.05588).ok === true);
  // H9 — the XAG 979442 amend: SELL fill 43.113, sl 43.67 → valid
  check("H9 979442 amend SL check passes (43.67 > fill 43.113)", slIsValidForDirection("SELL", 43.113, 43.67).ok === true);
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
