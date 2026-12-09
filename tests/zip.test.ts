import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { describe, expect, test } from "vitest";
import { TraceValidationError } from "../src/errors.ts";
import { ARCHIVE_DEFAULTS } from "../src/limits.ts";
import { parseTrace } from "../src/trace/parse.ts";
import { writeZip } from "./helpers/trace-zip.ts";

const goldensDir = join(import.meta.dirname, "goldens");
const goldens: Record<string, unknown> = JSON.parse(readFileSync(join(goldensDir, "zips.json"), "utf8"));

function zipHeader(
  signature: number,
  size: number,
  name: string,
  data: Buffer,
  fields: Array<[number, number]>,
): Buffer {
  const head = Buffer.alloc(size);
  head.writeUInt32LE(signature, 0);
  for (const [at, value] of fields) {
    head.writeUInt32LE(value, at);
  }
  return Buffer.concat([head, Buffer.from(name), data]);
}

function localFile(name: string, data: Buffer): Buffer {
  return zipHeader(0x04034b50, 30, name, data, [
    [4, 20],
    [14, crc32(data)],
    [18, data.length],
    [22, data.length],
    [26, name.length],
  ]);
}

function centralFile(name: string, data: Buffer, offset: number): Buffer {
  return zipHeader(0x02014b50, 46, name, Buffer.alloc(0), [
    [6, 20],
    [16, crc32(data)],
    [20, data.length],
    [24, data.length],
    [28, name.length],
    [42, offset],
  ]);
}

function parseOutcome(path: string): unknown {
  try {
    const run = parseTrace(path);
    return { title: run.title, actions: run.actions.length, error: run.actions[0]?.error ?? null };
  } catch (error) {
    if (!(error instanceof TraceValidationError)) throw error;
    return { error: error.message };
  }
}

describe("zip reader", () => {
  test.each(Object.entries(goldens))("%s: parseTrace matches the golden", (name, expected) => {
    expect(parseOutcome(join(goldensDir, "zips", `${name}.zip`))).toEqual(expected);
  });

  test("the entry limit is checked while reading the central directory", () => {
    const path = join(mkdtempSync(join(tmpdir(), "zip-")), "many.zip");
    writeZip(path, { "a.trace": "", "b.txt": "b", "c.txt": "c" });
    expect(() => parseTrace(path, { ...ARCHIVE_DEFAULTS, max_entries: 2 })).toThrow(
      new TraceValidationError("Trace contains more than 2 entries"),
    );
    expect(parseTrace(path, { ...ARCHIVE_DEFAULTS, max_entries: 3 }).actions).toEqual([]);
  });

  test("a member sharing its header offset with a directory entry cannot read into the next member", () => {
    const record = Buffer.from('{"type":"context-options","version":8,"title":"overlap"}\n');
    const trace = localFile("test.trace", record);
    const next = localFile("b.txt", Buffer.from("hidden"));
    const directory = Buffer.concat([
      centralFile("test.trace", Buffer.concat([record, next]), 0),
      centralFile("b.txt", Buffer.from("hidden"), trace.length),
      centralFile("zzz/", Buffer.alloc(0), 0),
    ]);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt32LE(3 * 0x10001, 8);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(trace.length + next.length, 16);
    const path = join(mkdtempSync(join(tmpdir(), "zip-")), "trace.zip");
    writeFileSync(path, Buffer.concat([trace, next, directory, end]));
    expect(() => parseTrace(path)).toThrow('Overlapping data (possible zip bomb) in ZIP member "test.trace"');
  });

  test("rejects central directory entries whose extra field exceeds directory bounds", () => {
    const dir = centralFile("a.trace", Buffer.alloc(0), 0);
    dir.writeUInt16LE(100, 30);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt32LE(0x10001, 8);
    end.writeUInt32LE(dir.length, 12);
    const path = join(mkdtempSync(join(tmpdir(), "zip-")), "truncated-extra.zip");
    writeFileSync(path, Buffer.concat([dir, end]));
    expect(() => parseTrace(path)).toThrow(TraceValidationError);
  });

  test("a FIFO trace is rejected without blocking", () => {
    const fifo = join(mkdtempSync(join(tmpdir(), "zip-")), "trace.zip");
    execFileSync("mkfifo", [fifo]);
    expect(() => parseTrace(fifo)).toThrow("Trace archive must be a regular file");
  });
});
