import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { RepositoryError } from "../errors.ts";
import { conservativeTokenCount, RETRIEVAL_DEFAULTS, type RetrievalLimits } from "../limits.ts";
import { redactText } from "../security/index.ts";
import {
  isJsonObject,
  newContextBundle,
  newSourceContext,
  traceId,
  type ContextBundle,
  type SourceKind,
  type SourceOrigin,
  type StackFrame,
  type TraceRun,
} from "../types.ts";
import { jsonc, staticImports } from "./js-lexer.ts";
import {
  allowed,
  classify,
  CONFIG_NAMES,
  hardDenied,
  matchesAnyGlob,
  SOURCE_SUFFIXES,
  stackSeedKind,
} from "./policy.ts";
import { isFsError, openRoot, pathIsDir, pathIsFile, readBounded, SECURE_OPEN_AVAILABLE } from "./safe-read.ts";

type QueueItem = [depth: number, kind: SourceKind, reason: string, origin: SourceOrigin];

type Excerpt = {
  path: string;
  kind: SourceKind;
  reason: string;
  origin: SourceOrigin;
  frameFile?: string;
  hints?: ReadonlySet<number> | undefined;
  traceIds?: string[];
};

const IDENT_CHAR = String.raw`[\p{L}\p{N}_]`;
const identPattern = (source: string, flags = "u"): RegExp =>
  new RegExp(source.replaceAll("$IDENT", IDENT_CHAR), flags);

const TEST_DIR_RE = identPattern(String.raw`(?<!$IDENT)testDir\s*:\s*['"]([^'"]+)['"]`);
const TITLE_TEST_RE = identPattern(
  String.raw`^(?<path>[^\s:\u203a>]+?\.(?:spec|test)\.[cm]?[jt]sx?):\p{Nd}+(?!$IDENT)`,
  "iu",
);
const SETUP_CONFIG_HINT_RE = identPattern(
  String.raw`(?<!$IDENT)(?:dependencies|globalSetup|globalTeardown|storageState|testMatch)(?!$IDENT)`,
);
const GLOBAL_HOOK_RE = identPattern(String.raw`(?<!$IDENT)(?:globalSetup|globalTeardown)\s*:\s*['"]([^'"]+)['"]`, "gu");
const TEST_MATCH_STR_RE = identPattern(String.raw`(?<!$IDENT)testMatch\s*:\s*(?:\[\s*)?['"]([^'"]+)['"]`, "gu");
const TEST_MATCH_REGEX_RE = identPattern(String.raw`(?<!$IDENT)testMatch\s*:\s*\/((?:\\[^\n]|[^/])*)\/[a-z]*`, "giu");

const TS_FOR_JS_EXT: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};
const CONFIG_SETUP_STEMS = [
  "auth.setup",
  "global-setup",
  "global.setup",
  "global-teardown",
  "global.teardown",
  "setup",
] as const;

const sha10 = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 10);

function moduleCandidates(base: string): string[] {
  const suffix = extname(base);
  const tsMapped = (TS_FOR_JS_EXT[suffix] ?? []).map((ext) => base.slice(0, base.length - suffix.length) + ext);
  const hasKnownSuffix = (SOURCE_SUFFIXES as readonly string[]).includes(suffix);
  const extra = hasKnownSuffix
    ? []
    : [...SOURCE_SUFFIXES.map((ext) => base + ext), ...SOURCE_SUFFIXES.map((ext) => join(base, `index${ext}`))];
  return [base, ...tsMapped, ...extra];
}

function wrapFs<T>(fn: () => T, prefix: string): T {
  try {
    return fn();
  } catch (error) {
    if (!isFsError(error)) throw error;
    throw new RepositoryError(`${prefix}: ${error.message}`, { cause: error });
  }
}

