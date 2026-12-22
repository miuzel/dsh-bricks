#!/usr/bin/env bash
# `scripts/mutation-check-g024.sh` — prove the g-024 assertions are load-bearing.
#
# The defect: plugin activation granted the Master tool surface (23 `brick_*` tools + the
# "dsh-bricks-master is loaded" notice) to a session that is no longer `bindings.master_session_id`
# (a superseded old Master A), and a live old Master kept its tools after a new Master claimed.
#
# The mutations below break each half of the fix:
#
#   M1  the master_session_id check in surfaceFor is removed       (old Master is re-granted)
#   M2  onActivate no longer revokes a non-entitled Agent           (superseded Agent keeps tools)
#   M3  revokeStale no longer revokes a non-entitled Agent          (live old Master keeps tools)
#   M4  the claim_master state/changed subscription is dropped      (live revoke never runs)
#   M5  brick_claim_master's exclusivity check is dropped           (a second session overwrites)
#   M6  the in-body isEntitled gate is removed                      (a stale catalogue can execute)
#   M7  grant() no longer filters the report tool out of the registry (supervisor grant aborts)
#   M8  the registry wrapper no longer subscribes lazily created roots (relative-root deploy keeps
#       the old live Master's tools)
#
# **The product tree is never modified.** Only copies under a throwaway scratch root are mutated
# and run; the real `host/`, `core/` and `prompts/` are compared by content afterwards.
#
# Usage: bash scripts/mutation-check-g024.sh
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

SCRATCH_ROOT="${TMPDIR:-/tmp}/g024-mutation"
if ! mkdir -p "$SCRATCH_ROOT" 2>/dev/null || [ ! -w "$SCRATCH_ROOT" ]; then
  SCRATCH_ROOT="$REPO/tmp/g024-mutation"
  mkdir -p "$SCRATCH_ROOT"
fi
SCRATCH="$SCRATCH_ROOT/src"
rm -rf "$SCRATCH"
mkdir -p "$SCRATCH"
cp -R "$REPO/host" "$SCRATCH/host"
cp -R "$REPO/core" "$SCRATCH/core"
cp -R "$REPO/prompts" "$SCRATCH/prompts"
cp "$REPO/tsconfig.json" "$SCRATCH/" 2>/dev/null
[ -d "$REPO/node_modules" ] && ln -s "$REPO/node_modules" "$SCRATCH/node_modules" 2>/dev/null

SUITES=(host/tests/master-roster.test.ts)
killed=0; survived=0; failed_setup=0

apply_pairs() {
  local file="$1" pairs="$2"
  MUT_FILE="$SCRATCH/$file" MUT_PAIRS="$pairs" python3 - <<'PY'
import os, sys
p = os.environ['MUT_FILE']
s = open(p).read()
for lineno, line in enumerate(open(os.environ['MUT_PAIRS'], encoding='utf8'), 1):
    line = line.rstrip('\n')
    if not line or line.startswith('#'):
        continue
    old, sep, new = line.partition('=>')
    if not sep:
        sys.exit(f"line {lineno}: expected OLD=>NEW")
    old = old.encode().decode('unicode_escape')
    new = new.encode().decode('unicode_escape')
    if old not in s:
        sys.exit(f"line {lineno}: anchor missing in {p}: {old[:70]!r}")
    if s.count(old) != 1:
        sys.exit(f"line {lineno}: anchor not unique in {p} ({s.count(old)} occurrences): {old[:70]!r}")
    s = s.replace(old, new, 1)
open(p, 'w').write(s)
PY
}

case_run() {
  local name="$1" file="$2" pairs="$3"
  cp "$SCRATCH/$file" "$SCRATCH/$file.pristine"
  if ! apply_pairs "$file" "$pairs"; then
    echo "SETUP-FAIL $name  (anchor did not apply; the guard this case assumes no longer exists)"
    failed_setup=$((failed_setup + 1))
    cp "$SCRATCH/$file.pristine" "$SCRATCH/$file"
    rm -f "$SCRATCH/$file.pristine"
    return
  fi
  local out; out="$(cd "$SCRATCH" && node --test "${SUITES[@]}" 2>&1)"
  if printf '%s\n' "$out" | grep -q '^ℹ fail 0$'; then
    echo "SURVIVED   $name  (suite stayed green ⇒ assertion is decorative)"
    survived=$((survived + 1))
  else
    echo "KILLED     $name  ($(printf '%s\n' "$out" | grep -E '^ℹ fail ' | head -1))"
    killed=$((killed + 1))
  fi
  cp "$SCRATCH/$file.pristine" "$SCRATCH/$file"
  rm -f "$SCRATCH/$file.pristine"
}

