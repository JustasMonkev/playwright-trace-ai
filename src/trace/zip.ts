import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { TraceValidationError } from "../errors.ts";
import type { ArchiveLimits } from "../limits.ts";

export type ZipEntry = {
  filename: string;
  compress_type: number;
  crc: number;
  compress_size: number;
  file_size: number;
  header_offset: number;
  end_offset: number;
};

export type ZipSource = { fd: number; size: number };

export type ValidatedArchive = {
  source: ZipSource;
  entries: Map<string, ZipEntry>;
  prefixes: string[];
  identity: readonly [bigint, bigint];
  digest: string | null;
};

type RawCentralEntry = ZipEntry & { flags: number; ext: number };

const INVALID_ZIP = "Trace must be a valid ZIP archive";
const ZIP64 = "ZIP64 trace archives are not supported";

const ZIP_LOCAL_MAGIC = 0x04034b50;
const ZIP_CENTRAL_MAGIC = 0x02014b50;
const ZIP_EOCD_MAGIC = "PK\x05\x06";
const ZIP64_LOCATOR_MAGIC = 0x07064b50;
const ZIP64_SENTINEL = 0xffff_ffff;

const FLAG_ENCRYPTED = 0x1;
const FLAG_UTF8 = 0x800;
const MODE_MASK = 0o170000;
const MODE_SYMLINK = 0o120000;

const MAX_EOCD_TAIL = 65_577;
const EOCD_MIN_SIZE = 22;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const MAX_ZIP_VERSION = 63;
const COMPRESSION_STORED = 0;
const COMPRESSION_DEFLATE = 8;
const DIGEST_CHUNK_BYTES = 1 << 20;

export const traceError = (
  msg: string,
  opts?: ConstructorParameters<typeof TraceValidationError>[1],
): TraceValidationError => new TraceValidationError(msg, opts);

const errCode = (error: unknown): unknown => (error instanceof Error && "code" in error ? error.code : undefined);
const decodeName = (raw: Buffer, flags: number): string => raw.toString((flags & FLAG_UTF8) !== 0 ? "utf8" : "latin1");
const u16 = (buf: Buffer, offset: number): number => buf.readUInt16LE(offset);
const u32 = (buf: Buffer, offset: number): number => buf.readUInt32LE(offset);

function readAt(source: ZipSource, pos: number, len: number): Buffer {
  const buf = Buffer.alloc(Math.max(0, Math.min(len, source.size - pos)));
  return buf.subarray(0, readSync(source.fd, buf, 0, buf.length, pos));
}

function fileDigest(fd: number): string {
  const hash = createHash("sha256");
  const buf = Buffer.alloc(DIGEST_CHUNK_BYTES);
  let pos = 0;
  for (;;) {
    const read = readSync(fd, buf, 0, buf.length, pos);
    if (read <= 0) break;
    hash.update(buf.subarray(0, read));
    pos += read;
  }
  return hash.digest("hex");
}

