export interface SemverVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly build: readonly string[];
  readonly raw: string;
}

type ComparatorOperator = '=' | '>' | '>=' | '<' | '<=';

interface Comparator {
  readonly operator: ComparatorOperator;
  readonly version: SemverVersion;
  readonly syntheticUpperBound: boolean;
}

interface PartialVersion {
  readonly major?: number;
  readonly minor?: number;
  readonly patch?: number;
  readonly prerelease: readonly string[];
}

const NUMERIC_IDENT_RE = /^(?:0|[1-9][0-9]*)$/;
const PRERELEASE_IDENT_RE = /^[0-9A-Za-z-]+$/;
const BUILD_IDENT_RE = /^[0-9A-Za-z-]+$/;
const WILDCARD_SET = new Set(['*', 'x', 'X']);

function parseNonNegativeInt(token: string): number | null {
  if (!NUMERIC_IDENT_RE.test(token)) {
    return null;
  }
  const value = Number(token);
  return Number.isSafeInteger(value) ? value : null;
}

function parsePrerelease(raw: string): readonly string[] | null {
  if (raw.length === 0) {
    return null;
  }
  const parts = raw.split('.');
  for (const part of parts) {
    if (part.length === 0 || !PRERELEASE_IDENT_RE.test(part)) {
      return null;
    }
    if (/^[0-9]+$/.test(part) && part.length > 1 && part.startsWith('0')) {
      return null;
    }
  }
  return parts;
}

function parseBuild(raw: string): readonly string[] | null {
  if (raw.length === 0) {
    return null;
  }
  const parts = raw.split('.');
  for (const part of parts) {
    if (part.length === 0 || !BUILD_IDENT_RE.test(part)) {
      return null;
    }
  }
  return parts;
}

function makeVersion(
  major: number,
  minor: number,
  patch: number,
  prerelease: readonly string[] = [],
  build: readonly string[] = [],
): SemverVersion {
  const preSuffix = prerelease.length > 0 ? `-${prerelease.join('.')}` : '';
  const buildSuffix = build.length > 0 ? `+${build.join('.')}` : '';
  return {
    major,
    minor,
    patch,
    prerelease,
    build,
    raw: `${major}.${minor}.${patch}${preSuffix}${buildSuffix}`,
  };
}

/**
 * Strictly parse a SemVer 2.0.0 version string (no leading/trailing whitespace, no "v" prefix).
 */
export function parseSemver(input: string): SemverVersion | null {
  if (typeof input !== 'string' || input.length === 0 || /\s/.test(input)) {
    return null;
  }

  let mainAndPre = input;
  let build: readonly string[] = [];
  const plusIndex = mainAndPre.indexOf('+');
  if (plusIndex !== -1) {
    const buildRaw = mainAndPre.slice(plusIndex + 1);
    const parsedBuild = parseBuild(buildRaw);
    if (!parsedBuild) {
      return null;
    }
    build = parsedBuild;
    mainAndPre = mainAndPre.slice(0, plusIndex);
  }

  let core = mainAndPre;
  let prerelease: readonly string[] = [];
  const dashIndex = mainAndPre.indexOf('-');
  if (dashIndex !== -1) {
    const preRaw = mainAndPre.slice(dashIndex + 1);
    const parsedPre = parsePrerelease(preRaw);
    if (!parsedPre) {
      return null;
    }
    prerelease = parsedPre;
    core = mainAndPre.slice(0, dashIndex);
  }

  const segments = core.split('.');
  if (segments.length !== 3) {
    return null;
  }

  const major = parseNonNegativeInt(segments[0] ?? '');
  const minor = parseNonNegativeInt(segments[1] ?? '');
  const patch = parseNonNegativeInt(segments[2] ?? '');
  if (major === null || minor === null || patch === null) {
    return null;
  }

  return {
    major,
    minor,
    patch,
    prerelease,
    build,
    raw: input,
  };
}

export function isValidSemver(input: string): boolean {
  return parseSemver(input) !== null;
}

