import { realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { conservativeTokenCount, type EvidenceLimits } from "../limits.ts";
import {
  actionIsSensitive,
  hasActionabilityPhrase,
  isAmbiguousLocatorText,
  redactText,
  sanitizeActionParams,
  sanitizeActionText,
  sanitizeUrl,
  truncateText,
} from "../security/index.ts";
import { SnapshotIndex } from "../snapshots.ts";
import {
  newCodeLocation,
  newEvidence,
  newStackFrame,
  traceId,
  type Action,
  type CodeLocation,
  type ContextBundle,
  type DiagnosisCategory,
  type Evidence,
  type EvidenceKind,
  type FrameSnapshot,
  type NetworkRecord,
  type SourceKind,
  type SourceOrigin,
  type StackFrame,
  type TraceRun,
} from "../types.ts";
import {
  actionEnd,
  ancestors,
  byActionTime,
  byRecency,
  byRun,
  failedLeafActions,
  failureFrames,
  failureScope,
  flakyIdentities,
  frameIsFixtureCode,
  isAssertionText,
  isLocatorWaitText,
  networkRecordCorrelates,
  sameFailurePage,
  scopeLabel,
  stackFrameEquals,
  traceLabel,
  withinFailureWindow,
  type Failure,
} from "./signals.ts";
import {
  actionLocatorIsExact,
  assertionValues,
  AUTHENTICATION_PHRASES,
  byText,
  domVisibleText,
  isLoginUrl,
  isTimeoutText,
  locatorNameMatches,
  NOT_WORD_AFTER,
  NOT_WORD_BEFORE,
  requestedLocator,
  safeFrame,
  safePath,
  unquote,
  WAITED_TYPES,
} from "./text.ts";

type EvidenceMeta = {
  callId?: string;
  startTime?: number;
  method?: string;
  url?: string;
  status?: number;
  statusText?: string;
  resourceType?: string | null;
  redirectedTo?: string | null;
  accessibleRole?: string;
  accessibleNames?: readonly string[];
  accessibleCount?: number;
  visibleText?: string;
  sourceOrigin?: SourceOrigin;
  pageErrorText?: string;
};

type Candidate = {
  score: number;
  kind: EvidenceKind;
  summary: string;
  trace: string;
  timestamp: number | null;
  location: StackFrame | null;
  meta: EvidenceMeta;
};

type SelectionOptions = {
  category: DiagnosisCategory;
  failure: Failure;
  applyBudget?: boolean;
};

type SnapshotPayload = {
  snapshot: FrameSnapshot;
  text: string;
  names: string[];
  visibleText: string;
};

const SCORE_FAILED_ACTION = 100;
const SCORE_AUTH_NETWORK = 99;
const SCORE_RETRY_COMPARISON = 99;
const SCORE_DOM_MATCHED_CATEGORY = 99;
const SCORE_TEST_ERROR = 98;
const SCORE_ACTION_LOG = 97;
const SCORE_STACK_SOURCE = 96;
const SCORE_PAGE_ERROR = 94;
const SCORE_SERVER_NETWORK = 92;
const SCORE_DOM_SNAPSHOT = 91;
const SCORE_CLIENT_NETWORK = 76;
const SCORE_CONSOLE_ENTRY = 72;
const SCORE_PRECEDING_ACTION = 45;
const SCORE_METADATA = 30;
const SCORE_OTHER_NETWORK = 20;
const MIN_DEFAULT_SOURCE_SCORE = 78;
const MIN_CONFIG_SOURCE_SCORE = 62;
const CAUSAL_WINDOW_BONUS = 20;

const SOURCE_SCORES: Readonly<Record<SourceKind, number>> = {
  test: 88,
  source: 82,
  fixture: 78,
  setup: 68,
  config: 62,
  package: 38,
};

const CONFIGURATION_CATEGORIES = new Set<DiagnosisCategory>([
  "missing_authentication",
  "navigation_failure",
  "fixture_failure",
]);
const DOM_CATEGORIES = new Set<DiagnosisCategory>([
  "locator_not_found",
  "locator_ambiguous",
  "assertion_mismatch",
  "actionability",
]);
const CAUSAL_KINDS: ReadonlySet<string> = new Set<EvidenceKind>([
  "network_failure",
  "page_error",
  "dom_snapshot",
]);
const FAILURE_KINDS: ReadonlySet<string> = new Set<EvidenceKind>([
  "failed_action",
  "test_error",
  "action_log",
]);
const CONTEXTUAL_KINDS: ReadonlySet<string> = new Set<EvidenceKind>([
  "source",
  "dom_snapshot",
  "metadata",
  "preceding_action",
]);

const STATUS_RE = new RegExp(`->\\s*(-?\\d+)${NOT_WORD_AFTER}`, "u");
const FIXTURE_WORD_RE = new RegExp(
  `${NOT_WORD_BEFORE}(?:fixture|hook|(?:before|after)(?:all|each))${NOT_WORD_AFTER}`,
  "u",
);
const REDIRECT_RE = new RegExp(`${NOT_WORD_BEFORE}redirected_to=(\\S+)`, "u");
const AUTH_TEXT_PHRASES = [...AUTHENTICATION_PHRASES, "/login", "/sign-in", "> sign in"];

const evidenceMetadata = new WeakMap<Evidence, EvidenceMeta>();

export const evidenceMeta = (item: Evidence): EvidenceMeta | undefined =>
  evidenceMetadata.get(item);

export const evidenceCallId = (item: Evidence): string | null => evidenceMetadata.get(item)?.callId ?? null;

export function domAccessibleNames(item: Evidence, role: string): readonly string[] {
  const meta = evidenceMetadata.get(item);
  return meta?.accessibleRole === role.toLowerCase() ? (meta.accessibleNames ?? []) : [];
}

export function domAccessibleCount(item: Evidence, role: string): number {
  const meta = evidenceMetadata.get(item);
  return meta?.accessibleRole === role.toLowerCase() ? (meta.accessibleCount ?? 0) : 0;
}

const singlePath = (paths: readonly string[]): string | undefined =>
  new Set(paths).size === 1 ? paths[0] : undefined;

const endsWithPath = (file: string, path: string): boolean =>
  file === path || file.endsWith(`/${path}`);

const networkScore = (record: NetworkRecord): number => {
  if (record.status === 401 || record.status === 403) return SCORE_AUTH_NETWORK;
  if (record.status >= 500 || record.status <= 0) return SCORE_SERVER_NETWORK;
  if (record.status >= 400) return SCORE_CLIENT_NETWORK;
  return SCORE_OTHER_NETWORK;
};

const actionName = (action: Action): string =>
  action.title ? sanitizeActionText(action, action.title) : `${action.class_name}.${action.method}`;

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

function relativeFrame(frame: StackFrame, bundle: ContextBundle, run: TraceRun): StackFrame | null {
  const file = frame.file.replaceAll("\\", "/");
  const name = basename(file);
  const unscoped = bundle.files.filter((s) => s.embedded_trace_ids.length === 0).map((s) => s.path);
  const embeddedMatches = bundle.files
    .filter(
      (s) =>
        s.frame_file === file &&
        (s.embedded_trace_ids.length === 0 || s.embedded_trace_ids.includes(traceId(run))),
    )
    .map((s) => s.path);
  const embedded = singlePath(embeddedMatches);
  const rel = relative(realPath(resolve(bundle.root)), realPath(resolve(frame.file)));
  const resolved =
    unscoped
      .filter((p) => endsWithPath(file, p))
      .sort((a, b) => b.length - a.length || byText(a, b))[0] ??
    embedded ??
    (file === name ? singlePath(unscoped.filter((p) => basename(p) === name)) : undefined) ??
    (rel === ".." || rel.startsWith("../")
      ? undefined
      : singlePath(unscoped.filter((p) => p.startsWith("embedded/") && basename(p) === name))) ??
    bundle.excluded_paths.find((p) => endsWithPath(file, p));
  return resolved === undefined ? null : safeFrame(frame, resolved);
}

export function codeLocations(failure: Failure, bundle: ContextBundle): CodeLocation[] {
  const stack =
    failure.action === null
      ? failure.frame
        ? [failure.frame]
        : []
      : [...failure.frames, ...ancestors(failure.action, failure.run).flatMap((p) => p.stack)];
  const result: CodeLocation[] = [];
  for (const frame of stack) {
    const located = relativeFrame(frame, bundle, failure.run);
    if (located === null) continue;
    const line = Math.max(1, located.line);
    if (result.some((item) => item.path === located.file && item.line === line)) continue;
    const src = bundle.files.find((s) => s.path === located.file);
    const reason =
      src === undefined
        ? "source excluded by --exclude or a hard denial; not retrieved"
        : src.origin === "embedded"
          ? "embedded source from trace; current repository file is unavailable"
          : located.line <= 0
            ? "trace captured this path but no valid source line; line 1 is a placeholder"
            : result.length === 0
              ? "first relevant failure stack frame"
              : "caller in failure stack";
    result.push(
      newCodeLocation({
        path: located.file,
        line,
        column: Math.max(0, located.column),
        reason,
      }),
    );
    if (result.length === 3) break;
  }
  if (result.length > 0) return result;
  const source = bundle.files
    .toSorted(
      (a, b) => (a.origin === "stack" ? 0 : 1) - (b.origin === "stack" ? 0 : 1) || byText(a.path, b.path),
    )
    .find(
      (s) =>
        (s.kind === "test" || s.kind === "source" || s.kind === "fixture") &&
        (s.embedded_trace_ids.length === 0 || s.embedded_trace_ids.includes(traceId(failure.run))),
    );
  return [
    source === undefined
      ? newCodeLocation({
          path: null,
          line: 1,
          reason: "trace did not capture a repository source frame",
        })
      : newCodeLocation({
          path: safePath(source.path),
          line: Math.max(1, source.start_line),
          reason: "closest retrieved source",
        }),
  ];
}

function addCandidate(
  candidates: Candidate[],
  score: number,
  kind: EvidenceKind,
  summary: string,
  trace: string,
  timestamp: number | null = null,
  location: StackFrame | null | undefined = null,
  meta: EvidenceMeta = {},
): void {
  const safe = truncateText(redactText(summary).trim(), 8_000);
  if (!safe) return;
  candidates.push({
    score,
    kind,
    summary: safe,
    trace,
    timestamp,
    location: location ? safeFrame(location) : null,
    meta,
  });
}

function selectSnapshot(
  run: TraceRun,
  options: SelectionOptions,
  action: Action,
  locator: [string, string, boolean] | null,
  payloads: readonly SnapshotPayload[],
): SnapshotPayload | undefined {
  if (
    options.category === "missing_authentication" &&
    options.failure.run === run &&
    action.call_id === options.failure.action?.call_id
  ) {
    const recency = byRecency(action);
    const current = payloads
      .filter(
        ({ snapshot }) =>
          withinFailureWindow(snapshot.timestamp, options.failure) &&
          sameFailurePage(snapshot.page_id, options.failure),
      )
      .sort((a, b) => recency(b.snapshot, a.snapshot))[0];
    if (current !== undefined && isLoginUrl(current.snapshot.frame_url)) return current;
  }
  if (locator !== null) {
    const exact = locator[2] || actionLocatorIsExact(action);
    return (
      payloads.find((p) => p.names.some((name) => locatorNameMatches(locator[1], name, { exact }))) ??
      payloads.find((p) => p.names.length > 0) ??
      payloads[0]
    );
  }
  return payloads[0];
}

function collectSnapshotCandidate(
  candidates: Candidate[],
  snapshots: SnapshotIndex,
  run: TraceRun,
  options: SelectionOptions,
  action: Action,
  callId: string,
  label: string,
  frame: StackFrame | null,
): void {
  const locator = requestedLocator([action.title, action.error, ...action.logs].filter(Boolean).join("\n"));
  const payloads: SnapshotPayload[] = [];
  for (const snapshot of snapshots.forAction(action)) {
    const text = snapshots.text(snapshot, 1_800);
    const [names, visibleText] = snapshots.semantics(snapshot, locator ? locator[0] : null);
    if (text || names.length > 0 || visibleText || isLoginUrl(snapshot.frame_url)) {
      payloads.push({ snapshot, text, names, visibleText });
    }
  }
  const selected = selectSnapshot(run, options, action, locator, payloads);
  if (selected === undefined) return;
  const markers = locator
    ? `; accessible_count[${locator[0]}]=${selected.names.length}` +
      `; accessible_names[${locator[0]}]=${JSON.stringify(selected.names.slice(0, 12))}`
    : "";
  const summary =
    `DOM near failed action; call_id=${callId}${markers}` +
    `; visible_text=${JSON.stringify(selected.visibleText)}` +
    `; url=${sanitizeUrl(selected.snapshot.frame_url)}` +
    `; excerpt=${selected.text}`;
  const meta: EvidenceMeta =
    locator !== null
      ? {
          callId: action.call_id,
          accessibleRole: locator[0],
          accessibleNames: selected.names,
          accessibleCount: selected.names.length,
          visibleText: selected.visibleText,
        }
      : { callId: action.call_id, visibleText: selected.visibleText };
  addCandidate(
    candidates,
    SCORE_DOM_SNAPSHOT,
    "dom_snapshot",
    summary,
    label,
    selected.snapshot.timestamp,
    frame,
    meta,
  );
}

function collectActionCandidates(
  candidates: Candidate[],
  bundle: ContextBundle,
  options: SelectionOptions,
  run: TraceRun,
  failedActions: readonly Action[],
  label: string,
): void {
  const snapshots = SnapshotIndex.build(run);
  for (const action of failedActions) {
    const top = failureFrames(action, run)[0];
    const frame = top === undefined ? null : relativeFrame(top, bundle, run);
    const callId = JSON.stringify(truncateText(action.call_id, 120));
    const scope = failureScope(action, run);
    const scopeText = scope !== action && scopeLabel(scope);
    const rawParams = sanitizeActionParams(action.method, action.params, {
      sensitive: actionIsSensitive(action),
    });
    const params = redactText(JSON.stringify(rawParams));
    const safeParams =
      params.length <= 1_200 ? params : `"<omitted: action params exceeded 1200 characters>"`;
    const actionLabel = scopeText ? `${actionName(action)} (in ${scopeText})` : actionName(action);
    const errorText = sanitizeActionText(action, action.error ?? "");
    addCandidate(
      candidates,
      SCORE_FAILED_ACTION,
      "failed_action",
      `call_id=${callId}; start_time=${action.start_time}; ${actionLabel} failed: ${errorText}; params=${safeParams}`,
      label,
      actionEnd(action),
      frame,
      { callId: action.call_id, startTime: action.start_time },
    );
    if (action.logs.length > 0) {
      const logSummary = action.logs
        .slice(-8)
        .map((line) => sanitizeActionText(action, line))
        .join(" | ");
      addCandidate(
        candidates,
        SCORE_ACTION_LOG,
        "action_log",
        `call_id=${callId}; ${logSummary}`,
        label,
        actionEnd(action),
        frame,
        { callId: action.call_id },
      );
    }
    collectSnapshotCandidate(candidates, snapshots, run, options, action, callId, label, frame);
  }
}

function collectNetworkCandidates(
  candidates: Candidate[],
  run: TraceRun,
  perRunLimit: number,
  label: string,
): void {
  const records = run.network
    .filter(
      (n) =>
        n.status >= 400 ||
        n.status <= 0 ||
        Boolean(n.failure) ||
        Boolean(n.redirected_to && isLoginUrl(n.redirected_to)),
    )
    .sort((a, b) => networkScore(b) - networkScore(a) || a.timestamp - b.timestamp || byText(a.url, b.url))
    .slice(0, perRunLimit);
  for (const record of records) {
    const safeUrl = sanitizeUrl(record.url);
    const failurePart = record.failure ? `; failure=${record.failure}` : "";
    const redirectPart = record.redirected_to ? `; redirected_to=${record.redirected_to}` : "";
    const summary =
      `${record.method} ${safeUrl} -> ${record.status} ${record.status_text}` +
      `${failurePart}${redirectPart}; type=${record.resource_type || "unknown"}; duration=${record.duration_ms}ms`;
    addCandidate(candidates, networkScore(record), "network_failure", summary, label, record.timestamp, null, {
      method: record.method,
      url: safeUrl,
      status: record.status,
      statusText: record.status_text,
      resourceType: record.resource_type,
      redirectedTo: record.redirected_to,
    });
  }
}

function collectConsoleCandidates(
  candidates: Candidate[],
  bundle: ContextBundle,
  options: SelectionOptions,
  run: TraceRun,
  perRunLimit: number,
  label: string,
): void {
  const records = run.console
    .filter(
      (c) =>
        (c.source === "page_error" || ["error", "warning"].includes(c.level.toLowerCase())) &&
        sameFailurePage(c.page_id, options.failure),
    )
    .sort(
      (a, b) =>
        Number(b.source === "page_error") - Number(a.source === "page_error") ||
        a.timestamp - b.timestamp ||
        byText(a.text, b.text),
    )
    .slice(0, perRunLimit);
  for (const record of records) {
    const isPageError = record.source === "page_error";
    const loc = record.location && relativeFrame(record.location, bundle, run);
    addCandidate(
      candidates,
      isPageError ? SCORE_PAGE_ERROR : SCORE_CONSOLE_ENTRY,
      isPageError ? "page_error" : "console",
      `${record.source}/${record.level}: ${record.text}`,
      label,
      record.timestamp,
      loc,
      isPageError ? { pageErrorText: redactText(record.text) } : {},
    );
  }
}

function collectPrecedingActionCandidates(
  candidates: Candidate[],
  bundle: ContextBundle,
  run: TraceRun,
  failedActions: readonly Action[],
  label: string,
): void {
  if (failedActions.length === 0) return;
  const failureStart = Math.min(...failedActions.map((a) => a.start_time));
  const preceding = run.actions
    .filter((a) => !a.error && a.end_time && a.end_time <= failureStart && a.group !== "configuration")
    .slice(-3);
  for (const action of preceding) {
    addCandidate(
      candidates,
      SCORE_PRECEDING_ACTION,
      "preceding_action",
      `Completed before failure: ${actionName(action)}`,
      label,
      action.end_time,
      action.stack[0] && relativeFrame(action.stack[0], bundle, run),
    );
  }
}

function collectRunCandidates(
  candidates: Candidate[],
  bundle: ContextBundle,
  options: SelectionOptions,
  perRunLimit: number,
  run: TraceRun,
): void {
  const label = traceLabel(run);
  const metadataSummary =
    `title=${JSON.stringify(run.title)}; Playwright=${run.playwright_version || "unknown"}` +
    `; trace schema=[${run.trace_versions.join(", ")}]; test timeout=${run.test_timeout_ms}`;
  addCandidate(candidates, SCORE_METADATA, "metadata", metadataSummary, label);

  const failedActions = failedLeafActions(run).sort(byActionTime).slice(0, perRunLimit);
  collectActionCandidates(candidates, bundle, options, run, failedActions, label);
  for (const error of run.errors.slice(0, perRunLimit)) {
    const loc = error.stack[0] && relativeFrame(error.stack[0], bundle, run);
    addCandidate(candidates, SCORE_TEST_ERROR, "test_error", error.message, label, null, loc);
  }
  collectNetworkCandidates(candidates, run, perRunLimit, label);
  collectConsoleCandidates(candidates, bundle, options, run, perRunLimit, label);
  collectPrecedingActionCandidates(candidates, bundle, run, failedActions, label);
}

function collectSourceCandidates(
  candidates: Candidate[],
  bundle: ContextBundle,
  orderedRuns: readonly TraceRun[],
): void {
  const sorted = bundle.files.toSorted(
    (a, b) => byText(a.path, b.path) || a.start_line - b.start_line || byText(a.kind, b.kind),
  );
  for (const source of sorted) {
    const loc = safeFrame(newStackFrame({ file: source.path, line: source.start_line, column: 0 }));
    const score =
      source.origin === "stack" || source.origin === "embedded"
        ? SCORE_STACK_SOURCE
        : SOURCE_SCORES[source.kind];
    const traces =
      source.embedded_trace_ids.length > 0
        ? orderedRuns.filter((r) => source.embedded_trace_ids.includes(traceId(r))).map(traceLabel)
        : ["repository"];
    const summary = `${source.path}:${source.start_line}-${source.end_line} (${source.reason})\n${source.content}`;
    for (const trace of traces) {
      addCandidate(candidates, score, "source", summary, trace, null, loc, {
        sourceOrigin: source.origin,
      });
    }
  }
}

function selectEvidence(
  candidates: readonly Candidate[],
  limits: EvidenceLimits,
  options: SelectionOptions,
): Evidence[] {
  const { category, failure, applyBudget = true } = options;
  const primaryLabel = traceLabel(failure.run);
  const failureSummary = truncateText(redactText(failure.message).trim(), 8_000);
  const isFailureRecord = (c: Candidate): boolean =>
    c.trace === primaryLabel &&
    (failure.action === null
      ? c.kind === "test_error" && c.summary === failureSummary
      : (c.kind === "failed_action" || c.kind === "action_log") &&
        c.meta.callId === failure.action.call_id);
  const selectionScore = (c: Candidate): number => {
    const base = c.kind === "dom_snapshot" && DOM_CATEGORIES.has(category) ? SCORE_DOM_MATCHED_CATEGORY : c.score;
    const inCausalWindow =
      CAUSAL_KINDS.has(c.kind) &&
      c.trace === primaryLabel &&
      c.timestamp !== null &&
      withinFailureWindow(c.timestamp, failure);
    return base + (inCausalWindow ? CAUSAL_WINDOW_BONUS : 0);
  };
  const minSourceScore = CONFIGURATION_CATEGORIES.has(category)
    ? MIN_CONFIG_SOURCE_SCORE
    : MIN_DEFAULT_SOURCE_SCORE;
  const ranked = candidates
    .filter((c) => c.kind !== "source" || c.score >= minSourceScore)
    .map((candidate) => ({
      candidate,
      rank: isFailureRecord(candidate) ? 0 : 1,
      score: selectionScore(candidate),
    }))
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        b.score - a.score ||
        byText(a.candidate.kind, b.candidate.kind) ||
        byText(a.candidate.trace, b.candidate.trace) ||
        (a.candidate.timestamp ?? Infinity) - (b.candidate.timestamp ?? Infinity) ||
        byText(a.candidate.summary, b.candidate.summary),
    );

  const result: Evidence[] = [];
  let [characters, tokens] = [0, 0];
  const seen = new Set<string>();
  for (const { candidate } of ranked) {
    const { kind, summary, trace, timestamp, location, meta } = candidate;
    const key = JSON.stringify([kind, summary, trace, timestamp, location?.file, location?.line]);
    if (seen.has(key)) continue;
    seen.add(key);
    const item = newEvidence({
      id: `E${String(result.length + 1).padStart(3, "0")}`,
      kind,
      summary: truncateText(summary, limits.max_item_characters),
      trace,
      timestamp,
      location,
    });
    if (applyBudget) {
      const serialized = JSON.stringify(item);
      const itemTokens = conservativeTokenCount(serialized);
      const overBudget =
        result.length >= limits.max_items ||
        characters + serialized.length > limits.max_characters ||
        tokens + itemTokens > limits.max_tokens;
      if (overBudget) continue;
      characters += serialized.length;
      tokens += itemTokens;
    }
    evidenceMetadata.set(item, meta);
    result.push(item);
  }
  return result;
}

