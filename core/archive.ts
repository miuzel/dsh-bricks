/**
 * Deterministic `ustar` + `gzip` codec for `.brick.tgz` artifacts (DESIGN.md §8.2).
 *
 * **Why not `tar` / `node:worker_threads` / `zlib.crc32`.** Everything here is built from
 * `node:zlib` (`deflateRawSync` / `gunzipSync`) and plain buffers, so a packaged brick is the same
 * byte sequence on every machine, on every Node release, and from a checkout with no `node_modules`
 * at all. A CRC-32 table is five lines of arithmetic; shelling out to `tar` would have made the
 * artifact depend on the host's GNU/BSD flavour (pax headers, mtime, uid/gid), which is exactly the
 * non-determinism §8.2 needs to avoid.
 *
 * **Determinism contract** (each of these is asserted by the unit suite):
 * - entries are written in POSIX-path byte order, never `readdir` order;
 * - `mtime` is a fixed constant and uid/gid/mtime are zeroed, so no wall clock leaks into bytes;
 * - mode is `0644`, or `0755` when the source file is executable (the one bit that changes
 *   program behaviour, mirroring `hashDirectoryTree` in `core/integrate.ts`);
 * - gzip carries no FNAME/FCOMMENT and a zero MTIME.
 *
 * **Read side is paranoid on purpose.** `readArchive` is the code path that later verifies a
 * registry tarball, so it refuses absolute paths, `..` traversal, backslashes, unsupported type
 * flags, and any member escaping the extraction root — a tarball is external input, not our own
 * output.
 *
 * @module core/archive
 */

import { gunzipSync, deflateRawSync } from 'node:zlib';

import { BricksError } from './errors.ts';

/** ustar block size. */
const BLOCK = 512;

/** The single timestamp every packaged member carries (1970-01-01T00:00:00Z). */
export const ARCHIVE_MTIME = 0;

/** Hard ceilings that keep a hostile tarball from exhausting memory before we notice. */
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_MEMBER_BYTES = 128 * 1024 * 1024;

/** One regular file inside an archive, as (posix-path, bytes, executable-bit). */
export interface ArchiveMember {
  readonly path: string;
  readonly data: Buffer;
  readonly executable?: boolean;
}

// ---------------------------------------------------------------------------
// CRC-32 (IEEE 802.3) — tar needs it; zlib only exposes it behind `zlib.crc32` on some releases.
// ---------------------------------------------------------------------------

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Path validation (shared with the extractor)
// ---------------------------------------------------------------------------

/**
 * Normalize one archive member path, or return `null` when it is not a safe **relative** POSIX path.
 *
 * Refused: absolute paths, Windows drive/UNC prefixes, backslashes, empty segments (`//`), `.`/`..`
 * segments, and anything that would need a trailing slash. A compliant reader should never see any
 * of these; seeing one means the tarball was hand-edited or hostile, and both are worth a hard stop.
 */
export function normalizeMemberPath(raw: string): string | null {
  if (raw.length === 0 || raw.length > 1024) return null;
  if (raw.includes('\u0000') || raw.includes('\\')) return null;
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null;
  const segments = raw.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
  }
  if (segments.length > 32 || raw.endsWith('/')) return null;
  return segments.join('/');
}

// ---------------------------------------------------------------------------
// ustar writer
// ---------------------------------------------------------------------------

function writeString(header: Buffer, value: string, offset: number, length: number): void {
  header.write(value, offset, Math.min(Buffer.byteLength(value), length), 'utf8');
}

function writeOctal(header: Buffer, value: number, offset: number, length: number): void {
  // `length - 1` digits, NUL-terminated (the classic format; readers accept it everywhere).
  const text = value.toString(8).padStart(length - 1, '0');
  header.write(text, offset, length - 1, 'ascii');
  header[offset + length - 1] = 0;
}

interface HeaderParts {
  readonly name: string;
  readonly prefix: string;
  readonly size: number;
  readonly mode: number;
  readonly typeflag: '0' | 'x';
}

