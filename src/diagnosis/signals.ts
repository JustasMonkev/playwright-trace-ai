import { basename, dirname, relative } from "node:path";
import {
  actionIsSensitive,
  hasActionabilityPhrase,
  isAmbiguousLocatorText,
  REDACTED,
  redactText,
  sanitizeActionParams,
  sanitizeActionText,
  sanitizeUrl,
  sanitizeUrlLike,
  truncateText,
} from "../security/index.ts";
import {
  framePaths,
  identityKey,
  notFailed,
  runFailed,
  testIdentity,
  type TestIdentity,
} from "../trace/group.ts";
import {
  isJsonObject,
  traceId,
  type Action,
  type ConsoleRecord,
  type DiagnosisCategory,
  type DialogRecord,
  type FrameSnapshot,
  type NetworkRecord,
  type PageRecord,
  type StackFrame,
  type TraceRun,
} from "../types.ts";
import {
  ASSERTION_MATCHER_RE,
  assertionValues,
  AUTHENTICATION_PHRASES,
  byText,
  cleanFact,
  firstLine,
  host,
  isApiResource,
  isLoginUrl,
  isTimeoutText,
  NAVIGATION_METHODS,
  NOT_WORD_AFTER,
  NOT_WORD_BEFORE,
  PASSIVE_METHODS,
  safePath,
  sameSite,
  TEARDOWN_TITLES,
  unquote,
  WAITED_TYPES,
} from "./text.ts";

export type Failure = {
  run: TraceRun;
  action: Action | null;
  message: string;
  frame: StackFrame | null;
  scope: Action | null;
  frames: StackFrame[];
};

const GENERIC_SCOPE_TITLES = new Set(["after hooks", "before hooks", "worker cleanup"]);
const TRIGGER_CLASSES = new Set(["Frame", "Page", "ElementHandle", "Locator", "Keyboard"]);
const DIALOG_KINDS = new Set(["confirm", "prompt", "beforeunload"]);
const API_METHODS = new Set(["delete", "fetch", "get", "head", "patch", "post", "put"]);
const ABSOLUTE_URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/giu;
const PATH_CHARACTER = String.raw`a-z0-9._~!$&'()*+,;=:@%/-`;
const TEST_ENDED_RE = /: (?:test ended|target page, context or browser has been closed)/u;
const REFUSAL_STATUS_RE = /\b(?:401|403)\b/u;
const FIXTURE_TEXT_RE = new RegExp(
  `${NOT_WORD_BEFORE}(?:(?:before|after)(?:all|each)|` +
    `fixture${NOT_WORD_AFTER}[^\\n]*${NOT_WORD_BEFORE}failed)${NOT_WORD_AFTER}`,
  "u",
);
const traceLabels = new WeakMap<TraceRun, string>();

export const actionEnd = (action: Action | null): number =>
  action ? action.end_time || action.start_time : 0;

const actionStart = (action: Action): number =>
  action.start_time > 0 ? action.start_time : action.end_time > 0 ? action.end_time : Infinity;

export const byActionTime = (a: Action, b: Action): number =>
  actionStart(a) - actionStart(b) ||
  (a.end_time > 0 ? a.end_time : Infinity) - (b.end_time > 0 ? b.end_time : Infinity) ||
  byText(a.call_id, b.call_id);

export const byRun = (a: TraceRun, b: TraceRun): number =>
  byText(a.title ?? "", b.title ?? "") ||
  byText(framePaths(a)[0] ?? "", framePaths(b)[0] ?? "") ||
  byText(a.trace_path, b.trace_path);

export const frameIsFixtureCode = (frame: StackFrame | null): boolean =>
  frame !== null && /fixture|global[-_.]?setup|\.setup\.[cm]?[jt]sx?/iu.test(basename(frame.file));

export const isScopeStep = (action: Action): boolean =>
  action.method === "fixture" ||
  action.method === "hook" ||
  action.runner_category === "fixture" ||
  action.runner_category === "hook";

