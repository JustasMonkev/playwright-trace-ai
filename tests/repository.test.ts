import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { RepositoryError } from "../src/errors.ts";
import { RETRIEVAL_DEFAULTS, type RetrievalLimits } from "../src/limits.ts";
import { jsonc, staticImports, stripJavascriptComments } from "../src/repository/js-lexer.ts";
import { classify, hardDenied, stackSeedKind } from "../src/repository/policy.ts";
import { RepositoryRetriever, retrieveRepositoryContext } from "../src/repository/retriever.ts";
import { openRelative, openRoot } from "../src/repository/safe-read.ts";
import {
  newAction,
  newStackFrame,
  newTraceError,
  newTraceRun,
  type ContextBundle,
  type SourceKind,
  type StackFrame,
  type TraceRun,
} from "../src/types.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "playwright_repo");
const RETRIEVER_MODULE = pathToFileURL(join(import.meta.dirname, "..", "src", "repository", "retriever.ts")).href;
const TYPES_MODULE = pathToFileURL(join(import.meta.dirname, "..", "src", "types.ts")).href;

type LexerGolden = {
  lexer: Array<{ source: string; strip: string; imports: string[] }>;
  fixture_imports: Array<{ path: string; imports: string[] }>;
  policy: Array<{
    path: string;
    hard_denied: boolean;
    classify: SourceKind;
    classify_test: SourceKind;
    stack_seed_kind: SourceKind | null;
  }>;
};

const GOLDEN: LexerGolden = JSON.parse(
  fs.readFileSync(join(import.meta.dirname, "goldens", "repo-lexer.json"), "utf8"),
);

const tempDirs: string[] = [];
const makeTemp = (): string => {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "repository-test-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const write = (path: string, content: string | Buffer): void => {
  fs.mkdirSync(join(path, ".."), { recursive: true });
  fs.writeFileSync(path, content);
};

const frameAt = (file: string, line = 1, column = 1): StackFrame => newStackFrame({ file, line, column });

const failingRun = (
  frames: StackFrame[],
  opts: { errors?: boolean; tracePath?: string; embedded?: Map<string, string> } = {},
): TraceRun =>
  newTraceRun({
    trace_path: opts.tracePath ?? "trace.zip",
    actions: [newAction({ call_id: "call@1", error: "failed", stack: frames })],
    errors: opts.errors ? [newTraceError({ message: "failed", stack: frames })] : [],
    embedded_sources: opts.embedded ?? new Map(),
  });

const limits = (overrides: Partial<RetrievalLimits>): RetrievalLimits => ({ ...RETRIEVAL_DEFAULTS, ...overrides });
const paths = (bundle: ContextBundle): Set<string> => new Set(bundle.files.map((s) => s.path));

describe("lexer, jsonc and policy", () => {
  it("parses static imports while ignoring comments, strings, regexes, JSX and shebangs", () => {
    const commented = [
      "// import './ignored';",
      "const url = 'https://example.test/a//b';",
      "/* export { x } from './also-ignored'; */",
      "import {\n  showCheckout,\n} from './scenario';",
      "const helper = require('./helper');",
    ].join("\n");
    expect(staticImports(commented)).toEqual(["./scenario", "./helper"]);

    const literals = [
      `const a = "import './p1'";`,
      `const b = 'require("./p2")';`,
      "const c = `export { s } from './p3'`;",
      String.raw`const r = /import\s+['"]\.\/p4['"]/;`,
      String.raw`if (ok) /import\s+['"]\.\/p5['"]/.test(v);`,
      "const j = <div>import './p6'</div>;",
      "const f = <>import './p7'</>;",
      "import './public-test-helper';",
    ].join(" ");
    expect(staticImports(literals)).toEqual(["./public-test-helper"]);

    for (const prefix of ["", "\ufeff"]) {
      expect(staticImports(`${prefix}#!/usr/bin/env -S node import './private'\nimport './public-helper';\n`)).toEqual([
        "./public-helper",
      ]);
    }
    expect(jsonc('{\n  // c\n  "a": [1, 2,], /* b */ "s": "x, }", "u": "http://e.test/a",\n}')).toEqual({
      a: [1, 2],
      s: "x, }",
      u: "http://e.test/a",
    });
    expect(() => jsonc("{a: 1}")).toThrow(SyntaxError);
  });

  it("matches golden lexer, fixture imports and path policy corpora", () => {
    expect(
      GOLDEN.lexer.map((e) => ({
        source: e.source,
        strip: stripJavascriptComments(e.source),
        imports: staticImports(e.source),
      })),
    ).toEqual(GOLDEN.lexer);
    expect(GOLDEN.fixture_imports.length).toBeGreaterThan(40);
    expect(
      GOLDEN.fixture_imports.map((e) => ({
        path: e.path,
        imports: staticImports(fs.readFileSync(join(FIXTURE, e.path), "utf8")),
      })),
    ).toEqual(GOLDEN.fixture_imports);
    expect(
      GOLDEN.policy.map((e) => ({
        path: e.path,
        hard_denied: hardDenied(e.path),
        classify: classify(e.path),
        classify_test: classify(e.path, "test"),
        stack_seed_kind: stackSeedKind(e.path),
      })),
    ).toEqual(GOLDEN.policy);
  });
});

