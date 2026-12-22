/**
 * Dependency-free YAML subset codec.
 *
 * The engine owns exactly two YAML files (`.dsh-bricks/blueprint.yaml` and `.dsh-bricks/.dsh-brick/config.yaml`).
 * Both are plain block-style documents whose schema is closed and known in advance:
 * mappings, sequences of mappings/scalars, plain/quoted scalars, block scalars and comments.
 * This module implements that closed subset with *symmetric* parse/stringify round-tripping,
 * so values written by the engine always read back identically (no implicit typing surprises:
 * `"1.0.0"`, `"true"`, `"0123"` all stay strings).
 *
 * Deliberately unsupported (and rejected with a precise `YamlParseError`):
 * flow collections (`{a: 1}`, `[1, 2]`), anchors/aliases (`&a`, `*a`), tags (`!!str`),
 * multi-document streams (`---` separators), merge keys and complex keys.
 * Those never appear in the files this engine writes, and silently accepting them would
 * create ambiguity around the optimistic-lock `revision` field.
 */

export class YamlParseError extends Error {
  readonly line: number;
  readonly sourceName: string;

  constructor(message: string, line: number, sourceName: string) {
    super(`${sourceName}:${line}: ${message}`);
    this.name = 'YamlParseError';
    this.line = line;
    this.sourceName = sourceName;
  }
}

export type YamlScalar = string | number | boolean | null;
export type YamlValue = YamlScalar | YamlValue[] | { [key: string]: YamlValue };

interface Line {
  /** 0-based physical line index. */
  readonly no: number;
  /** Expanded content with indentation stripped (never has tabs). */
  readonly text: string;
  readonly indent: number;
}

const NULL_LITERALS = new Set(['', '~', 'null', 'Null', 'NULL']);

const RESERVED_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isBlankOrComment(raw: string): boolean {
  const t = raw.trim();
  return t.length === 0 || t.startsWith('#');
}

/** Split `key: value` at the first top-level `:` followed by space or end-of-line. */
function splitKeyValue(text: string): { key: string; rest: string } | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (inSingle) {
      if (ch === "'") {
        if (text.charAt(i + 1) === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(text.charAt(i - 1)))) {
      // A comment can only terminate a plain scalar, never a key prefix.
      if (i === 0) continue;
      break;
    }
    if (ch === ':') {
      const next = text.charAt(i + 1);
      if (next === '' || next === ' ' || next === '\t') {
        return { key: text.slice(0, i).trim(), rest: text.slice(i + 1) };
      }
    }
  }
  return null;
}

/** Strip a trailing `# comment` from a plain (unquoted) scalar, respecting quotes. */
function stripTrailingComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (inSingle) {
      if (ch === "'") {
        if (raw.charAt(i + 1) === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw.charAt(i - 1)))) {
      return raw.slice(0, i);
    }
  }
  return raw;
}

function parseDoubleQuoted(text: string, line: number, source: string): { value: string; end: number } {
  let out = '';
  for (let i = 1; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === '\\') {
      const esc = text.charAt(i + 1);
      i++;
      switch (esc) {
        case 'n':
          out += '\n';
          break;
        case 't':
          out += '\t';
          break;
        case 'r':
          out += '\r';
          break;
        case '0':
          out += '\0';
          break;
        case '"':
          out += '"';
          break;
        case '\\':
          out += '\\';
          break;
        case '/':
          out += '/';
          break;
        case 'u': {
          const hex = text.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new YamlParseError('Invalid \\u escape sequence.', line, source);
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
          break;
        }
        default:
          throw new YamlParseError(`Unsupported escape sequence "\\${esc}".`, line, source);
      }
      continue;
    }
    if (ch === '"') {
      return { value: out, end: i };
    }
    out += ch;
  }
  throw new YamlParseError('Unterminated double-quoted scalar.', line, source);
}