export const scopeLabel = (scope: Action | null): string | null =>
  scope?.title ? truncateText(redactText(scope.title).trim(), 120) || null : null;

const isPending = (record: NetworkRecord): boolean => record.status <= 0 && !record.failure;

const samePage = (first: string | null, second: string | null): boolean =>
  !first || !second || first === second;

export const sameFailurePage = (pageId: string | null, failure: Failure): boolean =>
  !failure.action?.page_id || pageId === failure.action.page_id;

const onFailingPage = (record: NetworkRecord, failure: Failure): boolean =>
  samePage(failure.action?.page_id ?? null, record.page_id);

export const stackFrameEquals = (a: StackFrame, b: StackFrame): boolean =>
  a.file === b.file && a.line === b.line && a.column === b.column && a.function === b.function;

export const isAssertionText = (text: string): boolean =>
  (text.includes("expected:") && (text.includes("received:") || text.includes("actual:"))) ||
  text.includes("expect(locator)") ||
  ASSERTION_MATCHER_RE.test(text);

export const isLocatorWaitText = (text: string): boolean =>
  text.includes("waiting for getby") ||
  text.includes("waiting for locator") ||
  ((text.includes("locator.") || text.includes("getbyrole(")) && isTimeoutText(text));

export const withinFailureWindow = (timestamp: number, failure: Failure): boolean =>
  failure.action !== null &&
  timestamp > 0 &&
  failure.action.start_time - 30_000 <= timestamp &&
  timestamp <= actionEnd(failure.action) + 1_000;

export const newFailure = (
  init: Omit<Failure, "scope" | "frames"> & { scope?: Action | null; frames?: readonly StackFrame[] },
): Failure => ({
  ...init,
  scope: init.scope ?? null,
  frames: [...(init.frames ?? [])],
});

function perFailure<T>(fn: (failure: Failure) => T): (failure: Failure) => T {
  const cache = new WeakMap<Failure, { value: T }>();
  return (failure) => {
    const existing = cache.get(failure);
    if (existing !== undefined) return existing.value;
    const entry = { value: fn(failure) };
    cache.set(failure, entry);
    return entry.value;
  };
}

export function byRecency(action: Action): (a: FrameSnapshot, b: FrameSnapshot) => number {
  const names = [action.before_snapshot, action.input_snapshot, action.after_snapshot];
  const phase = (snapshot: FrameSnapshot): number =>
    snapshot.name ? names.lastIndexOf(snapshot.name) + 1 : 0;
  return (a, b) =>
    phase(a) - phase(b) || a.timestamp - b.timestamp || byText(a.name ?? "", b.name ?? "");
}

export function ancestors(action: Action, run: TraceRun): Action[] {
  const byId = new Map(run.actions.map((item) => [item.call_id, item]));
  const result: Action[] = [];
  const seen = new Set([action.call_id]);
  let parent = action.parent_id ? byId.get(action.parent_id) : undefined;
  while (parent !== undefined && !seen.has(parent.call_id)) {
    seen.add(parent.call_id);
    result.push(parent);
    parent = parent.parent_id ? byId.get(parent.parent_id) : undefined;
  }
  return result;
}

export function failedLeafActions(run: TraceRun): Action[] {
  const failed = run.actions.filter((action) => action.error);
  const containers = new Set<string>();
  for (const action of failed) {
    const headline = firstLine(action.error ?? "");
    for (const parent of ancestors(action, run)) {
      if (firstLine(parent.error ?? "") === headline) containers.add(parent.call_id);
    }
  }
  const leaves = failed.filter((action) => !containers.has(action.call_id));
  return leaves.length > 0 ? leaves : failed;
}