function compareNumericStrings(a: string, b: string): -1 | 0 | 1 {
  if (a.length !== b.length) {
    return a.length < b.length ? -1 : 1;
  }
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/**
 * Compare two parsed SemVer versions per SemVer 2.0.0 §11 (build metadata is ignored).
 */
export function compareSemver(a: SemverVersion, b: SemverVersion): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aHasPre = a.prerelease.length > 0;
  const bHasPre = b.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (aHasPre && !bHasPre) return -1;
  if (!aHasPre && bHasPre) return 1;

  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const aPart = a.prerelease[i]!;
    const bPart = b.prerelease[i]!;
    if (aPart === bPart) continue;

    const aNum = /^[0-9]+$/.test(aPart);
    const bNum = /^[0-9]+$/.test(bPart);
    if (aNum && bNum) {
      return compareNumericStrings(aPart, bPart);
    }
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return aPart < bPart ? -1 : 1;
  }

  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

function parsePartialVersion(raw: string): PartialVersion | null {
  if (raw.length === 0 || /\s/.test(raw)) {
    return null;
  }

  let mainAndPre = raw;
  const plusIndex = mainAndPre.indexOf('+');
  if (plusIndex !== -1) {
    const buildRaw = mainAndPre.slice(plusIndex + 1);
    if (!parseBuild(buildRaw)) {
      return null;
    }
    mainAndPre = mainAndPre.slice(0, plusIndex);
  }

  let core = mainAndPre;
  let prerelease: readonly string[] = [];
  const dashIndex = mainAndPre.indexOf('-');
  if (dashIndex !== -1) {
    const preRaw = mainAndPre.slice(dashIndex + 1);
    const parsedPre = parsePrerelease(preRaw);
    if (!parsedPre) {
      return null;
    }
    prerelease = parsedPre;
    core = mainAndPre.slice(0, dashIndex);
  }

  const segments = core.split('.');
  if (segments.length < 1 || segments.length > 3) {
    return null;
  }

  const [rawMajor, rawMinor, rawPatch] = segments;

  const isMajorWild = WILDCARD_SET.has(rawMajor!);
  let major: number | undefined;
  if (!isMajorWild) {
    const parsed = parseNonNegativeInt(rawMajor!);
    if (parsed === null) {
      return null;
    }
    major = parsed;
  }

  let minor: number | undefined;
  if (rawMinor !== undefined) {
    const isMinorWild = WILDCARD_SET.has(rawMinor);
    if (isMajorWild && !isMinorWild) {
      return null;
    }
    if (!isMinorWild) {
      const parsed = parseNonNegativeInt(rawMinor);
      if (parsed === null) return null;
      minor = parsed;
    }
  }

  let patch: number | undefined;
  if (rawPatch !== undefined) {
    const isPatchWild = WILDCARD_SET.has(rawPatch);
    if ((isMajorWild || minor === undefined) && !isPatchWild) {
      return null;
    }
    if (!isPatchWild) {
      const parsed = parseNonNegativeInt(rawPatch);
      if (parsed === null) return null;
      patch = parsed;
    }
  }

  if (prerelease.length > 0 && (major === undefined || minor === undefined || patch === undefined)) {
    return null;
  }

  return {
    ...(major !== undefined ? { major } : {}),
    ...(minor !== undefined ? { minor } : {}),
    ...(patch !== undefined ? { patch } : {}),
    prerelease,
  };
}

function expandCaret(partial: PartialVersion): readonly Comparator[] {
  if (partial.major === undefined) {
    return [{ operator: '>=', version: makeVersion(0, 0, 0), syntheticUpperBound: false }];
  }

  const lower = makeVersion(
    partial.major,
    partial.minor ?? 0,
    partial.patch ?? 0,
    partial.prerelease,
  );

  let upper: SemverVersion;
  if (partial.major > 0) {
    upper = makeVersion(partial.major + 1, 0, 0, ['0']);
  } else if (partial.minor === undefined) {
    upper = makeVersion(1, 0, 0, ['0']);
  } else if (partial.minor > 0) {
    upper = makeVersion(0, partial.minor + 1, 0, ['0']);
  } else if (partial.patch === undefined) {
    upper = makeVersion(0, 1, 0, ['0']);
  } else {
    upper = makeVersion(0, 0, partial.patch + 1, ['0']);
  }

  return [
    { operator: '>=', version: lower, syntheticUpperBound: false },
    { operator: '<', version: upper, syntheticUpperBound: true },
  ];
}

