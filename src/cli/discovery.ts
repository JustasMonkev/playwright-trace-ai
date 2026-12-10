import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  type Dirent,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative } from "node:path";
import { RepositoryError, TraceValidationError } from "../errors.ts";
import { CONFIG_NAMES } from "../repository/policy.ts";
import { isFsError } from "../repository/safe-read.ts";
import { field, isJsonObject } from "../types.ts";
import type { Io } from "./io.ts";

const MAX_PACKAGE_BYTES = 1_048_576;
const MISSING_STAT_CODES = ["ENOENT", "ENOTDIR", "EBADF", "ELOOP"] as const;
const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

type TraceCandidate = readonly [mtimeNs: bigint, path: string];

function tryFs<T>(fn: () => T, fallback: T, codes?: readonly string[]): T {
  try {
    return fn();
  } catch (error) {
    if (isFsError(error) && (codes === undefined || codes.includes(error.code))) {
      return fallback;
    }
    throw error;
  }
}

export function statIfPresent(path: string, follow: boolean): Stats | undefined {
  return tryFs(() => (follow ? statSync(path) : lstatSync(path)), undefined, MISSING_STAT_CODES);
}

export function readDirSafe(dir: string): Dirent[] {
  return tryFs(() => readdirSync(dir, { withFileTypes: true }), []);
}

function readSmallFile(path: string): string | undefined {
  return tryFs(() => {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(path, flags);
    try {
      const meta = fstatSync(fd);
      if (!meta.isFile() || meta.size > MAX_PACKAGE_BYTES) return undefined;
      const buf = Buffer.alloc(MAX_PACKAGE_BYTES + 1);
      let len = 0;
      while (len < buf.length) {
        const bytesRead = readSync(fd, buf, len, buf.length - len, null);
        if (bytesRead <= 0) break;
        len += bytesRead;
      }
      return len <= MAX_PACKAGE_BYTES ? buf.subarray(0, len).toString("utf8") : undefined;
    } finally {
      closeSync(fd);
    }
  }, undefined);
}

function realpathAllowingMissing(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    const missing = isFsError(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");
    if (!missing || dirname(path) === path) throw error;
    return join(realpathAllowingMissing(dirname(path)), basename(path));
  }
}