export function failureScope(action: Action, run: TraceRun): Action | null {
  const scopes = [action, ...ancestors(action, run)].filter(isScopeStep);
  const specific = scopes.find(
    (step) => !GENERIC_SCOPE_TITLES.has((step.title ?? "").trim().toLowerCase()),
  );
  return specific ?? scopes[0] ?? null;
}

export const inTeardown = (action: Action, run: TraceRun): boolean =>
  [action, ...ancestors(action, run)].some((step) => TEARDOWN_TITLES.test(step.title ?? ""));

export function failureFrames(action: Action, run: TraceRun): StackFrame[] {
  if (!isScopeStep(action) || !action.error) return [...action.stack];
  const headline = firstLine(action.error);
  const thrown = run.errors.find(
    (error) => error.stack.length > 0 && headline && error.message.trim().startsWith(headline),
  );
  if (thrown === undefined) return [...action.stack];
  const extra = action.stack.filter(
    (frame) => !thrown.stack.some((existing) => stackFrameEquals(existing, frame)),
  );
  return [...thrown.stack, ...extra];
}

export function traceLabel(run: TraceRun): string {
  const existing = traceLabels.get(run);
  if (existing !== undefined) return existing;
  const suffix = `#${traceId(run)}`;
  const rel = safePath(relative(dirname(dirname(run.trace_path)), run.trace_path));
  const label = truncateText(rel, 240 - suffix.length, { redact: false }) + suffix;
  traceLabels.set(run, label);
  return label;
}

export function firstFailure(runs: readonly TraceRun[]): Failure {
  for (const run of runs.toSorted(byRun)) {
    const action = failedLeafActions(run).sort(byActionTime)[0];
    if (action !== undefined) {
      const frames = failureFrames(action, run);
      const message = [action.title, action.error, ...action.logs.slice(-8)]
        .filter((value): value is string => Boolean(value))
        .map((value) => sanitizeActionText(action, value))
        .join("\n");
      return newFailure({
        run,
        action,
        message,
        frame: frames[0] ?? null,
        scope: failureScope(action, run),
        frames,
      });
    }
    const error = run.errors[0];
    if (error !== undefined) {
      return newFailure({
        run,
        action: null,
        message: error.message,
        frame: error.stack[0] ?? null,
      });
    }
  }
  throw notFailed();
}

export function flakyIdentities(runs: readonly TraceRun[]): TestIdentity[] {
  const groups = new Map<string, { identity: TestIdentity; failed: boolean[] }>();
  for (const run of runs) {
    const identity = testIdentity(run);
    if (identity === null) continue;
    const key = identityKey(identity);
    const group = groups.get(key) ?? { identity, failed: [] };
    group.failed.push(runFailed(run));
    groups.set(key, group);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => byText(a, b))
    .filter(([, { failed }]) => failed.length > 1 && failed.some(Boolean) && !failed.every(Boolean))
    .map(([, { identity }]) => identity);
}

const priorSamePageActions = (action: Action, run: TraceRun): Action[] =>
  run.actions.filter(
    (candidate) =>
      candidate.start_time > 0 &&
      candidate.start_time <= action.start_time &&
      samePage(action.page_id, candidate.page_id),
  );

const actionSnapshots = (action: Action, run: TraceRun): FrameSnapshot[] => {
  const names = new Set(
    [action.before_snapshot, action.input_snapshot, action.after_snapshot].filter(
      (name): name is string => name !== null,
    ),
  );
  return run.snapshots.filter(
    (snapshot) => snapshot.call_id === action.call_id || (snapshot.name !== null && names.has(snapshot.name)),
  );
};