export class RepositoryRetriever {
  readonly root: string;
  readonly limits: RetrievalLimits;
  readonly bundle: ContextBundle;
  readonly #filter: { include: readonly string[]; exclude: readonly string[] };
  #rootFd: number | null = null;
  readonly #aliases: Array<[string, string[], string]> = [];
  readonly #readCache = new Map<string, [string, string] | null>();
  readonly #relCache = new Map<string, [string, string] | null>();
  readonly #contextKeys = new Set<string>();
  readonly #queue = new Map<string, QueueItem>();
  readonly #hints = new Map<string, Set<number>>();

  constructor(
    root: string,
    limits?: RetrievalLimits | null,
    include: Iterable<string> = [],
    exclude: Iterable<string> = [],
  ) {
    const expanded = root === "~" || root.startsWith("~/") ? homedir() + root.slice(1) : root;
    this.root = wrapFs(() => realpathSync(expanded), "Repository root is not readable");
    if (!pathIsDir(this.root)) throw new RepositoryError(`Repository root is not a directory: ${this.root}`);
    this.limits = limits ?? { ...RETRIEVAL_DEFAULTS };
    this.#filter = { include: [...include], exclude: [...exclude] };
    this.bundle = newContextBundle({ root: this.root });
    if (SECURE_OPEN_AVAILABLE) {
      this.#rootFd = wrapFs(() => openRoot(this.root), "Repository root cannot be opened safely");
    } else {
      this.bundle.limitations.push(
        "Repository files were not read because this platform lacks secure directory-relative file opening.",
      );
    }
  }