function parseSingleQuoted(text: string, line: number, source: string): { value: string; end: number } {
  let out = '';
  for (let i = 1; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === "'") {
      if (text.charAt(i + 1) === "'") {
        out += "'";
        i++;
        continue;
      }
      return { value: out, end: i };
    }
    out += ch;
  }
  throw new YamlParseError('Unterminated single-quoted scalar.', line, source);
}

function parseScalar(text: string, line: number, source: string): YamlValue {
  const trimmed = text.trim();
  if (trimmed.startsWith('"')) {
    const { value, end } = parseDoubleQuoted(trimmed, line, source);
    const tail = trimmed.slice(end + 1);
    if (!isBlankOrComment(tail)) {
      throw new YamlParseError('Unexpected content after closing quote.', line, source);
    }
    return value;
  }
  if (trimmed.startsWith("'")) {
    const { value, end } = parseSingleQuoted(trimmed, line, source);
    const tail = trimmed.slice(end + 1);
    if (!isBlankOrComment(tail)) {
      throw new YamlParseError('Unexpected content after closing quote.', line, source);
    }
    return value;
  }
  const plain = stripTrailingComment(trimmed).trim();
  if (plain.length === 0) {
    throw new YamlParseError('Empty scalar value.', line, source);
  }
  if (plain.startsWith('&') || plain.startsWith('*') || plain.startsWith('!')) {
    throw new YamlParseError(
      `Unsupported YAML construct "${plain.slice(0, 2)}" (anchors, aliases and tags are not supported).`,
      line,
      source,
    );
  }
  // Empty collections are the only flow form the emitter ever produces; honour them exactly.
  if (plain === '[]') return [];
  if (plain === '{}') return {};
  if (plain.startsWith('{') || plain.startsWith('[')) {
    throw new YamlParseError(
      'Flow collections ("{...}" / "[...]") are not supported; use block style.',
      line,
      source,
    );
  }
  if (plain.startsWith('|') || plain.startsWith('>')) {
    throw new YamlParseError('Unexpected block scalar indicator.', line, source);
  }
  return resolvePlainScalar(plain);
}

const TRUE_LITERALS = new Set(['true', 'True', 'TRUE']);
const FALSE_LITERALS = new Set(['false', 'False', 'FALSE']);
const DECIMAL_INTEGER = /^[-+]?(?:0|[1-9][0-9]*)$/;

/**
 * Resolve an unquoted plain scalar to its YAML implicit type (YAML 1.2 core schema subset).
 * Quoted scalars never reach this function, so `version: "1.0.0"` always stays a string.
 */
function resolvePlainScalar(plain: string): YamlValue {
  if (NULL_LITERALS.has(plain)) return null;
  if (TRUE_LITERALS.has(plain)) return true;
  if (FALSE_LITERALS.has(plain)) return false;
  if (DECIMAL_INTEGER.test(plain)) {
    const n = Number(plain);
    if (Number.isSafeInteger(n)) return n;
  }
  return plain;
}

function tokenize(input: string, source: string): Line[] {
  const rawLines = input.split(/\r\n|\n|\r/);
  const lines: Line[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    if (isBlankOrComment(raw)) continue;
    if (raw === '---' || raw === '...' || raw.startsWith('--- ') || raw.startsWith('%YAML')) {
      if (raw !== '---') {
        throw new YamlParseError('Multi-document YAML is not supported.', i + 1, source);
      }
      // A single leading document marker is tolerated; a second one is rejected below.
      if (lines.length > 0) {
        throw new YamlParseError('Multi-document YAML is not supported.', i + 1, source);
      }
      continue;
    }
    const leading = /^[ \t]*/.exec(raw)![0];
    if (leading.includes('\t')) {
      throw new YamlParseError('Tab characters are not allowed for indentation.', i + 1, source);
    }
    lines.push({ no: i + 1, text: raw.slice(leading.length).replace(/\s+$/, ''), indent: leading.length });
  }

  return lines;
}

class BlockParser {
  private readonly lines: Line[];
  private readonly source: string;
  private pos = 0;

  constructor(lines: Line[], source: string) {
    this.lines = lines;
    this.source = source;
  }

