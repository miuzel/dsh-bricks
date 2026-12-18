import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  DEFAULT_ALLOWED_EXACT,
  DEFAULT_ALLOWED_GLOBS,
  canonicalizePath,
  evaluateWriteGuard,
  extractBashWriteTargets,
  globToRegExp,
  inspectBashCommandForWriteGuard,
  readWriteGuardPolicy,
  recordBashGuardDenial,
  recordGuardDenial,
  toggleBrickWriteGuard,
  type GuardBindings,
  type WriteGuardPolicy,
} from '../guard.ts';
import { initStructure, readBindings, serializeConfig, readConfig } from '../storage.ts';
import { readEvents } from '../events.ts';
import { BricksError } from '../errors.ts';
import type { Blueprint } from '../model.ts';
import { cleanupTempRoots, makeBlueprint, makeTempRoot, specFilesFor } from './fixtures.ts';

const user = { kind: 'user' as const, session_id: 'sess-user' };

function expectBricksError(fn: () => unknown, code: string): BricksError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof BricksError, `expected BricksError, got ${String(err)}`);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail('expected a BricksError to be thrown');
}

const ENABLED: WriteGuardPolicy = { enabled: true, allowPaths: [] };

interface GuardWorkspace {
  readonly root: string;
  readonly blueprint: Blueprint;
}

function setup(): GuardWorkspace {
  const root = makeTempRoot();
  const blueprint = makeBlueprint({ scenario: 'no-siblings' });
  for (const [rel, content] of Object.entries(specFilesFor(blueprint))) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  initStructure({ rootDir: root, blueprint, actor: { kind: 'system' } });
  // Materialize brick source trees so symlink/realpath cases have something real to resolve.
  for (const brick of blueprint.bricks) {
    mkdirSync(join(root, brick.path ?? `bricks/${brick.id}`), { recursive: true });
    writeFileSync(join(root, brick.path ?? `bricks/${brick.id}`, 'index.ts'), 'export {};\n');
  }
  return { root, blueprint };
}

function decide(
  ws: GuardWorkspace,
  path: string,
  extra: Partial<{ policy: WriteGuardPolicy; bindings: GuardBindings; now: Date }> = {},
) {
  return evaluateWriteGuard({
    rootDir: ws.root,
    path,
    blueprint: ws.blueprint,
    policy: extra.policy ?? ENABLED,
    ...(extra.bindings !== undefined ? { bindings: extra.bindings } : {}),
    ...(extra.now !== undefined ? { now: extra.now } : {}),
  });
}

describe('core/guard: canonicalization', () => {
  it('resolves a non-existent target through its deepest existing ancestor', () => {
    const ws = setup();
    const result = canonicalizePath(ws.root, 'bricks/auth/not/yet/here.ts');
    assert.equal(result.exists, false);
    assert.equal(result.missingSegments, 3);
    assert.ok(result.real.startsWith(resolve(ws.root, 'bricks/auth')));
  });

  it('collapses ".." segments lexically', () => {
    const ws = setup();
    const result = canonicalizePath(ws.root, 'contracts/../contracts/a.md');
    assert.equal(result.absolute, resolve(ws.root, 'contracts/a.md'));
  });

  it('resolves a symlinked directory to its real target', () => {
    const ws = setup();
    const outside = makeTempRoot();
    symlinkSync(outside, join(ws.root, 'bricks/auth-linked'));
    const result = canonicalizePath(ws.root, 'bricks/auth-linked/evil.ts');
    assert.ok(result.real.startsWith(outside), `real path ${result.real} must escape to ${outside}`);
  });
});

describe('core/guard: glob matching', () => {
  it('matches "**" across segments and "*" within one segment', () => {
    const re = globToRegExp('contracts/**');
    assert.ok(re.test('contracts/a.md'));
    assert.ok(re.test('contracts/nested/deep/b.md'));
    assert.ok(!re.test('contractsXD/a.md'));
    const star = globToRegExp('scripts/*.sh');
    assert.ok(star.test('scripts/build.sh'));
    assert.ok(!star.test('scripts/nested/build.sh'));
  });
});