  relative(path: string): [string, string] | null {
    if (this.#relCache.has(path)) return this.#relCache.get(path) ?? null;
    let result: [string, string] | null = null;
    try {
      const resolved = realpathSync(path);
      const rel = relative(this.root, resolved);
      if (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) result = [resolved, rel || "."];
    } catch (error) {
      if (!isFsError(error)) throw error;
    }
    this.#relCache.set(path, result);
    return result;
  }

  close(): void {
    if (this.#rootFd !== null) closeSync(this.#rootFd);
    this.#rootFd = null;
  }

  retrieve(runs: readonly TraceRun[]): ContextBundle {
    this.#loadAliases();
    this.#seedFromStack(runs);
    this.#seedFromConfig(runs);
    const budgetError = (): string | null => {
      if (this.bundle.files.length >= this.limits.max_files) return "Source file budget exhausted";
      if (
        this.bundle.characters >= this.limits.max_characters ||
        this.bundle.conservative_tokens >= this.limits.max_tokens
      ) {
        return "Source character or token budget exhausted";
      }
      return null;
    };
    for (const [path, item] of this.#queue) {
      const err = budgetError();
      if (err) {
        this.bundle.limitations.push(err);
        break;
      }
      this.#visit(path, item);
    }
    if (!budgetError()) this.#addPackageSummary();
    const bundle = this.bundle;
    bundle.excluded_paths = [...new Set(bundle.excluded_paths)].sort();
    bundle.unresolved_imports = [...new Set(bundle.unresolved_imports)].sort();
    if (bundle.unresolved_imports.length > 0) {
      const preview = bundle.unresolved_imports.slice(0, 5).join(", ");
      const tail = bundle.unresolved_imports.length > 5 ? ` and ${bundle.unresolved_imports.length - 5} more` : "";
      bundle.limitations.push(
        `Static imports could not be resolved, so their source was not retrieved: ${preview}${tail}`,
      );
    }
    bundle.limitations = [...new Set(bundle.limitations)];
    return bundle;
  }

  #enqueue(path: string, ...item: QueueItem): void {
    if (!this.#queue.has(path)) this.#queue.set(path, item);
  }

  #read(path: string): [string, string] | null {
    const resolved = this.relative(path);
    if (!resolved) return null;
    const [full, rel] = resolved;
    if (this.#readCache.has(full)) return this.#readCache.get(full) ?? null;
    let cached: [string, string] | null = null;
    if (!allowed(this.#filter, rel)) {
      this.bundle.excluded_paths.push(rel);
    } else {
      try {
        const raw = readBounded(this.root, this.#rootFd, rel, this.limits.max_file_bytes);
        const problem =
          raw.length > this.limits.max_file_bytes
            ? `more than ${this.limits.max_file_bytes} bytes exceeds the per-file limit`
            : raw.includes(0) || !isUtf8(raw)
              ? "not a UTF-8 text file"
              : null;
        if (problem) {
          this.bundle.excluded_paths.push(rel);
          this.bundle.limitations.push(`Skipped ${rel}: ${problem}`);
        } else {
          cached = [raw.toString("utf8"), rel];
        }
      } catch (error) {
        if (!isFsError(error)) throw error;
        this.bundle.limitations.push(`Could not read ${rel}: ${error.message}`);
      }
    }
    this.#readCache.set(full, cached);
    return cached;
  }

  #parseJson(raw: string, parse: (input: string) => unknown, label: string): unknown {
    try {
      return parse(raw);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      this.bundle.limitations.push(`Could not parse ${label}: ${error.message}`);
      return null;
    }
  }

  #loadAliases(): void {
    for (const name of ["tsconfig.json", "jsconfig.json"]) {
      const result = this.#read(join(this.root, name));
      const data = result ? this.#parseJson(result[0], jsonc, `${name} aliases`) : null;
      const compiler = isJsonObject(data) ? data["compilerOptions"] : null;
      if (!isJsonObject(compiler) || !isJsonObject(compiler["paths"])) continue;
      const baseDir = resolve(this.root, typeof compiler["baseUrl"] === "string" ? compiler["baseUrl"] : ".");
      for (const [pattern, targets] of Object.entries(compiler["paths"])) {
        const strings = Array.isArray(targets) ? targets.filter((t): t is string => typeof t === "string") : [];
        if (strings.length > 0) this.#aliases.push([pattern, strings, baseDir]);
      }
    }
  }

  #mapFrame(frame: StackFrame): string | null {
    if (!frame.file || frame.file.startsWith("project#") || frame.file.includes("://")) return null;
    const parts = frame.file.split("/").filter((part) => part !== "" && part !== ".");
    const max = Math.min(8, parts.length);
    const candidates = [
      resolve(this.root, frame.file),
      ...Array.from({ length: max }, (_, i) => join(this.root, ...parts.slice(-(max - i)))),
    ];
    for (const candidate of candidates) {
      const rel = this.relative(candidate);
      if (rel && pathIsFile(rel[0])) return rel[0];
    }
    return null;
  }

  #seedFromStack(runs: readonly TraceRun[]): void {
    const failing = runs.flatMap((run) =>
      [...run.errors.flatMap((err) => err.stack), ...run.actions.flatMap((act) => (act.error ? act.stack : []))].map(
        (frame): [TraceRun, StackFrame] => [run, frame],
      ),
    );
    const frames =
      failing.length > 0
        ? failing
        : runs.flatMap((run) => run.actions.flatMap((act) => act.stack.map((f): [TraceRun, StackFrame] => [run, f])));

    type EmbeddedOwner = { normalized: string; raw: string; ids: Set<string>; base: string; name: string };
    const byKey = new Map<string, EmbeddedOwner>();
    const owners = frames.map(([run, frame]) => {
      const raw = run.embedded_sources.get(frame.file);
      if (raw === undefined) return undefined;
      const normalized = frame.file.replaceAll("\\", "/");
      const key = JSON.stringify([normalized, raw]);
      const base = basename(normalized).replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 200) || "source";
      const owner = byKey.get(key) ?? { normalized, raw, ids: new Set<string>(), base, name: `embedded/${base}` };
      owner.ids.add(traceId(run));
      byKey.set(key, owner);
      return owner;
    });