function expandTilde(partial: PartialVersion): readonly Comparator[] {
  if (partial.major === undefined) {
    return [{ operator: '>=', version: makeVersion(0, 0, 0), syntheticUpperBound: false }];
  }

  const lower = makeVersion(
    partial.major,
    partial.minor ?? 0,
    partial.patch ?? 0,
    partial.prerelease,
  );

  const upper =
    partial.minor === undefined
      ? makeVersion(partial.major + 1, 0, 0, ['0'])
      : makeVersion(partial.major, partial.minor + 1, 0, ['0']);

  return [
    { operator: '>=', version: lower, syntheticUpperBound: false },
    { operator: '<', version: upper, syntheticUpperBound: true },
  ];
}

function expandExactOrXRange(partial: PartialVersion): readonly Comparator[] {
  if (partial.major === undefined) {
    return [{ operator: '>=', version: makeVersion(0, 0, 0), syntheticUpperBound: false }];
  }
  if (partial.minor === undefined) {
    return [
      { operator: '>=', version: makeVersion(partial.major, 0, 0), syntheticUpperBound: false },
      { operator: '<', version: makeVersion(partial.major + 1, 0, 0, ['0']), syntheticUpperBound: true },
    ];
  }
  if (partial.patch === undefined) {
    return [
      { operator: '>=', version: makeVersion(partial.major, partial.minor, 0), syntheticUpperBound: false },
      { operator: '<', version: makeVersion(partial.major, partial.minor + 1, 0, ['0']), syntheticUpperBound: true },
    ];
  }
  return [
    {
      operator: '=',
      version: makeVersion(partial.major, partial.minor, partial.patch, partial.prerelease),
      syntheticUpperBound: false,
    },
  ];
}

function expandPrimitive(op: ComparatorOperator, partial: PartialVersion): readonly Comparator[] {
  if (op === '=') {
    return expandExactOrXRange(partial);
  }

  if (partial.major === undefined) {
    if (op === '>=' || op === '<=') {
      return [{ operator: '>=', version: makeVersion(0, 0, 0), syntheticUpperBound: false }];
    }
    // `< *` or `> *` matches nothing
    return [{ operator: '<', version: makeVersion(0, 0, 0, ['0']), syntheticUpperBound: true }];
  }

  if (partial.minor === undefined) {
    switch (op) {
      case '>=':
        return [{ operator: '>=', version: makeVersion(partial.major, 0, 0), syntheticUpperBound: false }];
      case '>':
        return [{ operator: '>=', version: makeVersion(partial.major + 1, 0, 0), syntheticUpperBound: false }];
      case '<':
        return [{ operator: '<', version: makeVersion(partial.major, 0, 0, ['0']), syntheticUpperBound: true }];
      case '<=':
        return [{ operator: '<', version: makeVersion(partial.major + 1, 0, 0, ['0']), syntheticUpperBound: true }];
    }
  }

  if (partial.patch === undefined) {
    switch (op) {
      case '>=':
        return [{ operator: '>=', version: makeVersion(partial.major, partial.minor, 0), syntheticUpperBound: false }];
      case '>':
        return [{ operator: '>=', version: makeVersion(partial.major, partial.minor + 1, 0), syntheticUpperBound: false }];
      case '<':
        return [{ operator: '<', version: makeVersion(partial.major, partial.minor, 0, ['0']), syntheticUpperBound: true }];
      case '<=':
        return [{ operator: '<', version: makeVersion(partial.major, partial.minor + 1, 0, ['0']), syntheticUpperBound: true }];
    }
  }

  return [
    {
      operator: op,
      version: makeVersion(partial.major, partial.minor, partial.patch, partial.prerelease),
      syntheticUpperBound: false,
    },
  ];
}

function expandHyphen(fromRaw: string, toRaw: string): readonly Comparator[] | null {
  const from = parsePartialVersion(fromRaw);
  const to = parsePartialVersion(toRaw);
  if (!from || !to) {
    return null;
  }

  const comparators: Comparator[] = [];

  if (from.major !== undefined) {
    comparators.push({
      operator: '>=',
      version: makeVersion(from.major, from.minor ?? 0, from.patch ?? 0, from.prerelease),
      syntheticUpperBound: false,
    });
  } else {
    comparators.push({
      operator: '>=',
      version: makeVersion(0, 0, 0),
      syntheticUpperBound: false,
    });
  }

  if (to.major !== undefined) {
    if (to.minor === undefined) {
      comparators.push({
        operator: '<',
        version: makeVersion(to.major + 1, 0, 0, ['0']),
        syntheticUpperBound: true,
      });
    } else if (to.patch === undefined) {
      comparators.push({
        operator: '<',
        version: makeVersion(to.major, to.minor + 1, 0, ['0']),
        syntheticUpperBound: true,
      });
    } else {
      comparators.push({
        operator: '<=',
        version: makeVersion(to.major, to.minor, to.patch, to.prerelease),
        syntheticUpperBound: false,
      });
    }
  }

  return comparators;
}