describe("fixture repository retrieval", () => {
  const checkout = join(FIXTURE, "tests", "checkout.spec.ts");

  it("retrieves bounded dependency context without leaking irrelevant or auth files", () => {
    const bundle = retrieveRepositoryContext(FIXTURE, [
      failingRun([frameAt(join(FIXTURE, "src", "checkout-page.ts"), 8, 66), frameAt(checkout, 6, 22)], {
        errors: true,
      }),
    ]);
    const included = paths(bundle);
    const payload = bundle.files.map((f) => f.content).join("\n");
    for (const expected of [
      "tests/checkout.spec.ts",
      "src/checkout-page.ts",
      "src/scenario.ts",
      "src/test.ts",
      "playwright.config.ts",
      "tests/auth.setup.ts",
      "package.json",
    ]) {
      expect(included).toContain(expected);
    }
    expect(included).not.toContain("irrelevant/private-notes.ts");
    expect([...included].some((p) => p.includes("playwright/.auth"))).toBe(false);
    expect(payload).not.toContain("IRRELEVANT_SECRET_SHOULD_NOT_LEAK");
    expect(payload).not.toContain("AUTH_STATE_SECRET_SHOULD_NOT_LEAK");
    expect(payload).toContain("Place order");
  });

  it("enforces max_files budget", () => {
    const run = failingRun([frameAt(checkout, 6, 22)]);
    const oneFile = retrieveRepositoryContext(FIXTURE, [run], limits({ max_files: 1 }));
    expect(oneFile.files.map((s) => s.path)).toEqual(["tests/checkout.spec.ts"]);
    expect(oneFile.limitations).toEqual(["Source file budget exhausted"]);
  });

  it("enforces max_characters and max_tokens budgets", () => {
    const run = failingRun([frameAt(checkout, 6, 22)]);
    const short = retrieveRepositoryContext(FIXTURE, [run], limits({ max_characters: 20, max_tokens: 20 }));
    expect([short.characters <= 20, short.conservative_tokens <= 20, short.files.length]).toEqual([true, true, 1]);
    expect(short.limitations).toContain("Source character or token budget exhausted");
  });

  it("enforces include and exclude globs", () => {
    const run = failingRun([frameAt(checkout, 6, 22)]);
    const filtered = retrieveRepositoryContext(FIXTURE, [run], null, ["tests/**", "src/**"], ["src/**"]);
    expect(paths(filtered)).toEqual(new Set(["tests/checkout.spec.ts"]));
    expect(filtered.excluded_paths).toContain("src/scenario.ts");
  });

  it("blocks hostile stack frames targeting irrelevant source files", () => {
    const hostile = retrieveRepositoryContext(FIXTURE, [
      failingRun([frameAt(join(FIXTURE, "irrelevant", "private-notes.ts"))], { tracePath: "hostile.zip" }),
    ]);
    expect(paths(hostile)).not.toContain("irrelevant/private-notes.ts");
    expect(JSON.stringify(hostile)).not.toContain("IRRELEVANT_SECRET_SHOULD_NOT_LEAK");
  });

  it("matches exclude globs fnmatch-style with * crossing / and linear ReDoS resistance", () => {
    const root = makeTemp();
    write(join(root, "tests", "a.spec.ts"), "import './deep/x';\nimport './y';\nimport './z1';\n");
    for (const name of ["deep/x.ts", "y.ts", "z1.ts"]) write(join(root, "tests", name), "export {};\n");
    const t0 = performance.now();
    const bundle = retrieveRepositoryContext(
      root,
      [failingRun([frameAt(join(root, "tests", "a.spec.ts"))])],
      null,
      [],
      ["*deep*", "tests/[!a-x]?ts", `${"*a".repeat(500)}*b`],
    );
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(paths(bundle)).toEqual(new Set(["tests/a.spec.ts", "tests/z1.ts"]));
    expect(bundle.excluded_paths).toEqual(["tests/deep/x.ts", "tests/y.ts"]);
  });
});

