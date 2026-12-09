#!/usr/bin/env bash
# `scripts/mutation-check-edges.sh` — prove the g-017 edge-readability assertions are **load-bearing**.
#
# Each case disables exactly one mechanism the goal asked for (lanes, obstacle avoidance, label
# placement, hover) and requires the focused edge suites to turn RED. A case that stays green means the
# assertion is decorative, so this script exits non-zero.
#
# **The working tree is never touched.** All mutation happens in a throwaway copy under `tmp/`, removed
# on exit — a failed restore can never leave a mutated source behind on the branch.
#
# Usage: bash scripts/mutation-check-edges.sh
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

SCRATCH_ROOT="$REPO/tmp/g017-mutation"
mkdir -p "$SCRATCH_ROOT"
WORK="$(mktemp -d "$SCRATCH_ROOT/run-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

cp -R "$REPO/client" "$REPO/package.json" "$REPO/tsconfig.json" "$REPO/tsconfig.client.json" "$WORK/" 2>/dev/null
[ -d "$REPO/node_modules" ] && ln -s "$REPO/node_modules" "$WORK/node_modules" 2>/dev/null

pass=0; fail=0; green_cases=()

# mutate <file> <pairs-file>   pairs-file: "OLD<TAB>NEW" per line (\t / \n escapes allowed).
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
        sys.exit(f"line {lineno}: anchor missing in {p}: {old[:70]!r}")
    s = s.replace(old, new, 1)
open(p, 'w').write(s)
PY
}

SUITE=(node --import ./client/tests/tsx-loader.mjs --test client/tests/edge-routing.test.ts client/tests/edge-routing-lanes.test.ts)

# run_case <name> <file> <pairs-file>
run_case() {
  local name="$1" file="$2" pairs="$3"
  cp "$REPO/$file" "$WORK/$file"
  if ! mutate "$file" "$pairs"; then
    printf 'MUT %-30s PATCH-FAILED\n' "$name"; fail=$((fail+1)); green_cases+=("$name"); return
  fi
  local out p f
  out=$(cd "$WORK" && "${SUITE[@]}" 2>&1)
  p=$(sed -n 's/^ℹ pass \([0-9]*\)$/\1/p' <<<"$out" | tail -1)
  f=$(sed -n 's/^ℹ fail \([0-9]*\)$/\1/p' <<<"$out" | tail -1)
  if [ "${f:-0}" -gt 0 ]; then
    printf 'MUT %-30s RED as expected   (pass=%s fail=%s)\n' "$name" "$p" "$f"
    pass=$((pass+1))
  else
    printf 'MUT %-30s STILL GREEN — not load-bearing (pass=%s)\n' "$name" "$p"
    fail=$((fail+1)); green_cases+=("$name")
  fi
}

PAIRS="$WORK/.mutation-pairs"
expect() { printf '%s\t%s\n' "$1" "$2" > "$PAIRS"; }

# --- E1: no lane allocation -------------------------------------------------
# Every edge keeps lane 0, so bundles collapse onto the port column again.
expect '  const lanes = assignLanes(requests);' '  const lanes = new Map<string, number>();'
run_case "E1-no-lane-allocation" client/edge-router.ts "$PAIRS"

# --- E2: no obstacle avoidance ---------------------------------------------
# The router stops scoring routes against card rectangles; straight dog-legs win on length again.
# Both scoring sites must be disabled: leaving either one intact still avoids cards.
expect '          routePenalty(points, obstacles) * 1000 +\n          sharedRunLength(points, competitors) * 200 +' '          0 +\n          sharedRunLength(points, competitors) * 200 +' |
  cat > /dev/null
printf '%s\t%s\n' 'export function routePenalty(points: readonly Point[], obstacles: readonly Rect[]): number {' 'export function routePenalty(points: readonly Point[], obstacles: readonly Rect[]): number {\n  if (obstacles) return 0;' > "$PAIRS"
run_case "E2-no-obstacle-avoidance" client/edge-router.ts "$PAIRS"

# --- E3: de-overlap weight removed -----------------------------------------
# Selection stops caring about pixels shared with other edges; routes collapse back onto whatever is
# shortest, which is the original defect.
# Disabled at the source so *every* scoring site (greedy and improvement passes) loses the term.
printf '%s\t%s\n' 'export function sharedRunLength(points: readonly Point[], others: readonly (readonly Point[])[]): number {' 'export function sharedRunLength(points: readonly Point[], others: readonly (readonly Point[])[]): number {\n  if (others) return 0;' > "$PAIRS"
run_case "E3-no-de-overlap-scoring" client/edge-router.ts "$PAIRS"

