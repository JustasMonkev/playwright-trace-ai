import { Command, CommanderError, InvalidArgumentError, Option } from "commander";
import { readFileSync } from "node:fs";
import { ARCHIVE_DEFAULTS, EVIDENCE_DEFAULTS, RETRIEVAL_DEFAULTS, type AnalysisLimits } from "../limits.ts";
import type { AnalyzeOptions } from "./analyze.ts";
import { terminalWidth, type Io } from "./io.ts";

const NAME = "playwright-trace-ai";

type BudgetSpec<G extends keyof AnalysisLimits = keyof AnalysisLimits> = {
  [K in G]: readonly [
    flag: `--${string}`,
    description: string,
    group: K,
    key: keyof AnalysisLimits[K],
  ];
}[G];

const BUDGETS: readonly BudgetSpec[] = [
  ["--max-trace-bytes", "Maximum compressed bytes per trace.", "archive", "max_archive_bytes"],
  ["--max-traces", "Maximum trace archives per analysis.", "archive", "max_archives"],
  ["--max-record-bytes", "Maximum bytes per JSONL record.", "archive", "max_record_bytes"],
  ["--max-source-files", "Maximum source files to retain.", "retrieval", "max_files"],
  ["--max-source-characters", "Total source character budget.", "retrieval", "max_characters"],
  ["--max-source-tokens", "Conservative source token budget.", "retrieval", "max_tokens"],
  [
    "--max-imports-per-file",
    "Maximum static imports followed from one source file.",
    "retrieval",
    "max_imports_per_file",
  ],
  ["--max-evidence-items", "Maximum ranked evidence records.", "evidence", "max_items"],
  ["--max-evidence-characters", "Evidence character budget.", "evidence", "max_characters"],
  ["--max-evidence-tokens", "Conservative evidence token budget.", "evidence", "max_tokens"],
];

const EPILOG = `
Examples:
  ${NAME} analyze
  ${NAME} analyze test-results/<test>/trace.zip --repo .
  ${NAME} analyze --json

Exit codes: 0 report printed, 2 trace, repository or usage error, 1 unexpected.
Environment: NO_COLOR disables color.

Quick start: ${NAME} analyze.
Agents: analyze --json (report_schema_version 1)`;

const CONTROL_RE = new RegExp(
  String.raw`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f]`,
  "gu",
);

function defaultBudgetValue(spec: BudgetSpec): number {
  if (spec[2] === "archive") return ARCHIVE_DEFAULTS[spec[3]];
  if (spec[2] === "retrieval") return RETRIEVAL_DEFAULTS[spec[3]];
  return EVIDENCE_DEFAULTS[spec[3]];
}

function setBudgetValue(limits: AnalysisLimits, spec: BudgetSpec, value: number): void {
  switch (spec[2]) {
    case "archive":
      limits.archive[spec[3]] = value;
      return;
    case "retrieval":
      limits.retrieval[spec[3]] = value;
      return;
    case "evidence":
      limits.evidence[spec[3]] = value;
      return;
  }
}

function buildLimits(
  entries: ReadonlyArray<readonly [Option, BudgetSpec]>,
  rawOpts: Record<string, unknown>,
): AnalysisLimits {
  const limits: AnalysisLimits = {
    archive: { ...ARCHIVE_DEFAULTS },
    retrieval: { ...RETRIEVAL_DEFAULTS },
    evidence: { ...EVIDENCE_DEFAULTS },
  };
  for (const [option, spec] of entries) {
    const value = rawOpts[option.attributeName()];
    if (typeof value === "number") {
      setBudgetValue(limits, spec, value);
    }
  }
  return limits;
}

function parsePositiveInt(value: string): number {
  const parsed = Number(value);
  if (!/^\d+$/u.test(value) || parsed < 1 || !Number.isSafeInteger(parsed)) {
    throw new InvalidArgumentError("must be a positive integer.");
  }
  return parsed;
}

function collectGlob(value: string, previous: string[] = []): string[] {
  if (value.length > 1_024) {
    throw new InvalidArgumentError("glob is longer than 1024 characters.");
  }
  return [...previous, value];
}

function readPackageVersion(): string {
  const pkg: { version: string } = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  );
  return pkg.version;
}

export async function main(argv: readonly string[], io: Io): Promise<number> {
  let exitCode = 0;
  let helpCommand = `${NAME} --help`;
  const width = terminalWidth(io);
  const json = argv.includes("--json");

  const program = new Command(NAME)
    .description("Diagnose failed Playwright traces with bounded, redacted evidence.")
    .exitOverride()
    .helpOption("-h, --help", "Show help.")
    .helpCommand(false)
    .showHelpAfterError(`Try '${NAME} --help' for help.`)
    .option("-V, --version", "Show the version.")
    .addHelpText("after", EPILOG)
    .configureOutput({
      writeOut: (text) => io.writeOut(text),
      writeErr: (text) => {
        if (!json) io.writeErr(text.replace(CONTROL_RE, ""));
      },
      getOutHelpWidth: () => width,
      getErrHelpWidth: () => width,
      getOutHasColors: () => false,
      getErrHasColors: () => false,
    })
    .on("option:version", () => {
      const version = readPackageVersion();
      io.writeOut(`${version}\n`);
      throw new CommanderError(0, "commander.version", version);
    })
    .hook("preSubcommand", (_cmd, sub) => {
      helpCommand = `${NAME} ${sub.name()} --help`;
    });

  const command = program
    .command("analyze")
    .description("Explain why a Playwright test failed.")
    .showHelpAfterError(`Try '${NAME} analyze --help' for help.`)
    .argument("[traces...]", "Failed trace.zip archives; omit to use the latest usable failed trace in test-results.")
    .option("--repo <path>", "Playwright repository root; inferred when omitted.")
    .option("--include <glob>", "Allow a repository-relative glob. Repeatable.", collectGlob)
    .option("--exclude <glob>", "Deny a repository-relative glob. Repeatable.", collectGlob)
    .option("--json", "Emit the complete report as JSON.")
    .option("-v, --verbose", "Show cited evidence and limitations.");

  const budgetOptions: Array<readonly [Option, BudgetSpec]> = [];
  for (const spec of BUDGETS) {
    const [flag, description] = spec;
    const option = new Option(`${flag} <n>`, description)
      .argParser(parsePositiveInt)
      .default(defaultBudgetValue(spec));
    command.addOption(option);
    budgetOptions.push([option, spec]);
  }

  command.action(async (traces: string[]) => {
    const { runAnalyze } = await import("./analyze.ts");
    const rawOpts: Record<string, unknown> = command.opts();
    const limits = buildLimits(budgetOptions, rawOpts);
    const cliOptions: AnalyzeOptions = {
      ...command.opts<Omit<AnalyzeOptions, "limits">>(),
      limits,
    };
    exitCode = runAnalyze(traces, cliOptions, io);
  });

  try {
    await program.parseAsync(argv.length === 0 ? ["--help"] : argv, { from: "user" });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) return 0;
    const { reportInternal, reportUsage } = await import("./errors.ts");
    if (error instanceof CommanderError) {
      if (json) reportUsage(io, error.message, helpCommand);
      return 2;
    }
    const verbose = argv.includes("--verbose") || argv.includes("-v");
    return reportInternal(io, error, { json, verbose });
  }
}
