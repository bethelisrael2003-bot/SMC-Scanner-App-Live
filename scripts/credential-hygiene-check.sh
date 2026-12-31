#!/usr/bin/env bash
# ── APEX SMC credential-hygiene gate (REV-063 F-1c, Builder AI 2026-12-31) ───
# Permanent rule: NO migration bundle, archive, or commit may contain .ssh/,
# .env* files, keystores, or credential manifests.
#
# Usage:
#   scripts/credential-hygiene-check.sh                 # check the working tree (git ls-files)
#   scripts/credential-hygiene-check.sh /path/to/bundle # check a directory about to be archived/uploaded
#   scripts/credential-hygiene-check.sh /path/archive.tar.gz  # check an archive listing (tar tzf / unzip -l)
#
# Exit 0 = clean. Exit 1 = forbidden material found (prints only paths, NEVER values).
set -u

TARGET="${1:-}"
fail=0

# Forbidden path patterns (case-insensitive where sensible)
PATTERNS=(
  '(^|/)\.ssh/'
  '(^|/)\.env($|[^/]*$)'          # .env, .env.local, .env.production ...
  '(^|/)id_ed25519$|(^|/)id_rsa$|(^|/)id_ecdsa$'
  '\.pem$|\.key$|\.p12$|\.pfx$|\.keystore$|\.jks$'
  '(^|/)master\.env$'
  '(^|/)MIGRATION_INSTRUCTIONS\.md$'
  '(^|/)credentials?(\.json|\.txt|\.md)?$'
  '(^|/)google-services\.json$'
  '(^|/)\.deploy-tools/'
  '(^|/)deploy-tools-ssh'
)
# Allowed templates (documentation-only, no secret values)
ALLOW=(
  '(^|/)\.env\.example$'
)
# KNOWN LEGACY tracked files awaiting owner action (SEC-001 C4 / REV-063 §3.7) —
# reported, but advisory in working-tree mode so CI is not blocked by a defect
# that only the owner can remove with `git rm --cached`.
LEGACY_PENDING=(
  '(^|/)android/app/smc-scanner-release\.keystore$'
  '(^|/)android/app/google-services\.json$'
)

check_list() {
  local list="$1" label="$2" advisory_mode="${3:-0}"
  local hit=0
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    local skip=0
    for ap in "${ALLOW[@]}"; do echo "$line" | grep -qEi "$ap" && { skip=1; break; }; done
    [ "$skip" -eq 1 ] && continue
    for pat in "${PATTERNS[@]}"; do
      if echo "$line" | grep -qEi "$pat"; then
        local legacy=0
        for lp in "${LEGACY_PENDING[@]}"; do echo "$line" | grep -qEi "$lp" && { legacy=1; break; }; done
        if [ "$legacy" -eq 1 ] && [ "$advisory_mode" = "1" ]; then
          echo "::warning:: CREDENTIAL-HYGIENE (legacy, owner action pending SEC-001 C4): $line"
        else
          echo "::error:: CREDENTIAL-HYGIENE VIOLATION [$label]: $line (matches $pat)"
          fail=1
        fi
        hit=1
        break
      fi
    done
  done <<< "$list"
  if [ "$hit" -eq 0 ]; then echo "✓ credential-hygiene: $label clean ($(echo "$list" | grep -c . ) entries scanned)"; fi
}

if [ -z "$TARGET" ]; then
  # Working tree: everything git tracks or would track. Advisory mode: the two
  # known-legacy Android files are SEC-001 C4 owner-action items, not Builder-fixable.
  LIST=$(git ls-files 2>/dev/null; git ls-files --others --exclude-standard 2>/dev/null | grep -v '^node_modules/')
  check_list "$LIST" "working tree" 1
elif [ -d "$TARGET" ]; then
  LIST=$(cd "$TARGET" && find . -type f | sed 's|^\./||')
  check_list "$LIST" "directory $TARGET"
elif [ -f "$TARGET" ]; then
  case "$TARGET" in
    *.tar.gz|*.tgz) LIST=$(tar tzf "$TARGET" 2>/dev/null) ;;
    *.tar)          LIST=$(tar tf "$TARGET" 2>/dev/null) ;;
    *.zip)          LIST=$(unzip -Z1 "$TARGET" 2>/dev/null) ;;
    *) echo "::error:: unknown archive type: $TARGET"; exit 2 ;;
  esac
  check_list "$LIST" "archive $TARGET"
else
  echo "::error:: target not found: $TARGET"; exit 2
fi

if [ "$fail" -ne 0 ]; then
  echo
  echo "BLOCKED: remove the listed paths from the bundle/commit before archiving or pushing."
  echo "Rule (REV-063 F-1c): migration/deploy bundles must exclude .ssh/, .env*, keystores and credential manifests."
  exit 1
fi
echo "credential-hygiene: PASS"
exit 0
