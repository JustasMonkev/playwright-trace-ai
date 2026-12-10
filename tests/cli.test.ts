import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverRepoRoot,
  discoverTraceCandidates,
  recheckDiscoveredTrace,
} from "../src/cli/discovery.ts";
import { boundedErrorText, reportFailure } from "../src/cli/errors.ts";
import type { Io } from "../src/cli/io.ts";
import { main } from "../src/cli/main.ts";
import { printHuman, printJson } from "../src/cli/render.ts";
import { RepositoryError, TraceValidationError } from "../src/errors.ts";
import {
  newAlternative,
  newCodeLocation,
  newEvidence,
  type AnalysisReport,
  type CodeLocation,
  type Diagnosis,
} from "../src/types.ts";
import { writeZip } from "./helpers/trace-zip.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES = join(ROOT, "tests", "fixtures");
const FIXTURE = join(FIXTURES, "playwright_repo");

type CapturedIo = Io & { out: string; err: string };
type RunOpts = {
  env?: Record<string, string | undefined>;
  cwd?: string;
  stdoutIsTTY?: boolean;
  stderrIsTTY?: boolean;
};
type RunResult = { code: number; stdout: string; stderr: string };
type JsonErrorBody = {
  code: string;
  message: string;
  recovery: string | null;
  required_value: number | null;
  next: string[];
  exit_code: number;
};

function captureIo(opts: RunOpts = {}): CapturedIo {
  const io: CapturedIo = {
    out: "",
    err: "",
    writeOut(text) {
      io.out += text;
    },
    writeErr(text) {
      io.err += text;
    },
    stdoutIsTTY: opts.stdoutIsTTY ?? false,
    stderrIsTTY: opts.stderrIsTTY ?? false,
    columns: undefined,
    env: opts.env ?? {},
    cwd: opts.cwd ?? ROOT,
  };
  return io;
}

async function run(argv: string[], opts: RunOpts = {}): Promise<RunResult> {
  const io = captureIo(opts);
  return { code: await main(argv, io), stdout: io.out, stderr: io.err };
}

function fixtureTrace(prefix: string): string {
  const [found] = globSync(`test-results/${prefix}-*/trace.zip`, { cwd: FIXTURE });
  if (!found) throw new Error(`No ${prefix} fixture trace. Run: npm run traces`);
  return join(FIXTURE, found);
}

function parseReport(stdout: string): AnalysisReport {
  return JSON.parse(stdout);
}

async function runJson(argv: string[], opts?: RunOpts): Promise<AnalysisReport> {
  const res = await run([...argv, "--json"], opts);
  expect(res.code).toBe(0);
  return parseReport(res.stdout);
}

function maxLineLength(text: string): number {
  return Math.max(...text.split("\n").map((line) => line.length));
}

function checkText(text: string, has: readonly string[], lacks: readonly string[] = []): void {
  for (const part of has) expect(text).toContain(part);
  for (const part of lacks) expect(text).not.toContain(part);
}

function jsonErr(stderr: string): JsonErrorBody {
  const lines = stderr.trimEnd().split("\n");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines.at(-1) ?? "").error;
}

async function expectJsonErr(
  argv: string[],
  expected: Record<string, unknown>,
  opts: RunOpts = {},
  code = 2,
): Promise<RunResult> {
  const res = await run([...argv, "--json"], opts);
  expect(res.code).toBe(code);
  expect(jsonErr(res.stderr)).toMatchObject(expected);
  return res;
}

let temporary: string[] = [];

afterEach(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
  temporary = [];
});

function tempDir(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "pta-cli-")));
  temporary.push(path);
  return path;
}

function touch(path: string, content: string | Buffer = "", ts?: number): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (ts !== undefined) utimesSync(path, ts, ts);
  return path;
}

function project(root = tempDir()): string {
  touch(join(root, "playwright.config.ts"));
  return root;
}

function writeRecords(path: string, records: readonly unknown[], suffix = ""): void {
  mkdirSync(dirname(path), { recursive: true });
  const body = records.map((record) => JSON.stringify(record)).join("\n") + suffix;
  writeZip(path, { "test.trace": body });
}

function writeCliTrace(path: string, opts: { failed: boolean; version?: number; title?: string }): void {
  const ctx: Record<string, unknown> = {
    type: "context-options",
    version: opts.version ?? 8,
    origin: "testRunner",
    ...(opts.title !== undefined ? { title: opts.title } : {}),
  };
  const records = opts.failed
    ? [
        ctx,
        {
          type: "before",
          callId: "call@1",
          method: "click",
          startTime: 1,
          stack: [{ file: "tests/example.spec.ts", line: 1, column: 1 }],
        },
        { type: "after", callId: "call@1", endTime: 2, error: { message: "Timeout 1000ms exceeded" } },
      ]
    : [ctx];
  writeRecords(path, records);
}

function renderingReport(
  opts: { diagnosis?: Partial<Diagnosis>; locations?: CodeLocation[] } = {},
): AnalysisReport {
  return {
    report_schema_version: 1,
    diagnosis: {
      category: "http_failure",
      primary_root_cause: 'The response text legitimately contained " Trace detail: keep this".',
      confidence: 0.73,
      evidence_ids: ["E001"],
      relevant_code_locations: opts.locations ?? [
        newCodeLocation({
          path: "tests/example.spec.ts",
          line: 7,
          column: 0,
          reason: "first relevant failure stack frame",
        }),
      ],
      alternatives: [
        newAlternative({
          category: "page_error",
          summary: "A page error is also supported.",
          confidence: 0.2,
          evidence_ids: ["E002"],
        }),
      ],
      suggested_checks: ["Reproduce the cited request."],
      limitations: ["One trace attempt cannot establish flakiness."],
      ...opts.diagnosis,
    },
    evidence: [
      newEvidence({
        id: "E001",
        kind: "failed_action",
        summary: "Complete primary evidence.",
        trace: "trace.zip",
      }),
      newEvidence({
        id: "E002",
        kind: "network_failure",
        summary: "Complete alternative-only evidence.",
        trace: "trace.zip",
      }),
    ],
    included_files: [],
    excluded_paths: [],
    playwright_versions: [],
    trace_versions: [],
    budget_usage: {
      evidence_characters: 0,
      evidence_conservative_tokens: 0,
      source_files: 0,
      source_characters: 0,
      source_conservative_tokens: 0,
    },
  };
}

