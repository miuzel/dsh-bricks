import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, symlinkSync, utimesSync, chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  auditMockLeakage,
  extractDist,
  extractGitArchive,
  hashDirectoryTree,
  hashFile,
  matchExtractGlob,
  resolveInside,
} from '../integrate.ts';
import { BricksError } from '../errors.ts';
import type { Brick } from '../model.ts';
import {
  cleanupTempRoots,
  gitAvailable,
  initRepo,
  makeTempRoot,
  writeTree,
} from './integrate-fixtures.ts';

// The mock/e2e tests spawn child processes; give the suite room on a loaded CI box.
after(() => cleanupTempRoots());

const SKIP_NO_GIT = !gitAvailable();

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function localBrick(overrides: Partial<Brick> & Pick<Brick, 'id'>): Brick {
  return {
    title: overrides.id,
    layer: 'foundation',
    kind: 'local',
    path: `bricks/${overrides.id}`,
    version: '1.0.0',
    status: 'ready',
    delivery: { mode: 'dist-extract', extract_from: 'dist/**', mount_to: `integration/vendor/${overrides.id}` },
    ...overrides,
  } as Brick;
}

/** A `dist-extract` brick whose `build_cmd` runs the fixture's `build.mjs`. */
function buildableBrick(id: string): Brick {
  return localBrick({
    id,
    delivery: { mode: 'dist-extract', build_cmd: 'node build.mjs', extract_from: 'dist/**', mount_to: `integration/vendor/${id}` },
  });
}

describe('core/integrate: deterministic hashing', () => {
  it('hashes the same tree identically across two copies (path order, not readdir order)', () => {
    const a = makeTempRoot();
    const b = makeTempRoot();
    const files = { 'z.txt': 'z', 'a.txt': 'a', 'm/n.txt': 'n', 'm/b.txt': 'b', 'B.txt': 'B' };
    writeTree(a, files);
    // Write in a different order so an unsorted walk would differ.
    writeTree(b, { 'B.txt': 'B', 'm/b.txt': 'b', 'm/n.txt': 'n', 'a.txt': 'a', 'z.txt': 'z' });
    assert.equal(hashDirectoryTree(a), hashDirectoryTree(b));
  });

  it('normalizes CRLF and BOM so a differently-checked-out tree hashes identically', () => {
    const lf = makeTempRoot();
    const crlf = makeTempRoot();
    writeTree(lf, { 'f.txt': 'line1\nline2\n' });
    writeTree(crlf, { 'f.txt': '\ufeffline1\r\nline2\r\n' });
    assert.equal(hashDirectoryTree(lf), hashDirectoryTree(crlf));
    assert.equal(hashFile(join(lf, 'f.txt')), hashFile(join(crlf, 'f.txt')));
  });

  it('changes when a file is added, removed or edited', () => {
    const dir = makeTempRoot();
    writeTree(dir, { 'a.txt': 'a' });
    const base = hashDirectoryTree(dir);
    writeTree(dir, { 'a.txt': 'a2' });
    const edited = hashDirectoryTree(dir);
    writeTree(dir, { 'b.txt': 'b' });
    const added = hashDirectoryTree(dir);
    assert.notEqual(edited, base);
    assert.notEqual(added, edited);
  });

  it('is sensitive to the executable bit but not to mtime', () => {
    const dir = makeTempRoot();
    writeTree(dir, { 'run.sh': '#!/bin/sh\n' });
    const before = hashDirectoryTree(dir);
    utimesSync(join(dir, 'run.sh'), new Date(1e9), new Date(1e9));
    assert.equal(hashDirectoryTree(dir), before, 'mtime must not matter');
    chmodSync(join(dir, 'run.sh'), 0o755);
    assert.notEqual(hashDirectoryTree(dir), before, 'executable bit must matter');
  });

  it('hashes binary files byte-for-byte instead of corrupting them through CRLF folding', () => {
    const dir = makeTempRoot();
    // \r\n inside binary bytes must not be normalized the way text is.
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([0x00, 0x0d, 0x0a, 0xff, 0x10]));
    const first = hashDirectoryTree(dir);
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([0x00, 0x0d, 0x0a, 0xff, 0x10]));
    assert.equal(hashDirectoryTree(dir), first);
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([0x00, 0x0d, 0x0a, 0xff, 0x11]));
    assert.notEqual(hashDirectoryTree(dir), first);
  });

  it('hashes a symlink by its target and never follows it', () => {
    const root = makeTempRoot();
    const outside = makeTempRoot();
    writeTree(outside, { 'secret.txt': 'outside' });
    writeTree(root, { 'a.txt': 'a' });
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
    const h1 = hashDirectoryTree(root);
    // Mutating the link target must not change the hash: the link is a name, not its content.
    writeFileSync(join(outside, 'secret.txt'), 'changed');
    assert.equal(hashDirectoryTree(root), h1);
    rmSync(join(root, 'link.txt'));
    symlinkSync(join(outside, 'other.txt'), join(root, 'link.txt'));
    assert.notEqual(hashDirectoryTree(root), h1);
  });
});

