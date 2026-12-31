/**
 * test_rr_policy.ts — OWNER DIRECTIVE 1:2 tests (2026-12-31, "both" option).
 *  A. anchorTpAtMinRr: TP is always >= 2R from the ACTUAL fill; never tightens
 *  B. structuralRrCheck: setup refused when structure can't reach 2R
 *  C. breakEvenTriggerPrice: BE at +1R
 *  D. the exact 2026-12-31 trade geometry (977658) as a worked example
 *
 * Run: npx tsx test_rr_policy.ts
 */
import { anchorTpAtMinRr, structuralRrCheck, breakEvenTriggerPrice, realizedR, MIN_RR_FLOOR } from "./rrPolicy";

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
  check("A2 note names the floor application", /floor applied/.test(r.note), r.note);

  // BUY with a structural TP already >= 2R → kept as-is
  const ok = anchorTpAtMinRr({ direction: "BUY", entry: 100, sl: 99, structuralTp: 102.5, precision: 5 });
  check("A3 structural TP >= 2R kept untouched", ok.tp === 102.5 && ok.rr === 2.5, `tp=${ok.tp} rr=${ok.rr}`);

  // SELL mirror
  const s = anchorTpAtMinRr({ direction: "SELL", entry: 100, sl: 101, structuralTp: 99.2, precision: 5 });
  check("A4 SELL floor = entry - 2*risk", s.tp === 98, `tp=${s.tp}`);
  const s2 = anchorTpAtMinRr({ direction: "SELL", entry: 100, sl: 101, structuralTp: 97.5, precision: 5 });
  check("A5 SELL structural >= 2R kept", s2.tp === 97.5 && s2.rr === 2.5);

  // no structural TP → pure floor
  const n = anchorTpAtMinRr({ direction: "BUY", entry: 50, sl: 49, precision: 5 });
  check("A6 missing structural TP → floor 52", n.tp === 52 && n.rr === 2);

  // degenerate: zero risk distance → no change, no crash
  const z = anchorTpAtMinRr({ direction: "BUY", entry: 50, sl: 50, structuralTp: 55 });
  check("A7 zero risk → returns structural with rr 0 (no crash)", z.rr === 0 && z.tp === 55);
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

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
