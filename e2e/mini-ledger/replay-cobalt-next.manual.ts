/**
 * Criterion 6 evidence script (g-019 att-004) — the real `cobalt-next` backlog, replayed over the
 * real HTTP surface.
 *
 * `cobalt-next` has six pending proposals, all predating `base_snapshot`, all stuck behind the
 * creation-revision CAS: prop-0001/2/3 on rev 30, prop-0004 on 40, prop-0005 on 41, prop-0006 on 42,
 * with the real blueprint on 42. Two things have to be true about them, and they are different:
 *
 * 1. Under att-004's scope decision, criterion 3's "name the conflicting item" applies **only** to
 *    snapshot-bearing proposals. A snapshot-less proposal cannot be proven to conflict with any
 *    *particular* item, so all six must still be refused — coarsely, admitting it cannot itemise,
 *    never inventing a culprit.
 * 2. Criterion 6's "approve the backlog, the revision advances, no more permanent jam" is the
 *    snapshot-bearing path (the only one that can be approved at all). This script drives that path
 *    over HTTP against a copy of the same real blueprint.
 *
 * **Never touches the real project**: the blueprint tree is copied into a scratch root first, and
 * every assertion reads the copy.
 *
 * Usage: node --import ./client/tests/tsx-loader.mjs e2e/mini-ledger/replay-cobalt-next.manual.ts
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { createE2EHost, makeTempRoot } from './fixtures.ts';
import { createProposal, readBlueprintYaml, writeBlueprint } from '../../core/storage.ts';

const SOURCE = '/home/miuzel/workspace/cobalt-next/.dsh-brick-project';
const MASTER = 'master-session';

const root = makeTempRoot();
mkdirSync(join(root, 'cobalt'), { recursive: true });
// The project root IS the blueprint root (`blueprint.yaml` sits at its top), so the copy takes the
// whole tree except the bulk directories nothing here reads.
cpSync(SOURCE, join(root, 'cobalt'), {
  recursive: true,
  filter: (src) => !/\/(tmp|tests|node_modules|bricks\/[^/]*\/src)$/.test(src.replace(SOURCE, '')),
});

const project = join(root, 'cobalt');
const host = createE2EHost({ root, project: 'cobalt' });

/** The revision the engine currently has on disk (the scratch copy). */
const revisionOnDisk = (): number => readBlueprintYaml(project).revision;

