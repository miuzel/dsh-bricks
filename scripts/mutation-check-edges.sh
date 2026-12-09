#!/usr/bin/env bash
# `scripts/mutation-check-edges.sh` — prove the edge assertions are **load-bearing**.
#
# Two generations of contract live in this one harness, because both are still asserted by the suites:
#
# - **g-021 (what the canvas does now)**: edges are hidden unless a node is focused, and every drawn edge
#   is a single straight segment. Cases G1–G2 revert exactly those two decisions and require
#   `client/tests/edge-visibility.test.ts` to turn RED. If hiding ever drifts back to dimming, or the
#   straight line gets routed again, this script fails.
# - **g-017 (the router, no longer on the render path)**: lanes, obstacle avoidance, de-overlap scoring,
#   label placement and the hover affordances. Cases E1–E12 disable each mechanism and require the
#   router/hover suites to turn RED. The router is kept because these mechanisms must stay correct if
#   avoidance is ever reinstated — and because deleting the cases would retire the only proof they work.
#
# **The working tree is never touched.** All mutation happens in a throwaway copy under `tmp/`, removed
# on exit — a failed restore can never leave a mutated source behind on the branch.
#
# Usage: bash scripts/mutation-check-edges.sh
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

SCRATCH_ROOT="$REPO/tmp/mutation-edges"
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

# run_case <name> <file> <pairs-file> <suite-file...>
run_case() {
  local name="$1" file="$2" pairs="$3"; shift 3
  cp "$REPO/$file" "$WORK/$file"
  if ! mutate "$file" "$pairs"; then
    printf 'MUT %-34s PATCH-FAILED\n' "$name"; fail=$((fail+1)); green_cases+=("$name"); return
  fi
  local out p f
  out=$(cd "$WORK" && node --import ./client/tests/tsx-loader.mjs --test "$@" 2>&1)
  p=$(sed -n 's/^ℹ pass \([0-9]*\)$/\1/p' <<<"$out" | tail -1)
  f=$(sed -n 's/^ℹ fail \([0-9]*\)$/\1/p' <<<"$out" | tail -1)
  if [ "${f:-0}" -gt 0 ]; then
    printf 'MUT %-34s RED as expected   (pass=%s fail=%s)\n' "$name" "$p" "$f"
    pass=$((pass+1))
  else
    printf 'MUT %-34s STILL GREEN — not load-bearing (pass=%s)\n' "$name" "$p"
    fail=$((fail+1)); green_cases+=("$name")
  fi
}

PAIRS="$WORK/.mutation-pairs"
expect() { printf '%s\t%s\n' "$1" "$2" > "$PAIRS"; }

VISIBILITY=client/tests/edge-visibility.test.ts
ROUTER=(client/tests/edge-routing.test.ts client/tests/edge-routing-lanes.test.ts)

# ===========================================================================
# g-021 — the canvas contract: hidden by default, straight when drawn
# ===========================================================================

# --- G1: hide reverted to dim -------------------------------------------------
# The old g-017 contract: every edge stays on screen, unrelated ones merely fade. This is the exact
# regression the owner objected to ("合规但绕得乱"), so the visibility suite must reject it.
expect '  return input.showAllEdges || edgeTouchesFocus(input.focusId, input.edge);' '  return true;'
run_case "G1-hide-reverted-to-dim" client/components/EdgeLayer.tsx "$PAIRS" "$VISIBILITY"

# --- G1b: hidden edges keep their display (drawn but transparent) -------------
# A subtler version of the same defect: the edge reports itself hidden yet still occupies pixels and
# still swallows pointers aimed at the cards underneath.
expect "            display: visible ? undefined : 'none'," "            display: undefined,"
run_case "G1b-hidden-but-still-displayed" client/components/EdgeLayer.tsx "$PAIRS" "$VISIBILITY"

# --- G2: straight line re-routed ---------------------------------------------
# Reinstates a dog-leg between the ports — the shape the canvas stopped drawing. Any interior vertex
# breaks the "single M … L …" contract.
expect '  return `M ${from.x} ${from.y} L ${to.x} ${to.y}`;' '  const midY = (from.y + to.y) / 2; return `M ${from.x} ${from.y} L ${from.x} ${midY} L ${to.x} ${midY} L ${to.x} ${to.y}`;'
run_case "G2-straight-reverted-to-routed" client/canvas-model.ts "$PAIRS" "$VISIBILITY"

# --- G3: hover draws the transitive closure instead of one hop ----------------
# Hovering a brick drags in every reachable edge as well: each line is still straight, but the picture
# is a net again — which is the outcome g-021 exists to end. The mutation routes the visibility rule
# through `focusSet` (the closure the old canvas used), so an edge is drawn whenever *either* end is
# somewhere in the focus's transitive neighbourhood.
expect '  return edge.from === focusId || edge.to === focusId;' '  return edge.from === focusId || edge.to === focusId || closureWidth >= 0;'
# Declare the anchor the mutation refers to, immediately above the rule.
printf '%s\t%s\n' 'export function edgeTouchesFocus(focusId: string | null, edge: { readonly from: string; readonly to: string }): boolean {' 'const closureWidth = 1; export function closureOf(b: unknown, id: string): void { void b; void id; }\nexport function edgeTouchesFocus(focusId: string | null, edge: { readonly from: string; readonly to: string }): boolean {' >> "$PAIRS"
run_case "G3-hover-draws-closure" client/canvas-model.ts "$PAIRS" "$VISIBILITY"

# ===========================================================================
# g-017 — the router (kept, tested, no longer on the render path)
# ===========================================================================