function parseCentralDirectory(dir: Buffer, dirSize: number, maxEntries: number): RawCentralEntry[] {
  const parsed: RawCentralEntry[] = [];
  let pos = 0;
  while (pos < dirSize) {
    if (parsed.length >= maxEntries) {
      throw traceError(`Trace contains more than ${maxEntries} entries`);
    }
    if (pos + CENTRAL_HEADER_SIZE > dir.length || u32(dir, pos) !== ZIP_CENTRAL_MAGIC) {
      throw traceError(INVALID_ZIP);
    }

    const versionNeeded = dir.readUInt8(pos + 6);
    const flags = u16(dir, pos + 8);
    const compressType = u16(dir, pos + 10);
    const crc = u32(dir, pos + 16);
    const compressSize = u32(dir, pos + 20);
    const fileSize = u32(dir, pos + 24);
    const nameLen = u16(dir, pos + 28);
    const extraLen = u16(dir, pos + 30);
    const commentLen = u16(dir, pos + 32);
    const extAttrs = u32(dir, pos + 38);
    const headerOffset = u32(dir, pos + 42);

    const nameStart = pos + CENTRAL_HEADER_SIZE;
    const nameEnd = nameStart + nameLen;
    const extraEnd = nameEnd + extraLen;
    const nextPos = extraEnd + commentLen;
    if (nextPos > dir.length) {
      throw traceError(INVALID_ZIP);
    }

    for (let at = nameEnd; at + 4 <= extraEnd; ) {
      const fieldLen = u16(dir, at + 2);
      if (at + 4 + fieldLen > extraEnd) {
        throw traceError(INVALID_ZIP);
      }
      at += 4 + fieldLen;
    }

    if (versionNeeded > MAX_ZIP_VERSION) {
      throw traceError(`Unsupported ZIP version ${versionNeeded / 10}`);
    }
    if (compressSize === ZIP64_SENTINEL || fileSize === ZIP64_SENTINEL || headerOffset === ZIP64_SENTINEL) {
      throw traceError(ZIP64);
    }

    parsed.push({
      filename: decodeName(dir.subarray(nameStart, nameEnd), flags),
      compress_type: compressType,
      crc,
      compress_size: compressSize,
      file_size: fileSize,
      header_offset: headerOffset,
      end_offset: 0,
      flags,
      ext: extAttrs,
    });
    pos = nextPos;
  }
  return parsed;
}

export function resolveTracePath(tracePath: string): string {
  const expanded = tracePath === "~" || tracePath.startsWith("~/") ? homedir() + tracePath.slice(1) : tracePath;
  try {
    return realpathSync(expanded);
  } catch (error) {
    if (errCode(error) === "ENOENT") {
      return resolve(expanded);
    }
    throw traceError(`Cannot resolve trace archive: ${tracePath}`, { cause: error });
  }
}