    const baseCounts = new Map<string, number>();
    for (const owner of byKey.values()) baseCounts.set(owner.base, (baseCounts.get(owner.base) ?? 0) + 1);
    for (const owner of byKey.values()) {
      if ((baseCounts.get(owner.base) ?? 0) > 1) {
        owner.name = `embedded/${sha10(owner.normalized)}-${sha10(owner.raw)}/${owner.base}`;
      }
    }

    for (const [index, [, frame]] of frames.entries()) {
      const path = this.#mapFrame(frame);
      const owner = owners[index];
      if (!path && owner) {
        if (hardDenied(owner.normalized, false) || hardDenied(owner.name)) {
          this.bundle.excluded_paths.push(owner.name);
          this.bundle.limitations.push(`Skipped hard-denied embedded source: ${owner.base}`);
        } else if (
          matchesAnyGlob(this.#filter.exclude, owner.normalized) ||
          matchesAnyGlob(this.#filter.exclude, owner.name)
        ) {
          this.bundle.excluded_paths.push(owner.name);
          this.bundle.limitations.push(`Skipped excluded embedded source: ${owner.base}`);
        } else if (
          this.#addContext(owner.raw, {
            path: owner.name,
            kind: "source",
            reason: `embedded source from failing stack; frame-id=${sha10(owner.normalized)}`,
            origin: "embedded",
            frameFile: owner.normalized,
            hints: new Set([frame.line]),
            traceIds: [...owner.ids].sort(),
          })
        ) {
          this.bundle.limitations.push(`Used embedded source because current file could not be mapped: ${owner.base}`);
        }
      }
      const seedKind = path ? stackSeedKind(path) : null;
      if (path && seedKind !== null) {
        const lineHints = this.#hints.get(path) ?? new Set<number>();
        lineHints.add(frame.line);
        this.#hints.set(path, lineHints);
        this.#enqueue(path, 0, seedKind, "failing trace stack", "stack");
      }
    }
  }

  #seedFromConfig(runs: readonly TraceRun[]): void {
    let configPath: string | null = null;
    let configText = "";
    for (const name of CONFIG_NAMES) {
      const candidate = join(this.root, name);
      const result = pathIsFile(candidate) ? this.#read(candidate) : null;
      if (result) {
        configPath = candidate;
        configText = result[0];
        break;
      }
    }
    const testDir = TEST_DIR_RE.exec(configText)?.[1];
    const titleBases = testDir ? [resolve(this.root, testDir), this.root] : [this.root];
    for (const run of runs) {
      const raw = (TITLE_TEST_RE.exec(run.title || "")?.groups?.["path"] ?? "").replaceAll("\\", "/");
      const hit =
        raw && !raw.startsWith("/") && !raw.split("/").includes("..")
          ? titleBases
              .map((base) => this.relative(resolve(base, raw)))
              .find(
                (rel) =>
                  rel && pathIsFile(rel[0]) && stackSeedKind(rel[0]) === "test" && allowed(this.#filter, rel[1]),
              )
          : undefined;
      if (hit) this.#enqueue(hit[0], 0, "test", "test file named in trace title", "title");
    }
    if (configPath) this.#enqueue(configPath, 0, "config", "nearest Playwright configuration", "config");
    const hasSetupHint = configText && SETUP_CONFIG_HINT_RE.test(configText);
    const resolvedDir = hasSetupHint ? this.relative(resolve(this.root, testDir ?? "tests")) : null;
    if (!resolvedDir || !pathIsDir(resolvedDir[0])) return;

    const setups: string[] = [];
    const addSetup = (base: string): void => {
      const rel = moduleCandidates(base)
        .map((candidate) => this.relative(candidate))
        .find((entry) => entry && pathIsFile(entry[0]));
      if (rel && allowed(this.#filter, rel[1]) && !setups.includes(rel[0])) setups.push(rel[0]);
    };
    for (const match of configText.matchAll(GLOBAL_HOOK_RE)) {
      addSetup(resolve(this.root, match[1] ?? ""));
    }
    for (const match of configText.matchAll(TEST_MATCH_STR_RE)) {
      for (const dir of [resolvedDir[0], this.root]) addSetup(resolve(dir, match[1] ?? ""));
    }
    let dynamicPattern = false;
    for (const match of configText.matchAll(TEST_MATCH_REGEX_RE)) {
      const exact = (match[1] ?? "")
        .replaceAll("\\.", ".")
        .replaceAll("\\-", "-")
        .replaceAll("\\/", "/")
        .replace(/^\^|\$$/gu, "");
      if (/^[A-Za-z0-9_./-]+$/u.test(exact)) addSetup(resolve(resolvedDir[0], exact));
      else dynamicPattern = true;
    }
    for (const stem of CONFIG_SETUP_STEMS) {
      for (const ext of SOURCE_SUFFIXES.slice(0, -1)) {
        if (setups.length < 8) addSetup(resolve(resolvedDir[0], `${stem}${ext}`));
      }
    }
    if (dynamicPattern && setups.length < 8) {
      this.bundle.limitations.push(
        "Dynamic setup-project testMatch was not directory-scanned; use a static import or an exact config literal",
      );
    }
    for (const path of setups) this.#enqueue(path, 0, "setup", "configured setup/authentication project", "setup");
  }

  #resolveImport(importer: string, specifier: string): string | null {
    const bases = specifier.startsWith(".")
      ? [resolve(dirname(importer), specifier)]
      : this.#aliases.flatMap(([pattern, targets, baseDir]) => {
          const star = pattern.indexOf("*");
          if (star < 0) return specifier === pattern ? targets.map((t) => resolve(baseDir, t)) : [];
          const pre = pattern.slice(0, star);
          const suf = pattern.slice(star + 1);
          if (!specifier.startsWith(pre) || !specifier.endsWith(suf)) return [];
          const captured = specifier.slice(pre.length, specifier.length - suf.length);
          return targets.map((t) => resolve(baseDir, t.split("*").join(captured)));
        });
    for (const candidate of bases.flatMap(moduleCandidates)) {
      const rel = this.relative(candidate);
      if (rel && pathIsFile(rel[0])) {
        if (allowed(this.#filter, rel[1])) return rel[0];
        this.bundle.excluded_paths.push(rel[1]);
      }
    }
    return null;
  }

  #visit(path: string, [depth, requestedKind, reason, origin]: QueueItem): void {
    const result = this.#read(path);
    if (!result) return;
    const [raw, rel] = result;
    const added = this.#addContext(raw, {
      path: rel,
      kind: classify(path, requestedKind),
      reason,
      origin,
      hints: this.#hints.get(path),
    });
    if (!added) return;
    const found = staticImports(raw);
    const imports = found.slice(0, this.limits.max_imports_per_file);
    if (found.length > imports.length) {
      this.bundle.limitations.push(
        `Static import limit reached at ${rel}: ${found.length} found, ${imports.length} followed`,
      );
    }
    if (depth >= this.limits.max_import_depth) {
      if (imports.length > 0) this.bundle.limitations.push(`Import depth limit reached at ${rel}`);
      return;
    }
    for (const spec of imports) {
      const resolved = this.#resolveImport(path, spec);
      if (resolved) {
        this.#enqueue(resolved, depth + 1, classify(resolved), `static import from ${rel}`, "import");
      } else if (
        spec.startsWith(".") ||
        this.#aliases.some(([p]) => spec === p || (p.includes("*") && spec.startsWith(p.slice(0, p.indexOf("*")))))
      ) {
        this.bundle.unresolved_imports.push(`${rel}: ${spec}`);
      }
    }
  }

  #addPackageSummary(): void {
    const pkgPath = join(this.root, "package.json");
    const res = pathIsFile(pkgPath) ? this.#read(pkgPath) : null;
    const data =
      res && !this.bundle.files.some((file) => file.path === res[1])
        ? this.#parseJson(res[0], JSON.parse, "package.json")
        : null;
    if (!res || !isJsonObject(data)) return;
    const summary: Record<string, unknown> = Object.fromEntries(
      ["name", "type", "packageManager", "engines"]
        .filter((key) => data[key] !== undefined)
        .map((key) => [key, data[key]]),
    );
    for (const section of ["dependencies", "devDependencies", "peerDependencies"]) {
      const entries = isJsonObject(data[section])
        ? Object.entries(data[section]).filter(([name]) => name.toLowerCase().includes("playwright"))
        : [];
      if (entries.length > 0) summary[section] = Object.fromEntries(entries);
    }
    this.#addContext(JSON.stringify(summary, null, 2), {
      path: res[1],
      kind: "package",
      reason: "Playwright package metadata",
      origin: "package",
    });
  }

  #addContext(raw: string, source: Excerpt): boolean {
    const sortedHints = [...(source.hints ?? [])].sort((a, b) => a - b);
    const key = JSON.stringify([source.path, source.kind, source.reason, sortedHints, raw]);
    if (this.#contextKeys.has(key)) return true;
    const lines = redactText(raw).split(/\r\n|[\n\r\u2028\u2029]/u);
    if (lines.at(-1) === "") lines.pop();
    const windows: Array<[start: number, end: number]> = [];
    for (const line of sortedHints.filter((v) => v > 0)) {
      const last = windows.at(-1);
      if (last && line - 7 <= last[1] + 1) last[1] = line + 7;
      else windows.push([Math.max(1, line - 7), line + 7]);
    }
    if (windows.length === 0) windows.push([1, sortedHints.length > 0 ? 8 : lines.length]);
    let fileBytes = 0;
    for (const [start, end] of windows) {
      // All windows of one file share max_characters_per_file. conservativeTokenCount counts 1 token
      // per UTF-8 byte, so the byte cap also holds the remaining token budget.
      const fileLeft = this.limits.max_characters_per_file - fileBytes;
      const maxChars = Math.min(this.limits.max_characters - this.bundle.characters, fileLeft);
      const maxBytes = Math.min(this.limits.max_tokens - this.bundle.conservative_tokens, fileLeft);
      if (fileLeft <= 0) break;
      if (this.bundle.files.length >= this.limits.max_files || maxChars <= 0 || maxBytes <= 0) {
        this.bundle.limitations.push(
          this.bundle.files.length >= this.limits.max_files
            ? "Source file budget exhausted"
            : "Source character or token budget exhausted",
        );
        break;
      }
      const snippet = lines.slice(start - 1, end).join("\n").slice(0, maxChars);
      const encoded = Buffer.from(snippet, "utf8");
      let cut = Math.min(encoded.length, maxBytes);
      while (cut > 0 && cut < encoded.length && ((encoded[cut] ?? 0) & 0xc0) === 0x80) cut -= 1;
      const content = encoded.subarray(0, cut).toString("utf8");
      if (!content) continue;
      this.bundle.files.push(
        newSourceContext({
          path: source.path,
          kind: source.kind,
          content,
          start_line: start,
          end_line: start + content.split("\n").length - 1,
          reason: source.reason,
          origin: source.origin,
          frame_file: source.frameFile ?? null,
          embedded_trace_ids: source.traceIds ?? [],
        }),
      );
      const bytes = conservativeTokenCount(content);
      this.bundle.characters += content.length;
      this.bundle.conservative_tokens += bytes;
      fileBytes += bytes;
    }
    if (fileBytes > 0) this.#contextKeys.add(key);
    return fileBytes > 0;
  }
}

export function retrieveRepositoryContext(
  root: string,
  runs: readonly TraceRun[],
  limits?: RetrievalLimits | null,
  include: Iterable<string> = [],
  exclude: Iterable<string> = [],
): ContextBundle {
  const retriever = new RepositoryRetriever(root, limits, include, exclude);
  try {
    return retriever.retrieve(runs);
  } finally {
    retriever.close();
  }
}
