#!/usr/bin/env bash
# `scripts/mutation-check-g022.sh` — prove the g-022 assertions are **load-bearing**.
#
# g-022 made the guide hint builder-only. The defect was a **constant** section text, so the two
# mutations that matter are exactly the two ways the fix can silently regress:
#
#   M1  the provider returns the hint for every session (the master check is dropped) — the shipped
#       bug, verbatim: every subagent in the plugin's own checkout is told it is a Brick Master Repo.
#   M2  the check is written as a constant `true` — a fix that looks like a check but is not one.
#
# A third case pins the *mechanism* rather than the rule: if the plugin went back to a constant
# string, the per-session decision would be impossible and the suite must say so.
#
# **The product tree is never modified.** Only `host/` is copied to a throwaway scratch root and every
# mutation is applied *and run* there, exactly as `mutation-check-g019.sh` does (a restored tree is
# compared by content afterwards; `git diff --quiet` cannot tell a correct restore from a corrupt one
# on a clean tree).
#
# The focused suites need the real host package (the g-022 fact check) and `node_modules` for the
# harness, so both are linked into the scratch copy rather than installed.
#
# Usage: bash scripts/mutation-check-g022.sh
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

SCRATCH_ROOT="${TMPDIR:-/tmp}/g022-mutation"
if ! mkdir -p "$SCRATCH_ROOT" 2>/dev/null || [ ! -w "$SCRATCH_ROOT" ]; then
  SCRATCH_ROOT="$REPO/tmp/g022-mutation"
  mkdir -p "$SCRATCH_ROOT"
fi
SCRATCH="$SCRATCH_ROOT/src"
rm -rf "$SCRATCH"
mkdir -p "$SCRATCH"
cp -R "$REPO/host" "$SCRATCH/host"
cp -R "$REPO/prompts" "$SCRATCH/prompts"
cp "$REPO/tsconfig.json" "$SCRATCH/" 2>/dev/null
[ -d "$REPO/node_modules" ] && ln -s "$REPO/node_modules" "$SCRATCH/node_modules" 2>/dev/null

SUITES=(host/tests/guide-hint.test.ts host/tests/prompt.test.ts)
killed=0; survived=0; failed_setup=0

# apply_pairs <file> <pairs-file>
#   Each non-comment line is `OLD=>NEW` (first separator wins, so NEW may itself contain `=>`).
#   `\t` / `\n` escapes are decoded, so a multi-line anchor fits on one line.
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

# case_run <name> <file> <pairs-file> — mutate inside the scratch copy, run, then restore.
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

# --- M1: the master check is dropped (the shipped bug) ---------------------------------------
# `renderGuideHint` answers with the hint for everyone. Every session in the profile — subagents
# included — is told "this directory is a Brick Master Repo", which is the field report verbatim.
P="$(pairs)"; cat >"$P" <<'PAIRS'
  return isMasterSession(service, context) ? assets.guideHint : '';=>  return assets.guideHint;
PAIRS
case_run 'M1 master check dropped (the hint reaches every session again)' host/prompt.ts "$P"

# --- M2: the decision is written as a constant true ------------------------------------------
# The subtler regression: the call is still there, the answer is not. A suite that only asserted
# "the builder sees it" would stay green; the non-builder cases must carry the proof.
P="$(pairs)"; cat >"$P" <<'PAIRS'
  return isMasterSession(service, context) ? assets.guideHint : '';=>  void isMasterSession(service, context);\n  return true ? assets.guideHint : '';
PAIRS
case_run 'M2 decision constant-true (check present but not load-bearing)' host/prompt.ts "$P"

# --- M3: the mechanism reverts to a constant string ------------------------------------------
# Not a rule mutation but the *shape* mutation: a string cannot depend on the session, so this must
# turn both the plugin-level and the real-host cases red. If it survived, nothing would stop a future
# edit from re-freezing the text and re-introducing the defect silently.
P="$(pairs)"; cat >"$P" <<'PAIRS'
        text: (assembly) => renderGuideHint(serviceOrResolver, assets, assembly),=>        text: assets.guideHint,
PAIRS
case_run 'M3 section text frozen back to a constant string' host/prompt.ts "$P"

# --- M4: an empty hint is padded to a space instead of '' ------------------------------------
# Criterion 5's shell-heading rule: the host appends a never-seen section only when its text is
# non-empty, and trims otherwise. A single space renders blank-looking text that still *commits*, so
# the absence must be exactly `''`. This case proves the empty-string assertions bite.
P="$(pairs)"; cat >"$P" <<'PAIRS'
  return isMasterSession(service, context) ? assets.guideHint : '';=>  return isMasterSession(service, context) ? assets.guideHint : ' ';
PAIRS
case_run 'M4 empty answer padded to a space (blank block instead of nothing)' host/prompt.ts "$P"

echo "--- verifying the product tree is untouched"
touched=0
if ! diff -r "$SCRATCH/host" "$REPO/host" >/dev/null 2>&1; then
  touched=1
  echo "❌ product tree differs from the pre-run snapshot:" >&2
  diff -rq "$SCRATCH/host" "$REPO/host" 2>&1 | sed 's/^/   /' >&2
fi
snapshot_files=$(find "$SCRATCH/host" -type f -name '*.ts' | wc -l)
rm -rf "$SCRATCH_ROOT"
echo "killed=$killed survived=$survived setup_failed=$failed_setup"
if [ "$touched" = "0" ]; then
  echo "restore=verified (host/ identical to the pre-run snapshot, $snapshot_files source files; every mutation ran only in the removed scratch copy)"
else
  echo "restore=FAILED"
fi
[ "$survived" -eq 0 ] && [ "$failed_setup" -eq 0 ] && [ "$killed" -ge 4 ] && [ "$touched" = "0" ]
