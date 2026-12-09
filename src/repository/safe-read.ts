import * as fs from "node:fs";
import { isMainThread } from "node:worker_threads";
import { RepositoryError } from "../errors.ts";

export const isFsError = (error: unknown): error is NodeJS.ErrnoException & { code: string } =>
  error instanceof Error && "code" in error && typeof error.code === "string";

function refuse(message: string): never {
  throw Object.assign(new Error(message), { code: "EUNSAFE" });
}

export const pathIsFile = (path: string): boolean => fs.statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
export const pathIsDir = (path: string): boolean =>
  fs.statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

export const SECURE_OPEN_AVAILABLE =
  typeof fs.constants.O_DIRECTORY === "number" && typeof fs.constants.O_NOFOLLOW === "number" && isMainThread;

const SAFE_FILE_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const SAFE_DIR_FLAGS = SAFE_FILE_FLAGS | fs.constants.O_DIRECTORY;

export const openRoot = (root: string): number => fs.openSync(root, SAFE_DIR_FLAGS);

function withFd<T>(fd: number, fn: (fd: number) => T): T {
  try {
    return fn(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Synchronous chdir is safe because SECURE_OPEN_AVAILABLE gates execution to the main thread with no awaits.
function enterPinned(name: string, fd: number): void {
  const expected = fs.fstatSync(fd, { bigint: true });
  process.chdir(name);
  const actual = fs.statSync(".", { bigint: true });
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
    refuse("repository path component changed while it was opened");
  }
}

function restoreCwd(saved: string): void {
  try {
    process.chdir(saved);
  } catch (error) {
    throw new RepositoryError(`Could not restore the working directory: ${String(error)}`, { cause: error });
  }
}

export function openRelative(rootPath: string, rootFd: number | null, relativePath: string): number {
  if (rootFd === null) refuse("secure directory-relative opening is unavailable");
  const parts = relativePath.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    refuse("unsafe repository-relative path");
  }
  const saved = process.cwd();
  try {
    enterPinned(rootPath, rootFd);
    for (const part of parts.slice(0, -1)) {
      withFd(fs.openSync(part, SAFE_DIR_FLAGS), (child) => enterPinned(part, child));
    }
    const fd = fs.openSync(parts.at(-1) ?? "", SAFE_FILE_FLAGS);
    if (!fs.fstatSync(fd).isFile()) {
      return withFd(fd, () => refuse("repository source is not a regular file"));
    }
    return fd;
  } finally {
    restoreCwd(saved);
  }
}

export function readBounded(root: string, rootFd: number | null, relativePath: string, maxBytes: number): Buffer {
  return withFd(openRelative(root, rootFd, relativePath), (fd) => {
    const buffer = Buffer.alloc(maxBytes + 1);
    let filled = 0;
    for (let bytes = -1; filled < buffer.length && bytes !== 0; filled += bytes) {
      bytes = fs.readSync(fd, buffer, filled, buffer.length - filled, null);
    }
    return buffer.subarray(0, filled);
  });
}