export function buildEvidence(
  runs: readonly TraceRun[],
  bundle: ContextBundle,
  limits: EvidenceLimits,
  options: SelectionOptions,
): Evidence[] {
  const candidates: Candidate[] = [];
  const perRunLimit = Math.max(32, limits.max_items * 4);
  const orderedRuns = runs.toSorted(byRun);
  for (const run of orderedRuns) collectRunCandidates(candidates, bundle, options, perRunLimit, run);
  collectSourceCandidates(candidates, bundle, orderedRuns);
  for (const identity of flakyIdentities(orderedRuns)) {
    addCandidate(
      candidates,
      SCORE_RETRY_COMPARISON,
      "retry_comparison",
      `The same test ${JSON.stringify(identity[0])} has both passing and failing supplied traces.`,
      "multiple traces",
    );
  }
  return selectEvidence(candidates, limits, options);
}

function parseNetworkStatus(text: string): number | null {
  const raw = STATUS_RE.exec(text)?.[1];
  return raw === undefined ? null : Number(raw);
}

function isAllowedNetworkType(meta: EvidenceMeta | undefined): boolean {
  return WAITED_TYPES.has(meta?.resourceType ? meta.resourceType.toLowerCase() : null);
}

export function evidenceSupportsCategory(item: Evidence, category: DiagnosisCategory): boolean {
  const text = item.summary.toLowerCase();
  const meta = evidenceMetadata.get(item);
  const failingSource =
    item.kind === "source" &&
    (meta?.sourceOrigin !== undefined
      ? meta.sourceOrigin === "stack" || meta.sourceOrigin === "embedded"
      : text.includes("(failing trace stack") || text.includes("(embedded source from failing stack"));
  const hasLocator = text.includes("locator(") || text.includes("getby");
  const status =
    item.kind === "network_failure"
      ? meta?.status !== undefined
        ? meta.status
        : parseNetworkStatus(text)
      : null;
  const redirectedTo =
    item.kind === "network_failure"
      ? meta !== undefined
        ? (meta.redirectedTo ?? "")
        : (REDIRECT_RE.exec(item.summary)?.[1]?.replace(/;+$/u, "") ?? "")
      : "";
  const fallback =
    item.kind === "failed_action" || item.kind === "test_error" || item.kind === "metadata";

  const checks: Record<DiagnosisCategory, () => boolean> = {
    locator_not_found: () =>
      item.kind === "dom_snapshot" ||
      (FAILURE_KINDS.has(item.kind) && !isAmbiguousLocatorText(text) && isLocatorWaitText(text)) ||
      (failingSource && hasLocator),
    locator_ambiguous: () =>
      (FAILURE_KINDS.has(item.kind) &&
        (text.includes("strict mode violation") || /resolved to \p{Nd}+/u.test(text))) ||
      (failingSource && hasLocator),
    assertion_mismatch: () =>
      (FAILURE_KINDS.has(item.kind) && isAssertionText(text)) ||
      (failingSource &&
        (text.includes("expect(") || text.includes(".tohave") || text.includes(".tobe"))),
    actionability: () => FAILURE_KINDS.has(item.kind) && hasActionabilityPhrase(text),
    http_failure: () => status !== null && (status <= 0 || status >= 400),
    page_error: () => item.kind === "page_error",
    missing_authentication: () =>
      status === 401 ||
      status === 403 ||
      (item.kind === "network_failure" && isLoginUrl(redirectedTo)) ||
      ((FAILURE_KINDS.has(item.kind) || item.kind === "dom_snapshot") &&
        AUTH_TEXT_PHRASES.some((phrase) => text.includes(phrase))),
    navigation_failure: () =>
      FAILURE_KINDS.has(item.kind) &&
      ["navigation", "goto", "waitforurl", "net::"].some((phrase) => text.includes(phrase)),
    fixture_failure: () =>
      ((item.kind === "failed_action" || item.kind === "test_error") &&
        (FIXTURE_WORD_RE.test(text) || frameIsFixtureCode(item.location))) ||
      (failingSource && /fixture|global[-_.]?setup|\.setup\./u.test(text)),
    timeout: () => FAILURE_KINDS.has(item.kind) && isTimeoutText(text),
    flakiness: () => item.kind === "retry_comparison",
    missing_await: () => fallback,
    unknown: () => fallback,
  };
  return checks[category]();
}