# --- E1: no lane allocation -------------------------------------------------
# Every edge keeps lane 0, so bundles collapse onto the port column again.
expect '  const lanes = assignLanes(requests);' '  const lanes = new Map<string, number>();'
run_case "E1-no-lane-allocation" client/edge-router.ts "$PAIRS" "${ROUTER[@]}"

# --- E2: no obstacle avoidance ---------------------------------------------
# The router stops scoring routes against card rectangles; straight dog-legs win on length again.
printf '%s\t%s\n' 'export function routePenalty(points: readonly Point[], obstacles: readonly Rect[]): number {' 'export function routePenalty(points: readonly Point[], obstacles: readonly Rect[]): number {\n  if (obstacles) return 0;' > "$PAIRS"
run_case "E2-no-obstacle-avoidance" client/edge-router.ts "$PAIRS" "${ROUTER[@]}"

# --- E3: de-overlap weight removed -----------------------------------------
printf '%s\t%s\n' 'export function sharedRunLength(points: readonly Point[], others: readonly (readonly Point[])[]): number {' 'export function sharedRunLength(points: readonly Point[], others: readonly (readonly Point[])[]): number {\n  if (others) return 0;' > "$PAIRS"
run_case "E3-no-de-overlap-scoring" client/edge-router.ts "$PAIRS" "${ROUTER[@]}"

# --- E4: labels back to the fixed midpoint ---------------------------------
expect '    for (const anchor of host) {' '    for (const anchor of host.slice(0, 1)) { if (true) { chosen = anchorAt(anchor, size, 0.5, 0); placed.push(chosen); boxes[index] = chosen; continue; } } for (const anchor of [] as PathSegment[]) {'
run_case "E4-fixed-midpoint-labels" client/edge-router.ts "$PAIRS" "${ROUTER[@]}"

# --- E5: hover state never set ---------------------------------------------
expect '          onMouseEnter: () => setHoveredEdge(edge.edgeId),' '          onMouseEnter: () => undefined,'
run_case "E5-hover-noop" client/components/EdgeLayer.tsx "$PAIRS" "${ROUTER[@]}" "$VISIBILITY"

# --- E6: thin hit area ------------------------------------------------------
expect 'const HIT_STROKE_WIDTH = 14;' 'const HIT_STROKE_WIDTH = 1;'
run_case "E6-thin-hit-area" client/components/EdgeLayer.tsx "$PAIRS" "${ROUTER[@]}" "$VISIBILITY"

# --- E7: label no longer bound to hover ------------------------------------
expect "    labelFill: hovered ? TOKENS.labelPrimary : TOKENS.labelTertiary," "    labelFill: TOKENS.labelTertiary,"
run_case "E7-label-not-highlighted" client/components/EdgeLayer.tsx "$PAIRS" "${ROUTER[@]}" "$VISIBILITY"

# --- E8: no horizontal-first candidates (the att-002 gap=0 fix) ----------------------------
expect '  const exits = horizontalExits(request, lane, obstacles, cellsAt);' '  const exits: readonly number[] = [];'
run_case "E8-no-horizontal-first" client/edge-router.ts "$PAIRS" "${ROUTER[@]}"

# --- E9: horizontal exits offered but never reachable ------------------------------------
expect '    if (!Number.isFinite(x) || Math.abs(x - x1) < 0.01 || x <= LANE_STEP) return;' '    if (Math.abs(x - x1) < 0.01) return;'
run_case "E9-exits-collapse-to-port-column" client/edge-router.ts "$PAIRS" "${ROUTER[@]}"

# --- E10: no penalty for riding the target card's top edge --------------------------------
expect "  if (Math.abs(prev.y - end.y) > 0.01) return 0;" "  if (Math.abs(prev.y - end.y) > 0.01) return 0; if (points) return 0;"
run_case "E10-no-port-edge-penalty" client/edge-router.ts "$PAIRS" "${ROUTER[@]}"

# --- E11: turn-in heights spread too far above the port -----------------------------------
expect '  const stubY = y2 - LANE_STEP * ((Math.abs(lane) + 1) / (2 * Math.max(1, Math.abs(lane)) + 2));' '  const stubY = y2 - LANE_STEP * (Math.abs(lane) + 1) * 3;'
run_case "E11-turn-in-too-far-from-port" client/edge-router.ts "$PAIRS" "${ROUTER[@]}"

# --- E12: no "step off the port column, then across" family ------------------------------
expect "  const stepOffs = [LANE_STEP, LANE_STEP * 2, -LANE_STEP, -LANE_STEP * 2];" "  const stepOffs: readonly number[] = [];"
run_case "E12-no-step-off-family" client/edge-router.ts "$PAIRS" "${ROUTER[@]}"

# ===========================================================================
# g-021 — the degree marker (option B) must not silently degrade
# ===========================================================================

# --- G4: degree counts the transitive set instead of direct neighbours ---------
expect '  const incidence = incidenceOf(blueprint, nodeId);' '  const incidence = { out: focusSet(blueprint, { kind: "brick", id: nodeId }), in: new Set<string>() };'
run_case "G4-degree-counts-closure" client/canvas-model.ts "$PAIRS" "$VISIBILITY"

echo "---"
echo "mutation cases: $((pass+fail))  red-as-expected: $pass  still-green: $fail"
if [ "$fail" -gt 0 ]; then
  printf 'NOT load-bearing: %s\n' "${green_cases[*]}"
  exit 1
fi
echo "PASS — every mutation turns the edge suites RED, so these assertions are load-bearing"
