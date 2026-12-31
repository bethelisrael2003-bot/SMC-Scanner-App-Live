#!/usr/bin/env bash
# ── APEX SMC — required CI test gate (Builder AI, audit item 5) ──────────────
# Runs the deterministic, credential-free suites only.
# A suite passes the gate only if BOTH:
#   (1) it exits 0, AND
#   (2) it prints no FAIL lines (several legacy suites print FAIL but exit 0 —
#       see docs/CI-QUARANTINE.md; the grep guard stops that from slipping by).
#
# QUARANTINED (not run here — see docs/CI-QUARANTINE.md):
#   * classic.test.ts mpr.test.ts asian.test.ts asianFade.test.ts
#     trendSweep.test.ts aggressiveSmc.test.ts   → stale goldens / dataset-dependent
#     (and they print FAIL while exiting 0 — exit code is not trustworthy)
#   * test_exness_migration.ts → 5 environment-dependent FAILs, exits 0
#   * test_position_lifecycle.ts test_demo_trade_event_lifecycle.ts
#     test_regression_screens.ts test_atlas_connection.ts test_live_exness_demo.ts
#     → require live Exness credentials / Mongo (never run in CI; manual only)
set -u

SUITES=(
  test_p0_hydration_types
  test_ledger_dedupe_hotfix
  test_p1_schema_fields
  test_p1b_mutating_gets
  test_rev077_fill_anchored_close
  test_truth_of_record_batch
  test_d11_replay_fixture_mechanism
  test_qa_batch_d5_d7_d8_d9
  test_d1_sim_mode_read_fallback
  test_sec002_read_auth
  test_sec002_remainder_m1_m3_h3
  test_kill_switch
  test_p2_snapshot_cache
  test_apk_workflow_fix
  test_d18_redacted_ui
  test_sec_m5_l5_hardening
  test_rr_policy
  test_ledger_sync_fix
  test_t11_safety_patch
  test_t14_instrumentation
  test_stop_hunt_safeguards
  test_session_aware_cap
  test_escape_hatch_and_proximity_lock
  test_full_position_execution
  test_broker_analytics_separation
  test_exness_deals_sync
  kronos.test
  precision.test
)

fail=0
declare -a results
for s in "${SUITES[@]}"; do
  if [ ! -f "$s.ts" ]; then
    echo "::error:: expected suite $s.ts is missing"
    fail=1
    results+=("$s: MISSING")
    continue
  fi
  out=$(npx tsx "$s.ts" 2>&1)
  code=$?
  fail_lines=$(echo "$out" | grep -cE '^\s*(FAIL|✗)|: FAIL\b|\[FAIL\]')
  last=$(echo "$out" | grep -E "RESULT|passed|Passed" | tail -1 | head -c 80)
  if [ $code -eq 0 ] && [ "$fail_lines" -eq 0 ]; then
    echo "✓ $s — ${last:-ok}"
    results+=("$s: PASS — ${last:-ok}")
  else
    echo "✗ $s — exit $code, FAIL-lines $fail_lines"
    echo "$out" | tail -25
    fail=1
    results+=("$s: FAIL — exit $code, FAIL-lines $fail_lines")
  fi
done

echo
echo "── Summary ──"
printf '%s\n' "${results[@]}"
exit $fail
