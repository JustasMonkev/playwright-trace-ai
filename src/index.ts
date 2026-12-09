export { parseTraces } from "./trace/parse.ts";
export { retrieveRepositoryContext } from "./repository/retriever.ts";
export { analyzeDeterministically } from "./diagnosis/index.ts";
export { analyzeTraces, type AnalyzeTracesOptions } from "./analyze.ts";
export { RepositoryError, TraceValidationError, type TraceRecovery } from "./errors.ts";
export {
  ARCHIVE_DEFAULTS,
  EVIDENCE_DEFAULTS,
  RETRIEVAL_DEFAULTS,
  type AnalysisLimits,
  type ArchiveLimits,
  type EvidenceLimits,
  type RetrievalLimits,
} from "./limits.ts";
export type {
  Action,
  Alternative,
  AnalysisReport,
  BudgetUsage,
  CodeLocation,
  ConsoleRecord,
  ContextBundle,
  Diagnosis,
  DiagnosisCategory,
  DialogRecord,
  Evidence,
  EvidenceKind,
  FrameSnapshot,
  JsonObject,
  JsonValue,
  NetworkRecord,
  PageRecord,
  SourceContext,
  SourceKind,
  StackFrame,
  TraceError,
  TraceRun,
} from "./types.ts";