describe('core/guard: allow-list positive controls', () => {
  it('allows every top-level master-repo deliverable', () => {
    const ws = setup();
    const paths = [
      // g-026: metadata deliverables live under the metadata root; content deliverables at the root.
      '.dsh-bricks/blueprint.yaml',
      '.dsh-bricks/bricks.lock.json',
      'contracts/auth__token.md',
      'contracts/nested/deep.md',
      'mocks/payment-gw/server.ts',
      'integration/main.ts',
      'tests/contracts/a.test.ts',
      'scripts/build.sh',
      '.dsh-bricks/.gitignore',
      '.dsh-bricks/README.md',
    ];
    for (const p of paths) {
      const d = decide(ws, p);
      assert.equal(d.allowed, true, `${p} should be allowed (reason ${d.reason})`);
      assert.ok(['allowed-top-level', 'not-guarded'].includes(d.reason), `${p} reason=${d.reason}`);
    }
  });

  it('exposes the default allow lists so callers can audit them', () => {
    assert.ok(DEFAULT_ALLOWED_EXACT.includes('.dsh-bricks/blueprint.yaml'));
    assert.ok(DEFAULT_ALLOWED_EXACT.includes('.dsh-bricks/bricks.lock.json'));
    assert.ok(DEFAULT_ALLOWED_GLOBS.includes('contracts/**'));
    assert.ok(DEFAULT_ALLOWED_GLOBS.includes('mocks/**'));
    assert.ok(DEFAULT_ALLOWED_GLOBS.includes('integration/**'));
    assert.ok(DEFAULT_ALLOWED_GLOBS.includes('scripts/**'));
  });

  it('does NOT require mocks/ to exist (sibling/mock is optional)', () => {
    const ws = setup();
    // This fixture has zero siblings and therefore no mocks/ directory at all.
    const d = decide(ws, 'mocks/brand-new-mock/index.ts');
    assert.equal(d.allowed, true);
    assert.equal(d.reason, 'allowed-top-level');
  });

  it('honours config.write_guard.allow_paths', () => {
    const ws = setup();
    const policy: WriteGuardPolicy = { enabled: true, allowPaths: ['docs/**'] };
    const d = decide(ws, 'docs/architecture.md', { policy });
    assert.equal(d.allowed, true);
    assert.equal(d.reason, 'allowed-explicit');
  });

  it('allows .dsh-brick control-plane writes and root scratch files', () => {
    const ws = setup();
    assert.equal(decide(ws, '.dsh-bricks/.dsh-brick/config.yaml').allowed, true);
    assert.equal(decide(ws, '.dsh-bricks/.dsh-brick/events.jsonl').allowed, true);
    assert.equal(decide(ws, 'scratch-notes.md').allowed, true);
  });
});