function resolveUserPath(path: string, label: string, workdir: Pick<Io, "cwd" | "env">): string {
  const home = workdir.env.HOME ?? homedir();
  const expanded = path === "~" || path.startsWith("~/") ? `${home}${path.slice(1)}` : path;
  try {
    return realpathAllowingMissing(isAbsolute(expanded) ? expanded : `${workdir.cwd}/${expanded}`);
  } catch (error) {
    if (isFsError(error)) {
      throw new RepositoryError(`Cannot resolve ${label}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

function hasPlaywrightPackage(root: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readSmallFile(join(root, "package.json")) ?? "");
    if (!isJsonObject(parsed)) return false;
    return DEPENDENCY_SECTIONS.some((section) => {
      const deps = field(parsed, section);
      return isJsonObject(deps) && (Object.hasOwn(deps, "playwright") || Object.hasOwn(deps, "@playwright/test"));
    });
  } catch {
    return false;
  }
}

function hasPlaywrightConfig(dir: string): boolean {
  return CONFIG_NAMES.some((name) => {
    const candidate = join(dir, name);
    return statIfPresent(candidate, true)?.isFile() === true && !statIfPresent(candidate, false)?.isSymbolicLink();
  });
}

function markerRoot(start: string): string | undefined {
  let dir = start;
  while (true) {
    if (hasPlaywrightConfig(dir) || hasPlaywrightPackage(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function nestedHint(start: string): string {
  const found: string[] = [];
  const pending: Array<readonly [dir: string, depth: number]> = [[start, 0]];
  let visited = 0;

  while (visited < 2_000) {
    const item = pending.shift();
    if (item === undefined) break;
    visited += 1;
    const [dir, depth] = item;
    const entries = readDirSafe(dir);
    const hasConfig = depth > 0 && entries.some((entry) => entry.isFile() && CONFIG_NAMES.includes(entry.name));
    if (hasConfig) {
      found.push(relative(start, dir));
    } else if (depth < 4) {
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith(".")) {
          pending.push([join(dir, entry.name), depth + 1]);
        }
      }
    }
  }

  if (found.length === 0) return "";
  return ` (Playwright projects below this directory: ${found.sort().slice(0, 5).join(", ")})`;
}

export function discoverRepoRoot(
  explicit: string | undefined,
  traces: readonly string[],
  workdir: Pick<Io, "cwd" | "env">,
): string {
  if (explicit !== undefined) {
    const root = resolveUserPath(explicit, "repository root", workdir);
    const meta = statIfPresent(root, true);
    if (!meta?.isDirectory()) {
      const reason = meta ? "Repository root is not a directory" : "Repository not found";
      throw new RepositoryError(`${reason}: ${root}`);
    }
    return root;
  }

  const roots = new Set<string>();
  for (const trace of traces) {
    const resolvedTrace = resolveUserPath(trace, "trace path during repository discovery", workdir);
    const detected = markerRoot(dirname(resolvedTrace));
    if (detected !== undefined) roots.add(detected);
  }
  if (roots.size > 1) {
    throw new RepositoryError(
      `Traces resolve to multiple Playwright repositories (${[...roots].join(", ")}); pass --repo`,
    );
  }

  const [traceRoot] = roots;
  if (traceRoot !== undefined) return traceRoot;

  const cwd = resolveUserPath(".", "current directory", workdir);
  const cwdRoot = markerRoot(cwd);
  if (cwdRoot !== undefined) return cwdRoot;

  throw new RepositoryError(`Could not infer a Playwright repository; pass --repo${nestedHint(cwd)}`);
}

export function traceResultsRoot(repo: string): string {
  const config = CONFIG_NAMES.map((name) => join(repo, name)).find(
    (path) => statIfPresent(path, false)?.isFile(),
  );
  const text = config ? readSmallFile(config) : undefined;
  if (text === undefined) return join(repo, "test-results");

  const dirs = new Set(
    [...text.matchAll(/\boutputDir\s*:\s*(["'`])([^"'`$\\\n]+)\1/gu)].map((match) =>
      normalize(match[2] ?? ""),
    ),
  );
  const [only] = dirs;
  const isSafeRelative =
    dirs.size === 1 &&
    only !== undefined &&
    only !== "" &&
    !isAbsolute(only) &&
    only !== "." &&
    only !== ".." &&
    !only.startsWith("../");
  return isSafeRelative ? join(repo, only) : join(repo, "test-results");
}

function compareCandidatesNewestFirst(
  [leftTime, leftPath]: TraceCandidate,
  [rightTime, rightPath]: TraceCandidate,
): number {
  if (leftTime !== rightTime) {
    return rightTime > leftTime ? 1 : -1;
  }
  if (leftPath === rightPath) return 0;
  return leftPath < rightPath ? 1 : -1;
}

function hasSymlinkParent(path: string, root: string): boolean {
  let parent = dirname(path);
  while (parent !== root && parent.startsWith(`${root}/`)) {
    if (statIfPresent(parent, false)?.isSymbolicLink()) return true;
    parent = dirname(parent);
  }
  return false;
}

export function discoverTraceCandidates(repo: string): string[] {
  const root = traceResultsRoot(repo);
  const name = relative(repo, root);
  if (statIfPresent(root, false)?.isSymbolicLink()) {
    throw new TraceValidationError(`Refusing to discover traces through symlinked ${name}`, {
      recovery: "capture_trace",
    });
  }

  const candidates: TraceCandidate[] = [];
  try {
    const pending = statIfPresent(root, true)?.isDirectory() ? [root] : [];
    while (pending.length > 0) {
      const dir = pending.pop();
      if (dir === undefined) break;
      for (const entry of tryFs(() => readdirSync(dir, { withFileTypes: true }), [], ["ENOENT", "ENOTDIR"])) {
        const child = join(dir, entry.name);
        if (entry.isDirectory()) pending.push(child);
        if (entry.name !== "trace.zip") continue;
        const meta = tryFs(() => lstatSync(child, { bigint: true }), undefined);
        if (meta?.isFile() && !hasSymlinkParent(child, root)) {
          candidates.push([meta.mtimeNs, child]);
        }
      }
    }
  } catch (error) {
    if (!isFsError(error)) throw error;
    throw new TraceValidationError(`Could not scan ${name} for traces: ${error.message}`, { cause: error });
  }

  if (candidates.length === 0) {
    throw new TraceValidationError(
      `No Playwright trace.zip found under ${root}. ` +
        `For a custom outputDir: playwright-trace-ai analyze <outputDir>/.../trace.zip --repo .${nestedHint(repo)}`,
      { recovery: "capture_trace" },
    );
  }

  return candidates.sort(compareCandidatesNewestFirst).map(([, path]) => path);
}

export function recheckDiscoveredTrace(path: string): void {
  try {
    if (!lstatSync(path).isFile()) {
      throw new TraceValidationError("Discovered trace changed before analysis; rerun the command");
    }
  } catch (error) {
    if (!isFsError(error)) throw error;
    throw new TraceValidationError(`Discovered trace changed before analysis: ${error.message}`, {
      cause: error,
    });
  }
}