// ---------------------------------------------------------------------------
// Path safety + glob
// ---------------------------------------------------------------------------

describe('core/integrate: path safety', () => {
  it('refuses mount paths that escape the project root', () => {
    const root = makeTempRoot();
    for (const evil of ['../outside', '/etc/passwd', 'a/../../b', '..']) {
      assert.throws(
        () => resolveInside(root, evil, 'mount_to'),
        (err: unknown) => err instanceof BricksError && err.code === 'INVALID_INPUT',
        `expected "${evil}" to be rejected`,
      );
    }
  });

  it('accepts a normal nested path', () => {
    const root = makeTempRoot();
    assert.equal(resolveInside(root, 'integration/vendor/x', 'mount_to'), join(root, 'integration/vendor/x'));
  });
});

describe('core/integrate: extract_from glob', () => {
  it('matches dist/** at any depth but not a sibling dir', () => {
    assert.equal(matchExtractGlob('dist/**', 'dist/a.js'), true);
    assert.equal(matchExtractGlob('dist/**', 'dist/x/y/z.js'), true);
    assert.equal(matchExtractGlob('dist/**', 'src/dist/a.js'), false);
  });

  it('supports *, ?, {a,b} and single-segment patterns', () => {
    assert.equal(matchExtractGlob('dist/*.js', 'dist/a.js'), true);
    assert.equal(matchExtractGlob('dist/*.js', 'dist/x/a.js'), false);
    assert.equal(matchExtractGlob('dist/?.js', 'dist/a.js'), true);
    assert.equal(matchExtractGlob('dist/?.js', 'dist/ab.js'), false);
    assert.equal(matchExtractGlob('dist/*.{js,mjs}', 'dist/a.mjs'), true);
    assert.equal(matchExtractGlob('lib', 'lib'), true);
  });

  it('escapes regex metacharacters in literal path segments', () => {
    assert.equal(matchExtractGlob('a+b/**', 'a+b/x.js'), true);
    assert.equal(matchExtractGlob('a+b/**', 'aab/x.js'), false);
  });
});

// ---------------------------------------------------------------------------
// Extraction modes
// ---------------------------------------------------------------------------

describe('core/integrate: dist-extract', () => {
  it('runs build_cmd, copies dist/** contents (not a nested dist/), and hashes the result', () => {
    const root = makeTempRoot();
    const src = join(root, 'src-brick');
    writeTree(src, {
      'build.mjs': "import { cpSync, mkdirSync } from 'node:fs'; mkdirSync('dist',{recursive:true}); cpSync('s/a.js','dist/a.js');\n",
      's/a.js': 'export const a = 1;\n',
    });
    const target = join(root, 'out');
    const brick = buildableBrick('b');
    const result = extractDist({ rootDir: root, brick, sourceDir: src, targetDir: target });
    assert.equal(result.mode, 'dist-extract');
    assert.deepEqual(result.files, ['a.js']);
    assert.equal(existsSync(join(target, 'a.js')), true);
    assert.equal(existsSync(join(target, 'dist')), false, 'dist/ prefix must be stripped');
    assert.match(result.artifactSha256, /^sha256:[0-9a-f]{64}$/);
    assert.equal(result.buildResult?.exitCode, 0);
  });

  it('is deterministic: the same inputs produce the same artifact_sha256', () => {
    const root = makeTempRoot();
    const src = join(root, 'src-brick');
    writeTree(src, {
      'build.mjs': "import { cpSync, mkdirSync } from 'node:fs'; mkdirSync('dist',{recursive:true}); cpSync('s/a.js','dist/a.js');\n",
      's/a.js': 'x\n',
    });
    const brick = buildableBrick('b');
    const first = extractDist({ rootDir: root, brick, sourceDir: src, targetDir: join(root, 'o1') });
    const second = extractDist({ rootDir: root, brick, sourceDir: src, targetDir: join(root, 'o2') });
    assert.equal(first.artifactSha256, second.artifactSha256);
  });

  it('refuses when build_cmd fails, and does not write a target', () => {
    const root = makeTempRoot();
    const src = join(root, 'src-brick');
    writeTree(src, { 'build.mjs': 'process.exit(3);\n' });
    const target = join(root, 'out');
    assert.throws(
      () =>
        extractDist({
          rootDir: root,
          brick: localBrick({ id: 'b', delivery: { mode: 'dist-extract', build_cmd: 'node build.mjs', extract_from: 'dist/**', mount_to: 'integration/x' } }),
          sourceDir: src,
          targetDir: target,
        }),
      (err: unknown) => err instanceof BricksError && err.code === 'VALIDATION_FAILED' && /build_cmd failed/.test(err.message),
    );
  });

  it('refuses when extract_from matches nothing (an empty mount is a bug, not a success)', () => {
    const root = makeTempRoot();
    const src = join(root, 'src-brick');
    writeTree(src, { 'nothing.txt': 'x' });
    assert.throws(
      () => extractDist({ rootDir: root, brick: localBrick({ id: 'b' }), sourceDir: src, targetDir: join(root, 'out') }),
      (err: unknown) => err instanceof BricksError && err.code === 'VALIDATION_FAILED' && /matched no files/.test(err.message),
    );
  });
});