  parseDocument(): YamlValue {
    if (this.lines.length === 0) return null;
    const first = this.lines[0]!;
    const value = this.parseNode(first.indent);
    if (this.pos < this.lines.length) {
      const extra = this.lines[this.pos]!;
      throw new YamlParseError('Unexpected content after document root.', extra.no, this.source);
    }
    return value;
  }

  private peek(): Line | undefined {
    return this.lines[this.pos];
  }

  private isSequenceItem(line: Line): boolean {
    return line.text === '-' || line.text.startsWith('- ');
  }

  private parseNode(indent: number): YamlValue {
    const line = this.peek();
    if (!line) return null;
    if (line.indent < indent) return null;
    if (this.isSequenceItem(line)) return this.parseSequence(indent);
    if (splitKeyValue(line.text) !== null) return this.parseMapping(indent);
    // Standalone scalar node.
    this.pos++;
    return parseScalar(line.text, line.no, this.source);
  }

  private parseSequence(indent: number): YamlValue[] {
    const out: YamlValue[] = [];
    for (;;) {
      const line = this.peek();
      if (!line) break;
      if (line.indent < indent) break;
      if (line.indent > indent) {
        throw new YamlParseError('Unexpected indentation inside sequence.', line.no, this.source);
      }
      if (!this.isSequenceItem(line)) break;

      const afterDash = line.text.slice(1);
      const contentIndent = indent + 1 + (/^[ ]*/.exec(afterDash)![0].length);
      const content = afterDash.trim();

      if (content.length === 0) {
        this.pos++;
        const next = this.peek();
        if (next && next.indent > indent) {
          out.push(this.parseNode(next.indent));
        } else {
          out.push(null);
        }
        continue;
      }

      // Rewrite the current line as if the dash were indentation, then parse inline.
      this.lines[this.pos] = { no: line.no, text: content, indent: contentIndent };
      out.push(this.parseNode(contentIndent));
    }
    return out;
  }

  private parseMapping(indent: number): { [key: string]: YamlValue } {
    const out: { [key: string]: YamlValue } = {};
    for (;;) {
      const line = this.peek();
      if (!line) break;
      if (line.indent < indent) break;
      if (line.indent > indent) {
        throw new YamlParseError('Unexpected indentation inside mapping.', line.no, this.source);
      }
      if (this.isSequenceItem(line)) break;

      const kv = splitKeyValue(line.text);
      if (!kv) {
        throw new YamlParseError(`Expected "key: value" mapping entry, got "${line.text}".`, line.no, this.source);
      }

      const key = this.parseKey(kv.key, line.no);
      if (Object.prototype.hasOwnProperty.call(out, key)) {
        throw new YamlParseError(`Duplicate mapping key "${key}".`, line.no, this.source);
      }

      const restRaw = kv.rest;
      const rest = restRaw.trim();
      this.pos++;

      if (rest.length === 0 || rest.startsWith('#')) {
        const next = this.peek();
        if (next && next.indent > indent) {
          out[key] = this.parseNode(next.indent);
        } else if (next && next.indent === indent && this.isSequenceItem(next)) {
          // YAML allows a sequence at the same indentation as its parent key.
          out[key] = this.parseSequence(indent);
        } else {
          out[key] = null;
        }
        continue;
      }

      if (rest.startsWith('|') || rest.startsWith('>')) {
        out[key] = this.parseBlockScalar(rest, indent);
        continue;
      }

      out[key] = parseScalar(restRaw, line.no, this.source);
    }
    return out;
  }

