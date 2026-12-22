#!/usr/bin/env bash
# `scripts/mutation-check-g019.sh` — prove the g-019 assertions are **load-bearing**.
#
# g-019 fixed a Human Gate that jammed shut: approval used the proposal's *creation* revision as the
# CAS base, so once the blueprint moved on, every pending proposal was permanently un-approvable.
# The fix has three guarantees worth pinning. Each case below breaks exactly one of them, runs the
# focused suite, and requires it to turn RED. A case that stays green means the assertion is
# decorative, so this script exits non-zero.
#
# **The product tree is never modified.** The sources are copied to a throwaway scratch root up
# front and every mutation happens *and runs* inside that copy — not "mutate the working tree, then
# restore it". A restored tree is compared to the snapshot by content anyway, because the classic
# way "mutation testing" quietly corrupts a branch is a failed restore.
#
# Not `git diff --quiet`: on a clean tree a correctly restored file is byte-identical to HEAD, so a
# git-based check reports "clean" whether or not the restore worked and cannot catch the corruption
# it is meant to catch. `diff -r` walks both sides and also notices a file that went missing.
#
# Only `core/` is copied and mutated: every g-019 regression lives in `core/storage.ts` and is caught
# by the core suite, which needs no built `dist/`. Building the host/client bundles would write into
# the working tree, which is exactly what this script promises not to do.
#
# Usage: bash scripts/mutation-check-g019.sh
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

# Scratch lives next to the repo when TMPDIR is unusable (sandboxed runs); it is always removed.
SCRATCH_ROOT="${TMPDIR:-/tmp}/g019-mutation"
if ! mkdir -p "$SCRATCH_ROOT" 2>/dev/null || [ ! -w "$SCRATCH_ROOT" ]; then
  SCRATCH_ROOT="$REPO/tmp/g019-mutation"
  mkdir -p "$SCRATCH_ROOT"
fi
SCRATCH="$SCRATCH_ROOT/src"
rm -rf "$SCRATCH"
mkdir -p "$SCRATCH"
cp -R "$REPO/core" "$SCRATCH/core"
cp "$REPO/tsconfig.json" "$SCRATCH/" 2>/dev/null
[ -d "$REPO/node_modules" ] && ln -s "$REPO/node_modules" "$SCRATCH/node_modules" 2>/dev/null

SUITES=(core/tests/storage.test.ts)
killed=0; survived=0; failed_setup=0

# apply_pairs <name> <file> <pairs-file>
#   Each non-comment line is `OLD=>NEW` (first separator wins, so NEW may itself contain `=>`).
#   `\t` / `\n` escapes are decoded, so a multi-line anchor fits on one line of the file — which is
#   the point: quoting a backtick-and-${…} anchor through shell would have expanded it to nothing
#   and silently mutated a *different* string.
apply_pairs() {
  local name="$1" file="$2" pairs="$3"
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
  if ! apply_pairs "$name" "$file" "$pairs"; then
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

# --- M-base: the shipped bug ---------------------------------------------------------------
# Criterion 1 + 6: approval must use the **current** revision as its CAS base. Reverting to the
# proposal's creation revision is the exact bug — every stale proposal becomes un-approvable and the
# Human Gate jams shut.
P="$(pairs)"; cat >"$P" <<'PAIRS'
baseRevision: current.revision,=>baseRevision: proposal.base_revision,
PAIRS
case_run 'M-base approval CAS uses the proposal base again (the shipped bug)' core/storage.ts "$P"

# --- M1: the no-snapshot guard --------------------------------------------------------------
# A pre-g-019 proposal has no base to diff against; landing its snapshot verbatim on a moved
# blueprint silently deletes everything written since. Removing the guard must make the suite
# notice. If it does not, the constant regression `refuses when stale…` is the only thing between
# the user and data loss — and a test that cannot fail is not standing there at all.
P="$(pairs)"; cat >"$P" <<'PAIRS'
if (proposal.base_snapshot === undefined && proposal.base_revision !== current.revision) {=>if (false) {
PAIRS
case_run 'M1 no-base_snapshot guard removed (verbatim landing is allowed)' core/storage.ts "$P"

# --- M2: the outside kind is dropped again (att-003's block) ---------------------------------
# The conflict message's verb must come from the **outside** change, not the proposal's. Storing
# only `fields` in the map and passing `change.kind` was the reviewed defect: a deletion by other
# work was announced as "changed (fields: title)", quoting a field the outside world never touched.
# Reintroducing it must turn the cross-kind assertions red — while the same-kind ones stay green,
# which is exactly why they never caught it.
P="$(pairs)"; cat >"$P" <<'PAIRS'
for (const change of outsideDiff.changes) {=>for (const change of [] as typeof outsideDiff.changes) {\t      kind: change.kind,\n        fields: change.fields,\n      });\n    }\n  }=>      kind: '',\n        fields: change.fields,\n      });\n    }\n  }\n  for (const change of outsideDiff.changes) { kind: change.kind; }\n  const ignoredKinds = [0];\t          outside.kind,\n          outsideFields,\n          change.kind,\n          fields,\n        ),=>          change.kind,\n          outsideFields,\n          undefined,\n          fields,\n        ),
PAIRS
case_run 'M2 outside change kind dropped (proposal kind drives the verb)' core/storage.ts "$P"

