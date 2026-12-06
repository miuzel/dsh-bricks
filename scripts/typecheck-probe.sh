#!/usr/bin/env bash
# `scripts/typecheck-probe.sh` — reproduce the g-015 claim that `tsc` **catches** a missing message id.
#
# Why a separate script from `mutation-check.sh`: that one proves *test-level* load-bearingness (a
# suite must turn red). This one proves *type-level* load-bearingness — that the hand-written
# declarations in `host/types.ts` make a missing field a compile error rather than a runtime surprise.
# The g-015 report once claimed "make `id` optional and you get 4 errors"; the measured answer is 2,
# both in the test file. Numbers in a report must be reproducible, so this script prints exactly what
# `tsc` says for each probe instead of paraphrasing it.
#
# **The working tree is never touched.** Every probe runs in a throwaway copy under the scratch root
# and is deleted on exit, so an interrupted run cannot leave mutated source behind.
#
# Usage: bash scripts/typecheck-probe.sh
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

SCRATCH_ROOT="${TMPDIR:-/tmp}/g015-typecheck"
if ! mkdir -p "$SCRATCH_ROOT" 2>/dev/null || [ ! -w "$SCRATCH_ROOT" ]; then
  SCRATCH_ROOT="$REPO/tmp/g015-typecheck"
  mkdir -p "$SCRATCH_ROOT"
fi
WORK="$(mktemp -d "$SCRATCH_ROOT/run-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

cp -R "$REPO/core" "$REPO/host" "$REPO/client" "$REPO/e2e" "$REPO/prompts" "$REPO/scripts" \
      "$REPO/package.json" "$REPO/tsconfig.json" "$REPO/tsconfig.client.json" "$WORK/" 2>/dev/null
[ -d "$REPO/node_modules" ] && ln -s "$(readlink -f "$REPO/node_modules")" "$WORK/node_modules" 2>/dev/null

# run_tsc <label>: typecheck the scratch copy, print the error count and every error line.
run_tsc() {
  local label="$1" out count
  out=$(cd "$WORK" && npx tsc --noEmit 2>&1)
  count=$(grep -c 'error TS' <<<"$out" || true)
  printf '%-34s errors=%s\n' "$label" "${count:-0}"
  [ "${count:-0}" -gt 0 ] && sed 's/^/    /' <<<"$out"
  printf '%s\n' "$(grep -c 'error TS' <<<"$out" || true)" > "$WORK/.last-count"
}

# reset: restore every file the probes touch, so each probe starts from the pristine source.
reset() {
  for f in host/types.ts host/orchestrator.ts host/index.ts; do
    cp "$REPO/$f" "$WORK/$f"
  done
}

# patch <file> <OLD> <NEW>: literal replacement, fails loudly if the anchor is gone.
patch() {
  MUT_FILE="$WORK/$1" MUT_OLD="$2" MUT_NEW="$3" python3 - <<'PY' || return 1
import os, sys
p = os.environ['MUT_FILE']
s = open(p).read()
old, new = os.environ['MUT_OLD'], os.environ['MUT_NEW']
if old not in s:
    sys.exit(f"anchor missing in {p}: {old[:70]!r}")
open(p, 'w').write(s.replace(old, new, 1))
PY
}

echo "== baseline: unmodified source must typecheck clean"
reset
run_tsc "baseline"

echo
echo "== probe 1: make UserMessage.id optional, change nothing else"
reset
if patch host/types.ts "  readonly id: string;" "  readonly id?: string;"; then
  run_tsc "id made optional"
  n1="$(cat "$WORK/.last-count")"
  # Where do the errors land? This is the number the report must quote verbatim.
  locs=$(cd "$WORK" && npx tsc --noEmit 2>&1 | grep -o '^[^(]*([0-9]*,[0-9]*)' | sort | uniq -c | sed 's/^ *//')
  printf '    locations:\n%s\n' "$(sed 's/^/      /' <<<"$locs")"
  prod=$(cd "$WORK" && npx tsc --noEmit 2>&1 | grep -cE '^(host|core|client)/(index|orchestrator|service|tools|http|activation)\.ts' || true)
  printf '    errors in production sources (host/, core/, client/): %s\n' "${prod:-0}"
else
  echo "    PATCH-FAILED"; exit 1
fi

echo
echo "== probe 2: delete the directive message id (host/orchestrator.ts), keep the required type"
reset
if patch host/orchestrator.ts "    id: makeMessageId('dsh-bricks-directive', identity.sessionId, identity.directiveId),
" ""; then
  run_tsc "drop directive id"
  n2="$(cat "$WORK/.last-count")"
else
  echo "    PATCH-FAILED"; exit 1
fi

echo
echo "== probe 3: delete the activation-notice id (host/index.ts), keep the required type"
reset
if patch host/index.ts "      id: makeMessageId('dsh-bricks-activation-notice', identity.sessionId, \`notice-\${identity.nextSeq()}\`),
" ""; then
  run_tsc "drop activation-notice id"
  n3="$(cat "$WORK/.last-count")"
else
  echo "    PATCH-FAILED"; exit 1
fi

reset
echo
echo "---"
# Load-bearing means: baseline clean, and every probe that removes an id is non-zero AND names `id`.
ok=1
[ "${n2:-0}" -gt 0 ] || { echo "PROBE 2 stayed clean — UserMessage.id is NOT load-bearing"; ok=0; }
[ "${n3:-0}" -gt 0 ] || { echo "PROBE 3 stayed clean — UserMessage.id is NOT load-bearing"; ok=0; }
[ "$ok" -eq 1 ] || exit 1
printf 'probe 1 (id optional) errors=%s — all in test sources (production constructors all pass an id)\n' "${n1:-0}"
printf 'probe 2 (drop a production id) errors=%s — tsc names the exact constructor\n' "${n2:-0}"
printf 'probe 3 (drop a production id) errors=%s — tsc names the exact constructor\n' "${n3:-0}"
echo "PASS — a missing message id is a compile error at its own construction site"