describe('core/guard: bricks/<id>/** negative controls', () => {
  it('blocks every brick in scaffolded-or-later status', () => {
    const ws = setup();
    for (const brick of ws.blueprint.bricks) {
      const d = decide(ws, `${brick.path}/src/index.ts`);
      assert.equal(d.allowed, false, `brick ${brick.id} (${brick.status}) must be guarded`);
      assert.equal(d.reason, 'guarded-brick-path');
      assert.equal(d.brickId, brick.id);
      assert.match(d.message, new RegExp(brick.id));
      assert.ok(d.guidance !== null && d.guidance.includes('brick_dispatch_directive'));
    }
  });

  it('blocks relative, absolute and nested forms of a brick path', () => {
    const ws = setup();
    for (const p of [
      'bricks/auth/index.ts',
      './bricks/auth/index.ts',
      'bricks//auth//index.ts',
      join(ws.root, 'bricks/auth/index.ts'),
      'bricks/auth/deeply/nested/file.ts',
      'bricks/auth',
    ]) {
      assert.equal(decide(ws, p).allowed, false, `${p} must be blocked`);
    }
  });

  it('allows proposed and archived bricks (not yet / no longer protected)', () => {
    const root = makeTempRoot();
    const blueprint = makeBlueprint({ scenario: 'no-siblings', brickStatus: { gateway: 'proposed', audit: 'archived' } });
    initStructure({ rootDir: root, blueprint, actor: { kind: 'system' } });
    const ws = { root, blueprint };
    const proposed = decide(ws, 'bricks/gateway/index.ts');
    assert.equal(proposed.allowed, true);
    assert.equal(proposed.reason, 'not-guarded');
    assert.equal(decide(ws, 'bricks/audit/index.ts').allowed, true);
  });

  it('treats an undeclared brick directory as guarded (fail closed)', () => {
    const ws = setup();
    const d = decide(ws, 'bricks/unknown-brick/index.ts');
    assert.equal(d.allowed, false);
    assert.equal(d.reason, 'guarded-brick-path');
    assert.equal(d.brickStatus, null);
  });

  it('allows creating the bricks/ container itself', () => {
    const ws = setup();
    assert.equal(decide(ws, 'bricks/').allowed, true);
  });
});

describe('core/guard: traversal and symlink bypasses', () => {
  it('blocks ../ traversal that leaves the repo', () => {
    const ws = setup();
    const d = decide(ws, '../outside.txt');
    assert.equal(d.allowed, false);
    assert.equal(d.reason, 'outside-root');
    assert.equal(decide(ws, '../../etc/passwd').allowed, false);
    assert.equal(decide(ws, '/etc/passwd').allowed, false);
  });

  it('blocks a symlinked brick directory pointing outside the repo', () => {
    const ws = setup();
    const outside = makeTempRoot();
    // Point an *undeclared* brick dir at an outside directory (undeclared => still guarded).
    symlinkSync(outside, join(ws.root, 'bricks/linked-brick'));
    const d = decide(ws, 'bricks/linked-brick/escape.ts');
    assert.equal(d.allowed, false, 'must not write through a symlink that escapes the repo');
    assert.equal(d.reason, 'outside-root');
  });

  it('blocks a symlinked parent that redirects a top-level allow into a brick tree', () => {
    const ws = setup();
    // contracts/sneaky -> ../bricks/auth : looks allowed, resolves into a guarded brick.
    symlinkSync(join(ws.root, 'bricks/auth'), join(ws.root, 'contracts/sneaky'));
    const d = decide(ws, 'contracts/sneaky/index.ts');
    assert.equal(d.allowed, false, 'symlink must be resolved BEFORE allow-list matching');
    assert.equal(d.reason, 'guarded-brick-path');
    assert.equal(d.brickId, 'auth');
  });

  it('blocks a symlinked file inside a brick tree', () => {
    const ws = setup();
    const outside = join(makeTempRoot(), 'target.ts');
    writeFileSync(outside, 'x');
    symlinkSync(outside, join(ws.root, 'bricks/auth/link.ts'));
    const d = decide(ws, 'bricks/auth/link.ts');
    assert.equal(d.allowed, false);
  });

  it('still allows a symlink that stays inside the repo', () => {
    const ws = setup();
    mkdirSync(join(ws.root, 'integration/vendor'), { recursive: true });
    symlinkSync(join(ws.root, 'contracts'), join(ws.root, 'integration/linked'));
    const d = decide(ws, 'integration/linked/new.md');
    assert.equal(d.allowed, true);
    assert.equal(d.repoPath, 'contracts/new.md');
  });
});