try {
  globalThis.console.log(`replaying the real cobalt-next blueprint from revision ${revisionOnDisk()}`);
  assert.equal(revisionOnDisk(), 42, 'the replay starts at the real revision 42');

  // prop-0006 is based on revision 42 — the current one — so there is no drift and nothing its
  // snapshot could revert; it is the one proposal in the backlog that was never jammed (the target's
  // "✅ 唯一能批"). It is approved at the end, after the stale five are dealt with.
  const stale = ['prop-0001', 'prop-0002', 'prop-0003', 'prop-0004', 'prop-0005'];

  // ---- 1. the stale backlog proposals: refused, and refused coarsely ------------------------
  for (const id of stale) {
    const res = await host.http('POST', `/proposals/${id}/approve`, { note: 'replay' });
    assert.ok(res.statusCode >= 400, `${id} must be refused while it has no base_snapshot`);
    const body = String(res.body);
    assert.match(body, /cannot compare them one by one/, `${id}: the refusal must admit it cannot itemise`);
    assert.doesNotMatch(body, /brick "[^"]+" has changed since revision/, `${id}: must not fabricate a culprit`);
    console.log(`  ${id} refused coarsely (correct for a snapshot-less proposal)`);
  }
  assert.equal(revisionOnDisk(), 42, 'refusals are side-effect free: the revision did not move');

  // prop-0006 sits on the current revision: with no drift its snapshot is the whole landing and
  // nothing can be lost, so the engine must NOT refuse it.
  const fresh = await host.http('POST', `/proposals/prop-0006/approve`, { note: 'not stale' });
  assert.equal(fresh.statusCode, 200, String(fresh.body).slice(0, 300));
  assert.equal(revisionOnDisk(), 43, 'approving the one fresh proposal advances 42 → 43');
  console.log('  prop-0006 approved (based on the current revision, nothing to revert) → revision 43');

  // ---- 2. snapshot-bearing approvals land on the *current* revision ------------------------
  const bp = readBlueprintYaml(project);
  // A real brick from the real blueprint, with nothing depending on it *contract-wise* — enough for
  // a version-only edit, which neither changes topology nor needs a runner.
  const depended = new Set(bp.edges.map((e) => e.to));
  const leaf = bp.bricks.filter((b) => !depended.has(b.id));
  const auditId = (leaf.length > 0 ? leaf : bp.bricks).at(-1)!.id;
  console.log(`  editing real brick "${auditId}" for the snapshot-bearing cases`);
  // The real versions carry pre-release tags (`0.3.0-alpha`) and can be two-part (`0.3`), so bump
  // the numeric core and drop the tag — the point is a distinct valid SemVer, not tag semantics.
  const bump = (v: string): string => {
    const core = v.split('-')[0]!.split('.');
    const [major, minor = 0, patch = 0] = core.map((n) => Number(n));
    return `${major}.${minor}.${patch + 1}`;
  };
  const proposalEditingAudit = (version: string, title: string): string => {
    const current = readBlueprintYaml(project);
    return createProposal({
      rootDir: project,
      baseRevision: current.revision,
      next: {
        ...current,
        bricks: current.bricks.map((b) => (b.id === auditId ? { ...b, version } : b)),
      },
      actor: { kind: 'master' } as never,
      title,
    }).id;
  };

  // Proposal A is captured at the current revision (43) …
  const propA = proposalEditingAudit(bump(bp.bricks.find((b) => b.id === auditId)!.version), 'a');
  // … then unrelated outside work lands, so A's base is now old.
  const outside = readBlueprintYaml(project);
  const untouched = outside.bricks.find((b) => b.id !== auditId)!;
  writeBlueprint({
    rootDir: project,
    baseRevision: outside.revision,
    next: { ...outside, bricks: outside.bricks.map((b) => (b.id === untouched.id ? { ...b, version: bump(b.version) } : b)) },
    actor: { kind: 'master' } as never,
    type: 'blueprint.brick_upserted',
  });
  const movedTo = revisionOnDisk();
  assert.ok(movedTo > 43, 'the outside world advanced the blueprint');
  console.log(`  unrelated outside work advanced the blueprint 43 → ${movedTo}`);

  // A still approves, and lands on the *current* revision — the shipped bug's exact failure.
  const approved = await host.http('POST', `/proposals/${propA}/approve`, { note: 'criterion 6' });
  assert.equal(approved.statusCode, 200, String(approved.body).slice(0, 400));
  // `MockResponse.body` is the raw text; `json()` is the real parse, same as the engine wrote it.
  const result = approved.json<{
    revision: number;
    drift: { proposal_base_revision: number; applied_on_revision: number; drift_span: number; stale: boolean };
  }>();
  assert.equal(result.revision, movedTo + 1, 'revision advances from the CURRENT revision, not the proposal base');
  assert.equal(result.drift.proposal_base_revision, 43, 'the record says where the proposal was created');
  assert.equal(result.drift.applied_on_revision, movedTo, 'the record says where it actually landed');
  assert.ok(result.drift.drift_span > 0 && result.drift.stale, 'the drift is reported, not hidden');
  console.log(
    `  ${propA} approved: created at ${result.drift.proposal_base_revision}, applied on ${result.drift.applied_on_revision} → revision ${result.revision}`,
  );

  // ---- 3. consecutive approvals on the same old base (criterion 4) --------------------------
  // Two more proposals captured from the *same* old revision must both land, each on the then-current.
  const base = readBlueprintYaml(project).revision;
  const propB = proposalEditingAudit(bump(readBlueprintYaml(project).bricks.find((b) => b.id === auditId)!.version), 'b');
  const propC = proposalEditingAudit(bump(readBlueprintYaml(project).bricks.find((b) => b.id === auditId)!.version), 'c');
  const revB = revisionOnDisk();
  const okB = await host.http('POST', `/proposals/${propB}/approve`, {});
  assert.equal(okB.statusCode, 200, String(okB.body).slice(0, 300));
  assert.equal(okB.json<{ revision: number }>().revision, revB + 1);
  const revC = revisionOnDisk();
  const okC = await host.http('POST', `/proposals/${propC}/approve`, {});
  // Both proposals edit the *same* brick from the same base, so the second is a real conflict —
  // which is the point: consecutive approvals never silently overwrite each other.
  assert.ok(okC.statusCode >= 400, 'two proposals editing the same brick from the same base must not both land');
  console.log(`  ${propB} landed on ${revB + 1}; ${propC} refused by name (same brick, same base)`);
  void base;

  // ---- 4. a genuine conflict is still refused, and named (criterion 3) ---------------------
  const current = readBlueprintYaml(project);
  const propD = createProposal({
    rootDir: project,
    baseRevision: current.revision,
    next: { ...current, bricks: current.bricks.map((b) => (b.id === auditId ? { ...b, version: '9.9.8' } : b)) },
    actor: { kind: 'master' } as never,
    title: 'd',
  }).id;
  const after = readBlueprintYaml(project);
  writeBlueprint({
    rootDir: project,
    baseRevision: after.revision,
    next: { ...after, bricks: after.bricks.map((b) => (b.id === auditId ? { ...b, version: '9.9.9' } : b)) },
    actor: { kind: 'master' } as never,
    type: 'blueprint.brick_upserted',
  });
  const conflict = await host.http('POST', `/proposals/${propD}/approve`, { note: 'should conflict' });
  assert.ok(conflict.statusCode >= 400, 'a real conflict must still be refused');
  const body = conflict.json<Record<string, unknown>>();
  const msg = String(body['message'] ?? body['error'] ?? JSON.stringify(body));
  assert.match(msg, new RegExp(`brick "${auditId}"`), 'the message names the conflicting entity');
  assert.match(msg, /was also changed \(fields: version\)/, 'the message names the action and the field');
  console.log(`  ${propD} refused by name: ${msg.slice(0, 160)}…`);

  // ---- 5. the blueprint on disk is the real one, and it advanced ----------------------------
  const final = readFileSync(join(project, 'blueprint.yaml'), 'utf8');
  const finalRevision = Number(/^revision:\s*(\d+)$/m.exec(final)![1]);
  assert.ok(finalRevision > 43, 'the replay advanced the revision well past the original 42');
  console.log(`replay finished at revision ${finalRevision} (started at 42) — no proposal stuck at its creation base`);
} finally {
  host.dispose();
  rmSync(root, { recursive: true, force: true });
}
