// --- dsh-bricks standalone runtime (generated; self-contained, no external imports) ------------
// This block is prepended to every generated script. It carries its own YAML subset reader and
// deterministic hashing so the script needs nothing but Node.js — no dsh-bricks install.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// g-026 layout: the script lives in `<project>/scripts/`, the metadata root is
// `<project>/.dsh-bricks/` (written here at generation time; see core/scripts.ts).
const META = '__DSH_BRICKS_METADATA_DIR__';
// The project root is the nearest ancestor that carries the metadata root, so a script copied
// elsewhere still resolves against the project it belongs to. Fallback: the script's parent dir.
function projectRoot() {
  let current = dirname(process.argv[1] ? resolve(process.argv[1]) : resolve(new URL('.', import.meta.url).pathname));
  for (;;) {
    if (existsSync(join(current, META))) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(new URL('..', import.meta.url).pathname);
    current = parent;
  }
}
const ROOT = projectRoot();

function die(message, code = 1) {
  console.error(message);
  process.exit(code);
}

/** Read a metadata-root file (blueprint.yaml, bricks.lock.json, …). */
function readMeta(rel) {
  const file = join(ROOT, META, rel);
  if (!existsSync(file)) return null;
  return readFileSync(file, 'utf8');
}

function readText(rel) {
  const file = join(ROOT, rel);
  if (!existsSync(file)) return null;
  return readFileSync(file, 'utf8');
}

// --- minimal YAML reader ----------------------------------------------------------------------
// Parses exactly the subset blueprint.yaml uses: block mappings, block sequences (of scalars or
// mappings), plain/quoted scalars and comments. Anything outside that subset throws with a line
// number instead of being guessed at — a generated script must never silently read a different
// blueprint than the plugin did.
function parseYaml(text) {
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  const tokens = [];
  for (let i = 0; i < rawLines.length; i++) {
    const stripped = stripYamlComment(rawLines[i]);
    if (stripped.trim() === '') continue;
    tokens.push({ indent: stripped.length - stripped.trimStart().length, text: stripped.trim(), line: i + 1 });
  }
  let cursor = 0;

  const peek = () => (cursor < tokens.length ? tokens[cursor] : null);
  const isSeqItem = (t) => t.text === '-' || t.text.startsWith('- ');

  function parseBlock(indent) {
    const first = peek();
    if (!first) return null;
    return isSeqItem(first) ? parseSequence(indent) : parseMapping(indent);
  }

  function parseSequence(indent) {
    const out = [];
    for (;;) {
      const t = peek();
      if (!t || t.indent !== indent || !isSeqItem(t)) break;
      cursor++;
      const rest = t.text === '-' ? '' : t.text.slice(2).trim();
      if (rest === '') {
        const next = peek();
        out.push(next && next.indent > indent ? parseBlock(next.indent) : null);
        continue;
      }
      if (/^[^:]+:(\s|$)/.test(rest) || /^["'][^"']*["']:(\s|$)/.test(rest)) {
        const head = splitKeyValue(rest, t.line);
        const obj = {};
        obj[normalizeKey(head.key)] = head.value === '' ? consumeNested(indent) : parseScalar(head.value);
        for (;;) {
          const nt = peek();
          if (!nt || nt.indent <= indent || isSeqItem(nt)) break;
          const kv = splitKeyValue(nt.text, nt.line);
          cursor++;
          obj[normalizeKey(kv.key)] = kv.value === '' ? consumeNested(nt.indent) : parseScalar(kv.value);
        }
        out.push(obj);
        continue;
      }
      out.push(parseScalar(rest));
    }
    return out;
  }

  function parseMapping(indent) {
    const out = {};
    for (;;) {
      const t = peek();
      if (!t || t.indent !== indent || isSeqItem(t)) break;
      const kv = splitKeyValue(t.text, t.line);
      cursor++;
      out[normalizeKey(kv.key)] = kv.value === '' ? consumeNested(indent) : parseScalar(kv.value);
    }
    return out;
  }

  function consumeNested(parentIndent) {
    const next = peek();
    if (!next || next.indent <= parentIndent) return null;
    return parseBlock(next.indent);
  }

  const result = parseBlock(tokens.length > 0 ? tokens[0].indent : 0);
  return result === null ? {} : result;
}

function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function splitKeyValue(text, line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === ':' && !inSingle && !inDouble && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      return { key: text.slice(0, i).trim(), value: text.slice(i + 1).trim() };
    }
  }
  throw new Error('yaml: expected key/value pair at line ' + line + ': ' + text);
}

