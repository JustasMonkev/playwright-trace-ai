import { basename, dirname, join, relative } from "node:path";
import { analyzeRuns } from "../analyze.ts";
import { RepositoryError, TraceValidationError } from "../errors.ts";
import type { AnalysisLimits, ArchiveLimits } from "../limits.ts";
import { parseFailedTraces } from "../trace/parse.ts";
import type { AnalysisReport, TraceRun } from "../types.ts";
import {
  discoverRepoRoot,
  discoverTraceCandidates,
  readDirSafe,
  recheckDiscoveredTrace,
  statIfPresent,
  traceResultsRoot,
} from "./discovery.ts";
import { boundedErrorText, reportFailure } from "./errors.ts";
import type { Io } from "./io.ts";
import { printHuman, printJson } from "./render.ts";

export type AnalyzeOptions = {
  repo?: string;
  include?: string[];
  exclude?: string[];
  json?: boolean;
  verbose?: boolean;
  limits: AnalysisLimits;
};

const RETRY_SUFFIX_RE = /-retry\d+$/u;

function expandTraceArg(path: string): string {
  const isDirWithTrace =
    statIfPresent(path, true)?.isDirectory() === true &&
    statIfPresent(join(path, "trace.zip"), true)?.isFile() === true;
  return isDirWithTrace ? join(path, "trace.zip") : path;
}

function discoverLatestRuns(repo: string, limits: ArchiveLimits, io: Io, json: boolean): TraceRun[] {
  const candidates = discoverTraceCandidates(repo);
  let latestError: TraceValidationError | undefined;
  let upgradeError: TraceValidationError | undefined;

  for (const candidate of candidates) {
    try {
      recheckDiscoveredTrace(candidate);
      const runs = parseFailedTraces([candidate], limits);
      if (!json) {
        io.writeErr(`Using latest failed trace: ${boundedErrorText(relative(repo, candidate))}\n`);
      }
      return runs;
    } catch (error) {
      if (!(error instanceof TraceValidationError)) throw error;
      latestError ??= error;
      if (error.recovery === "upgrade") upgradeError ??= error;
    }
  }

  const best = upgradeError ?? latestError;
  const noun = candidates.length === 1 ? "candidate" : "candidates";
  const detail = best ? `: ${best.message}` : "";
  const prefix = `No usable failed Playwright trace found after checking ${candidates.length} ${noun}${detail}`;
  throw new TraceValidationError(`${prefix} under ${traceResultsRoot(repo)}`, {
    recovery: best?.recovery ?? "capture_trace",
    requiredValue: best?.requiredValue ?? null,
    cause: best,
  });
}

function noteSiblingRetryTraces(run: TraceRun, repo: string, report: AnalysisReport): void {
  const traceDir = dirname(run.trace_path);
  const folder = basename(traceDir);
  const parent = dirname(traceDir);
  const baseName = folder.replace(RETRY_SUFFIX_RE, "");

  const siblings = readDirSafe(parent)
    .map((entry) => entry.name)
    .filter((name) => name !== folder && name.replace(RETRY_SUFFIX_RE, "") === baseName)
    .sort()
    .slice(0, 3);

  for (const name of siblings) {
    const retryPath = join(parent, name, "trace.zip");
    if (statIfPresent(retryPath, true)?.isFile()) {
      const display = boundedErrorText(relative(repo, retryPath));
      report.diagnosis.limitations.push(
        `A retry trace exists at ${display}; pass all attempts to check flakiness.`,
      );
    }
  }
}

export function runAnalyze(traceArgs: readonly string[], options: AnalyzeOptions, io: Io): number {
  const traces = traceArgs.map(expandTraceArg);
  const json = options.json === true;
  const verbose = options.verbose === true;

  try {
    const parse = (): TraceRun[] => parseFailedTraces(traces, options.limits.archive);
    const preParsed = options.repo === undefined && traces.length > 0 ? parse() : null;
    const repo = discoverRepoRoot(options.repo, traces, io);
    const runs =
      preParsed ??
      (traces.length > 0 ? parse() : discoverLatestRuns(repo, options.limits.archive, io, json));
    const report = analyzeRuns(runs, {
      repo,
      include: options.include ?? [],
      exclude: options.exclude ?? [],
      limits: options.limits,
    });

    if (runs.length === 1 && runs[0] !== undefined) {
      noteSiblingRetryTraces(runs[0], repo, report);
    }

    if (json) printJson(report, io);
    else printHuman(report, verbose, io);
    return 0;
  } catch (error) {
    if (!(error instanceof RepositoryError || error instanceof TraceValidationError)) throw error;
    return reportFailure(io, error, { traces, repo: options.repo, json, verbose });
  }
}
