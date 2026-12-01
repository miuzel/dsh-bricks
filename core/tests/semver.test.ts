import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareSemver,
  isValidSemver,
  isValidSemverRange,
  parseSemver,
  satisfiesSemverRange,
} from '../semver.ts';

describe('core/semver: parseSemver & compareSemver', () => {
  it('parses valid SemVer 2.0.0 versions including prerelease and build metadata', () => {
    const basic = parseSemver('1.2.3');
    assert.deepEqual(basic, {
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
      build: [],
      raw: '1.2.3',
    });

    const full = parseSemver('0.12.34-alpha.1.beta+build.20261202');
    assert.deepEqual(full, {
      major: 0,
      minor: 12,
      patch: 34,
      prerelease: ['alpha', '1', 'beta'],
      build: ['build', '20261202'],
      raw: '0.12.34-alpha.1.beta+build.20261202',
    });

    const buildWithHyphen = parseSemver('1.2.3+build-1');
    assert.deepEqual(buildWithHyphen, {
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
      build: ['build-1'],
      raw: '1.2.3+build-1',
    });

    assert.deepEqual(parseSemver('1.2.3-0')?.prerelease, ['0']);
    assert.deepEqual(parseSemver('1.2.3-0a')?.prerelease, ['0a']);
  });

  it('rejects malformed SemVer strings', () => {
    const invalid = [
      '',
      '1',
      '1.2',
      '1.2.3.4',
      'v1.2.3',
      '01.2.3',
      '1.02.3',
      '1.2.03',
      '1.2.3-',
      '1.2.3+',
      '1.2.3-01',
      '1.2.3-alpha..1',
      '1.2.3+build..1',
      ' 1.2.3',
      '1.2.3 ',
      '1.2.x',
    ];
    for (const value of invalid) {
      assert.equal(isValidSemver(value), false, `expected "${value}" to be invalid`);
      assert.equal(parseSemver(value), null, `expected parseSemver("${value}") to be null`);
    }
  });

  it('orders versions strictly per SemVer 2.0.0 §11 (ignoring build metadata)', () => {
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
      '1.0.1',
      '1.2.0',
      '2.0.0',
    ].map((v) => parseSemver(v)!);

    for (let i = 0; i < ordered.length - 1; i++) {
      assert.equal(compareSemver(ordered[i]!, ordered[i + 1]!), -1);
      assert.equal(compareSemver(ordered[i + 1]!, ordered[i]!), 1);
    }

    assert.equal(compareSemver(parseSemver('1.0.0+build.1')!, parseSemver('1.0.0+build.2')!), 0);
  });
});