  private parseKey(rawKey: string, lineNo: number): string {
    const key = rawKey.trim();
    if (key.length === 0) {
      throw new YamlParseError('Empty mapping key is not supported.', lineNo, this.source);
    }
    if (key.startsWith('"')) {
      const { value, end } = parseDoubleQuoted(key, lineNo, this.source);
      if (end !== key.length - 1) {
        throw new YamlParseError('Unexpected content after quoted key.', lineNo, this.source);
      }
      return value;
    }
    if (key.startsWith("'")) {
      const { value, end } = parseSingleQuoted(key, lineNo, this.source);
      if (end !== key.length - 1) {
        throw new YamlParseError('Unexpected content after quoted key.', lineNo, this.source);
      }
      return value;
    }
    if (key.startsWith('?') || key.startsWith('[') || key.startsWith('{')) {
      throw new YamlParseError('Complex mapping keys are not supported.', lineNo, this.source);
    }
    if (key.startsWith('&') || key.startsWith('*') || key.startsWith('!')) {
      throw new YamlParseError('Anchors, aliases and tags are not supported.', lineNo, this.source);
    }
    if (RESERVED_JSON_KEYS.has(key)) {
      throw new YamlParseError(`Reserved key "${key}" is not allowed.`, lineNo, this.source);
    }
    return key;
  }

  private parseBlockScalar(header: string, parentIndent: number): string {
    const match = /^([|>])([+-]?)(\d*)([+-]?)\s*(#.*)?$/.exec(header);
    if (!match) {
      const l = this.lines[this.pos - 1];
      throw new YamlParseError(`Invalid block scalar header "${header}".`, l ? l.no : 0, this.source);
    }
    const style = match[1]!;
    const chomp = (match[2] || match[4]) as '' | '+' | '-';

    const collected: string[] = [];
    let firstIndent: number | undefined;
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos]!;
      if (line.indent <= parentIndent) break;
      if (firstIndent === undefined) firstIndent = line.indent;
      const pad = Math.max(0, line.indent - firstIndent);
      collected.push(' '.repeat(pad) + line.text);
      this.pos++;
    }

    let body = style === '|' ? collected.join('\n') : collected.join(' ');
    if (collected.length === 0) {
      body = '';
    } else if (chomp === '-') {
      // strip
    } else if (chomp === '+') {
      body += '\n';
    } else {
      body += '\n';
    }
    return body;
  }
}

/**
 * Parse a YAML document restricted to the block-style subset described in the module docs.
 * Throws {@link YamlParseError} on any unsupported or malformed construct.
 */
export function parseYaml(input: string, sourceName = '<yaml>'): YamlValue {
  const lines = tokenize(input, sourceName);
  return new BlockParser(lines, sourceName).parseDocument();
}

const PLAIN_SAFE = /^[A-Za-z_0-9][A-Za-z0-9_./-]*$/;
/**
 * Strings that a YAML 1.2 (or lenient 1.1) loader would resolve to a *number*, so emitting them
 * bare would silently change their type on round-trip. Contract/brick versions such as `1.0`,
 * `1.5`, `01`, `1e5`, `0x1f`, `.inf` and `.nan` are version strings here, never numbers.
 */
const NUMBER_LIKE = new RegExp(
  '^(?:' +
    [
      // float / int with optional exponent: 1.0, -1.5, 1e5, 1.0e-3, 01, +7, .5
      '[-+]?(?:[0-9][0-9_]*(?:\\.[0-9_]*)?|\\.[0-9][0-9_]*)(?:[eE][-+]?[0-9]+)?',
      // sexagesimal (YAML 1.1): 1:30:00
      '[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\\.[0-9_]*)?',
      // hex / binary / octal literals. Octal requires the `0o` prefix (or a leading `0` followed
      // only by octal digits, e.g. `007`) so that semver tails like `0.3.1` are NOT matched.
      '[-+]?0[xX][0-9a-fA-F_]+',
      '[-+]?0[bB][01_]+',
      '[-+]?0[oO][0-7_]+',
      '[-+]?0[0-7][0-7_]*',
      // infinity / not-a-number
      '[-+]?\\.(?:inf|Inf|INF)',
      '[.]?(?:nan|NaN|NAN)',
    ].join('|') +
    ')$',
);

/**
 * A string must be quoted when it is not plainly safe *or* when an unquoted form would be read
 * back as a different implicit type (number / boolean / null / empty collection).
 */