function parseSingleToken(token: string): readonly Comparator[] | null {
  if (token.startsWith('^')) {
    const partial = parsePartialVersion(token.slice(1));
    return partial ? expandCaret(partial) : null;
  }
  if (token.startsWith('~')) {
    const partial = parsePartialVersion(token.slice(1));
    return partial ? expandTilde(partial) : null;
  }

  const opMatch = /^(>=|<=|>|<|=)(.+)$/.exec(token);
  if (opMatch) {
    const op = opMatch[1] as ComparatorOperator;
    const partial = parsePartialVersion(opMatch[2]!);
    return partial ? expandPrimitive(op, partial) : null;
  }

  const partial = parsePartialVersion(token);
  return partial ? expandExactOrXRange(partial) : null;
}

function parseComparatorSet(clause: string): readonly Comparator[] | null {
  const trimmed = clause.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Normalize whitespace after standalone prefix operators (e.g. `>= 1.0.0` or `^ 1.2.0`)
  // only when directly followed by a version/wildcard token, without fusing split operators
  // like `> = 1.0.0` or touching hyphen range separators ` - `.
  const normalized = trimmed.replace(/(^|\s)(>=|<=|>|<|=|\^|~)\s+(?=[0-9*xX])/g, '$1$2');
  const tokens = normalized.split(/\s+/);
  const comparators: Comparator[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '-') {
      return null;
    }

    if (tokens[i + 1] === '-') {
      const upperToken = tokens[i + 2];
      if (upperToken === undefined || upperToken === '-') {
        return null;
      }
      const hyphenComps = expandHyphen(token, upperToken);
      if (!hyphenComps) {
        return null;
      }
      comparators.push(...hyphenComps);
      i += 2;
      continue;
    }

    const parsed = parseSingleToken(token);
    if (!parsed) {
      return null;
    }
    comparators.push(...parsed);
  }

  return comparators.length > 0 ? comparators : null;
}

function parseSemverRange(range: string): readonly (readonly Comparator[])[] | null {
  if (typeof range !== 'string' || range.trim().length === 0) {
    return null;
  }

  const clauses = range.split('||');
  const sets: (readonly Comparator[])[] = [];

  for (const clause of clauses) {
    const parsedSet = parseComparatorSet(clause);
    if (!parsedSet) {
      return null;
    }
    sets.push(parsedSet);
  }

  return sets;
}

function matchesComparator(version: SemverVersion, comparator: Comparator): boolean {
  const cmp = compareSemver(version, comparator.version);
  switch (comparator.operator) {
    case '=':
      return cmp === 0;
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
  }
}

function matchesComparatorSet(version: SemverVersion, set: readonly Comparator[]): boolean {
  for (const comparator of set) {
    if (!matchesComparator(version, comparator)) {
      return false;
    }
  }

  // Follow npm semver prerelease gating: a prerelease version only satisfies
  // a comparator set if at least one explicit comparator in the set has the
  // same [major, minor, patch] tuple and specifies a prerelease tag.
  if (version.prerelease.length > 0) {
    const allowedByTuple = set.some(
      (c) =>
        !c.syntheticUpperBound &&
        c.version.prerelease.length > 0 &&
        c.version.major === version.major &&
        c.version.minor === version.minor &&
        c.version.patch === version.patch,
    );
    if (!allowedByTuple) {
      return false;
    }
  }

  return true;
}

/**
 * Validate whether a string is a syntactically valid SemVer range expression.
 */
export function isValidSemverRange(range: string): boolean {
  return parseSemverRange(range) !== null;
}

/**
 * Check whether a SemVer version satisfies a SemVer range expression.
 * Returns false if either the version or the range is invalid.
 */
export function satisfiesSemverRange(version: string, range: string): boolean {
  const parsedVersion = parseSemver(version);
  if (!parsedVersion) {
    return false;
  }
  const parsedRange = parseSemverRange(range);
  if (!parsedRange) {
    return false;
  }
  return parsedRange.some((set) => matchesComparatorSet(parsedVersion, set));
}