describe('core/semver: range syntax and satisfaction', () => {
  it('supports exact, caret, tilde, comparators, x-ranges, hyphens, AND and OR ranges', () => {
    // Exact
    assert.equal(satisfiesSemverRange('1.2.3', '1.2.3'), true);
    assert.equal(satisfiesSemverRange('1.2.4', '1.2.3'), false);
    assert.equal(satisfiesSemverRange('1.2.3', '=1.2.3'), true);

    // Caret
    assert.equal(satisfiesSemverRange('1.2.0', '^1.2.0'), true);
    assert.equal(satisfiesSemverRange('1.9.9', '^1.2.0'), true);
    assert.equal(satisfiesSemverRange('2.0.0', '^1.2.0'), false);
    assert.equal(satisfiesSemverRange('1.1.9', '^1.2.0'), false);
    assert.equal(satisfiesSemverRange('0.2.5', '^0.2.3'), true);
    assert.equal(satisfiesSemverRange('0.3.0', '^0.2.3'), false);
    assert.equal(satisfiesSemverRange('0.0.3', '^0.0.3'), true);
    assert.equal(satisfiesSemverRange('0.0.4', '^0.0.3'), false);
    assert.equal(satisfiesSemverRange('0.0.9', '^0.0'), true);
    assert.equal(satisfiesSemverRange('0.1.0', '^0.0'), false);
    assert.equal(satisfiesSemverRange('0.9.9', '^0'), true);
    assert.equal(satisfiesSemverRange('1.0.0', '^0'), false);

    // Tilde
    assert.equal(satisfiesSemverRange('1.2.9', '~1.2.3'), true);
    assert.equal(satisfiesSemverRange('1.3.0', '~1.2.3'), false);
    assert.equal(satisfiesSemverRange('1.9.0', '~1'), true);
    assert.equal(satisfiesSemverRange('2.0.0', '~1'), false);
    assert.equal(satisfiesSemverRange('0.2.9', '~0.2.0'), true);
    assert.equal(satisfiesSemverRange('0.3.0', '~0.2.0'), false);

    // AND comparators
    assert.equal(satisfiesSemverRange('1.5.0', '>=1.0.0 <2.0.0'), true);
    assert.equal(satisfiesSemverRange('2.0.0', '>=1.0.0 <2.0.0'), false);
    assert.equal(satisfiesSemverRange('1.5.0', '>= 1.0.0 < 2.0.0'), true);

    // OR comparators
    assert.equal(satisfiesSemverRange('1.4.0', '^1.2.0 || ^2.1.0'), true);
    assert.equal(satisfiesSemverRange('2.3.0', '^1.2.0 || ^2.1.0'), true);
    assert.equal(satisfiesSemverRange('2.0.5', '^1.2.0 || ^2.1.0'), false);

    // X-ranges & wildcards
    assert.equal(satisfiesSemverRange('1.9.0', '1.x'), true);
    assert.equal(satisfiesSemverRange('2.0.0', '1.x'), false);
    assert.equal(satisfiesSemverRange('1.2.9', '1.2.*'), true);
    assert.equal(satisfiesSemverRange('1.3.0', '1.2.*'), false);
    assert.equal(satisfiesSemverRange('9.9.9', '*'), true);

    // Hyphen ranges
    assert.equal(satisfiesSemverRange('1.2.3', '1.2.3 - 2.3.4'), true);
    assert.equal(satisfiesSemverRange('2.3.4', '1.2.3 - 2.3.4'), true);
    assert.equal(satisfiesSemverRange('2.3.5', '1.2.3 - 2.3.4'), false);
    assert.equal(satisfiesSemverRange('2.3.9', '1.2 - 2.3'), true);
    assert.equal(satisfiesSemverRange('2.4.0', '1.2 - 2.3'), false);
  });

  it('enforces prerelease gating per npm semver rules', () => {
    assert.equal(satisfiesSemverRange('1.2.3-beta.4', '^1.2.3-beta.2'), true);
    assert.equal(satisfiesSemverRange('1.2.3-beta.1', '^1.2.3-beta.2'), false);
    assert.equal(satisfiesSemverRange('1.2.4-alpha.1', '^1.2.3-beta.2'), false);
    assert.equal(satisfiesSemverRange('2.0.0-alpha.1', '^1.2.0'), false);
    assert.equal(satisfiesSemverRange('1.3.0-alpha.1', '^1.2.0'), false);
    assert.equal(satisfiesSemverRange('1.0.0-alpha.1', '<1.0.0'), false);
    assert.equal(satisfiesSemverRange('1.2.3-alpha.1', '1.2.3-alpha.1 - 2.0.0'), true);
  });

  it('rejects invalid SemVer ranges', () => {
    const invalidRanges = [
      '',
      '   ',
      'abc',
      '>>1.0.0',
      '> = 1.0.0',
      '< = 1.0.0',
      '^ ^ 1.0.0',
      '>= <= 1.0.0',
      '^1.2.3.4',
      '^1.2.0 ||',
      '|| ^1.2.0',
      '- 1.2.0',
      '1.2.0 -',
      '1.2.0 - 2.0.0 - 3.0.0',
      '*.1.2',
      '1.*.2',
      '1.2-alpha.1',
    ];
    for (const range of invalidRanges) {
      assert.equal(isValidSemverRange(range), false, `expected range "${range}" to be invalid`);
      assert.equal(satisfiesSemverRange('1.2.3', range), false);
    }
  });
});
