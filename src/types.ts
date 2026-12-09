import { createHash } from "node:crypto";

// --- JSON primitives ---

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

// --- Trace & source records ---

export type StackFrame = {
  file: string;
  line: number;
  column: number;
  function: string | null;
};

export type TraceError = {
  message: string;
  stack: StackFrame[];
};

export type PageRecord = {
  page_id: string;
  opener_page_id: string | null;
  opened_at: number;
  closed_at: number | null;
};

export type DialogRecord = {
  page_id: string | null;
  kind: string;
  message: string;
  timestamp: number;
};

export type FrameSnapshot = {
  name: string | null;
  call_id: string;
  page_id: string;
  frame_id: string;
  frame_url: string;
  timestamp: number;
  html: JsonValue;
};

export type ConsoleRecord = {
  source: "browser" | "page_error" | "stdout" | "stderr";
  level: string;
  text: string;
  timestamp: number;
  page_id: string | null;
  location: StackFrame | null;
};

export type NetworkRecord = {
  method: string;
  url: string;
  status: number;
  status_text: string;
  failure: string | null;
  resource_type: string | null;
  timestamp: number;
  duration_ms: number;
  redirected_to: string | null;
  page_id: string | null;
};

export type Action = {
  call_id: string;
  start_time: number;
  end_time: number;
  title: string | null;
  class_name: string;
  method: string;
  params: JsonObject;
  step_id: string | null;
  parent_id: string | null;
  group: string | null;
  page_id: string | null;
  before_snapshot: string | null;
  input_snapshot: string | null;
  after_snapshot: string | null;
  point: { [key: string]: number } | null;
  error: string | null;
  logs: string[];
  stack: StackFrame[];
  runner_category: string | null;
};

export type TraceRun = {
  trace_path: string;
  archive_identity: readonly [bigint, bigint] | null;
  archive_digest: string | null;
  title: string | null;
  playwright_version: string | null;
  trace_versions: number[];
  browser_name: string | null;
  platform: string | null;
  test_timeout_ms: number | null;
  actions: Action[];
  errors: TraceError[];
  console: ConsoleRecord[];
  network: NetworkRecord[];
  snapshots: FrameSnapshot[];
  pages: PageRecord[];
  dialogs: DialogRecord[];
  embedded_sources: Map<string, string>;
  limitations: string[];
};

export type SourceKind = "test" | "source" | "fixture" | "setup" | "config" | "package";
export type SourceOrigin = "stack" | "embedded" | "title" | "config" | "setup" | "import" | "package";

export type SourceContext = {
  path: string;
  kind: SourceKind;
  content: string;
  start_line: number;
  end_line: number;
  reason: string;
  origin: SourceOrigin;
  frame_file: string | null;
  embedded_trace_ids: string[];
};

export type ContextBundle = {
  root: string;
  files: SourceContext[];
  excluded_paths: string[];
  unresolved_imports: string[];
  characters: number;
  conservative_tokens: number;
  limitations: string[];
};

// --- Diagnosis & report records ---

export type DiagnosisCategory =
  | "locator_not_found"
  | "locator_ambiguous"
  | "assertion_mismatch"
  | "actionability"
  | "http_failure"
  | "page_error"
  | "missing_authentication"
  | "navigation_failure"
  | "fixture_failure"
  | "timeout"
  | "flakiness"
  | "unknown"
  | "missing_await";

export type EvidenceKind =
  | "metadata"
  | "failed_action"
  | "action_log"
  | "dom_snapshot"
  | "test_error"
  | "network_failure"
  | "page_error"
  | "console"
  | "preceding_action"
  | "source"
  | "retry_comparison";

export type CodeLocation = {
  path: string | null;
  line: number;
  column: number;
  reason: string;
};

export type Evidence = {
  id: string;
  kind: EvidenceKind;
  summary: string;
  trace: string;
  timestamp: number | null;
  location: StackFrame | null;
};

export type Alternative = {
  category: DiagnosisCategory;
  summary: string;
  confidence: number;
  evidence_ids: string[];
};

export type Diagnosis = {
  category: DiagnosisCategory;
  primary_root_cause: string;
  confidence: number;
  evidence_ids: string[];
  relevant_code_locations: CodeLocation[];
  alternatives: Alternative[];
  suggested_checks: string[];
  limitations: string[];
};

export type BudgetUsage = {
  evidence_characters: number;
  evidence_conservative_tokens: number;
  source_files: number;
  source_characters: number;
  source_conservative_tokens: number;
};