function buildHeader(parts: HeaderParts): Buffer {
  const header = Buffer.alloc(BLOCK, 0);
  writeString(header, parts.name, 0, 100);
  writeOctal(header, parts.mode, 100, 8);
  writeOctal(header, 0, 108, 8); // uid
  writeOctal(header, 0, 116, 8); // gid
  writeOctal(header, parts.size, 124, 12);
  writeOctal(header, ARCHIVE_MTIME, 136, 12);
  header.write('        ', 148, 8, 'ascii'); // checksum placeholder: 8 spaces
  header.write(parts.typeflag, 156, 1, 'ascii');
  header.write('00', 157, 2, 'ascii'); // linkname stays empty
  header.write('ustar', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write('root', 265, 4, 'ascii');
  header.write('root', 297, 4, 'ascii');
  writeString(header, parts.prefix, 345, 155);

  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += header[i]!;
  header.write(`${sum.toString(8).padStart(6, '0')}\u0000 `, 148, 8, 'ascii');
  return header;
}

/**
 * Split a path across `name` (100 bytes) and `prefix` (155 bytes) per ustar rules.
 *
 * Too-long paths are `INVALID_INPUT` rather than silently truncated: a truncated name in a
 * published artifact would collide with a sibling file and fail hashing much later.
 */
function splitPath(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: '' };
  const segments = path.split('/');
  for (let i = 1; i < segments.length; i += 1) {
    const prefix = segments.slice(0, i).join('/');
    const name = segments.slice(i).join('/');
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  throw new BricksError('INVALID_INPUT', `Archive member path is too long for ustar: "${path}".`, { path });
}

function padToBlock(size: number): number {
  const remainder = size % BLOCK;
  return remainder === 0 ? 0 : BLOCK - remainder;
}

/** Encode members into a deterministic uncompressed tar image. */
export function encodeTar(members: readonly ArchiveMember[]): Buffer {
  const chunks: Buffer[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    const path = normalizeMemberPath(member.path);
    if (path === null) {
      throw new BricksError('INVALID_INPUT', `Refusing an unsafe archive member path "${member.path}".`, {
        path: member.path,
      });
    }
    if (seen.has(path)) {
      throw new BricksError('INVALID_INPUT', `Duplicate archive member "${path}".`, { path });
    }
    seen.add(path);
    if (member.data.length > MAX_MEMBER_BYTES) {
      throw new BricksError('INVALID_INPUT', `Archive member "${path}" is too large to package.`, {
        path,
        size: member.data.length,
      });
    }
    const { name, prefix } = splitPath(path);
    chunks.push(
      buildHeader({
        name,
        prefix,
        size: member.data.length,
        mode: member.executable === true ? 0o755 : 0o644,
        typeflag: '0',
      }),
    );
    chunks.push(member.data);
    const pad = padToBlock(member.data.length);
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  // Two zero blocks terminate the archive; GNU tar pads to 10240 but that is not required by ustar
  // and any padding would only add bytes no reader inspects.
  chunks.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(chunks);
}

/** Encode members into a deterministic gzip'd tar (`.tgz`) image. */
export function encodeTarGz(members: readonly ArchiveMember[]): Buffer {
  const tar = encodeTar(members);
  // A fixed level keeps the byte image stable across zlib releases that only tune higher levels.
  return deflateRawGzip(tar);
}

/**
 * gzip `data` with a fixed deflate level and an explicit zero-MTIME header.
 *
 * `gzipSync` already writes MTIME=0 (closure spec), but the header is rebuilt explicitly so the
 * determinism claim rides on our own bytes rather than on a zlib default that could change.
 */
function deflateRawGzip(data: Buffer): Buffer {
  const deflated = deflateRawSync(data, { level: 9 });
  const header = Buffer.alloc(10, 0);
  header[0] = 0x1f;
  header[1] = 0x8b;
  header[2] = 8; // deflate
  header[3] = 0; // no flags: no FNAME / FCOMMENT
  header.writeUInt32LE(ARCHIVE_MTIME, 4);
  header[8] = 2; // slowest / max compression
  header[9] = 0xff; // OS: unknown (deterministic across platforms)
  const trailer = Buffer.alloc(8, 0);
  trailer.writeUInt32LE(crc32(data), 0);
  trailer.writeUInt32LE(data.length >>> 0, 4);
  return Buffer.concat([header, deflated, trailer]);
}

/** gzip an arbitrary buffer through the same deterministic header (used for byte-for-byte checks). */
export function gzipDeterministic(data: Buffer): Buffer {
  return deflateRawGzip(data);
}

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

export interface ReadArchiveResult {
  readonly files: readonly ArchiveMember[];
  /** Sorted relative directory paths implied by the members (never emitted by the writer). */
  readonly directories: readonly string[];
}

function readString(header: Buffer, offset: number, length: number): string {
  const slice = header.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function readOctal(header: Buffer, offset: number, length: number): number {
  const slice = header.subarray(offset, offset + length);
  // GNU base-256 encoding for large values: high bit of the first byte set.
  if ((slice[0]! & 0x80) !== 0) {
    let value = 0;
    for (const byte of slice) value = value * 256 + byte;
    return value - 2 ** 63;
  }
  const end = slice.indexOf(0);
  const text = slice.subarray(0, end === -1 ? slice.length : end).toString('ascii').trim();
  if (text.length === 0) return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new BricksError('INVALID_INPUT', 'Corrupt tar header: non-octal numeric field.', { text });
  }
  return Number.parseInt(text, 8);
}

/**
 * Decode a gzip'd tar into members.
 *
 * Throws `INVALID_INPUT` for anything structurally wrong — bad gzip, bad checksum, unsafe path,
 * oversized member, or a truncated final block. Callers that verify a registry artifact rely on
 * this being a hard stop, not a best-effort parse.
 */
export function readTarGz(archive: Buffer): ReadArchiveResult {
  if (archive.length > MAX_ARCHIVE_BYTES) {
    throw new BricksError('INVALID_INPUT', 'Archive exceeds the size ceiling.', { size: archive.length });
  }
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_ARCHIVE_BYTES });
  } catch (error) {
    throw new BricksError('INVALID_INPUT', `Archive is not a valid gzip stream: ${(error as Error).message}`, {});
  }

  const files: ArchiveMember[] = [];
  const dirs = new Set<string>();
  const seen = new Set<string>();
  let offset = 0;
  let terminated = false;

  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    if (header.every((byte) => byte === 0)) {
      terminated = true;
      break;
    }
    const stored = readOctal(header, 148, 8);
    let computed = 0;
    for (let i = 0; i < BLOCK; i += 1) computed += i >= 148 && i < 156 ? 0x20 : header[i]!;
    if (stored !== computed) {
      throw new BricksError('INVALID_INPUT', 'Corrupt tar header: checksum mismatch.', { stored, computed });
    }
    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const typeflag = readString(header, 156, 1) || '0';
    const mode = readOctal(header, 100, 8);
    const size = readOctal(header, 124, 12);
    const fullRaw = prefix.length > 0 ? `${prefix}/${name}` : name;

    if (typeflag === '5') {
      // Directory entries are implied by member paths; record them, write nothing.
      const dir = normalizeMemberPath(fullRaw.replace(/\/+$/, ''));
      if (dir === null) {
        throw new BricksError('INVALID_INPUT', `Refusing an unsafe archive directory "${fullRaw}".`, { fullRaw });
      }
      dirs.add(dir);
      continue;
    }
    if (typeflag !== '0') {
      throw new BricksError('INVALID_INPUT', `Unsupported tar member type "${typeflag}" for "${fullRaw}".`, {
        typeflag,
        path: fullRaw,
      });
    }
    if (!Number.isFinite(size) || size < 0 || size > MAX_MEMBER_BYTES) {
      throw new BricksError('INVALID_INPUT', `Archive member "${fullRaw}" has an implausible size ${size}.`, {
        path: fullRaw,
        size,
      });
    }
    const path = normalizeMemberPath(fullRaw);
    if (path === null) {
      throw new BricksError('INVALID_INPUT', `Refusing an unsafe archive member path "${fullRaw}".`, { path: fullRaw });
    }
    if (seen.has(path)) {
      throw new BricksError('INVALID_INPUT', `Duplicate archive member "${path}".`, { path });
    }
    seen.add(path);
    if (offset + size > tar.length) {
      throw new BricksError('INVALID_INPUT', `Archive is truncated inside member "${path}".`, { path });
    }
    files.push({
      path,
      data: Buffer.from(tar.subarray(offset, offset + size)),
      ...((mode & 0o111) !== 0 ? { executable: true } : {}),
    });
    offset += size + padToBlock(size);
  }

  if (!terminated && offset < tar.length && files.length === 0) {
    throw new BricksError('INVALID_INPUT', 'Archive contains no members.', {});
  }
  for (const file of files) {
    const segments = file.path.split('/');
    for (let i = 1; i < segments.length; i += 1) dirs.add(segments.slice(0, i).join('/'));
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, directories: [...dirs].sort() };
}