function rendered(
  report: AnalysisReport,
  opts: { verbose?: boolean; env?: Record<string, string>; stdoutIsTTY?: boolean } = {},
): string {
  const io = captureIo({ env: opts.env ?? {}, stdoutIsTTY: opts.stdoutIsTTY ?? false });
  printHuman(report, opts.verbose ?? false, io);
  return io.out;
}

function deletedCwdIo(): CapturedIo {
  return Object.defineProperty(captureIo(), "cwd", {
    get() {
      throw Object.assign(new Error("ENOENT: no such file or directory, uv_cwd"), { code: "ENOENT" });
    },
  });
}

describe("command surface", () => {
  it("prints package version for --version and -V", async () => {
    const version = String(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version);
    for (const flag of ["--version", "-V"]) {
      expect(await run([flag])).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" });
    }
  });

  it("prints identical root help for empty argv and --help", async () => {
    const empty = await run([], { env: { COLUMNS: "80" } });
    expect(empty).toMatchObject({ code: 0, stderr: "" });
    expect(empty.stdout.match(/Usage:/gu)).toHaveLength(1);
    checkText(empty.stdout, [
      "analyze [options] [traces...]  Explain why a Playwright test failed.",
      "Quick start: playwright-trace-ai analyze",
      "Agents: analyze --json (report_schema_version 1)",
    ]);
    expect((await run(["--help"], { env: { COLUMNS: "80" } })).stdout).toBe(empty.stdout);
  });

  it("prints analyze --help wrapped to COLUMNS", async () => {
    const help = await run(["analyze", "--help"], { env: { COLUMNS: "80" } });
    expect(help).toMatchObject({ code: 0, stdout: expect.stringContaining("--max-evidence-characters <n>") });
    expect(help.stdout.split(/\s+/u).join(" ")).toContain("latest usable failed trace");
    expect(maxLineLength(help.stdout)).toBeLessThanOrEqual(80);
  });

  it.each([
    ["unknown command", ["bogus"], "error: unknown command 'bogus'", "playwright-trace-ai --help"],
    ["unknown option", ["analyze", "--bogus"], "error: unknown option '--bogus'", "playwright-trace-ai analyze --help"],
    [
      "zero max-traces",
      ["analyze", "--max-traces", "0"],
      "argument '0' is invalid. must be a positive integer.",
      "playwright-trace-ai analyze --help",
    ],
    [
      "float max-traces",
      ["analyze", "--max-traces", "1.5"],
      "argument '1.5' is invalid",
      "playwright-trace-ai analyze --help",
    ],
    [
      "unsafe int",
      ["analyze", "--max-traces", "9007199254740993"],
      "is invalid",
      "playwright-trace-ai analyze --help",
    ],
    [
      "huge include glob",
      ["analyze", "--include", "a".repeat(40_000)],
      "glob is longer than 1024",
      "playwright-trace-ai analyze --help",
    ],
  ])("rejects usage error (%s) with exit 2", async (_label, argv, message, help) => {
    const human = await run(argv);
    expect(human).toMatchObject({ code: 2, stdout: "" });
    checkText(human.stderr, [message, `Try '${help}' for help.`]);
    await expectJsonErr(argv, {
      code: "usage",
      recovery: null,
      required_value: null,
      next: [help],
      exit_code: 2,
    });
  });

  it("strips terminal control sequences on usage errors", async () => {
    const ctrl = await run(["analyze", "--bogus\x1b]52;c;SEVMTE8=\x07\x1b[2J"]);
    expect(ctrl.code).toBe(2);
    checkText(ctrl.stderr, ["error: unknown option '--bogus'"], ["\x1b", "\x07", "SEVMTE8"]);
  });

  it("lazy-loads analysis modules only when running analyze", () => {
    const mainUrl = new URL("../src/cli/main.ts", import.meta.url).href;
    const checkout = fixtureTrace("checkout");
    const script = [
      'import { registerHooks } from "node:module"; const loaded = [];',
      "registerHooks({ resolve(s, c, next) { const r = next(s, c); loaded.push(r.url); return r; } });",
      `const { main } = await import(${JSON.stringify(mainUrl)});`,
      'const io = { out: "", err: "", writeOut(t) { io.out += t; }, writeErr(t) { io.err += t; }, ' +
        "stdoutIsTTY: false, stderrIsTTY: false, columns: undefined, env: {}, cwd: process.cwd() };",
      'await main(["--version"], io); const startup = [...loaded];',
      `const code = await main(["analyze", ${JSON.stringify(checkout)}, ` +
        `"--repo", ${JSON.stringify(FIXTURE)}, "--json"], io);`,
      "process.stdout.write(JSON.stringify({ startup, loaded, code }));",
    ].join("\n");

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    expect(child.stderr).toBe("");
    const result: { startup: string[]; loaded: string[]; code: number } = JSON.parse(child.stdout);
    expect(result.code).toBe(0);
    const unexpectedStartup = result.startup.filter(
      (url) => url.includes("/src/") && !/\/src\/(cli\/(main|io)|limits)\.ts$/u.test(url),
    );
    expect(unexpectedStartup).toEqual([]);
    expect(result.loaded.some((url) => url.endsWith("/src/cli/analyze.ts"))).toBe(true);
  });
});