export function loginPageWasUnexpected(action: Action, run: TraceRun): boolean {
  const hadAuthDocument = run.network.some(
    (record) =>
      record.resource_type === "document" &&
      record.timestamp <= actionEnd(action) &&
      (record.status === 401 ||
        record.status === 403 ||
        (record.redirected_to !== null && isLoginUrl(record.redirected_to))),
  );
  if (hadAuthDocument) return true;
  const previous = priorSamePageActions(action, run)
    .filter((candidate) => candidate.call_id !== action.call_id)
    .sort((a, b) => b.start_time - a.start_time);
  for (const prev of previous) {
    if (prev.method.toLowerCase() === "goto") {
      return !(typeof prev.params["url"] === "string" && isLoginUrl(prev.params["url"]));
    }
    const navigatedToLogin = prev.logs.some((line) =>
      isLoginUrl(/navigated to "([^"]+)"/u.exec(line)?.[1] ?? ""),
    );
    if (navigatedToLogin) return false;
  }
  return true;
}

export const contentNeverAppeared = perFailure((failure: Failure): boolean => {
  const action = failure.action;
  if (action === null || NAVIGATION_METHODS.has(action.method.toLowerCase())) return false;
  const text = failure.message.toLowerCase();
  if (isAmbiguousLocatorText(text)) return false;
  if (text.includes("element(s) not found")) return true;
  const values = assertionValues(failure.message);
  if (values !== null) return unquote(values[1]) === "";
  const waitedForLocator = text.includes("waiting for locator") || text.includes("waiting for getby");
  const resolved =
    action.logs.join("\n").toLowerCase().includes("locator resolved to") ||
    text.includes("locator resolved to");
  return waitedForLocator && !resolved;
});

const navigationStart = perFailure((failure: Failure): number => {
  if (failure.action === null) return 0;
  const starts = priorSamePageActions(failure.action, failure.run)
    .filter((candidate) => candidate.method.toLowerCase() === "goto")
    .map((candidate) => candidate.start_time);
  return Math.max(0, ...starts);
});

const triggerStart = perFailure((failure: Failure): number => {
  const action = failure.action;
  if (action === null) return 0;
  const starts = priorSamePageActions(action, failure.run)
    .filter(
      (candidate) =>
        !PASSIVE_METHODS.has(candidate.method.toLowerCase()) &&
        TRIGGER_CLASSES.has(candidate.class_name) &&
        candidate.call_id !== action.call_id,
    )
    .map((candidate) => candidate.start_time);
  return starts.length > 0 ? Math.max(...starts) : navigationStart(failure);
});

export const windowPageErrors = (failure: Failure): ConsoleRecord[] =>
  failure.run.console.filter(
    (record) =>
      record.source === "page_error" &&
      withinFailureWindow(record.timestamp, failure) &&
      sameFailurePage(record.page_id, failure),
  );

export const contentPageErrors = (failure: Failure): ConsoleRecord[] =>
  contentNeverAppeared(failure)
    ? windowPageErrors(failure).filter((record) => record.timestamp >= navigationStart(failure))
    : [];

const mainFrameId = perFailure((failure: Failure): string | null => {
  const pageId = failure.action?.page_id;
  if (!pageId) return null;
  let first: FrameSnapshot | null = null;
  for (const snapshot of failure.run.snapshots) {
    if (
      snapshot.page_id === pageId &&
      snapshot.frame_id &&
      (first === null || snapshot.timestamp < first.timestamp)
    ) {
      first = snapshot;
    }
  }
  return first?.frame_id ?? null;
});

export function snapshotUrl(failure: Failure): string | null {
  if (failure.action === null) return null;
  const main = mainFrameId(failure);
  const last = actionSnapshots(failure.action, failure.run)
    .filter((s) => s.frame_url && !s.frame_url.startsWith("about:") && (!main || s.frame_id === main))
    .at(-1);
  return last !== undefined ? cleanFact(sanitizeUrlLike(last.frame_url), 160) : null;
}

export function childFrameUrls(failure: Failure): string[] {
  const main = mainFrameId(failure);
  if (failure.action === null || !main) return [];
  const urls = failure.run.snapshots
    .filter(
      (s) =>
        s.call_id === failure.action?.call_id &&
        s.frame_id &&
        s.frame_id !== main &&
        s.frame_url &&
        !s.frame_url.startsWith("about:"),
    )
    .map((s) => cleanFact(sanitizeUrlLike(s.frame_url), 120));
  return [...new Set(urls)];
}

