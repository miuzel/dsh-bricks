import { routeEdges, routeEdgePaths, segmentsOf, sharedRunLength, segmentEntersRect, rectsOverlap, toPathData,
  routePenalty, routeLength, portEdgeRun, bendCount, excursion, backtracking,
  SHARED_RUN_WEIGHT, PORT_EDGE_WEIGHT, BEND_COST, EXCURSION_WEIGHT } from '../../client/edge-router.ts';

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

// `score` mode: re-derive the http-core scoring table in g017-edges-readability.md, with BOTH
// `shared` footprints. `shared` is only defined relative to a competitor set, so the doc must quote
// which one. Runs entirely off this repo: the 308ee13 comparison shape is the literal polyline that
// revision produced (see README/att-002 notes), so no second checkout is needed.
if (process.argv[2] === 'score') {
  const cost = (points: { x: number; y: number }[], competitors: { x: number; y: number }[][]) => {
    const shared = sharedRunLength(points, competitors);
    const penalty = routePenalty(points, obs);
    const len = routeLength(points);
    const portEdge = portEdgeRun(points);
    const bends = bendCount(points);
    const exc = excursion(points);
    const back = backtracking(points);
    const total = penalty * 1000 + shared * SHARED_RUN_WEIGHT + len + portEdge * PORT_EDGE_WEIGHT
      + bends * BEND_COST + exc * exc * EXCURSION_WEIGHT + back * 2;
    return { penalty, len, bends, portEdge, shared: +shared.toFixed(1), total: +total.toFixed(1) };
  };
  const candPaths = routeEdgePaths(reqs, obs);
  const candById = new Map(candPaths.map((e) => [e.request.edgeId, e.points]));
  // The shape 308ee13 produced for http-core on this same fixture (straight vertical arrival).
  const oldHttp = [{ x: 236, y: 381 }, { x: 236, y: 413 }, { x: 114, y: 413 }, { x: 114, y: 576.5 },
    { x: 229, y: 576.5 }, { x: 229, y: 581 }, { x: 236, y: 581 }, { x: 236, y: 602 }];
  const candHttp = candById.get('http-core')!;
  const candRivals = candPaths.filter((e) => e.request.edgeId !== 'http-core').map((e) => e.points);
  // "own-version rivals" = the 308ee13-era shapes of the other 12 edges. Those differ from the
  // candidate's, so this footprint is measured against the fixed set below (att-002 measurement).
  // Literal polylines as produced by 308ee13:client/edge-router.ts on this same fixture.
  const P = (xs: number[]) => { const out: { x: number; y: number }[] = []; for (let i = 0; i < xs.length; i += 2) out.push({ x: xs[i]!, y: xs[i + 1]! }); return out; };
  const oldRivals = [
    P([236,537, 236,562.5, 236,602]), P([474,537, 474,569.5, 236,569.5, 236,602]),
    P([712,537, 712,573, 243,573, 243,588, 236,588, 236,602]), P([950,537, 950,576.5, 236,576.5, 236,602]),
    P([1188,537, 1188,580, 236,580, 236,602]), P([236,381, 236,388, 243,388, 243,413, 712,413, 712,445]),
    P([236,381, 236,413, 243,413, 243,431, 236,431, 236,445]), P([236,224, 236,231, 100,231, 100,569.5, 236,569.5, 236,602]),
    P([236,224, 236,256.5, 358,256.5, 358,420, 222,420, 222,410, 236,410, 236,445]),
    P([236,224, 236,231, 358,231, 358,256.5, 474,256.5, 474,445]),
    P([236,224, 236,256.5, 114,256.5, 114,263.5, 726,263.5, 726,417, 712,417, 712,445]), P([236,224, 236,289]),
  ];
  console.log('weights SHARED/PORT_EDGE/BEND/EXCURSION =', SHARED_RUN_WEIGHT, PORT_EDGE_WEIGHT, BEND_COST, EXCURSION_WEIGHT);
  console.log('candidate http-core :', toPathData(candHttp));
  console.log('308ee13   http-core :', toPathData(oldHttp));
  console.log('candidate  vs candidate-rivals :', JSON.stringify(cost(candHttp, candRivals)));
  console.log('308ee13    vs candidate-rivals :', JSON.stringify(cost(oldHttp, candRivals)));
  console.log('308ee13    vs 308ee13-rivals   :', JSON.stringify(cost(oldHttp, oldRivals)));
  console.log('candidate  vs 308ee13-rivals   :', JSON.stringify(cost(candHttp, oldRivals)));
}