describe("analyze on real traces", () => {
  it("emits structured JSON report without leaking fixture secrets", async () => {
    const checkout = fixtureTrace("checkout");
    const json = await run(["analyze", checkout, "--repo", FIXTURE, "--json"]);
    expect(json).toMatchObject({ code: 0, stderr: "" });
    expect(json.stdout.endsWith("}\n")).toBe(true);

    const report = parseReport(json.stdout);
    expect(Object.keys(report)).toEqual([
      "report_schema_version",
      "diagnosis",
      "evidence",
      "included_files",
      "excluded_paths",
      "playwright_versions",
      "trace_versions",
      "budget_usage",
    ]);
    expect(report).toMatchObject({ report_schema_version: 1, diagnosis: { category: "locator_not_found" } });
    expect(report.diagnosis.relevant_code_locations[0]?.path).toBe("src/checkout-page.ts");
    expect(report.included_files).not.toContain("irrelevant/private-notes.ts");
    checkText(json.stdout, [], ["IRRELEVANT_SECRET_SHOULD_NOT_LEAK", "AUTH_STATE_SECRET_SHOULD_NOT_LEAK"]);
  });

  it("renders compact human output within terminal width", async () => {
    const checkout = fixtureTrace("checkout");
    const human = await run(["analyze", checkout, "--repo", FIXTURE], { env: { COLUMNS: "80" } });
    expect(human.code).toBe(0);
    expect(human.stdout.startsWith("Cause (locator not found)\n")).toBe(true);
    checkText(
      human.stdout,
      ["Next\n", "src/checkout-page.ts:8"],
      [
        "Evidence\n",
        "Cited evidence:",
        "Alternatives",
        "call_id",
        "start_time",
        "accessible_count",
        "params=",
        "internal:role",
        "locator_not_found",
      ],
    );
    expect(human.stdout.split("\n").filter((line) => line.startsWith("Confidence:"))).toEqual([
      "Confidence: High (heuristic)",
    ]);
    const beforeNext = human.stdout.split("Next")[0] ?? "";
    expect([
      human.stdout.split("  - ").length,
      beforeNext.split('"Place order"').length,
      beforeNext.split('"Submit order"').length,
    ]).toEqual([2, 2, 2]);
    expect(maxLineLength(human.stdout)).toBeLessThanOrEqual(80);
  });

  it("renders verbose human output with cited evidence and limitations", async () => {
    const checkout = fixtureTrace("checkout");
    const verbose = await run(["analyze", checkout, "--repo", FIXTURE, "--verbose"], { env: { COLUMNS: "80" } });
    expect(verbose.code).toBe(0);
    checkText(
      verbose.stdout,
      ["Evidence\n", 'DOM: 1 button named "Submit order"', "Failed action", "Limitations:"],
      [
        "Alternatives:",
        "Cited evidence:",
        "E001",
        "call_id",
        "start_time",
        "params=",
        "internal:role",
        "accessible_count",
        "frame@",
        "excerpt=",
        "await this.page.getByRole",
      ],
    );
    expect(verbose.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(24);
    expect(maxLineLength(verbose.stdout)).toBeLessThanOrEqual(80);
  });

  it("applies ANSI styling only on TTYs unless NO_COLOR is set", async () => {
    const argv = ["analyze", fixtureTrace("assertion"), "--repo", FIXTURE, "--verbose"];
    const piped = await run(argv);
    expect(piped.stdout).not.toContain("\x1b[");
    expect((await run(argv, { stdoutIsTTY: true })).stdout.startsWith("\x1b[1mCause (")).toBe(true);
    expect((await run(argv, { stdoutIsTTY: true, env: { NO_COLOR: "1" } })).stdout).toBe(piped.stdout);
  });

  it("infers repository root from trace path when --repo is omitted", async () => {
    const report = await runJson(["analyze", fixtureTrace("checkout")], { cwd: tempDir() });
    expect(report.diagnosis.relevant_code_locations[0]?.path).toBe("src/checkout-page.ts");
  });

  it("rejects traces from different tests with separate rerun commands", async () => {
    const [checkout, assertion] = [fixtureTrace("checkout"), fixtureTrace("assertion")];
    const mismatch = await run(["analyze", assertion, checkout, "--repo", FIXTURE]);
    expect(mismatch).toMatchObject({ code: 2, stdout: "" });
    checkText(
      mismatch.stderr,
      [
        "attempts of the same identified test",
        "analyze unrelated or setup-project traces separately",
        `  playwright-trace-ai analyze ${assertion} --repo ${FIXTURE}\n`,
        `  playwright-trace-ai analyze ${checkout} --repo ${FIXTURE}\n`,
      ],
      ["--trace="],
    );
  });
});

describe("repository and trace discovery", () => {
  it("prefers the trace project root over cwd when inferring --repo", async () => {
    const base = tempDir();
    const trace = join(project(join(base, "trace-project")), "test-results", "failed", "trace.zip");
    writeCliTrace(trace, { failed: true });
    const report = await runJson(["analyze", trace], { cwd: project(join(base, "other-project")) });
    expect(report.report_schema_version).toBe(1);
  });

  it("discovers the newest failed trace under test-results", async () => {
    const [checkout, assertion] = [fixtureTrace("checkout"), fixtureTrace("assertion")];
    const root = tempDir();
    touch(join(root, "playwright.config.ts"), readFileSync(join(FIXTURE, "playwright.config.ts")));
    touch(join(root, "test-results", "assertion", "trace.zip"), readFileSync(assertion), 1_000);
    touch(join(root, "test-results", "checkout", "trace.zip"), readFileSync(checkout), 2_000);

    expect((await runJson(["analyze"], { cwd: root })).diagnosis.category).toBe("locator_not_found");
    expect(await run(["analyze"], { cwd: root })).toMatchObject({
      stderr: "Using latest failed trace: test-results/checkout/trace.zip\n",
      stdout: expect.not.stringContaining("Using latest failed trace"),
    });
  });

  it("infers repository root from package.json Playwright dependencies and nested projects", async () => {
    const checkout = fixtureTrace("checkout");
    const pkgRoot = tempDir();
    touch(join(pkgRoot, "package.json"), readFileSync(join(FIXTURE, "package.json")));
    touch(join(pkgRoot, "test-results", "failed", "trace.zip"), readFileSync(checkout));
    expect((await runJson(["analyze"], { cwd: pkgRoot })).diagnosis.category).toBe("locator_not_found");

    const nested = join(project(), "nested-project");
    touch(join(nested, "package.json"), JSON.stringify({ devDependencies: { "@playwright/test": "1.0.0" } }));
    writeCliTrace(join(nested, "test-results", "failed", "trace.zip"), { failed: true });
    await runJson(["analyze"], { cwd: nested });
  });

  it("reports missing or unusable traces under test-results", async () => {
    const empty = project();
    const missing = await run(["analyze"], { cwd: empty });
    expect(missing.stderr).toBe(
      `error: No Playwright trace.zip found under ${join(empty, "test-results")}. ` +
        "For a custom outputDir: playwright-trace-ai analyze <outputDir>/.../trace.zip --repo .\n" +
        "Next: npx playwright test --trace=retain-on-failure\n" +
        "Then: playwright-trace-ai analyze <failed-trace.zip> --repo <project-root>\n",
    );

    writeCliTrace(join(empty, "test-results", "passing", "trace.zip"), { failed: false });
    touch(join(empty, "test-results", "corrupt", "trace.zip"), "not a ZIP archive");
    const unusable = await expectJsonErr(
      ["analyze"],
      {
        code: "no_trace_found",
        recovery: "capture_trace",
        next: [
          "npx playwright test --trace=retain-on-failure",
          "playwright-trace-ai analyze <failed-trace.zip> --repo <project-root>",
        ],
        exit_code: 2,
      },
      { cwd: empty },
    );
    expect(unusable.stderr).toContain("No usable failed Playwright trace found after checking 2 candidates");
  });

  it("offers no capture hint for a trace error without a recovery", async () => {
    const root = project();
    const dir = join(root, "test-results", "a");
    writeCliTrace(join(dir, "trace.zip"), { failed: true });
    const res = await expectJsonErr(["analyze", dir, join(dir, "trace.zip"), "--repo", root], { next: [] });
    expect(res.stderr).toContain("Duplicate trace archive supplied");
    const human = await run(["analyze", dir, join(dir, "trace.zip"), "--repo", root]);
    expect(human.stderr).not.toContain("Next:");
  });

  it.skipIf(process.getuid?.() === 0)("reports an unreadable test-results directory instead of no trace", async () => {
    const root = project();
    const results = join(root, "test-results");
    writeCliTrace(join(results, "failed", "trace.zip"), { failed: true });
    chmodSync(results, 0o000);
    try {
      const res = await expectJsonErr(["analyze"], { code: "trace_invalid", recovery: null, next: [] }, { cwd: root });
      expect(res.stderr).toContain("Could not scan test-results for traces: EACCES");
    } finally {
      chmodSync(results, 0o755);
    }
  });

  it("honors a safe custom outputDir and ignores escaping outputDir values", async () => {
    const custom = tempDir();
    touch(join(custom, "playwright.config.ts"), "export default defineConfig({ outputDir: './artifacts/pw' });\n");
    writeCliTrace(join(custom, "artifacts", "pw", "failed", "trace.zip"), { failed: true });
    expect((await run(["analyze"], { cwd: custom })).stderr).toBe(
      "Using latest failed trace: artifacts/pw/failed/trace.zip\n",
    );

    touch(join(custom, "playwright.config.ts"), "export default { outputDir: '../outside' };\n");
    expect((await run(["analyze"], { cwd: custom })).stderr).toContain(
      `No Playwright trace.zip found under ${join(custom, "test-results")}`,
    );
  });

  it("hints at nested Playwright projects in a monorepo root", async () => {
    const mono = tempDir();
    touch(join(mono, "package.json"), JSON.stringify({ name: "mono", private: true }));
    for (const rel of [
      "packages/e2e/playwright.config.ts",
      "packages/admin/playwright.config.mjs",
      "node_modules/dep/playwright.config.ts",
    ]) {
      touch(join(mono, rel));
    }
    const res = await expectJsonErr(
      ["analyze"],
      {
        message:
          "Could not infer a Playwright repository; pass --repo " +
          "(Playwright projects below this directory: packages/admin, packages/e2e)",
      },
      { cwd: mono },
    );
    expect(res.code).toBe(2);
  });

  it("accepts a trace directory argument, notes sibling retry traces, and rejects empty dirs", async () => {
    const folderRoot = project();
    const folder = join(folderRoot, "test-results", "cart-adds-item-chromium");
    for (const dir of [folder, `${folder}-retry1`, `${folder}-other`]) {
      writeCliTrace(join(dir, "trace.zip"), { failed: true });
    }
    const byFolder = await runJson(["analyze", folder, "--repo", folderRoot]);
    expect(byFolder.evidence[0]?.trace).toMatch(/^cart-adds-item-chromium\/trace\.zip/u);
    expect(byFolder.diagnosis.limitations).toContain(
      "A retry trace exists at test-results/cart-adds-item-chromium-retry1/trace.zip; " +
        "pass all attempts to check flakiness.",
    );

    await expectJsonErr(["analyze", folderRoot, "--repo", folderRoot], {
      code: "trace_not_found",
      message: `Trace path is a directory without a trace.zip: ${folderRoot}`,
      next: ["playwright-trace-ai analyze <failed-trace.zip> --repo <project-root>"],
    });
  });

  it.each([
    ["passing", (path: string) => writeCliTrace(path, { failed: false })],
    ["corrupt", (path: string) => touch(path, "not a ZIP archive")],
  ])("skips a newer %s trace", async (kind, write) => {
    const root = project();
    const failed = join(root, "test-results", "failed", "trace.zip");
    const newer = join(root, "test-results", kind, "trace.zip");
    writeCliTrace(failed, { failed: true });
    write(newer);
    utimesSync(failed, 1_000, 1_000);
    utimesSync(newer, 2_000, 2_000);
    expect(await run(["analyze", "--json"], { cwd: root })).toMatchObject({ code: 0, stderr: "" });
  });

  it("orders discovered trace candidates newest-first with deterministic tie-breaking", () => {
    const base = tempDir();
    const root = project(join(base, "project"));
    const nested = join(root, "tests", "nested");
    mkdirSync(nested, { recursive: true });
    const entries = [
      ["old", 1_000],
      ["new", 3_000],
      ["tie-a", 2_000],
      ["tie-b", 2_000],
    ] as const;
    const paths = entries.map(([name, ts]) => touch(join(root, "test-results", name, "trace.zip"), "", ts));

    expect(discoverRepoRoot(undefined, [paths[1] ?? ""], { cwd: nested, env: {} })).toBe(root);
    expect(discoverTraceCandidates(root)).toEqual([paths[1], paths[3], paths[2], paths[0]]);
  });

  it("expands tilde paths using HOME during repository discovery", () => {
    const base = tempDir();
    const root = project(join(base, "project"));
    touch(join(root, "test-results", "new", "trace.zip"));

    expect(discoverRepoRoot("~/project", [], { cwd: base, env: { HOME: base } })).toBe(root);
    expect(
      discoverRepoRoot(undefined, ["~/project/test-results/new/trace.zip"], { cwd: base, env: { HOME: base } }),
    ).toBe(root);
  });

  it("rejects traces from multiple repositories and unsupported config extensions", () => {
    const base = tempDir();
    const pair = ["one", "two"].map((name) =>
      touch(join(project(join(base, name)), "test-results", "failed", "trace.zip")),
    );
    expect(() => discoverRepoRoot(undefined, pair, { cwd: base, env: {} })).toThrow(
      new RepositoryError(
        `Traces resolve to multiple Playwright repositories (${join(base, "one")}, ${join(base, "two")}); pass --repo`,
      ),
    );

    for (const ext of ["evil", "tsx", "jsx"]) {
      const dir = join(base, `unsupported-${ext}`);
      touch(join(dir, `playwright.config.${ext}`));
      expect(() => discoverRepoRoot(undefined, [], { cwd: dir, env: {} })).toThrow(
        "Could not infer a Playwright repository; pass --repo",
      );
    }
  });

  it("refuses symlinked traces, results directories, and config files during discovery", () => {
    const base = tempDir();
    const outside = join(base, "outside");
    touch(join(outside, "trace.zip"));
    touch(join(outside, "playwright.config.ts"));

    const symRepo = join(base, "sym-repo");
    mkdirSync(join(symRepo, "test-results", "file-link"), { recursive: true });
    symlinkSync(outside, join(symRepo, "test-results", "escape"), "dir");
    symlinkSync(join(outside, "trace.zip"), join(symRepo, "test-results", "file-link", "trace.zip"));
    expect(() => discoverTraceCandidates(symRepo)).toThrow(/No Playwright trace\.zip/u);

    const linkedRoot = join(base, "root-link");
    mkdirSync(linkedRoot);
    symlinkSync(outside, join(linkedRoot, "test-results"), "dir");
    expect(() => discoverTraceCandidates(linkedRoot)).toThrow(
      "Refusing to discover traces through symlinked test-results",
    );

    const cfgLink = join(base, "config-link");
    const cfgTrace = touch(join(cfgLink, "test-results", "failed", "trace.zip"));
    symlinkSync(join(outside, "playwright.config.ts"), join(cfgLink, "playwright.config.ts"));
    expect(() => discoverRepoRoot(undefined, [cfgTrace], { cwd: base, env: {} })).toThrow("pass --repo");
  });

  it("reports vanished traces, missing paths, and deleted cwd cleanly", async () => {
    const base = tempDir();
    const root = project(join(base, "project"));
    const vanished = touch(join(base, "disappeared.zip"));
    unlinkSync(vanished);
    expect(() => recheckDiscoveredTrace(vanished)).toThrow(
      new TraceValidationError(
        `Discovered trace changed before analysis: ENOENT: no such file or directory, lstat '${vanished}'`,
      ),
    );

    const missingTrace = join(base, "missing.zip");
    await expectJsonErr(
      ["analyze", missingTrace],
      {
        code: "trace_not_found",
        message: `Trace not found: ${missingTrace}`,
        recovery: "provide_trace",
        required_value: null,
        next: ["playwright-trace-ai analyze <failed-trace.zip> --repo <project-root>"],
        exit_code: 2,
      },
      { cwd: tempDir() },
    );

    const missingRepo = join(base, "missing-project");
    expect((await run(["analyze", "--repo", missingRepo])).stderr).toBe(
      `error: Repository not found: ${missingRepo}\n` +
        "Next: check --repo, then rerun from the Playwright project root.\n",
    );

    const ioWithRepo = deletedCwdIo();
    expect(await main(["analyze", missingTrace, "--repo", root], ioWithRepo)).toBe(2);
    expect(ioWithRepo.err).toContain(`error: Trace not found: ${missingTrace}\n`);

    const ioNoRepo = deletedCwdIo();
    expect(await main(["analyze", "--json"], ioNoRepo)).toBe(2);
    expect(jsonErr(ioNoRepo.err)).toMatchObject({
      code: "repository_invalid",
      message: "Cannot resolve current directory: ENOENT: no such file or directory, uv_cwd",
      exit_code: 2,
    });
  });
});

describe("recovery flags, trace errors, and process streams", () => {
  it("advises upgrading when encountering an unsupported future trace schema version", async () => {
    const root = project();
    const future = join(root, "test-results", "future", "trace.zip");
    writeCliTrace(future, { failed: true, version: 11 });

    await expectJsonErr(["analyze", future, "--repo", root], {
      code: "trace_schema_unsupported",
      message: "Trace schema version 11 is newer than supported version 10",
      recovery: "upgrade",
      required_value: null,
      next: ["upgrade playwright-trace-ai, or use a supported Playwright version."],
    });
    const human = await run(["analyze"], { cwd: root });
    expect(human.code).toBe(2);
    checkText(
      human.stderr,
      [
        "No usable failed Playwright trace found after checking 1 candidate: Trace schema version 11",
        "upgrade playwright-trace-ai",
      ],
      ["--trace=retain-on-failure"],
    );
  });

  it("reports recovery hints for --max-trace-bytes, --max-traces, and --max-record-bytes", async () => {
    const root = project();
    const trace = join(root, "test-results", "failed", "trace.zip");
    writeCliTrace(trace, { failed: true });

    for (const argv of [["analyze", trace, "--repo", root], ["analyze"]]) {
      const res = await run([...argv, "--max-trace-bytes", "1", "--json"], { cwd: root });
      const size = /Trace archive is (\d+) bytes; limit is 1/u.exec(res.stderr)?.[1];
      expect(jsonErr(res.stderr)).toMatchObject({
        code: "trace_too_large",
        recovery: "increase_trace_bytes",
        required_value: Number(size),
        next: [`increase --max-trace-bytes to at least ${size}.`],
      });
    }

    const second = join(root, "second.zip");
    writeCliTrace(second, { failed: true, title: "second" });
    await expectJsonErr(["analyze", trace, second, "--repo", root, "--max-traces", "1"], {
      code: "too_many_traces",
      recovery: "increase_trace_count",
      required_value: 2,
      next: ["increase --max-traces to at least 2, or analyze fewer traces."],
    });
    await expectJsonErr(["analyze", trace, "--repo", root, "--max-record-bytes", "100"], {
      code: "record_too_large",
      recovery: "increase_record_bytes",
      next: ["increase --max-record-bytes above 100."],
    });
  });

  it("builds separate rerun commands for mismatched trace groups and honors requiredValue", async () => {
    const root = project();
    const trace = join(root, "test-results", "failed", "trace.zip");
    const second = join(root, "second.zip");
    writeCliTrace(trace, { failed: true });
    writeCliTrace(second, { failed: true, title: "second" });

    await expectJsonErr(["analyze", trace, second, "--repo", root, "--verbose", "--include", "tests/**"], {
      code: "trace_group_mismatch",
      recovery: "analyze_separately",
      next: [
        "analyze each trace separately:",
        `playwright-trace-ai analyze ${trace} --repo ${root} --json --verbose`,
        `playwright-trace-ai analyze ${second} --repo ${root} --json --verbose`,
      ],
    });

    const hintIo = captureIo();
    const error = new TraceValidationError("custom wording", {
      recovery: "increase_trace_bytes",
      requiredValue: 321,
    });
    const code = reportFailure(hintIo, error, { traces: [], repo: undefined, json: false, verbose: false });
    expect(code).toBe(2);
    expect(hintIo.err).toContain("Next: increase --max-trace-bytes to at least 321.\n");
  });

  it("strips terminal control sequences from error hints and trace paths", async () => {
    const root = project();
    const second = join(root, "second.zip");
    writeCliTrace(second, { failed: true, title: "second" });
    const malicious = join(root, "bad\x1b]52;c;SEVMTE8=\x07\nFORGED.zip");

    const ctrlIo = captureIo();
    reportFailure(
      ctrlIo,
      new TraceValidationError("Multiple traces must be attempts of the same identified test", {
        recovery: "analyze_separately",
      }),
      { traces: [malicious, second], repo: root, json: false, verbose: false },
    );
    const missing = await run(["analyze", malicious, second, "--repo", root]);
    expect(missing.code).toBe(2);
    for (const stderr of [ctrlIo.err, missing.stderr]) {
      checkText(stderr, [], ["\x1b", "\x07", "\nFORGED", "SEVMTE8"]);
    }
  });

  it("styles stderr errors only on TTYs unless NO_COLOR is set", async () => {
    const root = project();
    const absent = join(root, "absent.zip");
    const ttyErr = (await run(["analyze", absent], { stderrIsTTY: true })).stderr;
    expect(ttyErr.startsWith(`\x1b[31merror: Trace not found: ${absent}\x1b[39m\n`)).toBe(true);
    const noColorErr = (await run(["analyze", absent], { stderrIsTTY: true, env: { NO_COLOR: "1" } })).stderr;
    expect(noColorErr.startsWith(`error: Trace not found: ${absent}\n`)).toBe(true);
  });

  it("reports internal errors with redaction in JSON and verbose human modes", async () => {
    const checkout = fixtureTrace("checkout");
    const closedIo = (): CapturedIo =>
      Object.assign(captureIo(), {
        writeOut() {
          throw new Error("stdout closed sk-abcdefghijklmnopqrstuvwxyz");
        },
      });

    const brokenJson = closedIo();
    expect(await main(["analyze", checkout, "--repo", FIXTURE, "--json"], brokenJson)).toBe(1);
    expect(jsonErr(brokenJson.err)).toEqual({
      code: "internal",
      message: "stdout closed <redacted>",
      recovery: null,
      required_value: null,
      next: [],
      exit_code: 1,
    });

    const brokenVerbose = closedIo();
    expect(await main(["analyze", checkout, "--repo", FIXTURE, "--verbose"], brokenVerbose)).toBe(1);
    checkText(brokenVerbose.err, ["error: internal: stdout closed <redacted>\n", "    at "]);
  });

  it("redacts, flattens, and bounds error text to 500 characters", () => {
    const bounded = boundedErrorText(`evil\x1b]52;c;SEVMTE8=\x07name\rNext\n${"x".repeat(1_000)}`);
    checkText(bounded, [], ["SEVMTE8", "\x1b", "\r", "\n"]);
    expect([bounded.length, bounded.endsWith("…")]).toEqual([500, true]);
    expect(boundedErrorText("archive sk-abcdefghijklmnopqrstuvwxyz password=hunter2 could not be read")).toBe(
      "archive <redacted> password=<redacted>",
    );
  });

  it("exits cleanly when stdout closes early with EPIPE", async () => {
    const checkout = fixtureTrace("checkout");
    const child = spawn(process.execPath, [join(ROOT, "src", "bin.ts"), "analyze", checkout, "--json"], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.destroy();
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    expect(await new Promise<number | null>((resolve) => child.on("close", resolve))).toBe(0);
    expect(stderr).toBe("");
  });

  it.each([
    [
      "passing",
      (path: string) => writeCliTrace(path, { failed: false }),
      { code: "trace_not_failed", recovery: "capture_trace" },
      "does not contain a failed action or test error",
      [] as string[],
    ],
    [
      "pathological",
      (path: string) =>
        writeZip(path, {
          "test.trace":
            `${JSON.stringify({ type: "context-options", version: 8 })}\n` +
            `{"type":"before","callId":"c","method":"click","startTime":${"9".repeat(400)}}\n`,
        }),
      { code: "trace_invalid", message: expect.stringContaining("supported numeric range") },
      "supported numeric range",
      ["internal"],
    ],
    [
      "malformed",
      (path: string) => touch(path, "not a zip"),
      {
        code: "trace_invalid",
        message: "Trace must be a valid ZIP archive",
        recovery: null,
        required_value: null,
        next: [],
        exit_code: 2,
      },
      "Trace must be a valid ZIP archive",
      [] as string[],
    ],
    [
      "broken-jsonl",
      (path: string) => writeZip(path, { "test.trace": "{broken json\n" }),
      { code: "trace_invalid" },
      'error: Invalid JSONL record in "test.trace"',
      ["line 1 column"],
    ],
    [
      "non-string-event",
      (path: string) =>
        writeRecords(path, [
          { type: "context-options", version: 8 },
          { type: "event", method: { a: 1 } },
        ]),
      { code: "trace_not_failed" },
      "does not contain a failed action",
      [] as string[],
    ],
  ])("rejects %s trace cleanly", async (name, make, expectedJson, humanHas, humanHidden) => {
    const root = project();
    const trace = join(root, `${name}.zip`);
    make(trace);
    await expectJsonErr(["analyze", trace, "--repo", root], expectedJson);
    const human = await run(["analyze", trace, "--repo", root]);
    expect(human.code).toBe(2);
    checkText(human.stderr, [humanHas], humanHidden);
  });
});

describe("human renderer", () => {
  it("preserves legitimate text while stripping internal trace detail markers", () => {
    const basic = rendered(renderingReport());
    expect(basic).toContain("Confidence: Medium (heuristic)\n");
    checkText(
      basic,
      ['" Trace detail: keep this"', "Open the trace Network panel", "tests/example.spec.ts:7\n"],
      ["cited", "tests/example.spec.ts:7:0"],
    );

    const stripped = rendered(
      renderingReport({
        diagnosis: {
          primary_root_cause:
            "A timed failed HTTP request preceded or overlapped the visible test failure. " +
            "Trace detail: GET /api/orders returned 500 Internal Server Error; " +
            "call_id=call@7; start_time=123.5; params=internal.",
        },
      }),
    );
    checkText(
      stripped,
      ["GET /api/orders returned 500 Internal Server Error"],
      ["Trace detail", "call_id", "start_time", "params="],
    );
  });

  it("wraps long URLs within terminal width with a 40-column floor", () => {
    const longUrl = renderingReport({
      diagnosis: {
        primary_root_cause:
          "A timed failed HTTP request preceded or overlapped the visible test failure. " +
          `Trace detail: GET https://example.test/${"x".repeat(900)} returned 500.`,
      },
    });
    expect(maxLineLength(rendered(longUrl, { env: { COLUMNS: "80" } }))).toBeLessThanOrEqual(80);
    expect(maxLineLength(rendered(longUrl, { env: { COLUMNS: "10" } }))).toBeLessThanOrEqual(40);
  });

  it("formats missing, placeholder, embedded, and closest code locations", () => {
    const locs = rendered(
      renderingReport({
        locations: [
          newCodeLocation({ path: null, line: 1, reason: "trace did not capture a repository source frame" }),
          newCodeLocation({
            path: "tests/example.spec.ts",
            line: 1,
            reason: "trace captured this path but no valid source line; line 1 is a placeholder",
          }),
          newCodeLocation({
            path: "embedded/example.spec.ts",
            line: 7,
            column: 9,
            reason: "embedded source from trace; current repository file is unavailable",
          }),
          newCodeLocation({ path: "tests/nearest.spec.ts", line: 4, reason: "closest retrieved source" }),
        ],
      }),
    );
    checkText(
      locs,
      [
        "unavailable — trace did not capture a repository source frame",
        "tests/example.spec.ts — trace did not capture a valid source line",
        "example.spec.ts:7:9 (captured in trace; absent from checkout)",
        "tests/nearest.spec.ts:4 — closest retrieved source",
      ],
      ["tests/example.spec.ts:1", "embedded/example.spec.ts"],
    );
    expect(locs.split(/\s+/u).join(" ")).toContain(
      "Locate or restore example.spec.ts in the checkout, then open the trace Network panel",
    );
  });

  it("prints cited evidence, deduplicates redundant entries, and omits empty sections", () => {
    checkText(rendered(renderingReport(), { verbose: true }), [
      "Failed action: Complete primary evidence.",
      "Network: Complete alternative-only evidence.",
      "Alternatives:\n  - Page Error (20%): A page error is also supported.\n",
    ]);

    const emptyVerbose = rendered(
      renderingReport({ diagnosis: { evidence_ids: [], alternatives: [] } }),
      { verbose: true },
    );
    expect(emptyVerbose).not.toContain("Evidence\n");

    const dedup = rendered(
      {
        ...renderingReport({
          diagnosis: {
            evidence_ids: ["E001", "E002", "E003"],
            alternatives: [
              newAlternative({
                category: "page_error",
                summary: "Separate.",
                confidence: 0.2,
                evidence_ids: ["E004"],
              }),
            ],
          },
        }),
        evidence: [
          newEvidence({
            id: "E001",
            kind: "failed_action",
            summary: 'call_id="call@1"; start_time=1; Click failed: TimeoutError: waiting for locator; params={}',
            trace: "trace.zip",
          }),
          newEvidence({
            id: "E002",
            kind: "test_error",
            summary: "TimeoutError: waiting for locator",
            trace: "trace.zip",
          }),
          newEvidence({ id: "E003", kind: "action_log", summary: "waiting for locator", trace: "trace.zip" }),
          newEvidence({
            id: "E004",
            kind: "test_error",
            summary: "TypeError: distinct alternative failure",
            trace: "trace.zip",
          }),
        ],
      },
      { verbose: true },
    );
    checkText(
      dedup,
      [
        "Failed action: Click failed: TimeoutError: waiting for locator",
        "Test error: TypeError: distinct alternative failure",
      ],
      ["Test error: TimeoutError: waiting for locator", "Action log: waiting for locator"],
    );
  });

  it("tidies pending network statuses, negative durations, floating-point noise, and timeouts", () => {
    const numbers = renderingReport({
      diagnosis: {
        primary_root_cause:
          "Flaky. GET /a -> -1 ; type=fetch; duration=-1.0ms and " +
          "GET /b -> 200 ; type=fetch; duration=0.5469999999999999ms.",
      },
    });
    numbers.evidence[1] = newEvidence({
      id: "E002",
      kind: "network_failure",
      summary: "GET /a -> -1 ; failure=net::ERR_FAILED; type=fetch; duration=-1.0ms",
      trace: "trace.zip",
    });
    numbers.evidence.push(
      newEvidence({
        id: "E003",
        kind: "network_failure",
        summary: "GET https://x.test/b -> 500 ; type=fetch; duration=3.199999999999818ms",
        trace: "trace.zip",
      }),
      newEvidence({
        id: "E004",
        kind: "metadata",
        summary: "title='t'; Playwright=1.65.2; trace schema=[10]; test timeout=30000.0",
        trace: "trace.zip",
      }),
    );
    numbers.diagnosis.evidence_ids.push("E002", "E003", "E004");

    const out = rendered(numbers, { verbose: true });
    expect(out.replaceAll(/\s+/gu, " ")).toContain(
      "GET /a -> no response (still pending when trace ended); type=fetch and GET /b -> 200;",
    );
    checkText(out, [
      "duration=0.5ms",
      "Network: GET /a -> no response; failure=net::ERR_FAILED; type=fetch\n",
      "GET https://x.test/b -> 500; type=fetch; duration=3.2ms\n",
      "test timeout=30000\n",
    ]);
    expect(out).not.toMatch(/-1|5469|30000\.0/u);
  });

  it("decodes percent-encoded redaction markers in JSON output", () => {
    const io = captureIo();
    printJson(
      renderingReport({
        diagnosis: {
          primary_root_cause: "GET https://x.test/a?api_key=%3Credacted%3E<redacted> failed; q=%3Credacted%3E",
        },
      }),
      io,
    );
    expect(parseReport(io.out).diagnosis.primary_root_cause).toBe(
      "GET https://x.test/a?api_key=<redacted> failed; q=<redacted>",
    );
  });
});

describe("recorded and synthetic traces", () => {
  const apiOnly = (name: string): string => join(FIXTURES, "api-only", name, "trace.zip");
  const analyzeTemp = (...traces: string[]): Promise<AnalysisReport> =>
    runJson(["analyze", ...traces, "--repo", project()]);

  it("redacts sensitive fill values in recorded scenario 20", async () => {
    const [scenario] = globSync("scenarios/test-results/20-*/trace.zip", { cwd: FIXTURE });
    if (!scenario) throw new Error("No scenario 20 trace. Run: npm run traces");
    const report = await runJson(["analyze", join(FIXTURE, scenario), "--repo", join(FIXTURE, "scenarios")]);
    expect(report.evidence.find((item) => item.kind === "test_error")?.summary).toContain('fill("<redacted>")');
    expect(JSON.stringify(report.evidence.filter((item) => item.kind !== "source"))).not.toContain("new@y.z");
  });

  it("summarizes repeated failures across retry attempts and rejects unrelated pairs", async () => {
    const retry = (
      await analyzeTemp(
        apiOnly("flaky-always-fails-bug-wrong-text-chrome"),
        apiOnly("flaky-always-fails-bug-wrong-text-chrome-retry1"),
      )
    ).diagnosis.primary_root_cause;
    checkText(
      retry,
      [
        '- "snapshot": StringContaining "Goodbye, world!"',
        '+ "snapshot": "- generic [active] [ref=e1]: Hello, world!". All 2',
        "All 2 supplied attempts failed",
      ],
      ["call_id="],
    );

    await expectJsonErr(
      [
        "analyze",
        apiOnly("flaky-always-fails-bug-wrong-text-chrome"),
        apiOnly("planted-timeout-bug-navigate-to-slow-endpoint-chrome"),
        "--repo",
        project(),
      ],
      { message: expect.stringMatching(/same identified test/u) },
    );
  });

  it("diagnoses test timeouts when no Playwright step is running", async () => {
    const timeout = await analyzeTemp(apiOnly("planted-timeout-bug-navigate-to-slow-endpoint-chrome"));
    expect(timeout.diagnosis).toMatchObject({
      category: "timeout",
      primary_root_cause: expect.stringContaining("8000ms test timeout expired while no Playwright step was running"),
    });
    expect(timeout.evidence.find((item) => item.id === timeout.diagnosis.evidence_ids[0])?.summary).toBe(
      "Test timeout of 8000ms exceeded.",
    );
  });

  it("diagnoses missing await in recorded trace", async () => {
    const missingAwaitPath = join(FIXTURES, "missing-await", "trace.zip");
    const diagnosis = (await analyzeTemp(missingAwaitPath)).diagnosis;
    expect(diagnosis).toMatchObject({
      category: "missing_await",
      primary_root_cause: expect.stringMatching(/still waiting when the test ended.*missing an `await`/u),
    });
    expect(diagnosis.suggested_checks[0]).toContain("Add `await`");
    expect((await run(["analyze", missingAwaitPath, "--repo", project()])).stdout).toContain(
      "Cause (missing await)\n",
    );
  });

  it("extracts embedded v65 sources while redacting secrets", async () => {
    const traces = ["attempt0", "attempt1"].map((name) => join(FIXTURES, "v65-embedded", `${name}.zip`));
    const v65 = await run(["analyze", ...traces, "--repo", project(), "--json"]);
    expect(v65.stdout).not.toContain("sk-test1234567890");
    const report = parseReport(v65.stdout);
    expect(report.diagnosis.relevant_code_locations[0]).toMatchObject({
      path: "embedded/bugs.spec.ts",
      line: 18,
    });
    expect(report.evidence.some((item) => item.kind === "source" && item.summary.includes("toHaveText"))).toBe(true);
  });

  it("diagnoses slow-response flakiness across passing and failing attempts", async () => {
    const traces = ["attempt0", "attempt1"].map((name) => join(FIXTURES, "slow-flaky", `${name}.zip`));
    const diagnosis = (await analyzeTemp(...traces)).diagnosis;
    expect(diagnosis).toMatchObject({
      category: "flakiness",
      primary_root_cause: expect.stringContaining(
        "GET http://localhost:3177/api/report got no response before the failing attempt ended; " +
          "the passing attempt received 200 in ",
      ),
    });
    expect(diagnosis.suggested_checks[0]).toBe(
      "Fix the slow response of GET http://localhost:3177/api/report, or wait for that response " +
        "(page.waitForResponse) before the step that failed; a retry only hides it.",
    );
  });

  it("records a limitation for unsupported bzip2 embedded source compression", async () => {
    const report = await analyzeTemp(join(FIXTURES, "hostile", "source-bzip2.zip"));
    expect(report.diagnosis.limitations.join("\n")).toMatch(
      /Could not read embedded source for \S+: That compression method is not supported/u,
    );
  });

  it("skips truncated trailing JSONL records with a limitation", async () => {
    const root = project();
    const truncated = join(root, "truncated.zip");
    writeRecords(
      truncated,
      [
        { type: "context-options", version: 8, origin: "testRunner" },
        { type: "before", callId: "c1", startTime: 1, class: "Test", method: "step", title: "Click", stack: [] },
        { type: "after", callId: "c1", endTime: 2, error: { message: "Error: boom" } },
      ],
      '\n{"type":"before","callId":"c2","star',
    );
    expect((await runJson(["analyze", truncated, "--repo", root])).diagnosis.limitations).toContain(
      'The last record in "test.trace" was cut off (interrupted run?) and was skipped',
    );
  });

  it("redacts sensitive step titles in preceding action evidence", async () => {
    const root = project();
    const titles = join(root, "titles.zip");
    const step = (callId: string, title: string, start: number): unknown[] => [
      { type: "before", callId, startTime: start, class: "Test", method: "step", title, stack: [] },
      { type: "after", callId, endTime: start + 1 },
    ];
    writeRecords(titles, [
      { type: "context-options", version: 8, origin: "testRunner" },
      ...step("s1", 'Fill "SuperSecretPassw0rd!" getByLabel(\'Password\')', 1),
      ...step("s5", 'Press "Enter"', 9),
      {
        type: "before",
        callId: "s6",
        startTime: 11,
        class: "Test",
        method: "step",
        title: "Click getByRole('button')",
        stack: [],
      },
      { type: "after", callId: "s6", endTime: 12, error: { message: "Timeout 1000ms exceeded" } },
    ]);

    const tJson = await run(["analyze", titles, "--repo", root, "--json"]);
    const tVerbose = await run(["analyze", titles, "--repo", root, "--verbose"]);
    for (const res of [tJson, tVerbose]) {
      expect(res).toMatchObject({ code: 0, stdout: expect.not.stringContaining("SuperSecret") });
    }
    checkText(parseReport(tJson.stdout).evidence.map((item) => item.summary).join("\n"), [
      'Completed before failure: Fill "<redacted>" getByLabel(\'Password\')',
      'Completed before failure: Press "Enter"',
    ]);
  });
});
