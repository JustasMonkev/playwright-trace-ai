import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AnalysisReport } from "../../src/types.ts";

const PKG = join(import.meta.dirname, "..", "..");
const FIXTURE = join(PKG, "tests", "fixtures", "playwright_repo");
const SECRETS = ["IRRELEVANT_SECRET_SHOULD_NOT_LEAK", "AUTH_STATE_SECRET_SHOULD_NOT_LEAK"];
const PUBLIC_EXPORTS = [
  "ARCHIVE_DEFAULTS",
  "EVIDENCE_DEFAULTS",
  "RETRIEVAL_DEFAULTS",
  "RepositoryError",
  "TraceValidationError",
  "analyzeDeterministically",
  "analyzeTraces",
  "parseTraces",
  "retrieveRepositoryContext",
];

type PackEntry = { filename: string; files: Array<{ path: string }> };

function run(command: string, args: readonly string[], cwd: string, timeout = 120_000): SpawnSyncReturns<string> {
  const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1" };
  for (const name of ["NODE_OPTIONS", "npm_config_prefix"]) delete env[name];
  return spawnSync(command, args, { cwd, env, encoding: "utf8", timeout });
}

function succeed(result: SpawnSyncReturns<string>): string {
  expect(result.error).toBeUndefined();
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result.stdout;
}

function fixtureTrace(prefix: string): string {
  const results = join(FIXTURE, "test-results");
  const entry = existsSync(results)
    ? readdirSync(results).find((name) => name.startsWith(prefix) && existsSync(join(results, name, "trace.zip")))
    : undefined;
  if (entry === undefined) throw new Error(`The ${prefix}* fixture trace is missing. Run: npm run traces`);
  return join(results, entry, "trace.zip");
}

describe("packaged CLI", () => {
  let temp = "";
  let tarballFiles: string[] = [];
  let project = "";
  let bin = "";

  beforeAll(() => {
    temp = mkdtempSync(join(tmpdir(), "playwright-trace-ai-pack-"));
    const packs = join(temp, "packs");
    mkdirSync(packs);
    const output = succeed(run("npm", ["pack", "--json", "--pack-destination", packs], PKG, 300_000));
    const parsed: PackEntry[] | Record<string, PackEntry> = JSON.parse(output.slice(output.search(/^[[{]/mu)));
    const [packed] = Array.isArray(parsed) ? parsed : Object.values(parsed);
    if (packed === undefined) throw new Error("npm pack produced no tarball");
    tarballFiles = packed.files.map((file) => file.path);

    project = join(temp, "consumer");
    mkdirSync(project);
    writeFileSync(
      join(project, "package.json"),
      `${JSON.stringify({ name: "consumer", version: "0.0.0", private: true, type: "module" }, null, 2)}\n`,
    );
    succeed(
      run(
        "npm",
        ["install", "--no-audit", "--no-fund", "--prefer-offline", "--no-package-lock", join(packs, packed.filename)],
        project,
        300_000,
      ),
    );
    bin = join(project, "node_modules", ".bin", "playwright-trace-ai");
  }, 600_000);

  afterAll(() => {
    if (temp !== "") rmSync(temp, { recursive: true, force: true });
  });

  it("ships only the release allowlist", () => {
    const allowed = (path: string): boolean =>
      path.startsWith("dist/") ||
      path.startsWith("skills/playwright-trace-ai/") ||
      ["README.md", "LICENSE", "package.json"].includes(path);
    expect(tarballFiles.filter((path) => !allowed(path))).toStrictEqual([]);
    for (const required of ["package.json", "README.md", "LICENSE", "dist/bin.js", "dist/index.js", "dist/index.d.ts", "skills/playwright-trace-ai/SKILL.md"]) {
      expect(tarballFiles).toContain(required);
    }
    for (const forbidden of ["node_modules/", "test-results/", "playwright/.auth/", "private-notes.ts", "fixtures/"]) {
      expect(tarballFiles.filter((path) => path.includes(forbidden))).toStrictEqual([]);
    }
  });

  it("runs the installed bin on the checkout trace", () => {
    const trace = join(temp, "checkout-trace.zip");
    copyFileSync(fixtureTrace("checkout-"), trace);

    const result = run(bin, ["analyze", trace, "--repo", FIXTURE, "--json"], temp, 30_000);

    const stdout = succeed(result);
    const report: AnalysisReport = JSON.parse(stdout);
    expect(report.diagnosis.category).toBe("locator_not_found");
    expect(report.diagnosis.relevant_code_locations[0]?.path).toBe("src/checkout-page.ts");
    expect(report.diagnosis.relevant_code_locations[0]?.line).toBe(8);
    expect(report.budget_usage.source_files).toBe(7);
    expect(report.budget_usage.evidence_conservative_tokens).toBeLessThan(5_000);
    expect(report.included_files).not.toContain("irrelevant/private-notes.ts");
    for (const secret of SECRETS) {
      expect(stdout).not.toContain(secret);
      expect(result.stderr).not.toContain(secret);
    }
  });

  it("discovers the latest failed trace with zero arguments", () => {
    const repo = join(temp, "discovery-project");
    const discovered = join(repo, "test-results", "checkout", "trace.zip");
    mkdirSync(join(repo, "test-results", "checkout"), { recursive: true });
    copyFileSync(fixtureTrace("checkout-"), discovered);
    copyFileSync(join(FIXTURE, "package.json"), join(repo, "package.json"));

    const result = run(bin, ["analyze"], repo, 30_000);

    const stdout = succeed(result);
    expect(stdout.startsWith("Cause (")).toBe(true);
    expect(result.stderr).toContain("Using latest failed trace: test-results/");
    expect(stdout).not.toContain("call_id");
  });

  it("exposes a typed ESM import surface", () => {
    const runtime = succeed(
      run(
        process.execPath,
        ["--input-type=module", "-e", 'const m = await import("playwright-trace-ai"); console.log(JSON.stringify(Object.keys(m).sort()));'],
        project,
        30_000,
      ),
    );
    expect(JSON.parse(runtime)).toStrictEqual(PUBLIC_EXPORTS);

    writeFileSync(
      join(project, "consumer.ts"),
      [
        'import { analyzeDeterministically, EVIDENCE_DEFAULTS, parseTraces, retrieveRepositoryContext, TraceValidationError, type AnalysisReport, type DiagnosisCategory } from "playwright-trace-ai";',
        "",
        "export function diagnose(trace: string, repo: string): DiagnosisCategory {",
        "  try {",
        "    const runs = parseTraces([trace]);",
        "    const report: AnalysisReport = analyzeDeterministically(runs, retrieveRepositoryContext(repo, runs), EVIDENCE_DEFAULTS);",
        "    return report.diagnosis.category;",
        "  } catch (error) {",
        '    if (error instanceof TraceValidationError) return "unknown";',
        "    throw error;",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(project, "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "es2025",
            module: "nodenext",
            strict: true,
            exactOptionalPropertyTypes: true,
            noUncheckedIndexedAccess: true,
            skipLibCheck: false,
            noEmit: true,
            types: ["node"],
            typeRoots: [join(PKG, "node_modules", "@types")],
          },
          files: ["consumer.ts"],
        },
        null,
        2,
      )}\n`,
    );
    succeed(run(join(PKG, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.json"], project, 60_000));
  });
});