describe('core/guard: disabled policy and unlock windows', () => {
  it('allows everything (incl. brick sources) when write_guard.enabled === false', () => {
    const ws = setup();
    const d = decide(ws, 'bricks/auth/index.ts', { policy: { enabled: false, allowPaths: [] } });
    assert.equal(d.allowed, true);
    assert.equal(d.reason, 'guard-disabled');
  });

  it('allows a brick write only inside its unlock window', () => {
    const ws = setup();
    const now = new Date('2026-12-01T00:00:00.000Z');
    const unlockUntil = new Date(now.getTime() + 60_000).toISOString();
    const bindings: GuardBindings = { bricks: { auth: { write_guard_unlocked_until: unlockUntil } } };

    const unlocked = decide(ws, 'bricks/auth/index.ts', { bindings, now });
    assert.equal(unlocked.allowed, true);
    assert.equal(unlocked.reason, 'allowed-brick-unlocked');
    assert.equal(unlocked.unlockedUntil, unlockUntil);

    // Expired window => guarded again.
    const later = new Date(now.getTime() + 120_000);
    const expired = decide(ws, 'bricks/auth/index.ts', { bindings, now: later });
    assert.equal(expired.allowed, false);
    assert.equal(expired.reason, 'guarded-brick-path');

    // Unlock is per-brick: a sibling brick stays guarded.
    assert.equal(decide(ws, 'bricks/billing/index.ts', { bindings, now }).allowed, false);
  });

  it('ignores a malformed unlock timestamp (fail closed)', () => {
    const ws = setup();
    const bindings: GuardBindings = { bricks: { auth: { write_guard_unlocked_until: 'not-a-date' } } };
    assert.equal(decide(ws, 'bricks/auth/index.ts', { bindings }).allowed, false);
  });
});

describe('core/guard: unlock toggle is a user-only gate', () => {
  it('rejects agents trying to toggle the unlock', () => {
    const ws = setup();
    for (const kind of ['master', 'supervisor', 'system'] as const) {
      expectBricksError(
        () => toggleBrickWriteGuard({ rootDir: ws.root, brickId: 'auth', enabled: true, actor: { kind } }),
        'UNAUTHORIZED_ACTOR',
      );
    }
    assert.deepEqual(readBindings(ws.root).bricks, {}, 'nothing written on rejection');
  });

  it('unlocks then restores the lock, writing guard.override_toggled both times', () => {
    const ws = setup();
    const now = new Date('2026-12-01T00:00:00.000Z');
    const unlocked = toggleBrickWriteGuard({ rootDir: ws.root, brickId: 'auth', enabled: true, actor: user, now, ttlSeconds: 60 });
    assert.equal(unlocked.unlockedUntil, new Date(now.getTime() + 60_000).toISOString());
    assert.equal(readBindings(ws.root).bricks['auth']!.write_guard_unlocked_by, 'user');

    const savedBindings = readBindings(ws.root);
    const allowed = decide(ws, 'bricks/auth/index.ts', { bindings: savedBindings, now });
    assert.equal(allowed.allowed, true);

    const relocked = toggleBrickWriteGuard({ rootDir: ws.root, brickId: 'auth', enabled: false, actor: user, now });
    assert.equal(relocked.unlockedUntil, null);
    const afterRelock = decide(ws, 'bricks/auth/index.ts', { bindings: readBindings(ws.root), now });
    assert.equal(afterRelock.allowed, false, 'lock must be restorable');

    const toggles = readEvents({ file: join(ws.root, '.dsh-bricks/.dsh-brick/events.jsonl') }).filter(
      (e) => e.type === 'guard.override_toggled',
    );
    assert.equal(toggles.length, 2);
    assert.deepEqual(toggles.map((e) => e.payload['enabled']), [true, false]);
  });

  it('rejects a non-positive ttl', () => {
    const ws = setup();
    expectBricksError(
      () => toggleBrickWriteGuard({ rootDir: ws.root, brickId: 'auth', enabled: true, actor: user, ttlSeconds: 0 }),
      'INVALID_INPUT',
    );
  });
});