function normalizeKey(key) {
  return key.replace(/^["']|["']$/g, '');
}

function parseScalar(raw) {
  const v = raw.trim();
  if (v === '') return null;
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  if (v === '[]') return [];
  if (v === '{}') return {};
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null' || v === '~') return null;
  if (/^-?\d+$/.test(v)) return Number.parseInt(v, 10);
  if (/^-?\d+\.\d+$/.test(v)) return Number.parseFloat(v);
  return v;
}

function loadProject() {
  const blueprintText = readMeta('blueprint.yaml');
  if (blueprintText === null) die(META + '/blueprint.yaml not found; run this script from a dsh-bricks project root.', 2);
  const blueprint = parseYaml(blueprintText);
  if (typeof blueprint !== 'object' || blueprint === null || Array.isArray(blueprint)) {
    die('blueprint.yaml did not parse to a mapping', 2);
  }
  let lock = null;
  const lockText = readMeta('bricks.lock.json');
  if (lockText !== null) {
    try {
      lock = JSON.parse(lockText);
    } catch {
      die('bricks.lock.json is not valid JSON', 2);
    }
  }
  return { blueprint, lock };
}

// --- deterministic hashing (mirrors core/integrate.ts) ----------------------------------------
function listTree(root) {
  const out = [];
  const walk = (dir, rel) => {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    entries.sort();
    for (const name of entries) {
      const abs = join(dir, name);
      const relPath = rel === '' ? name : rel + '/' + name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        out.push(relPath);
        continue;
      }
      if (st.isDirectory()) {
        walk(abs, relPath);
        continue;
      }
      if (st.isFile()) out.push(relPath);
    }
  };
  if (existsSync(root)) walk(root, '');
  return out.sort();
}

function hashFileContent(absPath) {
  const buf = readFileSync(absPath);
  const text = buf.toString('utf8');
  const isText = !buf.includes(0) && Buffer.from(text, 'utf8').equals(buf);
  if (!isText) return createHash('sha256').update(buf).digest('hex');
  const normalized = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, '\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function hashTree(root) {
  const hash = createHash('sha256');
  for (const relPath of listTree(root)) {
    const abs = join(root, relPath);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      hash.update('l ' + relPath + '\u0000' + createHash('sha256').update(readlinkSync(abs), 'utf8').digest('hex') + '\n');
      continue;
    }
    const executable = (st.mode & 0o111) !== 0;
    hash.update((executable ? 'x' : 'f') + ' ' + relPath + '\u0000' + hashFileContent(abs) + '\n');
  }
  return 'sha256:' + hash.digest('hex');
}

function globToRegExp(pattern) {
  const esc = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    out += esc(ch);
    i += 1;
  }
  return new RegExp('^' + out + '$');
}

function run(cmd, cwd) {
  try {
    const stdout = execFileSync(cmd, {
      shell: true,
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 300000,
    });
    return { code: 0, stdout: String(stdout) };
  } catch (err) {
    return { code: err.status ?? 127, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? err.message) };
  }
}

function git(args, cwd) {
  try {
    const out = execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, stdout: String(out) };
  } catch (err) {
    return { ok: false, stderr: String(err.stderr ?? err.message) };
  }
}

function specHashOf(specPath) {
  const raw = readFileSync(specPath);
  const text = raw.toString('utf8');
  const normalized = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, '\n');
  return 'sha256:' + createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function subrepoProblems(blueprint, lock) {
  const problems = [];
  const heads = {};
  for (const b of Array.isArray(blueprint.bricks) ? blueprint.bricks : []) {
    if (b.kind !== 'local') continue;
    const repo = join(ROOT, b.path ?? join('bricks', b.id));
    if (!existsSync(repo)) {
      problems.push('brick "' + b.id + '": repository missing');
      continue;
    }
    const status = git(['status', '--porcelain'], repo);
    if (!status.ok) {
      problems.push('brick "' + b.id + '": not a git repository');
      continue;
    }
    const dirty = status.stdout.split('\n').filter((l) => l.length > 0);
    if (dirty.length > 0) problems.push('brick "' + b.id + '": dirty working tree (' + dirty.slice(0, 3).join(', ') + ')');
    const head = git(['rev-parse', 'HEAD'], repo);
    heads[b.id] = head.ok ? head.stdout.trim() : null;
    const declared = lock && lock.bricks && lock.bricks[b.id] ? lock.bricks[b.id].commit : null;
    if (declared && heads[b.id]) {
      const h = heads[b.id];
      if (!h.startsWith(declared) && !declared.startsWith(h)) {
        problems.push('brick "' + b.id + '": HEAD ' + h.slice(0, 12) + ' != locked ' + String(declared).slice(0, 12));
      }
    }
  }
  return { problems, heads };
}
// --- end runtime ------------------------------------------------------------------------------