export function validateArchive(
  tracePath: string,
  limits: ArchiveLimits,
  options: { computeDigest: boolean },
): ValidatedArchive {
  let fd: number;
  try {
    fd = openSync(tracePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = errCode(error);
    if (code === "ENOENT") {
      throw traceError(`Trace not found: ${tracePath}`, { recovery: "provide_trace", cause: error });
    }
    if (code === "EACCES" || code === "EPERM") {
      throw traceError(`Trace is not readable: ${tracePath}`, { recovery: null, cause: error });
    }
    throw traceError(`Cannot read trace archive: ${tracePath}`, { recovery: null, cause: error });
  }

  try {
    const stat = fstatSync(fd, { bigint: true });
    if (stat.isDirectory()) {
      throw traceError(`Trace path is a directory without a trace.zip: ${tracePath}`, { recovery: "provide_trace" });
    }
    if (!stat.isFile()) {
      throw traceError("Trace archive must be a regular file");
    }

    const size = Number(stat.size);
    if (size > limits.max_archive_bytes) {
      throw traceError(`Trace archive is ${size} bytes; limit is ${limits.max_archive_bytes}`, {
        recovery: "increase_trace_bytes",
        requiredValue: size,
      });
    }

    const source: ZipSource = { fd, size };
    const tail = readAt(source, Math.max(0, size - MAX_EOCD_TAIL), MAX_EOCD_TAIL);
    const end = tail.lastIndexOf(ZIP_EOCD_MAGIC);
    if (end < 0 || end + EOCD_MIN_SIZE > tail.length) {
      throw traceError(INVALID_ZIP);
    }
    if (end >= 20 && u32(tail, end - 20) === ZIP64_LOCATOR_MAGIC) {
      throw traceError(ZIP64);
    }

    const dirSize = u32(tail, end + 12);
    const dirStart = u32(tail, end + 16);
    const dir = readAt(source, dirStart, dirSize);
    const parsed = parseCentralDirectory(dir, dirSize, limits.max_entries);

    let endOffset = dirStart;
    for (const item of parsed.toSorted((a, b) => b.header_offset - a.header_offset)) {
      item.end_offset = endOffset;
      endOffset = item.header_offset;
    }

    const entries = new Map<string, ZipEntry>();
    let totalBytes = 0;
    for (const item of parsed) {
      const parts = item.filename
        .replaceAll("\\", "/")
        .split("/")
        .filter((part) => part !== "" && part !== ".");
      if (
        !item.filename ||
        /^[/\\]/u.test(item.filename) ||
        parts.includes("..") ||
        (parts[0] ?? "").includes(":")
      ) {
        throw traceError(`Unsafe ZIP member path: ${JSON.stringify(item.filename)}`);
      }

      const name = parts.join("/") || ".";
      if (entries.has(name)) {
        throw traceError(`Duplicate ZIP member: ${name}`);
      }
      if ((item.flags & FLAG_ENCRYPTED) !== 0) {
        throw traceError(`Encrypted ZIP member is not supported: ${name}`);
      }
      if (((item.ext >>> 16) & MODE_MASK) === MODE_SYMLINK) {
        throw traceError(`Symlink ZIP member is not allowed: ${name}`);
      }
      if (item.filename.endsWith("/")) {
        continue;
      }

      if (item.file_size > limits.max_entry_bytes) {
        throw traceError(
          `ZIP member ${JSON.stringify(name)} is ${item.file_size} bytes; limit is ${limits.max_entry_bytes}`,
        );
      }
      totalBytes += item.file_size;
      if (totalBytes > limits.max_total_uncompressed_bytes) {
        throw traceError("Trace exceeds the total uncompressed byte limit");
      }
      if (item.file_size > 0 && item.compress_size === 0) {
        throw traceError(`ZIP member has an invalid compression size: ${name}`);
      }
      if (item.compress_size > 0 && item.file_size / item.compress_size > limits.max_compression_ratio) {
        throw traceError(`ZIP member compression ratio is too high: ${name}`);
      }
      entries.set(name, item);
    }

    const prefixes = [...entries.keys()]
      .filter((name) => name.endsWith(".trace"))
      .map((name) => name.slice(0, -6))
      .sort();
    if (!prefixes.length) {
      throw traceError("Trace archive does not contain a .trace stream");
    }

    return {
      source,
      entries,
      prefixes,
      identity: [stat.dev, stat.ino],
      digest: options.computeDigest ? fileDigest(fd) : null,
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function readMember(source: ZipSource, entry: ZipEntry): Buffer {
  const bad = (reason: string): TraceValidationError =>
    traceError(`${reason} in ZIP member ${JSON.stringify(entry.filename)}`);

  const hdr = readAt(source, entry.header_offset, LOCAL_HEADER_SIZE);
  if (hdr.length !== LOCAL_HEADER_SIZE || u32(hdr, 0) !== ZIP_LOCAL_MAGIC) {
    throw bad("Bad local file header");
  }

  const rawName = readAt(source, entry.header_offset + LOCAL_HEADER_SIZE, u16(hdr, 26));
  if (decodeName(rawName, u16(hdr, 6)) !== entry.filename) {
    throw bad("Mismatched local file name");
  }

  const dataStart = entry.header_offset + LOCAL_HEADER_SIZE + rawName.length + u16(hdr, 28);
  if (dataStart + entry.compress_size > entry.end_offset) {
    throw bad("Overlapping data (possible zip bomb)");
  }
  if (entry.compress_type !== COMPRESSION_STORED && entry.compress_type !== COMPRESSION_DEFLATE) {
    throw bad("That compression method is not supported");
  }

  let data = readAt(source, dataStart, entry.compress_size);
  if (entry.compress_type === COMPRESSION_DEFLATE) {
    try {
      data = inflateRawSync(data, { maxOutputLength: Math.max(1, entry.file_size) });
    } catch {
      throw bad("Invalid compressed data");
    }
  }

  data = data.subarray(0, entry.file_size);
  if (crc32(data) !== entry.crc) {
    throw bad("Bad CRC-32");
  }
  return data;
}