function itemStartTime(item: Evidence): number {
  const start = evidenceMetadata.get(item)?.startTime;
  if (start !== undefined && start > 0) return start;
  return item.timestamp !== null && item.timestamp > 0 ? item.timestamp : Infinity;
}

function failureTextItemIsPrimary(
  item: Evidence,
  ledger: readonly Evidence[],
  failure: Failure,
): boolean {
  if (failure.action !== null) {
    return (
      item.trace === traceLabel(failure.run) &&
      item.kind !== "test_error" &&
      evidenceCallId(item) === failure.action.call_id
    );
  }
  const primary =
    ledger
      .filter((e) => e.kind === "failed_action" && e.trace === item.trace)
      .sort((a, b) => itemStartTime(a) - itemStartTime(b))[0] ?? null;
  if (item.kind === "failed_action") return primary === null || item.id === primary.id;
  if (item.kind === "action_log") {
    const itemCallId = evidenceCallId(item);
    const primaryCallId = primary ? evidenceCallId(primary) : null;
    if (itemCallId !== null && primaryCallId !== null) return itemCallId === primaryCallId;
    return (
      primary !== null &&
      item.timestamp === primary.timestamp &&
      (primary.location === null || item.location === null || stackFrameEquals(item.location, primary.location))
    );
  }
  if (primary !== null) return false;
  const firstError = ledger.find((c) => c.kind === "test_error" && c.trace === item.trace);
  return firstError === undefined || item.id === firstError.id;
}