export const pageHost = perFailure((failure: Failure): string => {
  const url = snapshotUrl(failure);
  if (url) return host(url);
  const action = failure.action;
  if (action === null) return "";
  const docs = failure.run.network
    .filter(
      (record) =>
        record.resource_type === "document" &&
        record.timestamp > 0 &&
        record.timestamp <= actionEnd(action) &&
        samePage(action.page_id, record.page_id),
    )
    .sort((a, b) => a.timestamp - b.timestamp);
  const chosen = docs.find((record) => record.timestamp >= navigationStart(failure)) ?? docs[0];
  return chosen ? host(chosen.url) : "";
});

export const corsBlocked = (record: NetworkRecord, run: TraceRun): boolean => {
  const url = sanitizeUrlLike(record.url);
  return run.console.some(
    (entry) =>
      entry.source === "browser" &&
      Math.abs(entry.timestamp - record.timestamp) <= 5_000 &&
      entry.text.toLowerCase().includes("cors policy") &&
      entry.text.includes(url),
  );
};

const isFailedWindowRequest = (
  record: NetworkRecord,
  failure: Failure,
  allowEmptyHost: boolean,
): boolean => {
  const currentHost = pageHost(failure);
  const hostAllowed =
    (!currentHost && allowEmptyHost) ||
    Boolean(
      currentHost &&
        (sameSite(host(record.url), currentHost) ||
          (record.status <= 0 && corsBlocked(record, failure.run))),
    );
  return (
    withinFailureWindow(record.timestamp, failure) &&
    !isPending(record) &&
    onFailingPage(record, failure) &&
    hostAllowed
  );
};

export const isTriggeredRequestFailure = (record: NetworkRecord, failure: Failure): boolean =>
  failure.action !== null &&
  PASSIVE_METHODS.has(failure.action.method.toLowerCase()) &&
  isApiResource(record.resource_type) &&
  (record.status <= 0 || (record.status >= 400 && record.status !== 404)) &&
  record.timestamp >= triggerStart(failure) &&
  record.timestamp <= actionEnd(failure.action) &&
  isFailedWindowRequest(record, failure, false);

export const isContentDependency = (record: NetworkRecord, failure: Failure): boolean => {
  const failingStatus = isApiResource(record.resource_type)
    ? record.status >= 500 || record.status <= 0 || record.status === 401 || record.status === 403
    : record.resource_type === "document" && (record.status >= 400 || record.status <= 0);
  return (
    record.timestamp >= navigationStart(failure) &&
    failingStatus &&
    contentNeverAppeared(failure) &&
    isFailedWindowRequest(record, failure, true)
  );
};

export const closedPopup = perFailure((failure: Failure): PageRecord | null => {
  const action = failure.action;
  if (action === null) return null;
  const error = (action.error ?? "").toLowerCase();
  const pageLess =
    !action.page_id && (error.includes("received: undefined") || error.includes("has been closed"));
  return (
    failure.run.pages.find(
      (page) =>
        page.opener_page_id &&
        page.closed_at !== null &&
        page.closed_at <= actionEnd(action) &&
        (action.page_id === page.page_id || (pageLess && page.closed_at >= triggerStart(failure))),
    ) ?? null
  );
});

export const popupOpenedDuring = (failure: Failure): PageRecord | null => {
  const action = failure.action;
  if (!action?.page_id) return null;
  return (
    failure.run.pages.find(
      (page) =>
        page.opener_page_id === action.page_id &&
        triggerStart(failure) <= page.opened_at &&
        page.opened_at <= actionEnd(action),
    ) ?? null
  );
};