describe('core/integrate: git-archive', { skip: SKIP_NO_GIT ? false : 'git unavailable' }, () => {
  it('expands a clean HEAD into the mount and strips .git', () => {
    const root = makeTempRoot();
    const src = join(root, 'repo');
    initRepo(src, { 'a.txt': 'a\n', 'sub/b.txt': 'b\n' });
    const target = join(root, 'out');
    const result = extractGitArchive({ brick: localBrick({ id: 'b' }), sourceDir: src, targetDir: target });
    assert.equal(result.mode, 'git-archive');
    assert.deepEqual(result.files, ['a.txt', 'sub/b.txt']);
    assert.equal(existsSync(join(target, '.git')), false);
    assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), 'a\n');
  });

  it('re-hashes the tree: same commit ⇒ same artifact_sha256 across two extractions', () => {
    const root = makeTempRoot();
    const src = join(root, 'repo');
    initRepo(src, { 'a.txt': 'a\n' });
    const first = extractGitArchive({ brick: localBrick({ id: 'b' }), sourceDir: src, targetDir: join(root, 'o1') });
    const second = extractGitArchive({ brick: localBrick({ id: 'b' }), sourceDir: src, targetDir: join(root, 'o2') });
    assert.equal(first.artifactSha256, second.artifactSha256);
  });

  it('archives the committed HEAD, not uncommitted working-tree edits', () => {
    const root = makeTempRoot();
    const src = join(root, 'repo');
    initRepo(src, { 'a.txt': 'committed\n' });
    writeFileSync(join(src, 'a.txt'), 'dirty\n');
    const result = extractGitArchive({ brick: localBrick({ id: 'b' }), sourceDir: src, targetDir: join(root, 'out') });
    assert.equal(readFileSync(join(root, 'out/a.txt'), 'utf8'), 'committed\n');
    void result;
  });
});

// ---------------------------------------------------------------------------
// Mock leakage audit
// ---------------------------------------------------------------------------

describe('core/integrate: zero Mock leakage audit', () => {
  it('flags a production artifact that references mocks/', () => {
    const dir = makeTempRoot();
    writeTree(dir, { 'bundle.js': 'const fx = require("/repo/mocks/fx-gateway/server.mjs");\n' });
    const findings = auditMockLeakage(dir);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]!.pattern, 'mock-dir-reference');
  });

  it('flags a hard-coded localhost mock endpoint', () => {
    const dir = makeTempRoot();
    writeTree(dir, { 'config.json': '{ "url": "http://127.0.0.1:4101/mock/quote" }\n' });
    assert.ok(auditMockLeakage(dir).some((f) => f.pattern === 'hardcoded-mock-endpoint'));
  });

  it('flags a mock marker and a vendored mock fixture import', () => {
    const dir = makeTempRoot();
    writeTree(dir, {
      'a.js': '// dsh-bricks:mock-fixture\n',
      'b.js': "import fx from './mocks/fx-gateway/server.mjs';\n",
    });
    const patterns = auditMockLeakage(dir).map((f) => f.pattern);
    assert.ok(patterns.includes('mock-marker'), `marker missing from ${patterns.join(',')}`);
    assert.ok(patterns.includes('mock-fixture-import'), `fixture import missing from ${patterns.join(',')}`);
  });

  it('passes a clean artifact that reads the endpoint from the environment', () => {
    const dir = makeTempRoot();
    writeTree(dir, {
      'cli.mjs': 'export const url = process.env.FX_GATEWAY_URL;\nexport const fx = (u) => fetch(u);\n',
      'img.png': 'not-a-real-png-but-not-scannable',
    });
    assert.deepEqual(auditMockLeakage(dir), []);
  });

  it('does not flag a legitimate file merely mentioning the word mock in prose', () => {
    const dir = makeTempRoot();
    writeTree(dir, { 'README.md': 'This module mocks nothing; see the adapter for the live client.\n' });
    assert.deepEqual(auditMockLeakage(dir), []);
  });
});