# --- E4: labels back to the fixed midpoint ---------------------------------
# The original defect: every label anchored at the host midpoint, no collision search.
expect '    for (const anchor of host) {' '    for (const anchor of host.slice(0, 1)) { if (true) { chosen = anchorAt(anchor, size, 0.5, 0); placed.push(chosen); boxes[index] = chosen; continue; } } for (const anchor of [] as PathSegment[]) {'
run_case "E4-fixed-midpoint-labels" client/edge-router.ts "$PAIRS"

# --- E5: hover state never set ---------------------------------------------
# The hit path exists but no longer drives the highlight.
expect '          onMouseEnter: () => setHoveredEdge(edge.edgeId),' '          onMouseEnter: () => undefined,'
run_case "E5-hover-noop" client/components/EdgeLayer.tsx "$PAIRS"

# --- E6: thin hit area ------------------------------------------------------
# The line becomes unhittable again (the reported "can't hover a hairline" problem).
expect 'const HIT_STROKE_WIDTH = 14;' 'const HIT_STROKE_WIDTH = 1;'
run_case "E6-thin-hit-area" client/components/EdgeLayer.tsx "$PAIRS"

# --- E7: label no longer bound to hover ------------------------------------
# The line still highlights but its label does not — the "I can't tell which label belongs to which
# line" defect the owner reported.
expect "    labelFill: hovered ? TOKENS.labelPrimary : TOKENS.labelTertiary," "    labelFill: TOKENS.labelTertiary,"
run_case "E7-label-not-highlighted" client/components/EdgeLayer.tsx "$PAIRS"

# --- E8: no horizontal-first candidates (the att-002 gap=0 fix) ----------------------------
# Restores the att-001 candidate set exactly: the router can no longer leave the source column
# sideways, so a card sitting flush under the port pushes the route straight through it again.
expect '  const exits = horizontalExits(request, lane, obstacles, cellsAt);' '  const exits: readonly number[] = [];'
run_case "E8-no-horizontal-first" client/edge-router.ts "$PAIRS"

# --- E9: horizontal exits offered but never reachable ------------------------------------
# The candidates exist, but the exit columns are pinned to the port column, so nothing can actually
# escape a flush blocker while still *looking* like the fix is present.
expect '    if (!Number.isFinite(x) || Math.abs(x - x1) < 0.01 || x <= LANE_STEP) return;' '    if (Math.abs(x - x1) < 0.01) return;'
run_case "E9-exits-collapse-to-port-column" client/edge-router.ts "$PAIRS"

# --- E10: no penalty for riding the target card's top edge --------------------------------
# Review's att-002 finding: a route ending with a horizontal leg along y2 slides across the target
# card's top edge and stacks the fan-in on it. Without the term the cheap shape wins again.
expect "  if (Math.abs(prev.y - end.y) > 0.01) return 0;" "  if (Math.abs(prev.y - end.y) > 0.01) return 0; if (points) return 0;"
run_case "E10-no-port-edge-penalty" client/edge-router.ts "$PAIRS"

# --- E11: turn-in heights spread too far above the port -----------------------------------
# The att-002 regression: distinct turn-in heights are not enough if they are *far* from the port —
# the shared port-column run then exceeds one lane step for some pair.
expect '  const stubY = y2 - LANE_STEP * ((Math.abs(lane) + 1) / (2 * Math.max(1, Math.abs(lane)) + 2));' '  const stubY = y2 - LANE_STEP * (Math.abs(lane) + 1) * 3;'
run_case "E11-turn-in-too-far-from-port" client/edge-router.ts "$PAIRS"

# --- E12: no "step off the port column, then across" family ------------------------------
# The router must find a local escape from a shared source column. Without the family it either shares
# the column run or detours across the canvas (measured: x = 1324, a 612px excursion).
expect "  const stepOffs = [LANE_STEP, LANE_STEP * 2, -LANE_STEP, -LANE_STEP * 2];" "  const stepOffs: readonly number[] = [];"
run_case "E12-no-step-off-family" client/edge-router.ts "$PAIRS"

echo "---"
echo "mutation cases: $((pass+fail))  red-as-expected: $pass  still-green: $fail"
if [ "$fail" -gt 0 ]; then
  printf 'NOT load-bearing: %s\n' "${green_cases[*]}"
  exit 1
fi
echo "PASS — every mutation turns the edge suites RED, so the g-017 assertions are load-bearing"
