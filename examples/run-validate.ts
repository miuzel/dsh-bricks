import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateBlueprint } from '../core/index.ts';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const targetArg = process.argv[2];
const targetPath = targetArg
  ? resolve(process.cwd(), targetArg)
  : resolve(scriptDir, 'valid-acme-platform.json');

const rawText = readFileSync(targetPath, 'utf8');
const parsedJson: unknown = JSON.parse(rawText);
const result = validateBlueprint(parsedJson);

if (result.valid && result.blueprint && result.topology) {
  console.log(`VALID blueprint: ${result.blueprint.structure.id}@${result.blueprint.structure.version} (rev ${result.blueprint.revision})`);
  console.log(
    `Layers (bottom-up): ${result.topology.layers
      .map((l) => `L${l.level}:${l.layerId}[${l.brickIds.join(', ')}]`)
      .join(' -> ')}`,
  );
  console.log(`Topological brick order: ${result.topology.topologicalOrder.join(' -> ')}`);
  console.log(
    `Edges: total=${result.blueprint.edges.length} internal=${result.topology.internalEdges.length} crossLayer=${result.topology.crossLayerEdges.length} sibling=${result.topology.siblingEdges.length}`,
  );
  process.exit(0);
}

console.error(`INVALID blueprint: ${targetPath} (${result.diagnostics.length} diagnostic(s))`);
for (const diag of result.diagnostics) {
  console.error(`  - [${diag.code}] ${diag.path}: ${diag.message}`);
}
process.exit(1);