describe("synthetic repository security and edge cases", () => {
  it.each(["src/test.ts", "private.spec.backup.ts", "private.test.data.ts", "private.setup.backup.ts"])(
    "blocks hostile stack seed %s",
    (rel) => {
      const root = makeTemp();
      write(join(root, rel), "export const MARKER = 'do-not-send';\n");
      const bundle = retrieveRepositoryContext(root, [
        failingRun([frameAt(join(root, rel))], { tracePath: "hostile.zip" }),
      ]);
      expect(paths(bundle)).not.toContain(rel);
      expect(JSON.stringify(bundle)).not.toContain("MARKER");
    },
  );

  it.each([
    "secrets.json",
    "auth.json",
    "client_secret.json",
    "serviceAccountKey.json",
    "service-account-key.json",
    "service_account.json",
    "service_account_key.json",
    "gcp-service-account.json",
    "my_service_account.json",
    "client-secret.json",
    "clientSecret.json",
    ".aws/credentials",
    ".ssh/id_rsa",
    ".config/gcloud/application_default_credentials.json",
    ".config/rclone/rclone.conf",
    ".kube/config",
    ".docker/config.json",
    "secrets.yaml",
    "credentials.yml",
    "credentials.toml",
    "client_secret_123.apps.googleusercontent.com.json",
    "service-account-prod.json",
    "prod-secrets.yaml",
    "app_credentials.yaml",
    "appCredentials.yaml",
    ".secrets",
    "secrets/config.ts",
    "app/secrets/tokens.ts",
    "prod.env",
    "staging.env",
    "terraform.tfstate",
    ".htpasswd",
    "auth.json.bak",
    "user-auth.yaml.backup",
    "storage-state.json.bak",
    "storageState.json.old",
    "global-setup.ts.bak",
    ".npmrc.bak",
    ".netrc.old",
    "id_rsa.backup",
    "credentials.json~",
  ])("hard-denies credential path %s", (rel) => {
    const root = makeTemp();
    write(join(root, rel), "OPAQUE_STANDARD_CREDENTIAL_VALUE\n");
    write(join(root, "example.spec.ts"), `import './${rel}';\n`);
    const bundle = retrieveRepositoryContext(root, [failingRun([frameAt(join(root, "example.spec.ts"))])]);
    expect(bundle.excluded_paths).toContain(rel);
    expect(JSON.stringify(bundle)).not.toContain("OPAQUE_STANDARD_CREDENTIAL_VALUE");
  });

  it("deduplicates identical embedded sources across error and action stacks", () => {
    const root = makeTemp();
    const missing = join(root, "tests", "missing.spec.ts");
    const dup = retrieveRepositoryContext(root, [
      failingRun([frameAt(missing, 3, 5)], {
        errors: true,
        embedded: new Map([[missing, "test('e', () => {});"]]),
      }),
    ]);
    expect(dup.files.map((s) => s.path)).toEqual(["embedded/missing.spec.ts"]);
  });

  it("hard-denies sensitive embedded sources", () => {
    const root = makeTemp();
    const denied = retrieveRepositoryContext(root, [
      failingRun([frameAt("/outside/project/.env.production")], {
        embedded: new Map([["/outside/project/.env.production", "INTERNAL_VALUE=plain-secret"]]),
      }),
    ]);
    expect([JSON.stringify(denied).includes("plain-secret"), denied.excluded_paths, denied.limitations]).toEqual([
      false,
      ["embedded/.env.production"],
      ["Skipped hard-denied embedded source: .env.production"],
    ]);
  });

  it("keeps embedded sources under a CI clone directory named like build output", () => {
    const prefix = "/opt/atlassian/pipelines/agent/build";
    const embedded = (file: string): ContextBundle =>
      retrieveRepositoryContext(makeTemp(), [
        failingRun([frameAt(file)], { embedded: new Map([[file, "const BODY = 'embedded-body';"]]) }),
      ]);
    const spec = embedded(`${prefix}/tests/login.spec.ts`);
    expect(spec.files.map((s) => [s.path, s.content])).toEqual([
      ["embedded/login.spec.ts", "const BODY = 'embedded-body';"],
    ]);
    for (const secret of [".env", "secrets/login.spec.ts", "tests/auth.json", ".ssh/login.spec.ts"]) {
      const denied = embedded(`${prefix}/${secret}`);
      expect([secret, denied.files.length, JSON.stringify(denied).includes("embedded-body")]).toEqual([
        secret,
        0,
        false,
      ]);
    }
  });

  it("still hard-denies repository files under build output directories", () => {
    const root = makeTemp();
    write(join(root, "dist/helper.ts"), "export const BUILT = 'built-output';\n");
    write(join(root, "example.spec.ts"), "import './dist/helper';\n");
    const bundle = retrieveRepositoryContext(root, [failingRun([frameAt(join(root, "example.spec.ts"))])]);
    expect(bundle.excluded_paths).toContain("dist/helper.ts");
    expect(JSON.stringify(bundle)).not.toContain("built-output");
  });

  it("excerpts every hinted line of one file, merging overlapping windows within budgets", () => {
    const root = makeTemp();
    const spec = join(root, "tests", "many.spec.ts");
    write(spec, Array.from({ length: 400 }, (_, i) => `// line ${i + 1}`).join("\n"));
    const runs = [20, 300, 24].map((line) => failingRun([frameAt(spec, line)], { tracePath: `t${line}.zip` }));
    const excerpts = (bundle: ContextBundle): Array<[number, number]> =>
      bundle.files.filter((s) => s.path === "tests/many.spec.ts").map((s) => [s.start_line, s.end_line]);
    const full = retrieveRepositoryContext(root, runs);
    expect(excerpts(full)).toEqual([
      [13, 31],
      [293, 307],
    ]);
    expect(full.files[1]?.content.split("\n").at(7)).toBe("// line 300");

    const tight = retrieveRepositoryContext(root, runs, limits({ max_characters: 208 }));
    expect(excerpts(tight)).toEqual([[13, 31]]);
    expect(tight.characters).toBe(208);
    expect(tight.limitations).toContain("Source character or token budget exhausted");
    expect(excerpts(retrieveRepositoryContext(root, runs, limits({ max_files: 1 })))).toEqual([[13, 31]]);

    const perFile = retrieveRepositoryContext(root, runs, limits({ max_characters_per_file: 300 }));
    expect(excerpts(perFile).map(([start]) => start)).toEqual([13, 293]);
    expect(perFile.characters).toBe(300);
  });

  it("applies user exclude globs to embedded sources", () => {
    const root = makeTemp();
    const run = failingRun([frameAt("/outside/project/internal/billing.spec.ts")], {
      embedded: new Map([["/outside/project/internal/billing.spec.ts", "const PRIVATE_LOGIC = 'secret-flow';"]]),
    });
    const byOriginalPath = retrieveRepositoryContext(root, [run], null, [], ["*internal*"]);
    expect(byOriginalPath.files).toEqual([]);
    expect(byOriginalPath.excluded_paths).toEqual(["embedded/billing.spec.ts"]);
    expect(byOriginalPath.limitations).toEqual(["Skipped excluded embedded source: billing.spec.ts"]);
    expect(JSON.stringify(byOriginalPath)).not.toContain("PRIVATE_LOGIC");

    const byEmbeddedPath = retrieveRepositoryContext(root, [run], null, [], ["embedded/billing.*"]);
    expect(byEmbeddedPath.files).toEqual([]);
    expect(byEmbeddedPath.excluded_paths).toEqual(["embedded/billing.spec.ts"]);
  });

  it("disambiguates same-basename embedded sources with frame and content hashes", () => {
    const root = makeTemp();
    const collision = retrieveRepositoryContext(root, [
      newTraceRun({
        trace_path: "trace.zip",
        actions: [
          newAction({ call_id: "c1", error: "e1", stack: [frameAt("/outside/a/index.ts")] }),
          newAction({ call_id: "c2", error: "e2", stack: [frameAt("/outside/b/index.ts")] }),
        ],
        embedded_sources: new Map([
          ["/outside/a/index.ts", "export const first = 1;"],
          ["/outside/b/index.ts", "export const second = 2;"],
        ]),
      }),
    ]);
    expect(new Set(collision.files.map((s) => s.path)).size).toBe(2);
    for (const source of collision.files) {
      expect(source.path).toMatch(/^embedded\/[0-9a-f]{10}-[0-9a-f]{10}\/index\.ts$/u);
      expect(source.reason).toContain("frame-id=");
    }
  });

  it("enforces per-file static import fan-out limits", () => {
    const root = makeTemp();
    write(join(root, "example.spec.ts"), "import './first';\nimport './second';\n");
    write(join(root, "first.ts"), "export const first = 1;\n");
    write(join(root, "second.ts"), "export const second = 2;\n");
    const bounded = retrieveRepositoryContext(
      root,
      [failingRun([frameAt(join(root, "example.spec.ts"))])],
      limits({ max_imports_per_file: 1 }),
    );
    expect(paths(bounded)).toEqual(new Set(["example.spec.ts", "first.ts"]));
    expect(bounded.limitations).toContain("Static import limit reached at example.spec.ts: 2 found, 1 followed");
  });

  it("skips directory scanning for dynamic setup-project testMatch regexes", () => {
    const root = makeTemp();
    write(join(root, "tests/example.spec.ts"), "test('x', () => {});\n");
    write(join(root, "tests/nested/custom.setup.ts"), "throw new Error('no');\n");
    write(join(root, "playwright.config.ts"), "export default { testDir: './tests', testMatch: /.+\\.setup\\.ts/ };\n");
    const bundle = retrieveRepositoryContext(root, [failingRun([frameAt(join(root, "tests", "example.spec.ts"))])]);
    expect(paths(bundle)).not.toContain("tests/nested/custom.setup.ts");
    expect(bundle.limitations).toContain(
      "Dynamic setup-project testMatch was not directory-scanned; use a static import or an exact config literal",
    );
  });

  it("blocks symlink escapes and parent directory traversal in stack frames", () => {
    const base = makeTemp();
    const repo = join(base, "repo");
    write(join(repo, "keep.txt"), "");
    write(join(base, "outside", "x.spec.ts"), "OUTSIDE_SECRET");
    fs.symlinkSync(join(base, "outside"), join(repo, "link"), "dir");
    const bundle = retrieveRepositoryContext(repo, [
      failingRun([
        frameAt(join(base, "outside", "x.spec.ts")),
        frameAt("../outside/x.spec.ts"),
        frameAt("link/x.spec.ts"),
      ]),
    ]);
    expect(bundle.files).toEqual([]);
  });

  it("detects TOCTOU parent directory swaps during retrieval", () => {
    const base = makeTemp();
    const repo = join(base, "repo");
    const swapDir = join(repo, "sub");
    const target = join(swapDir, "target.spec.ts");
    write(target, "INSIDE");
    write(join(base, "outside", "target.spec.ts"), "OUTSIDE_SECRET");
    const retriever = new RepositoryRetriever(repo);
    const origRel = retriever.relative.bind(retriever);
    let calls = 0;
    retriever.relative = (p) => {
      const res = origRel(p);
      if (p === target && ++calls === 2 && res !== null) {
        fs.renameSync(swapDir, join(repo, "sub-original"));
        fs.symlinkSync(join(base, "outside"), swapDir, "dir");
      }
      return res;
    };
    let swapped: ContextBundle;
    try {
      swapped = retriever.retrieve([failingRun([frameAt(target)])]);
    } finally {
      retriever.close();
    }
    expect([calls, swapped.files, JSON.stringify(swapped).includes("OUTSIDE_SECRET")]).toEqual([2, [], false]);
    expect(swapped.limitations[0]).toMatch(/^Could not read sub\/target\.spec\.ts: (ENOTDIR|ELOOP): .* 'sub'$/u);
  });

  it("rejects a repository FIFO without blocking", () => {
    const root = makeTemp();
    expect(spawnSync("mkfifo", [join(root, "tsconfig.json")]).status).toBe(0);
    const script = [
      `const { retrieveRepositoryContext } = await import(${JSON.stringify(RETRIEVER_MODULE)});`,
      `const { newAction, newStackFrame, newTraceRun } = await import(${JSON.stringify(TYPES_MODULE)});`,
      "const run = newTraceRun({ trace_path: 't.zip', actions: [newAction({ call_id: 'c', error: 'e',",
      "  stack: [newStackFrame({ file: 'm.spec.ts', line: 1 })] })] });",
      `process.stdout.write(JSON.stringify(retrieveRepositoryContext(${JSON.stringify(root)}, [run]).limitations));`,
    ].join("\n");
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5000 });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toContain("Could not read tsconfig.json: repository source is not a regular file");
  });
});

