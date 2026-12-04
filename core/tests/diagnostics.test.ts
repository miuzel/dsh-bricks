/**
 * `core/tests/diagnostics.test.ts` — defect F: one call must tell the caller everything that is
 * wrong, in words that name the fields.
 *
 * The reported experience: `brick_init` on an empty directory answered "Missing required field
 * \"revision\"", and only after fixing that did it mention `schema_version`, then
 * `structure.title`, then `layers[].title` — four round trips for one broken object. Separately, a
 * plausible key typo (`structure.name` for `structure.title`) produced only "must be an object" /
 * "missing title", never naming the field that was actually wrong.
 *
 * Both are asserted here from the outside: through `assertValidBlueprint`'s thrown message (what the
 * model reads) as well as the structured `details.diagnostics` (what a UI reads).
 *
 * @module core/tests/diagnostics
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { assertValidBlueprint, summarizeDiagnostics } from '../storage.ts';
import { validateBlueprint } from '../dag.ts';
import type { ValidationDiagnostic } from '../model.ts';

/** A blueprint missing several required fields at once (the reported repro, minimised). */
function multiplyBroken(): unknown {
  return {
    // schema_version and revision deliberately absent
    structure: { id: 'acme', title: 'ACME', version: '0.1.0' },
    layers: [{ id: 'L0', level: 0 }], // title absent
    bricks: [],
    siblings: [],
    contracts: [],
    edges: [],
  };
}

describe('defect F — missing fields are reported all at once', () => {
  it('names every missing field in a single message (≥2, not one per round trip)', () => {
    let caught: unknown;
    try {
      assertValidBlueprint(multiplyBroken(), { op: 'brick_init' });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught !== undefined, 'the broken blueprint must be refused');

    const error = caught as { code: string; message: string; details?: { diagnostics?: ValidationDiagnostic[] } };
    assert.equal(error.code, 'VALIDATION_FAILED');

    const diagnostics = error.details?.diagnostics ?? [];
    const missing = diagnostics.filter((d) => d.code === 'MISSING_REQUIRED_FIELD').map((d) => d.path);
    assert.ok(missing.length >= 2, `expected several missing fields in one answer, got ${JSON.stringify(missing)}`);
    assert.deepEqual(
      [...missing].sort(),
      ['layers[0].title', 'revision', 'schema_version'],
      'the reported repro must surface all three at once',
    );

    // The *message* — the text a model reads first — must carry them too, not just the details bag.
    assert.match(error.message, /schema_version/, `message must name schema_version: ${error.message}`);
    assert.match(error.message, /revision/, `message must name revision: ${error.message}`);
    assert.match(error.message, /layers\[0\]\.title/, `message must name layers[0].title: ${error.message}`);
    assert.doesNotMatch(error.message, /first:/, 'the one-at-a-time "first:" phrasing is the defect');
  });

  it('summarizeDiagnostics groups missing paths and keeps type errors readable', () => {
    const text = summarizeDiagnostics([
      { code: 'MISSING_REQUIRED_FIELD', severity: 'error', path: 'structure.title', message: 'Missing required field "title".' },
      { code: 'INVALID_FIELD_TYPE', severity: 'error', path: 'layers', message: 'Field "layers" must be an array.' },
    ] as ValidationDiagnostic[]);
    assert.match(text, /missing required field\(s\): "structure\.title"/);
    assert.match(text, /layers: Field "layers" must be an array/);
    assert.doesNotMatch(text, /\.\.$/, 'a stripped trailing period must not leave a double stop');
  });

  it('caps a huge diagnostic list but says how many were withheld', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      code: 'INVALID_FIELD_TYPE' as const,
      severity: 'error' as const,
      path: `layers[${i}]`,
      message: `Layer at layers[${i}] must be an object.`,
    }));
    const text = summarizeDiagnostics(many, 5);
    assert.match(text, /with 20 diagnostic\(s\)/);
    assert.match(text, /\+15 more in details\.diagnostics/);
  });

  it('an empty diagnostic list still yields a sentence', () => {
    assert.equal(summarizeDiagnostics([]), 'Blueprint failed validation.');
  });
});

describe('defect F — shape errors name the expected fields', () => {
  it('reports a nested key typo by name, with the accepted keys', () => {
    const result = validateBlueprint({
      schema_version: 1,
      revision: 1,
      // `name` is the typo: the schema wants `title`.
      structure: { id: 'acme', name: 'ACME', version: '0.1.0' },
      layers: [{ id: 'L0', level: 0, title: 'Foundation' }],
      bricks: [],
      siblings: [],
      contracts: [],
      edges: [],
    });

    const unknown = result.diagnostics.filter((d) => d.code === 'UNKNOWN_FIELD');
    assert.equal(unknown.length, 1, `expected one UNKNOWN_FIELD, got ${JSON.stringify(result.diagnostics)}`);
    const diagnostic = unknown[0]!;
    assert.equal(diagnostic.path, 'structure.name');
    assert.match(diagnostic.message, /"name"/, 'the offending key must be named');
    assert.match(diagnostic.message, /accepted keys: "id", "title", "description", "version"/, 'expected keys must be listed');
  });

  it('names the accepted keys when a field that should be an object is not one', () => {
    const result = validateBlueprint({
      schema_version: 1,
      revision: 1,
      structure: 'acme', // wrong shape
      layers: [{ id: 'L0', level: 0, title: 'Foundation' }],
      bricks: [],
      siblings: [],
      contracts: [],
      edges: [],
    });
    const diagnostic = result.diagnostics.find((d) => d.path === 'structure');
    assert.ok(diagnostic !== undefined);
    assert.match(diagnostic!.message, /must be an object/);
    assert.match(diagnostic!.message, /"title"/, 'the shape error must name the expected key');
    assert.match(diagnostic!.message, /"version"/);
  });

  it('names the accepted top-level keys when the whole input is not an object', () => {
    const result = validateBlueprint([] as unknown);
    const diagnostic = result.diagnostics.find((d) => d.path === '$');
    assert.ok(diagnostic !== undefined);
    assert.match(diagnostic!.message, /schema_version/);
    assert.match(diagnostic!.message, /layers/);
  });

  it('flags an unrecognized top-level section instead of silently ignoring it', () => {
    const result = validateBlueprint({
      schema_version: 1,
      revision: 1,
      structures: { id: 'acme', title: 'ACME', version: '0.1.0' }, // typo for `structure`
      layers: [{ id: 'L0', level: 0, title: 'Foundation' }],
      bricks: [],
      siblings: [],
      contracts: [],
      edges: [],
    });
    const unknown = result.diagnostics.find((d) => d.code === 'UNKNOWN_FIELD');
    assert.ok(unknown !== undefined, 'a misspelt section must be reported');
    assert.match(unknown!.message, /"structures"/);
    assert.match(unknown!.message, /accepted keys:/);
  });
});