export const loginRedirect = perFailure((failure: Failure): NetworkRecord | null => {
  const action = failure.action;
  if (action === null) return null;
  const [start, end] = [navigationStart(failure), actionEnd(action)];
  const docs = failure.run.network.filter(
    (record) => record.resource_type === "document" && samePage(action.page_id, record.page_id),
  );
  return (
    docs.find(
      (record) =>
        isLoginUrl(record.redirected_to ?? "") &&
        !isLoginUrl(record.url) &&
        withinFailureWindow(record.timestamp, failure) &&
        start <= record.timestamp &&
        record.timestamp <= end &&
        !docs.some(
          (later) =>
            record.timestamp < later.timestamp &&
            later.timestamp <= end &&
            later.status >= 200 &&
            later.status < 300 &&
            !isLoginUrl(later.url),
        ),
    ) ?? null
  );
});

export const pendingRequests = perFailure((failure: Failure): NetworkRecord[] => {
  const action = failure.action;
  if (action === null) return [];
  return failure.run.network.filter(
    (record) =>
      isPending(record) &&
      isApiResource(record.resource_type) &&
      triggerStart(failure) <= record.timestamp &&
      record.timestamp <= actionEnd(action) &&
      onFailingPage(record, failure),
  );
});

export const pendingContentRequest = (failure: Failure): NetworkRecord | null => {
  if (failure.action?.method.toLowerCase() !== "expect" || !contentNeverAppeared(failure)) {
    return null;
  }
  const currentHost = pageHost(failure);
  return pendingRequests(failure).find((r) => currentHost && sameSite(host(r.url), currentHost)) ?? null;
};

export const autoDismissedDialog = (failure: Failure): DialogRecord | null => {
  const action = failure.action;
  if (action === null) return null;
  return (
    failure.run.dialogs.find(
      (dialog) =>
        DIALOG_KINDS.has(dialog.kind) &&
        triggerStart(failure) <= dialog.timestamp &&
        dialog.timestamp < action.start_time &&
        samePage(action.page_id, dialog.page_id) &&
        !failure.run.actions.some(
          (candidate) => candidate.class_name === "Dialog" && candidate.start_time >= dialog.timestamp,
        ),
    ) ?? null
  );
};

const isApiRequest = (action: Action): boolean =>
  action.class_name.toLowerCase().includes("request") && API_METHODS.has(action.method.toLowerCase());

function requestHttpMethod(action: Action): string {
  const method = action.method.toLowerCase();
  if (method !== "fetch") return method;
  const configured =
    action.params["method"] ??
    (isJsonObject(action.params["options"]) ? action.params["options"]["method"] : undefined);
  return typeof configured === "string" ? configured.toLowerCase() : "get";
}

function requestUrlMatches(requested: string, url: string): boolean {
  const safe = sanitizeUrlLike(url);
  if (requested.includes("://")) {
    return sanitizeUrlLike(requested).split("?")[0] === safe.split("?")[0];
  }
  const path = safe.includes("://") ? (URL.parse(safe)?.pathname ?? "") : (safe.split("?")[0] ?? "");
  const wanted = requested.split("?")[0] ?? "";
  return Boolean(wanted) && (path === wanted || path.endsWith(`/${wanted.replace(/^\/+/u, "")}`));
}