describe("safe reads, aliases and configuration", () => {
  it("opens pinned relative files and rejects symlinks, traversal, directories and null rootFd", () => {
    const base = makeTemp();
    const root = join(base, "repo");
    write(join(root, "real", "target.ts"), "INSIDE");
    write(join(base, "outside", "target.ts"), "OUTSIDE_SECRET");
    fs.symlinkSync(join(base, "outside"), join(root, "link"), "dir");
    const cwd = process.cwd();
    const rootFd = openRoot(root);
    try {
      const fd = openRelative(root, rootFd, "real/target.ts");
      try {
        expect(fs.readFileSync(fd, "utf8")).toBe("INSIDE");
      } finally {
        fs.closeSync(fd);
      }
      const rejected: ReadonlyArray<[string, string | RegExp]> = [
        ["link/target.ts", /^(ENOTDIR|ELOOP): .* 'link'$/u],
        ["real/../real/target.ts", "unsafe repository-relative path"],
        ["real", "repository source is not a regular file"],
        ["real/target.ts/x", /^ENOTDIR/u],
      ];
      for (const [relPath, pattern] of rejected) {
        expect(() => openRelative(root, rootFd, relPath)).toThrow(pattern);
      }
      expect(() => openRelative(root, null, "real/target.ts")).toThrow(
        "secure directory-relative opening is unavailable",
      );
      expect(process.cwd()).toBe(cwd);
    } finally {
      fs.closeSync(rootFd);
    }
  });

  it("skips files exceeding max_file_bytes", () => {
    const root = makeTemp();
    write(join(root, "big.spec.ts"), "x".repeat(64));
    const big = retrieveRepositoryContext(
      root,
      [failingRun([frameAt(join(root, "big.spec.ts"))])],
      limits({ max_file_bytes: 10 }),
    );
    expect([big.excluded_paths, big.limitations]).toEqual([
      ["big.spec.ts"],
      ["Skipped big.spec.ts: more than 10 bytes exceeds the per-file limit"],
    ]);
  });

  it("rejects missing or non-directory repository roots", () => {
    const root = makeTemp();
    write(join(root, "file.txt"), "x");
    expect(() => new RepositoryRetriever(join(root, "missing", "deeper"))).toThrow(
      new RepositoryError(
        `Repository root is not readable: ENOENT: no such file or directory, lstat '${join(root, "missing")}'`,
      ),
    );
    expect(() => new RepositoryRetriever(join(root, "file.txt"))).toThrow(
      new RepositoryError(`Repository root is not a directory: ${join(root, "file.txt")}`),
    );
  });

  it("degrades safely in worker threads without reading disk files", async () => {
    const wRoot = makeTemp();
    const spec = join(wRoot, "example.spec.ts");
    write(spec, "export const DISK_SOURCE_MARKER = 1;\n");
    const code = [
      "const { parentPort, workerData } = require('node:worker_threads');",
      "(async () => {",
      "  const { retrieveRepositoryContext } = await import(workerData.retriever);",
      "  const { newAction, newStackFrame, newTraceRun } = await import(workerData.types);",
      "  const missing = workerData.root + '/gone.spec.ts';",
      "  const run = newTraceRun({",
      "    trace_path: 't.zip',",
      "    actions: [newAction({ call_id: 'c', error: 'e', stack: [",
      "      newStackFrame({ file: workerData.spec, line: 1 }), newStackFrame({ file: missing, line: 1 })",
      "    ] })],",
      "    embedded_sources: new Map([[missing, 'export const EMBEDDED = 1;']]),",
      "  });",
      "  parentPort.postMessage(retrieveRepositoryContext(workerData.root, [run]));",
      "})();",
    ].join("\n");
    const bundle = await new Promise<ContextBundle>((resolve, reject) => {
      const worker = new Worker(code, {
        eval: true,
        workerData: { retriever: RETRIEVER_MODULE, types: TYPES_MODULE, root: wRoot, spec },
      });
      worker.once("message", (msg: ContextBundle) => {
        resolve(msg);
        void worker.terminate();
      });
      worker.once("error", reject);
    });
    expect(bundle.limitations).toContain(
      "Repository files were not read because this platform lacks secure directory-relative file opening.",
    );
    expect(bundle.limitations).toContain(
      "Could not read example.spec.ts: secure directory-relative opening is unavailable",
    );
    expect(JSON.stringify(bundle)).not.toContain("DISK_SOURCE_MARKER");
    expect(bundle.files.map((s) => s.path)).toEqual(["embedded/gone.spec.ts"]);
  });

  it("resolves tsconfig path aliases and NodeNext .js to .ts imports", () => {
    const root = makeTemp();
    write(
      join(root, "tsconfig.json"),
      [
        "{",
        "  // aliases",
        '  "compilerOptions": {',
        '    "baseUrl": ".",',
        '    "paths": { "@app/*": ["src/*"], "@config": ["src/config.ts"], "@pages/*": ["pages/*"], },',
        "  },",
        "}",
      ].join("\n"),
    );
    write(
      join(root, "tests", "a.spec.ts"),
      [
        "import { x } from '@app/thing';",
        "import { c } from '@config';",
        "import { d } from '@config/extra';",
        "import { u } from './utils.js';",
        "import { S } from '../pages/save.page';",
        "import { L } from '@pages/list.page';",
        "import './missing';",
        "import './gone.js';",
        "import 'left-pad';",
        "",
      ].join("\n"),
    );
    const files: ReadonlyArray<[string, string]> = [
      ["src/thing.ts", "export const x = 1;"],
      ["src/config.ts", "export const c = 1;"],
      ["src/extra.ts", "export const d = 1;"],
      ["tests/utils.ts", "export const u = 1;"],
      ["pages/save.page.ts", "export class S {}"],
      ["pages/list.page.tsx", "export class L {}"],
    ];
    for (const [rel, content] of files) write(join(root, rel), content);
    const bundle = retrieveRepositoryContext(root, [failingRun([frameAt(join(root, "tests", "a.spec.ts"))])]);
    expect([...paths(bundle)].sort()).toEqual([
      "pages/list.page.tsx",
      "pages/save.page.ts",
      "src/config.ts",
      "src/thing.ts",
      "tests/a.spec.ts",
      "tests/utils.ts",
    ]);
    expect(bundle.unresolved_imports).toEqual(["tests/a.spec.ts: ./gone.js", "tests/a.spec.ts: ./missing"]);
    expect(bundle.limitations).toContain(
      "Static imports could not be resolved, so their source was not retrieved: " +
        "tests/a.spec.ts: ./gone.js, tests/a.spec.ts: ./missing",
    );
  });

  it("cuts multi-byte UTF-8 content on valid code-point boundaries within max_tokens", () => {
    const root = makeTemp();
    write(join(root, "tests", "a.spec.ts"), `${"é".repeat(20)}\n`);
    const utf = retrieveRepositoryContext(
      root,
      [failingRun([frameAt(join(root, "tests", "a.spec.ts"))])],
      limits({ max_tokens: 11 }),
    );
    expect([utf.files.map((s) => s.content), utf.conservative_tokens]).toEqual([["é".repeat(5)], 10]);
  });

  it("records a limitation when tsconfig.json cannot be parsed", () => {
    const root = makeTemp();
    write(join(root, "tsconfig.json"), '{"compilerOptions": {baseUrl: "."}}');
    expect(retrieveRepositoryContext(root, [failingRun([frameAt("missing.spec.ts")])]).limitations).toEqual([
      "Could not parse tsconfig.json aliases: " +
        "Expected property name or '}' in JSON at position 21 (line 1 column 22)",
    ]);
  });

  it("handles symlink alias loops without crashing", () => {
    const root = makeTemp();
    write(join(root, "tsconfig.json"), '{"compilerOptions":{"baseUrl":"./loop","paths":{"@/*":["src/*"]}}}');
    write(join(root, "a.spec.ts"), "import '@/thing';\n");
    fs.symlinkSync("loop", join(root, "loop"));
    const bundle = retrieveRepositoryContext(root, [failingRun([frameAt(join(root, "a.spec.ts"))])]);
    expect(bundle.unresolved_imports).toEqual(["a.spec.ts: @/thing"]);
  });

  it("skips binary and non-UTF-8 source files", () => {
    const root = makeTemp();
    write(join(root, "tests", "a.spec.ts"), "import { blob } from './blob';\n");
    write(join(root, "tests", "b.spec.ts"), "import { s } from './latin';\n");
    write(join(root, "tests", "blob.ts"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x00]));
    write(join(root, "tests", "latin.ts"), Buffer.from("export const s = '\xe9';\n", "latin1"));
    const bundle = retrieveRepositoryContext(root, [
      failingRun([frameAt(join(root, "tests", "a.spec.ts")), frameAt(join(root, "tests", "b.spec.ts"))]),
    ]);
    expect([...paths(bundle)].sort()).toEqual(["tests/a.spec.ts", "tests/b.spec.ts"]);
    expect(bundle.limitations).toEqual(
      expect.arrayContaining([
        "Skipped tests/blob.ts: not a UTF-8 text file",
        "Skipped tests/latin.ts: not a UTF-8 text file",
      ]),
    );
  });
});

describe("lexer scaling", () => {
  it("scans a division-heavy 600 KB file in linear time", () => {
    const source = `import './dep';\n${"const x = a/b;\n".repeat(40_000)}if (ok) /import '.\\/no'/.test(v);\n`;
    const start = performance.now();
    expect(staticImports(source)).toEqual(["./dep"]);
    expect(staticImports(`import './dep';\n${"x = (a)/b\n".repeat(60_000)}`)).toEqual(["./dep"]);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("keeps a regex after a control header longer than any fixed lookback", () => {
    expect(staticImports(`if (${"condition && ".repeat(20)}ok) /import 'fake-dependency'/.test(v);`)).toEqual([]);
    expect(staticImports("if (x === '(') /import 'fake-dependency'/.test(v);")).toEqual([]);
    expect(staticImports("if (/* ( */ x) /import 'fake-dependency'/.test(v);")).toEqual([]);
    expect(staticImports("x = ')' / 2; import './real';")).toEqual(["./real"]);
  });
});