pairs() { mktemp "$SCRATCH_ROOT/pairs-XXXXXX"; }

# --- M1: the master_session_id check is removed (own-root branch always says "Master") -------
P="$(pairs)"; cat >"$P" <<'PAIRS'
      return master === sessionId ? MASTER_TOOL_SURFACE : null;=>      return MASTER_TOOL_SURFACE;
PAIRS
case_run 'M1 master_session_id check removed' host/index.ts "$P"

# --- M2: onActivate no longer revokes a non-entitled Agent -----------------------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
      revoke(agent);\n      if (info.isNew) log(`activation ignored for session ${sessionId} via ${reason}: not the bound master or a supervisor`);=>      if (info.isNew) log(`activation ignored for session ${sessionId} via ${reason}: not the bound master or a supervisor`);
PAIRS
case_run 'M2 onActivate revocation removed' host/index.ts "$P"

# --- M3: revokeStale no longer revokes a non-entitled Agent ----------------------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
    if (panel === null) {\n        if (current.length > 0) {\n          revoke(agent);\n          log(`revoked tools from superseded session ${String(agent.session?.id ?? agent.id ?? '?')}`);=>    if (panel === null) {\n        if (current.length > 0) {\n          log(`revoked tools from superseded session ${String(agent.session?.id ?? agent.id ?? '?')}`);
PAIRS
case_run 'M3 revokeStale revocation removed' host/index.ts "$P"

# --- M4: the claim_master state/changed subscription is dropped -------------------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
        if (event.type === 'state/changed' && event.payload['op'] === 'claim_master') revokeStale();=>        if (false) revokeStale();
PAIRS
case_run 'M4 claim_master subscription dropped' host/index.ts "$P"

# --- M5: brick_claim_master's exclusivity check is dropped ------------------------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
        if (current !== null && current !== sessionId) {=>        if (false && current !== null && current !== sessionId) {
PAIRS
case_run 'M5 claim exclusivity dropped' host/tools.ts "$P"

# --- M6: the in-body isEntitled gate is removed ------------------------------------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
        if (!isEntitled(deps, agent, root.rootDir, spec.name)) {=>        if (false) {
PAIRS
case_run 'M6 isEntitled gate removed' host/tools.ts "$P"

# --- M7: grant() no longer filters the report tool out of the registry ------------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
    hostRegistry?.set(agent, names.filter((name) => name !== REPORT_TOOL_NAME));=>    hostRegistry?.set(agent, names);
PAIRS
case_run 'M7 grant report-tool filter removed' host/index.ts "$P"

# --- M8: lazily created services are not subscribed to claim_master ----------------------------
# The relative-root deployment (root: .dsh-brick-project) creates the repo's service on a session's
# first tool call, after apply() already subscribed the then-existing roots. Dropping the registry
# wrapper's subscription leaves that root unwatched: A keeps its 23 tools after B's claim.
P="$(pairs)"; cat >"$P" <<'PAIRS'
    for (const watch of registryWatchers) watch(created);=>    void registryWatchers;
PAIRS
case_run 'M8 lazy service subscription dropped' host/index.ts "$P"

echo "--- verifying the product tree is untouched"
touched=0
for dir in host core prompts; do
  if ! diff -r "$SCRATCH/$dir" "$REPO/$dir" >/dev/null 2>&1; then
    touched=1
    echo "❌ product tree differs from the pre-run snapshot ($dir):" >&2
    diff -rq "$SCRATCH/$dir" "$REPO/$dir" 2>&1 | sed 's/^/   /' >&2
  fi
done
snapshot_files=$(find "$SCRATCH/host" "$SCRATCH/core" -type f -name '*.ts' | wc -l)
rm -rf "$SCRATCH_ROOT"
echo "killed=$killed survived=$survived setup_failed=$failed_setup"
if [ "$touched" = "0" ]; then
  echo "restore=verified (host/ core/ prompts/ identical to the pre-run snapshot, $snapshot_files source files; every mutation ran only in the removed scratch copy)"
else
  echo "restore=FAILED"
fi
[ "$survived" -eq 0 ] && [ "$failed_setup" -eq 0 ] && [ "$killed" -ge 8 ] && [ "$touched" = "0" ]