describe('core/guard: guard.write_denied recording', () => {
  it('records a structured denial event', () => {
    const ws = setup();
    const d = decide(ws, 'bricks/auth/index.ts');
    assert.equal(d.allowed, false);
    const seq = recordGuardDenial(ws.root, { path: 'bricks/auth/index.ts', tool: 'write', decision: d });
    const event = readEvents({ file: join(ws.root, '.dsh-bricks/.dsh-brick/events.jsonl') }).find((e) => e.seq === seq)!;
    assert.equal(event.type, 'guard.write_denied');
    assert.equal(event.payload['brick_id'], 'auth');
    assert.equal(event.payload['reason'], 'guarded-brick-path');
    assert.equal(event.actor.kind, 'master');
  });
});

describe('core/guard: bash static target detection', () => {
  it('extracts redirect, tee, cp/mv/rm/touch/mkdir and sed -i targets', () => {
    const cases: { command: string; expected: string }[] = [
      { command: 'echo hi > bricks/auth/index.ts', expected: 'bricks/auth/index.ts' },
      { command: 'echo hi >> bricks/auth/index.ts', expected: 'bricks/auth/index.ts' },
      { command: 'cat foo | tee bricks/auth/out.txt', expected: 'bricks/auth/out.txt' },
      { command: 'cp /tmp/x bricks/auth/x.ts', expected: 'bricks/auth/x.ts' },
      { command: 'mv a.txt bricks/auth/a.txt', expected: 'bricks/auth/a.txt' },
      { command: 'rm -rf bricks/auth/src', expected: 'bricks/auth/src' },
      { command: 'touch bricks/auth/new.ts', expected: 'bricks/auth/new.ts' },
      { command: 'mkdir -p bricks/auth/deep', expected: 'bricks/auth/deep' },
      { command: "sed -i 's/a/b/' bricks/auth/index.ts", expected: 'bricks/auth/index.ts' },
      { command: "perl -pi -e 's/a/b/' bricks/auth/index.ts", expected: 'bricks/auth/index.ts' },
      { command: 'cd bricks/auth && rm index.ts', expected: 'bricks/auth' },
      { command: 'git -C bricks/auth checkout -- .', expected: 'bricks/auth' },
    ];
    for (const { command, expected } of cases) {
      const targets = extractBashWriteTargets(command).map((t) => t.path);
      assert.ok(targets.includes(expected), `${command} => ${JSON.stringify(targets)} must include ${expected}`);
    }
  });

  it('does not flag read-only or descriptor-duplication forms', () => {
    for (const command of ['git status', 'ls -la', 'cat a.txt', 'node --version', 'echo hi >&2', 'echo x 2>&1']) {
      const report = inspectBashCommandForWriteGuard({ rootDir: makeTempRoot(), command });
      assert.equal(report.allowed, true, `${command} should not be flagged (${report.message})`);
    }
  });

  it('blocks common bash writes into guarded bricks', () => {
    const ws = setup();
    const commands = [
      'echo hi > bricks/auth/index.ts',
      'cp /tmp/x.ts bricks/auth/x.ts',
      'rm -rf bricks/auth',
      "sed -i 's/a/b/' bricks/auth/index.ts",
      'cd bricks/auth && touch new.ts',
      'git -C bricks/auth clean -fdx',
    ];
    for (const command of commands) {
      const report = inspectBashCommandForWriteGuard({
        rootDir: ws.root,
        command,
        blueprint: ws.blueprint,
        policy: ENABLED,
      });
      assert.equal(report.allowed, false, `${command} must be blocked`);
      assert.ok(report.violations.length > 0);
      assert.ok(report.message.includes('brick_dispatch_directive'));
    }
  });

  it('allows bash writes to top-level deliverables and mocks/', () => {
    const ws = setup();
    for (const command of [
      'echo "a: 1" > .dsh-bricks/blueprint.yaml',
      'cp spec.md contracts/new.md',
      'mkdir -p mocks/payment-gw',
      'echo x > scripts/build.sh',
      'echo x > integration/main.ts',
    ]) {
      const report = inspectBashCommandForWriteGuard({ rootDir: ws.root, command, blueprint: ws.blueprint, policy: ENABLED });
      assert.equal(report.allowed, true, `${command}: ${report.message}`);
    }
  });

  it('reuses the unlock window for bash targets', () => {
    const ws = setup();
    const now = new Date('2026-12-01T00:00:00.000Z');
    const bindings: GuardBindings = {
      bricks: { auth: { write_guard_unlocked_until: new Date(now.getTime() + 60_000).toISOString() } },
    };
    const unlocked = inspectBashCommandForWriteGuard({
      rootDir: ws.root,
      command: 'echo hi > bricks/auth/index.ts',
      blueprint: ws.blueprint,
      policy: ENABLED,
      bindings,
      now,
    });
    assert.equal(unlocked.allowed, true);

    const otherBrick = inspectBashCommandForWriteGuard({
      rootDir: ws.root,
      command: 'echo hi > bricks/billing/index.ts',
      blueprint: ws.blueprint,
      policy: ENABLED,
      bindings,
      now,
    });
    assert.equal(otherBrick.allowed, false);
  });

  it('blocks bash traversal escapes and symlinked brick dirs', () => {
    const ws = setup();
    const outside = makeTempRoot();
    const escape = inspectBashCommandForWriteGuard({
      rootDir: ws.root,
      command: 'echo pwned > ../outside.txt',
      blueprint: ws.blueprint,
      policy: ENABLED,
    });
    assert.equal(escape.allowed, false);

    symlinkSync(outside, join(ws.root, 'bricks/linked-brick'));
    const viaLink = inspectBashCommandForWriteGuard({
      rootDir: ws.root,
      command: 'echo pwned > bricks/linked-brick/evil.ts',
      blueprint: ws.blueprint,
      policy: ENABLED,
    });
    assert.equal(viaLink.allowed, false);
  });

  it('records guard.write_denied for each blocked bash target', () => {
    const ws = setup();
    const report = inspectBashCommandForWriteGuard({
      rootDir: ws.root,
      command: 'echo a > bricks/auth/x.ts && echo b > bricks/billing/y.ts',
      blueprint: ws.blueprint,
      policy: ENABLED,
    });
    assert.equal(report.violations.length, 2);
    recordBashGuardDenial(ws.root, report);
    const denied = readEvents({ file: join(ws.root, '.dsh-bricks/.dsh-brick/events.jsonl') }).filter(
      (e) => e.type === 'guard.write_denied',
    );
    assert.equal(denied.length, 2);
    assert.ok(denied.every((e) => e.payload['tool'] === 'bash'));
    assert.ok(denied.every((e) => e.payload['detection'] === 'best-effort-static'));
  });

  it('never executes the command it inspects', () => {
    const ws = setup();
    const marker = join(ws.root, 'contracts/executed.txt');
    const report = inspectBashCommandForWriteGuard({
      rootDir: ws.root,
      command: `touch ${marker} && echo x > bricks/auth/index.ts`,
      blueprint: ws.blueprint,
      policy: ENABLED,
    });
    assert.equal(report.allowed, false);
    assert.equal(
      // File must not exist because inspection is purely static.
      (() => {
        try {
          readFileSync(marker);
          return true;
        } catch {
          return false;
        }
      })(),
      false,
    );
  });
});

describe('core/guard: policy loading', () => {
  it('reads enabled/allow_paths from the project config', () => {
    const ws = setup();
    assert.deepEqual(readWriteGuardPolicy(ws.root), { enabled: true, allowPaths: [] });

    const config = readConfig(ws.root);
    writeFileSync(
      join(ws.root, '.dsh-bricks/.dsh-brick/config.yaml'),
      serializeConfig({ ...config, write_guard: { enabled: false, allow_paths: ['docs/**'] } }),
    );
    assert.deepEqual(readWriteGuardPolicy(ws.root), { enabled: false, allowPaths: ['docs/**'] });
  });

  it('fails closed to enabled when the config file is missing', () => {
    const root = makeTempRoot();
    assert.deepEqual(readWriteGuardPolicy(root), { enabled: true, allowPaths: [] });
  });
});

process.on('exit', cleanupTempRoots);