export function evidenceSupportsCategoryInContext(
  item: Evidence,
  category: DiagnosisCategory,
  ledger: readonly Evidence[],
  failure: Failure,
): boolean {
  const primaryLabel = traceLabel(failure.run);
  const meta = evidenceMetadata.get(item);
  if (item.kind === "source" && item.trace !== "repository" && item.trace !== primaryLabel) {
    return false;
  }
  if (FAILURE_KINDS.has(item.kind) && !failureTextItemIsPrimary(item, ledger, failure)) {
    return false;
  }
  if (CAUSAL_KINDS.has(item.kind)) {
    const allowedType = item.kind !== "network_failure" || isAllowedNetworkType(meta);
    if (
      !allowedType ||
      item.timestamp === null ||
      item.timestamp <= 0 ||
      item.trace !== primaryLabel ||
      !withinFailureWindow(item.timestamp, failure)
    ) {
      return false;
    }
  }
  if (
    item.kind === "network_failure" &&
    (category === "http_failure" || category === "missing_authentication")
  ) {
    const url = meta?.url ?? /^\S+\s+(\S+)\s+->/u.exec(item.summary)?.[1];
    const record =
      url === undefined
        ? undefined
        : failure.run.network.find(
            (c) => sanitizeUrl(c.url) === sanitizeUrl(url) && c.timestamp === item.timestamp,
          );
    if (record === undefined || !networkRecordCorrelates(record, failure)) return false;
  }
  if (item.kind === "dom_snapshot" && category === "assertion_mismatch") {
    const received = unquote(assertionValues(failure.message)?.[1] ?? "");
    const visibleText = meta !== undefined ? (meta.visibleText ?? "") : domVisibleText(item.summary);
    return Boolean(received) && visibleText.includes(received);
  }
  if (item.kind === "dom_snapshot" && category === "locator_not_found") {
    const locator = requestedLocator(failure.message);
    return locator !== null && domAccessibleNames(item, locator[0]).length > 0;
  }
  return evidenceSupportsCategory(item, category);
}

export const hasPrimarySignal = (
  evidence: readonly Evidence[],
  category: DiagnosisCategory,
  ledger: readonly Evidence[],
  failure: Failure,
): boolean =>
  category === "unknown"
    ? evidence.length > 0
    : evidence.some(
        (item) =>
          (category === "missing_authentication" || !CONTEXTUAL_KINDS.has(item.kind)) &&
          evidenceSupportsCategoryInContext(item, category, ledger, failure),
      );

export const evidenceIds = (
  evidence: readonly Evidence[],
  category: DiagnosisCategory,
  failure: Failure,
): string[] =>
  evidence
    .filter((item) => evidenceSupportsCategoryInContext(item, category, evidence, failure))
    .map((item) => item.id)
    .slice(0, 5);
