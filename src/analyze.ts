import { analyzeDeterministically } from "./diagnosis/index.ts";
import { ARCHIVE_DEFAULTS, EVIDENCE_DEFAULTS, RETRIEVAL_DEFAULTS, type AnalysisLimits } from "./limits.ts";
import { retrieveRepositoryContext } from "./repository/retriever.ts";
import { parseFailedTraces } from "./trace/parse.ts";
import type { AnalysisReport, TraceRun } from "./types.ts";

export type AnalyzeTracesOptions = {
  repo: string;
  include?: readonly string[];
  exclude?: readonly string[];
  limits?: Partial<AnalysisLimits>;
};

export function analyzeTraces(traces: readonly string[], options: AnalyzeTracesOptions): AnalysisReport {
  const runs = parseFailedTraces(traces, options.limits?.archive ?? ARCHIVE_DEFAULTS);
  return analyzeRuns(runs, options);
}

export function analyzeRuns(
  runs: TraceRun[],
  { repo, include = [], exclude = [], limits = {} }: AnalyzeTracesOptions,
): AnalysisReport {
  const bundle = retrieveRepositoryContext(repo, runs, limits.retrieval ?? RETRIEVAL_DEFAULTS, include, exclude);
  return analyzeDeterministically(runs, bundle, limits.evidence ?? EVIDENCE_DEFAULTS);
}