function needsQuote(value: string): boolean {
  if (value.length === 0) return true;
  if (value !== value.trim()) return true;
  if (!PLAIN_SAFE.test(value)) return true;
  if (value === '[]' || value === '{}') return true;
  // Belt and braces: our own parser's implicit resolution must never reinterpret the string…
  if (resolvePlainScalar(value) !== value) return true;
  // …and neither must an external YAML 1.2 loader (which would read `1.0` as the number 1).
  return NUMBER_LIKE.test(value);
}

function emitString(value: string): string {
  if (needsQuote(value)) {
    return JSON.stringify(value);
  }
  return value;
}

function emitScalar(value: YamlValue): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Cannot serialize non-finite number ${String(value)} to YAML.`);
    }
    return String(value);
  }
  if (typeof value === 'string') return emitString(value);
  throw new TypeError('Cannot serialize non-scalar value as a YAML scalar.');
}

function isPlainObject(value: YamlValue): value is { [key: string]: YamlValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): { [key: string]: unknown } {
  return value as { [key: string]: unknown };
}

function emitNode(value: YamlValue, indent: number): string[] {
  const pad = ' '.repeat(indent);

  if (isPlainObject(value)) {
    const lines: string[] = [];
    for (const [key, child] of Object.entries(value)) {
      if (RESERVED_JSON_KEYS.has(key)) {
        throw new TypeError(`Refusing to serialize reserved key "${key}" to YAML.`);
      }
      const keyText = PLAIN_SAFE.test(key) ? key : JSON.stringify(key);
      if (child === null || typeof child !== 'object') {
        lines.push(`${pad}${keyText}: ${emitScalar(child)}`);
        continue;
      }
      if (Array.isArray(child) && child.length === 0) {
        lines.push(`${pad}${keyText}: []`);
        continue;
      }
      if (!Array.isArray(child) && Object.keys(child).length === 0) {
        lines.push(`${pad}${keyText}: {}`);
        continue;
      }
      lines.push(`${pad}${keyText}:`);
      lines.push(...emitNode(child, indent + 2));
    }
    return lines;
  }

  if (Array.isArray(value)) {
    const lines: string[] = [];
    for (const item of value) {
      if (item === null || typeof item !== 'object') {
        lines.push(`${pad}- ${emitScalar(item)}`);
        continue;
      }
      const childLines = emitNode(item, indent + 2);
      const first = childLines[0];
      if (first === undefined) continue;
      lines.push(`${pad}- ${first.slice(indent + 2)}`);
      lines.push(...childLines.slice(1));
    }
    return lines;
  }

  return [`${pad}${emitScalar(value)}`];
}

/**
 * Serialize a YAML value using the same closed subset accepted by {@link parseYaml}.
 * Output starts at indent 0 and ends with a single trailing newline.
 */
export function stringifyYaml(value: unknown): string {
  const normalized = normalizeYamlValue(value, '$');
  const lines = emitNode(normalized, 0);
  if (lines.length === 0) return '{}\n';
  return `${lines.join('\n')}\n`;
}

function normalizeYamlValue(value: unknown, path: string): YamlValue {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value as string | boolean;
  if (t === 'number') {
    const n = value as number;
    if (!Number.isFinite(n)) throw new TypeError(`Cannot serialize non-finite number at ${path}.`);
    return n;
  }
  if (Array.isArray(value)) {
    return value.map((item, i) => normalizeYamlValue(item, `${path}[${i}]`));
  }
  if (t === 'object') {
    const out: { [key: string]: YamlValue } = {};
    for (const [key, child] of Object.entries(asRecord(value))) {
      if (RESERVED_JSON_KEYS.has(key)) {
        throw new TypeError(`Refusing to serialize reserved key "${key}" at ${path}.`);
      }
      if (child === undefined) continue;
      out[key] = normalizeYamlValue(child, `${path}.${key}`);
    }
    return out;
  }
  throw new TypeError(`Cannot serialize value of type ${t} at ${path}.`);
}