export const apiResponseDependency = perFailure((failure: Failure): NetworkRecord | null => {
  const action = failure.action;
  const text = failure.message.toLowerCase();
  const checksResponse =
    text.includes("expect(received)") ||
    text.includes("expect(response)") ||
    text.includes("tobeok");
  if (action?.method.toLowerCase() !== "expect" || !checksResponse) return null;
  const request = failure.run.actions
    .filter(
      (candidate) =>
        isApiRequest(candidate) &&
        candidate.method.toLowerCase() !== "head" &&
        candidate.start_time > 0 &&
        candidate.start_time <= action.start_time,
    )
    .sort((a, b) => b.start_time - a.start_time)[0];
  if (request === undefined || !withinFailureWindow(request.start_time, failure)) return null;
  const hasInterveningExpect = failure.run.actions.some(
    (candidate) =>
      candidate.method.toLowerCase() === "expect" &&
      candidate !== action &&
      request.start_time < candidate.start_time &&
      candidate.start_time < action.start_time,
  );
  if (hasInterveningExpect) return null;
  const statusMatch = request.logs
    .map((line) => /^\s*←\s*(\d{3})(?![\p{L}\p{N}_])/u.exec(line))
    .find(Boolean);
  const status = Number(statusMatch?.[1] ?? 0);
  if (status < 400) return null;
  const target = request.params["url"];
  const requestEnd = request.end_time || action.start_time;
  return (
    failure.run.network.find(
      (record) =>
        record.status === status &&
        (record.resource_type === null || isApiResource(record.resource_type)) &&
        request.start_time - 1 <= record.timestamp &&
        record.timestamp <= requestEnd + 1 &&
        record.method.toLowerCase() === requestHttpMethod(request) &&
        (typeof target !== "string" || requestUrlMatches(target, record.url)),
    ) ?? null
  );
});

function urlMatchesContext(value: string, context: string): boolean {
  const keyOf = (raw: string): string | null => {
    const safeUrl = sanitizeUrl(raw);
    const parsed = safeUrl === REDACTED ? null : URL.parse(safeUrl);
    return parsed ? `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}` : null;
  };
  const key = keyOf(value);
  if (key === null) return false;
  for (const match of context.matchAll(ABSOLUTE_URL_RE)) {
    if (keyOf(match[0].replace(/[.,;:!)\]}]+$/u, "")) === key) return true;
  }
  const pathname = URL.parse(sanitizeUrl(value))?.pathname ?? "";
  if (pathname.length <= 1) return false;
  const pathRe = new RegExp(
    `(?<![${PATH_CHARACTER}])${RegExp.escape(pathname)}(?![${PATH_CHARACTER}])`,
    "u",
  );
  return pathRe.test(context.replace(ABSOLUTE_URL_RE, " "));
}

export function networkRecordCorrelates(record: NetworkRecord, failure: Failure): boolean {
  const action = failure.action;
  if (action === null) return false;
  const directCorrelation =
    isContentDependency(record, failure) ||
    isTriggeredRequestFailure(record, failure) ||
    record === apiResponseDependency(failure) ||
    record === loginRedirect(failure) ||
    (record.resource_type === "document" && NAVIGATION_METHODS.has(action.method.toLowerCase()));
  if (directCorrelation) return true;
  if (isApiRequest(action) && record.method.toLowerCase() !== requestHttpMethod(action)) {
    return false;
  }
  const safeParams = sanitizeActionParams(action.method, action.params, {
    sensitive: actionIsSensitive(action),
  });
  const context = `${failure.message}\n${JSON.stringify(safeParams)}`;
  const methodRe = new RegExp(
    `(?<![a-z0-9/=_-])${RegExp.escape(record.method)}(?![a-z0-9/=_-])`,
    "iu",
  );
  return urlMatchesContext(record.url, context) && methodRe.test(context);
}

function landedOnUnexpectedLogin(failure: Failure): boolean {
  const action = failure.action;
  if (action === null || NAVIGATION_METHODS.has(action.method.toLowerCase())) return false;
  const recency = byRecency(action);
  const current = actionSnapshots(action, failure.run)
    .filter((s) => withinFailureWindow(s.timestamp, failure) && sameFailurePage(s.page_id, failure))
    .sort((a, b) => recency(b, a))[0];
  return (
    current !== undefined &&
    isLoginUrl(current.frame_url) &&
    loginPageWasUnexpected(action, failure.run)
  );
}

function isMissingAwait(action: Action | null, text: string, run: TraceRun): boolean {
  if (action === null || !TEST_ENDED_RE.test(text)) return false;
  return run.actions.some(
    (step) =>
      step.title === "After Hooks" &&
      step.start_time >= action.start_time &&
      step.start_time <= action.end_time,
  );
}

