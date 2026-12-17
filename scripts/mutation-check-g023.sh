#!/usr/bin/env bash
# `scripts/mutation-check-g023.sh` — prove the g-023 assertions are load-bearing.
#
# The defect: a supervisor session resumed by the host (UI open after restart) never ran the
# plugin's setup, so `brick_report_brick` was missing forever, and re-binding a live Agent skipped
# setup too. The fix adds two idempotent repair entry points keyed on `agent.ctx`:
#
#   A  `bindSupervisor`'s existing-live branch repairs the Agent in place;
#   B  the `agent/created` listener repairs every host-initiated restore.
#
# The mutations below break each half, then break the guarantees that keep the repair safe:
#
#   M1  the agent/created listener no longer repairs                      (B regression — the reported bug)
#   M2  bind no longer repairs an already-live Agent                     (A regression)
#   M3  the per-context idempotency marker is dropped                    (duplicate tool/context/observer)
#   M4  the report tool is registered on the plugin ctx (global)         (③ exclusivity broken)
#   M5  the contract prompt context is never registered                  (⑤ missing)
#   M6  the question observer is never attached                          (⑤ missing)
#
# **The product tree is never modified.** Only copies under a throwaway scratch root are mutated
# and run; the real `host/`, `core/` and `prompts/` are compared by content afterwards.
#
# Usage: bash scripts/mutation-check-g023.sh
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

SCRATCH_ROOT="${TMPDIR:-/tmp}/g023-mutation"
if ! mkdir -p "$SCRATCH_ROOT" 2>/dev/null || [ ! -w "$SCRATCH_ROOT" ]; then
  SCRATCH_ROOT="$REPO/tmp/g023-mutation"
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

SUITES=(host/tests/supervisor-restore.test.ts)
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

# --- M1: the agent/created recovery path is removed (the reported defect) ---------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
      restoreActivation(agent, definitions, activation, grant, log);\n      restoreSupervisorSurface(agent);=>      restoreActivation(agent, definitions, activation, grant, log);
PAIRS
case_run 'M1 agent/created recovery removed' host/index.ts "$P"

# --- M2: bind stops repairing an already-live supervisor --------------------------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
      this.sessionIndex.set(String(sessionId), brick.id);\n      this.ensureSupervisorSurface(existing, brick.id, String(sessionId), context);=>      this.sessionIndex.set(String(sessionId), brick.id);
PAIRS
case_run 'M2 live-bind repair removed' host/orchestrator.ts "$P"

# --- M3: per-context idempotency marker dropped -----------------------------------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
    let state = supervisorSurfaceStates.get(agentCtx);\n    if (state === undefined) {\n      state = { report: false, contract: false, observer: false };\n      supervisorSurfaceStates.set(agentCtx, state);\n    }=>    const state = { report: false, contract: false, observer: false };
PAIRS
case_run 'M3 idempotency marker dropped' host/orchestrator.ts "$P"

# --- M4: report tool registered globally instead of on the agent scope ------------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
      const tools = agentCtx.get('tools') as ToolsService | undefined;=>      const tools = this.deps.ctx.get('tools') as ToolsService | undefined;
PAIRS
case_run 'M4 report tool registered globally' host/orchestrator.ts "$P"

# --- M5: contract context never registered ----------------------------------------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
    if (!state.contract) {=>    if (false && !state.contract) {
PAIRS
case_run 'M5 contract context never registered' host/orchestrator.ts "$P"

# --- M6: question observer never attached -----------------------------------------------------
P="$(pairs)"; cat >"$P" <<'PAIRS'
    if (typeof agentCtx.on !== 'function') return false;=>    return false;
PAIRS
case_run 'M6 question observer never attached' host/orchestrator.ts "$P"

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
[ "$survived" -eq 0 ] && [ "$failed_setup" -eq 0 ] && [ "$killed" -ge 6 ] && [ "$touched" = "0" ]
