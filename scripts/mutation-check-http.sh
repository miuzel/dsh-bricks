#!/usr/bin/env bash
# `scripts/mutation-check-http.sh` — prove the g-014 assertions are **load-bearing**.
#
# Each case breaks exactly one guarantee the goal cares about (a one-shot read at apply, a missing
# idempotence guard, a `stop()` that leaves the timer armed, an `approval_route` that promises a URL
# the surface cannot serve, ...), runs the focused suites, and requires them to turn RED. A case that
# stays green means the assertion is decorative, so this script exits non-zero.
#
# **The working tree is never left mutated.** Every mutated file is restored from a snapshot taken up
# front, and the restored tree is compared to that snapshot **by checksum** at the end.
#
# Not `git diff --quiet`: on a clean tree a perfectly restored file is byte-identical to HEAD, so that
# check was a guaranteed false positive ("the pre-run tree was not a g-014 tree?") even when the restore
# worked. It only ever said "nothing restored == HEAD", which was never the question.
#
# Usage: bash scripts/mutation-check-http.sh
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"
SCRATCH="$REPO/tmp/g014-mutation"
rm -rf "$SCRATCH"
mkdir -p "$SCRATCH/src"
cp -R host "$SCRATCH/src/host"
ln -s "$REPO/node_modules" "$SCRATCH/src/node_modules"

SUITES=(host/tests/http-registration.test.ts host/tests/http.test.ts host/tests/pack.test.ts)
killed=0; survived=0; failed_setup=0

# mutate <file> <OLD=>NEW> [<OLD=>NEW> ...] — literal, one replacement each.
mutate() {
  local file="$1"; shift
  MUT_FILE="$REPO/$file" python3 - "$@" <<'PY'
import os, sys
p = os.environ['MUT_FILE']
s = open(p).read()
for pair in sys.argv[1:]:
    old, sep, new = pair.partition('=>')
    if not sep or old not in s:
        sys.exit(f"anchor missing in {p}: {old[:70]!r}")
    s = s.replace(old, new, 1)
open(p, 'w').write(s)
PY
}

# case_run <name> <file> <OLD=>NEW>...
case_run() {
  local name="$1" file="$2"; shift 2
  cp "$SCRATCH/src/$file" "$REPO/$file"
  if ! mutate "$file" "$@"; then
    echo "SETUP-FAIL $name"
    failed_setup=$((failed_setup + 1))
    cp "$SCRATCH/src/$file" "$REPO/$file"
    return
  fi
  local out; out="$(node --test "${SUITES[@]}" 2>&1)"
  if printf '%s\n' "$out" | grep -q '^ℹ fail 0$'; then
    echo "SURVIVED   $name  (suite stayed green ⇒ assertion is decorative)"
    survived=$((survived + 1))
  else
    echo "KILLED     $name  ($(printf '%s\n' "$out" | grep -E '^ℹ fail ' | head -1))"
    killed=$((killed + 1))
  fi
  cp "$SCRATCH/src/$file" "$REPO/$file"
}

case_run 'M1 one-shot read at apply (no retry timer)'        host/http.ts '  startWatching();
  schedule();
  return view();=>  startWatching();
  return view();'
case_run 'M2 idempotence guard removed'                      host/http.ts "    if (stopped || status === 'registered') return true;=>    if (stopped) return true;"
case_run 'M3 stop() leaves the retry timer armed'            host/http.ts '      stop: () => {
        stopped = true;
        disarm();=>      stop: () => {
        stopped = true;'
case_run 'M4 approval_route always promises the URL'         host/tools.ts "  if (http === 'registered') {=>  if (true) {"
case_run 'M5 success does not disarm the retry chain'        host/http.ts '      disarm();
      releaseWatch();
      const how =>      releaseWatch();
      const how ='
case_run 'M6 giving up reported as registered'              host/http.ts "    finish('failed', why);=>    finish('registered', why);"
case_run 'M7 registration missing from tool-visibility'     host/http.ts "writeJson(res, 200, { ...visibility, http: deps.httpStatus?.() ?? 'unknown' });=>writeJson(res, 200, visibility);"
case_run 'M8 plugin dispose does not stop registration'      host/index.ts '      http.stop();=>'
case_run 'M9 headless profile arms a retry timer anyway'     host/http.ts "  if (opts.poll === false) {=>  if (false) {"
# M10 is the wiring mutation a review found unpinned: M4 breaks the pure function, which every
# suite exercises directly, while this one leaves `describePublishApproval` intact and only lies about
# the *state* fed into it — `brick_publish` then offers a route the surface never served (404).
# Only a case that calls the real tool in a pending surface can see it.
case_run 'M10 brick_publish always told the surface is registered' host/index.ts "    httpRoutes: () => http.status(),=>    httpRoutes: () => 'registered' as const,"

echo "--- restoring pristine sources"
cp -R "$SCRATCH/src/host/." "$REPO/host/"

# Compare every restored file against the pre-run snapshot by content, not by git status: the question
# is "is the tree identical to what it was when we started", and `git diff` cannot answer it (a clean
# tree has no diff whether or not the restore worked). `diff -r` walks both sides — files present in
# only one of them count as a mismatch too, so a restore that dropped a file is caught.
restore_ok=1
if ! diff -r "$SCRATCH/src/host" "$REPO/host" >/dev/null 2>&1; then
  restore_ok=0
  echo "❌ restore mismatch — these differ from the pre-run snapshot:" >&2
  diff -rq "$SCRATCH/src/host" "$REPO/host" 2>&1 | sed 's/^/   /' >&2
fi
snapshot_files=$(find "$SCRATCH/src/host" -type f | wc -l)
rm -rf "$SCRATCH"
echo "killed=$killed survived=$survived setup_failed=$failed_setup"
if [ "$restore_ok" = "1" ]; then
  echo "restore=verified ($snapshot_files files identical to the pre-run snapshot)"
else
  echo "restore=FAILED"
fi
[ "$survived" -eq 0 ] && [ "$failed_setup" -eq 0 ] && [ "$killed" -ge 10 ] && [ "$restore_ok" = "1" ]