function isFixtureFailure(action: Action | null, title: string, text: string, failure: Failure): boolean {
  return (
    (action !== null && (isScopeStep(action) || title.includes("fixture") || title.includes("hook"))) ||
    FIXTURE_TEXT_RE.test(text) ||
    frameIsFixtureCode(failure.frame) ||
    failure.scope !== null
  );
}

// Ordered by causal precedence: flakiness/missing-await, then auth/network/page errors before symptoms.
export function classify(
  runs: readonly TraceRun[],
  failure: Failure,
): [DiagnosisCategory, number] {
  if (flakyIdentities(runs).length > 0) return ["flakiness", 0.98];
  const action = failure.action;
  const text = failure.message.toLowerCase();
  if (isMissingAwait(action, text, failure.run)) return ["missing_await", 0.8];

  const timesOut = isTimeoutText(text);
  const relevantNetwork = failure.run.network.filter(
    (r) => withinFailureWindow(r.timestamp, failure) && WAITED_TYPES.has(r.resource_type),
  );
  const correlatedNetwork = relevantNetwork.filter((r) => networkRecordCorrelates(r, failure));
  const assertionMismatch = isAssertionText(text);
  const refused = correlatedNetwork.filter((r) => r.status === 401 || r.status === 403);
  const firstRefusal = Math.min(...refused.map((r) => r.timestamp));
  const pageErrors = windowPageErrors(failure);
  const title = action?.title?.toLowerCase() ?? "";

  if (pageErrors.some((r) => !REFUSAL_STATUS_RE.test(r.text) && r.timestamp >= firstRefusal)) {
    return ["page_error", 0.85];
  }
  if (refused.some((r) => r.status === 401) || landedOnUnexpectedLogin(failure)) {
    return ["missing_authentication", 0.95];
  }
  if (refused.length > 0) return ["http_failure", 0.9];
  if (loginRedirect(failure) !== null && (!assertionMismatch || contentNeverAppeared(failure))) {
    return ["missing_authentication", 0.9];
  }
  if (closedPopup(failure) !== null) return ["unknown", 0.7];
  if (relevantNetwork.some((r) => isContentDependency(r, failure))) return ["http_failure", 0.86];
  if (apiResponseDependency(failure) !== null) return ["http_failure", 0.88];
  if (failure.run.network.some((r) => isTriggeredRequestFailure(r, failure))) {
    return ["http_failure", 0.82];
  }
  if (contentPageErrors(failure).length > 0) return ["page_error", 0.85];
  if (pendingContentRequest(failure) !== null) return ["timeout", 0.72];
  if (assertionMismatch) return ["assertion_mismatch", 0.98];
  if (AUTHENTICATION_PHRASES.some((phrase) => text.includes(phrase))) {
    return ["missing_authentication", 0.95];
  }
  if (
    action !== null &&
    NAVIGATION_METHODS.has(action.method.toLowerCase()) &&
    (timesOut || text.includes("navigation") || text.includes("net::"))
  ) {
    return ["navigation_failure", 0.96];
  }
  if (isAmbiguousLocatorText(text)) return ["locator_ambiguous", 0.98];
  if (hasActionabilityPhrase(text)) return ["actionability", 0.95];
  if (isFixtureFailure(action, title, text, failure)) return ["fixture_failure", 0.92];
  if (isLocatorWaitText(text)) return ["locator_not_found", 0.94];
  if (correlatedNetwork.some((r) => r.status >= 500 || r.status <= 0)) return ["http_failure", 0.91];
  if (pageErrors.length > 0) return ["page_error", 0.9];
  if (timesOut) return ["timeout", 0.78];
  if (correlatedNetwork.some((r) => r.status >= 400 || r.status <= 0)) return ["http_failure", 0.8];
  return ["unknown", 0.4];
}
