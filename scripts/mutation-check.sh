#!/usr/bin/env bash
# `scripts/mutation-check.sh` — prove the g-013 assertions are **load-bearing**.
#
# Each case breaks one rule the goal cares about, runs the focused suite that is supposed to catch it,
# and requires that suite to turn RED. A case that stays green means the assertion is decorative, so
# this script exits non-zero.
#
# **The working tree is never touched.** All mutation happens in a throwaway copy under the scratch
# root, and that copy is removed on exit — a failed restore cannot leave a mutated source behind,
# which is the classic way "mutation testing" quietly corrupts a branch.
#
# Usage: bash scripts/mutation-check.sh
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

SCRATCH_ROOT="${TMPDIR:-/tmp}/g013-mutation"
if ! mkdir -p "$SCRATCH_ROOT" 2>/dev/null || [ ! -w "$SCRATCH_ROOT" ]; then
  SCRATCH_ROOT="$REPO/tmp/g013-mutation"
  mkdir -p "$SCRATCH_ROOT"
fi
WORK="$(mktemp -d "$SCRATCH_ROOT/run-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

cp -R "$REPO/core" "$REPO/host" "$REPO/client" "$REPO/e2e" "$REPO/prompts" \
      "$REPO/package.json" "$REPO/tsconfig.json" "$REPO/tsconfig.client.json" "$WORK/" 2>/dev/null
[ -d "$REPO/node_modules" ] && ln -s "$REPO/node_modules" "$WORK/node_modules" 2>/dev/null
[ -d "$REPO/dist" ] && cp -R "$REPO/dist" "$WORK/dist" 2>/dev/null

pass=0; fail=0; red_cases=(); green_cases=()

# mutate <file> <pairs-file>
#   pairs-file: "OLD<TAB>NEW" per line; \t / \n escapes allowed. Line-oriented so shell quoting
#   cannot corrupt the mutation text (JSON-through-env lost backslashes).
mutate() {
  local file="$1" pairs="$2"
  MUT_FILE="$WORK/$file" MUT_PAIRS="$pairs" python3 - <<'PY'
import os, sys
p = os.environ['MUT_FILE']
s = open(p).read()
for lineno, line in enumerate(open(os.environ['MUT_PAIRS'], encoding='utf8'), 1):
    line = line.rstrip('\n')
    if not line or line.startswith('#'):
        continue
    old, sep, new = line.partition('\t')
    if not sep:
        sys.exit(f"line {lineno}: expected OLD<TAB>NEW")
    old = old.encode().decode('unicode_escape')
    new = new.encode().decode('unicode_escape')
    if old not in s:
        sys.exit(f"line {lineno}: anchor missing in {p}: {old[:60]!r}")
    s = s.replace(old, new, 1)
open(p, 'w').write(s)
PY
}

# run_case <name> <file> <pairs-file> <suite...>
run_case() {
  local name="$1" file="$2" pairs="$3"; shift 3
  cp "$REPO/$file" "$WORK/$file"
  if ! mutate "$file" "$pairs"; then
    printf 'MUT %-28s PATCH-FAILED\n' "$name"; fail=$((fail+1)); green_cases+=("$name"); return
  fi
  local out p f
  out=$(cd "$WORK" && "$@" 2>&1)
  p=$(sed -n 's/^ℹ pass \([0-9]*\)$/\1/p' <<<"$out" | tail -1)
  f=$(sed -n 's/^ℹ fail \([0-9]*\)$/\1/p' <<<"$out" | tail -1)
  if [ "${f:-0}" -gt 0 ]; then
    printf 'MUT %-28s RED as expected   (pass=%s fail=%s)\n' "$name" "$p" "$f"
    pass=$((pass+1)); red_cases+=("$name")
  else
    printf 'MUT %-28s STILL GREEN — not load-bearing (pass=%s)\n' "$name" "$p"
    fail=$((fail+1)); green_cases+=("$name")
  fi
}

PAIRS="$WORK/.mutation-pairs"
# expect <OLD> <NEW> — write one mutation pair, escapes allowed (\n, \t, \x27).
expect() { printf '%s\t%s\n' "$1" "$2" > "$PAIRS"; }

CORE=(node --test core/tests/layout.test.ts)
CLIENT=(node --import ./client/tests/tsx-loader.mjs --test client/tests/view-states.test.ts)
PRE=(node --test host/tests/pre-step-activation.test.ts)

# --- layout & relocate ---------------------------------------------------
expect '  renameSync(source, target);' '  renameSync(source, target);\n  rmSync(target + "/.nested-tool-project", { recursive: true, force: true });'
run_case "L1-selective-filter" core/layout.ts "$PAIRS" "${CORE[@]}"

expect '  const owner = declaredBrickOwning(blueprint, relativePath);' '  const owner: { id: string; dir: string } | null = null;'
run_case "L2-guard-ignores-path" core/guard.ts "$PAIRS" "${CORE[@]}"

expect '    while (used.has(candidate)) {\n      candidate = `${base}-${suffix}`;\n      suffix += 1;\n    }' '    void suffix;'
run_case "L3-no-collision-suffix" core/layout.ts "$PAIRS" "${CORE[@]}"

expect '  while (current !== root && current.startsWith(`${root}/`)) {' '  while (current !== dirname(root)) {'
run_case "L4-prune-past-container" core/layout.ts "$PAIRS" "${CORE[@]}"

expect '        const blueprint = withLayoutPaths(asRecord(args.record('"'"'blueprint'"'"'), '"'"'blueprint'"'"') as unknown as Blueprint);' '        const blueprint = asRecord(args.record('"'"'blueprint'"'"'), '"'"'blueprint'"'"') as unknown as Blueprint;'
run_case "L5-no-layout-on-init" host/tools.ts "$PAIRS" "${CORE[@]}"

# --- client view states --------------------------------------------------
expect "  const listed = sessionListDirectory(sessions, sessionId);\n  if (listed !== null) return { path: listed, source: 'session-list' };" "  const listed = null;"
run_case "C1-no-workspace-fallback" client/index.ts "$PAIRS" "${CLIENT[@]}"

expect "    return renderViewState({\n      t: props.t,\n      state: 'no-workspace'," "    return null as never;\n    return renderViewState({\n      t: props.t,\n      state: 'no-workspace',"
run_case "C2-blank-instead-of-state" client/index.ts "$PAIRS" "${CLIENT[@]}"

# --- activation timing ---------------------------------------------------
expect '        const source = gestureIn(payload.messages ?? []);' '        const source = null as ActivationReason | null;'
run_case "A1-ignore-pre-step" host/activation.ts "$PAIRS" "${PRE[@]}"

expect '    noteActivationTiming(agent, reason, names.length, log);' '    void noteActivationTiming;'
run_case "A2-no-notice" host/index.ts "$PAIRS" "${PRE[@]}"

echo "---"
echo "mutation cases: $((pass+fail))  red-as-expected: $pass  still-green: $fail"
if [ "$fail" -gt 0 ]; then
  printf 'NOT load-bearing: %s\n' "${green_cases[*]}"
  exit 1
fi
echo "PASS — every mutation turns its suite RED, so the g-013 assertions are load-bearing"