export type AnalysisReport = {
  report_schema_version: number;
  diagnosis: Diagnosis;
  evidence: Evidence[];
  included_files: string[];
  excluded_paths: string[];
  playwright_versions: string[];
  trace_versions: number[];
  budget_usage: BudgetUsage;
};

// --- Runtime helpers & factories ---

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function field(value: JsonObject, key: string): JsonValue | undefined {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

export function stringField(value: JsonObject, key: string): string | null {
  const item = field(value, key);
  return typeof item === "string" ? item : null;
}

export function traceId(run: TraceRun): string {
  return createHash("sha256").update(run.trace_path).digest("hex").slice(0, 10);
}

type Init<T, Required extends keyof T> = Pick<T, Required> & Partial<Omit<T, Required>>;

function factory<T extends object, Required extends keyof T>(defaults: () => T): (init: Init<T, Required>) => T {
  return (init) => Object.assign(defaults(), init);
}

export const newStackFrame = factory<StackFrame, "file">(() => ({
  file: "",
  line: 0,
  column: 0,
  function: null,
}));

export const newAction = factory<Action, "call_id">(() => ({
  call_id: "",
  start_time: 0,
  end_time: 0,
  title: null,
  class_name: "",
  method: "",
  params: {},
  step_id: null,
  parent_id: null,
  group: null,
  page_id: null,
  before_snapshot: null,
  input_snapshot: null,
  after_snapshot: null,
  point: null,
  error: null,
  logs: [],
  stack: [],
  runner_category: null,
}));

export const newTraceError = factory<TraceError, "message">(() => ({
  message: "",
  stack: [],
}));

export const newConsoleRecord = factory<ConsoleRecord, "source" | "level" | "text">(() => ({
  source: "browser",
  level: "",
  text: "",
  timestamp: 0,
  page_id: null,
  location: null,
}));

export const newNetworkRecord = factory<NetworkRecord, "method" | "url" | "status">(() => ({
  method: "",
  url: "",
  status: 0,
  status_text: "",
  failure: null,
  resource_type: null,
  timestamp: 0,
  duration_ms: 0,
  redirected_to: null,
  page_id: null,
}));

export const newPageRecord = factory<PageRecord, "page_id">(() => ({
  page_id: "",
  opener_page_id: null,
  opened_at: 0,
  closed_at: null,
}));

export const newDialogRecord = factory<DialogRecord, "kind">(() => ({
  page_id: null,
  kind: "",
  message: "",
  timestamp: 0,
}));

export const newFrameSnapshot = factory<FrameSnapshot, "call_id" | "page_id" | "html">(() => ({
  name: null,
  call_id: "",
  page_id: "",
  frame_id: "",
  frame_url: "",
  timestamp: 0,
  html: null,
}));

export const newTraceRun = factory<TraceRun, "trace_path">(() => ({
  trace_path: "",
  archive_identity: null,
  archive_digest: null,
  title: null,
  playwright_version: null,
  trace_versions: [],
  browser_name: null,
  platform: null,
  test_timeout_ms: null,
  actions: [],
  errors: [],
  console: [],
  network: [],
  snapshots: [],
  pages: [],
  dialogs: [],
  embedded_sources: new Map(),
  limitations: [],
}));

export const newSourceContext = factory<SourceContext, "path" | "kind" | "content" | "reason" | "origin">(() => ({
  path: "",
  kind: "source",
  content: "",
  start_line: 1,
  end_line: 1,
  reason: "",
  origin: "stack",
  frame_file: null,
  embedded_trace_ids: [],
}));

export const newContextBundle = factory<ContextBundle, "root">(() => ({
  root: "",
  files: [],
  excluded_paths: [],
  unresolved_imports: [],
  characters: 0,
  conservative_tokens: 0,
  limitations: [],
}));

export const newEvidence = factory<Evidence, "id" | "kind" | "summary" | "trace">(() => ({
  id: "",
  kind: "metadata",
  summary: "",
  trace: "",
  timestamp: null,
  location: null,
}));

export const newCodeLocation = factory<CodeLocation, "path" | "line" | "reason">(() => ({
  path: null,
  line: 0,
  column: 0,
  reason: "",
}));

export const newAlternative = factory<Alternative, "category" | "summary" | "confidence">(() => ({
  category: "unknown",
  summary: "",
  confidence: 0,
  evidence_ids: [],
}));
