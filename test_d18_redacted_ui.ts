/**
 * test_d18_redacted_ui.ts — D18 (REV-088, HIGH UI truth-of-record) regression suite.
 *
 * After SEC-002 read-auth (boot 15) the anonymous /api/capital/status tier carries NO
 * balance/equity/startingDeposit. The pre-fix UI silently substituted 1,200 (the starting
 * deposit) via `capitalStatus?.balance ?? 1200.00` and rendered it as the LIVE balance.
 *
 * This suite asserts (a) the pure visibility helpers, (b) no fabricated money constants
 * remain in the render-path source, and (c) server-side rendered components given a
 * redacted payload contain NO invented number and DO contain the explicit hidden state.
 */
import * as fs from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { isBalanceHidden, hasLiveBalance, BALANCE_HIDDEN_SHORT, BALANCE_HIDDEN_LABEL } from "./src/components/v2/balanceVisibility";
import { AnalyticsDashboard } from "./src/components/v2/AnalyticsDashboard";
import { TradeHistory } from "./src/components/v2/TradeHistory";
import { PositionSizer } from "./src/components/v2/PositionSizer";
import { SettingsDashboard } from "./src/components/v2/SettingsDashboard";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

// ── A. pure visibility helpers ───────────────────────────────────────────────
check("D18-1 redacted:true → hidden", isBalanceHidden({ redacted: true, accountId: "****6770" }) === true);
check("D18-2 missing balance → hidden", isBalanceHidden({ accountType: "cent" } as any) === true);
check("D18-3 null/undefined status → hidden (not yet loaded)", isBalanceHidden(null) === true && isBalanceHidden(undefined) === true);
check("D18-4 real numeric balance → visible", isBalanceHidden({ balance: 953.06, equity: 953.06, startingDeposit: 1200 }) === false && hasLiveBalance({ balance: 953.06 }) === true);
check("D18-5 redacted:true wins even if balance were present", isBalanceHidden({ redacted: true, balance: 953.06 }) === true);

// ── B. source scan: fabricated constants gone from the render path ──────────
const apex = fs.readFileSync("./src/components/v2/ApexQuantApp.tsx", "utf-8");
const analytics = fs.readFileSync("./src/components/v2/AnalyticsDashboard.tsx", "utf-8");
const sizer = fs.readFileSync("./src/components/v2/PositionSizer.tsx", "utf-8");
const settings = fs.readFileSync("./src/components/v2/SettingsDashboard.tsx", "utf-8");
const history = fs.readFileSync("./src/components/v2/TradeHistory.tsx", "utf-8");
const lpw = fs.readFileSync("./src/components/v2/views/LivePositionWorkstationView.tsx", "utf-8");

check("D18-6 ApexQuantApp: no `?? 1200.00` balance fabrication", !/capitalStatus\?\.balance \?\? 1200/.test(apex));
check("D18-7 ApexQuantApp: no `startingDeposit ?? 1200` fabrication", !/startingDeposit \?\? 1200/.test(apex));
check("D18-8 PositionSizer: no fabricated `|| 500.0` portfolio", !/accountBalance \|\| 500\.0/.test(sizer) && !/accountBalance = 500\.0/.test(sizer));
check("D18-9 SettingsDashboard: no fabricated 898.96 default balance", !/brokerBalance = 898\.96/.test(settings));
check("D18-10 LivePositionWorkstationView: no fabricated 10873.67 default", !/accountBalance = 10873\.67/.test(lpw));
check("D18-11 TradeHistory: no hard-coded '1,200.00 USC' balance line", !/1,200\.00 USC/.test(history));
check("D18-12 AnalyticsDashboard: no hard-coded '1,200 USC Baseline'", !/1,200 USC Baseline/.test(analytics));
check("D18-13 AnalyticsDashboard: no fabricated 12.00 baseline default", !/baselineDeposit = 12\.00/.test(analytics));
check("D18-14 ApexQuantApp owner-login affordance present (ensureAdminSecret refetch handler)", apex.includes("handleOwnerLogin") && apex.includes("ensureAdminSecret()"));

// ── C. SSR render with a redacted payload: NO invented numbers, hidden state present ──
const REDACTED_MARKERS = ["1,200", "1200", "953", "898.96", "10873.67", "$500.00", "500.0"];
function assertNoFabrication(label: string, html: string, extraAllowed: string[] = []) {
  const found = REDACTED_MARKERS.filter((m) => html.includes(m) && !extraAllowed.includes(m));
  check(`${label}: no fabricated balance numbers in rendered HTML`, found.length === 0, `found: ${found.join(", ")}`);
}

// AnalyticsDashboard with the redacted (null) balance
const analyticsHtml = renderToStaticMarkup(
  React.createElement(AnalyticsDashboard, {
    currentBalance: null,
    baselineDeposit: null,
    winRate: 54.7,
    totalWins: 47,
    totalLosses: 33,
    totalNetR: 0,
    profitFactor: 1,
    equityCurve: [],
    pairStats: [],
  })
);
assertNoFabrication("D18-15 AnalyticsDashboard(redacted)", analyticsHtml);
check("D18-16 AnalyticsDashboard shows hidden state (no numeric balance value)", /Hidden/i.test(analyticsHtml) && analyticsHtml.includes("owner login required"));

// TradeHistory with redacted startingDeposit
const historyHtml = renderToStaticMarkup(
  React.createElement(TradeHistory, { trades: [], startingDeposit: null })
);
assertNoFabrication("D18-17 TradeHistory(redacted)", historyHtml);
check("D18-18 TradeHistory shows hidden state note", /hidden/i.test(historyHtml) && historyHtml.includes("owner login required"));

// PositionSizer with no account balance
const sizerHtml = renderToStaticMarkup(
  React.createElement(PositionSizer, {
    profiles: [{ pair: "EUR/USD", name: "Euro", category: "fx", epic: "EURUSD", pipSize: 0.0001, defaultSl: 30, spreadThreshold: 2 } as any],
    selectedIndex: 0,
    onSelectIndex: () => {},
    accountBalance: null,
  })
);
check("D18-19 PositionSizer(redacted) renders hidden risk % (not a fabricated portfolio)", sizerHtml.includes("Hidden") && !/of Portfolio/.test(sizerHtml));

// SettingsDashboard with no balance
const settingsHtml = renderToStaticMarkup(
  React.createElement(SettingsDashboard, {
    brokerAccount: "—",
    brokerBalance: null,
    spreadArmorPairs: [],
    soundEnabled: false,
    onToggleSound: () => {},
  })
);
assertNoFabrication("D18-20 SettingsDashboard(redacted)", settingsHtml);
check("D18-21 SettingsDashboard shows hidden equity label", settingsHtml.includes(BALANCE_HIDDEN_LABEL));

// ── D. authenticated payload still renders real numbers (no regression) ──────
const authedHtml = renderToStaticMarkup(
  React.createElement(AnalyticsDashboard, {
    currentBalance: 953.06,
    baselineDeposit: 1200,
    winRate: 54.7,
    totalWins: 47,
    totalLosses: 33,
    totalNetR: 0,
    profitFactor: 1,
    equityCurve: [],
    pairStats: [],
  })
);
check("D18-22 authenticated payload renders the real balance ($953.06)", authedHtml.includes("$953.06"));
check("D18-23 authenticated payload does NOT show the hidden label", !authedHtml.includes("owner login required"));

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
