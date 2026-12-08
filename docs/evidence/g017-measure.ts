import { routeEdges, segmentsOf, sharedRunLength, segmentEntersRect, rectsOverlap, toPathData } from '../../client/edge-router.ts';

const withProbe = process.argv[2] === 'probe';
const base: Array<[string, number, number]> = [['cobalt-app',121,132],['cobalt-http',121,289],['cobalt-contract',121,445],['cobalt-config',359,445],['cobalt-telemetry',597,445],['cobalt-db',835,445],['cobalt-authz',1073,445],['cobalt-core',121,602]];
const boxes: Array<[string, number, number]> = withProbe ? [...base, ['g018-probe', 359, 602]] : base;
const E: Array<[string, string, string]> = [['contract-core','cobalt-contract','cobalt-core'],['config-core','cobalt-config','cobalt-core'],['telemetry-core','cobalt-telemetry','cobalt-core'],['db-core','cobalt-db','cobalt-core'],['authz-core','cobalt-authz','cobalt-core'],['http-core','cobalt-http','cobalt-core'],['http-telemetry','cobalt-http','cobalt-telemetry'],['http-contract','cobalt-http','cobalt-contract'],['app-core','cobalt-app','cobalt-core'],['app-contract','cobalt-app','cobalt-contract'],['app-config','cobalt-app','cobalt-config'],['app-telemetry','cobalt-app','cobalt-telemetry'],['app-http','cobalt-app','cobalt-http']];
function at(nm: string): { x: number; y: number } {
  const b = boxes.find((c) => c[0] === nm)!;
  return { x: b[1], y: b[2] };
}
const obs = boxes.map((b) => ({ x: b[1], y: b[2], width: 230, height: 92 }));
const reqs = E.map((row) => {
  const a = at(row[1]); const c = at(row[2]);
  return { edgeId: row[0], kind: 'internal' as const, from: row[1], to: row[2], fromLayer: 0, toLayer: 0, x1: a.x + 115, y1: a.y + 92, x2: c.x + 115, y2: c.y, label: `${row[2]}-api@^0.1.0` };
});
const t0 = performance.now();
const routed = routeEdges(reqs, obs);
const ms = performance.now() - t0;
let shared = 0, cross = 0, lcol = 0, lcard = 0, far = 0, tot = 0;
for (let i = 0; i < routed.length; i += 1) {
  const e = routed[i]!;
  for (let j = i + 1; j < routed.length; j += 1) {
    shared += sharedRunLength(e.points, [routed[j]!.points]);
    if (rectsOverlap(e.label, routed[j]!.label)) lcol += 1;
  }
  for (const s of segmentsOf(e.points)) for (const o of obs) if (segmentEntersRect(s, o)) cross += 1;
  for (const o of obs) if (rectsOverlap(e.label, o)) lcard += 1;
  const ty = at(E.find((r) => r[0] === e.edgeId)![2]).y;
  for (const s of segmentsOf(e.points)) {
    if (Math.abs(s.y1 - ty) > 0.01 || Math.abs(s.y2 - ty) > 0.01) continue;
    const len = Math.abs(s.x2 - s.x1);
    tot += len;
    const lo = Math.min(s.x1, s.x2); const hi = Math.max(s.x1, s.x2);
    const ownCard = boxes.some((b) => s.y1 === b[2] && lo >= b[1] && hi <= b[1] + 230);
    if (!ownCard) far += len;
  }
}
console.log(JSON.stringify({ ms: +ms.toFixed(1), shared: +shared.toFixed(1), crossSegments: cross, labelCollisions: lcol, labelOnCards: lcard, betweenCardRunsOnPortEdge: far, totalPortEdgeRuns: tot }));
if (process.argv[3] === 'routes') for (const e of routed) console.log(e.edgeId.padEnd(16), String(e.lane).padStart(3), toPathData(e.points));