# --- M4b: the empty-parenthesis class ------------------------------------------------------
# X2 was `was also (…: )`: two additions or two deletions share no fields, so an unconditional
# fieldsPart rendered an empty parenthesis as the whole explanation. add/add and remove/remove must
# both go red. modify/modify cannot see this — it genuinely has fields to quote — so a suite that
# only covered modify/modify would leave the regression live.
P="$(pairs)"; cat >"$P" <<'PAIRS'
  const fieldsPart =\n    verb !== 'removed' && outsideFields.length > 0 ? ` (fields: ${outsideFields.join(', ')})` : '';=>  const fieldsPart = ` (fields: ${outsideFields.join(', ')})`;
PAIRS
case_run 'M4b fieldsPart parenthesised unconditionally (the X2 emptiness returns)' core/storage.ts "$P"

# --- M5: the aftermath branches on the outside verb only (att-004's block) -------------------
# The aftermath sentence must agree with what the **proposal** was doing. Branching on the outside
# verb alone made remove/remove claim "the proposal still carries that entity, so approving it would
# resurrect work that was deliberately deleted" — the proposal deletes it too, so both clauses were
# false, and `BlueprintView` shows this string verbatim. This is the mutation the reviewer used to
# show the remove/remove assertions were decorative (only a cross-kind case went red): reverting to
# the outside-verb-only branch must now turn remove/remove RED.
# ASCII-only anchor: the sentence itself contains an em dash, and `apply_pairs` decodes `\\u…`
# before matching, so a literal-unicode anchor is fragile. Rewriting the branch *condition* to a
# constant `false` is the same mutation: the aftermath then falls through to the resurrect wording
# (the outside verb is `removed`), which is precisely "branch on the outside verb only".
P="$(pairs)"; cat >"$P" <<'PAIRS'
      : proposalVerb === 'removed'=>      : false && proposalVerb === 'removed'
PAIRS
case_run 'M5 aftermath branches on the outside verb only (remove/remove lies)' core/storage.ts "$P"

echo "--- verifying the product tree is untouched"
touched=0
if ! diff -r "$SCRATCH/core" "$REPO/core" >/dev/null 2>&1; then
  touched=1
  echo "❌ product tree differs from the pre-run snapshot:" >&2
  diff -rq "$SCRATCH/core" "$REPO/core" 2>&1 | sed 's/^/   /' >&2
fi
snapshot_files=$(find "$SCRATCH/core" -type f -name '*.ts' | wc -l)
rm -rf "$SCRATCH_ROOT"
echo "killed=$killed survived=$survived setup_failed=$failed_setup"
if [ "$touched" = "0" ]; then
  echo "restore=verified (core/ identical to the pre-run snapshot, $snapshot_files source files; every mutation ran only in the removed scratch copy)"
else
  echo "restore=FAILED"
fi
[ "$survived" -eq 0 ] && [ "$failed_setup" -eq 0 ] && [ "$killed" -ge 4 ] && [ "$touched" = "0" ]
