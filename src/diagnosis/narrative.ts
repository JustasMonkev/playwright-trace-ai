import {
  actionIsSensitive,
  redactText,
  sanitizeActionText,
  sanitizeUrl,
  sanitizeUrlLike,
  truncateText,
} from "../security/index.ts";
import { runFailed } from "../trace/group.ts";
import type {
  Action,
  ContextBundle,
  DiagnosisCategory,
  Evidence,
  NetworkRecord,
  TraceRun,
} from "../types.ts";
import {
  domAccessibleCount,
  domAccessibleNames,
  evidenceCallId,
  evidenceMeta,
  evidenceSupportsCategoryInContext,
} from "./evidence.ts";
import {
  apiResponseDependency,
  autoDismissedDialog,
  childFrameUrls,
  classify,
  closedPopup,
  contentNeverAppeared,
  contentPageErrors,
  corsBlocked,
  failedLeafActions,
  inTeardown,
  isScopeStep,
  loginRedirect,
  networkRecordCorrelates,
  newFailure,
  pendingContentRequest,
  pendingRequests,
  popupOpenedDuring,
  scopeLabel,
  snapshotUrl,
  traceLabel,
  windowPageErrors,
  withinFailureWindow,
  type Failure,
} from "./signals.ts";
import {
  actionLocatorIsExact,
  actionVerb,
  assertionValues,
  assertionWaitNote,
  cleanFact,
  diffAwareExcerpt,
  displayValue,
  firstLocator,
  headline,
  isApiResource,
  isTimeoutText,
  locatorNameMatches,
  lowerFirst,
  matcherCall,
  netloc,
  PASSIVE_METHODS,
  PRIMARY_SUMMARIES,
  requestedLocator,
  routeGlobMatches,
  sentence,
  TIMEOUT_MS_RE,
  timeoutNote,
  trimDots,
  urlPath,
  WAITED_TYPES,
  WHITESPACE_RUN_RE,
} from "./text.ts";

export type NarrativeResult = {
  summary: string | null;
  nextStep: string | null;
  hasPhaseNote: boolean;
};

type NarrativeContext = {
  category: DiagnosisCategory;
  failure: Failure;
  evidence: Evidence[];
  bundle: ContextBundle;
  title: string;
  error: string;
  combined: string;
  target: string | null;
  step: string;
  verb: string;
};

type LocatorComparison =
  | { kind: "compatible"; summary: string }
  | { kind: "single_candidate"; summary: string; role: string; requested: string; observed: string }
  | { kind: "multiple_candidates"; summary: string; role: string; requested: string }
  | { kind: "unreliable_snapshot"; summary: string }
  | { kind: "no_snapshot"; summary: string };

const result = (
  summary: string | null,
  nextStep: string | null,
  hasPhaseNote = false,
): NarrativeResult => ({ summary, nextStep, hasPhaseNote });

const EMPTY_NARRATIVE: NarrativeResult = result(null, null);

const WAITING_FOR_RE =
  /(?<=^|\n)\s*(?:-\s*)?waiting for ((?:locator|getBy[A-Za-z]+|frameLocator|internal:)[^\n]*?)\s*(?=\n|$)/gu;
const LOCATOR_LABEL_RE = /(?<=^|\n)\s*Locator:\s*(\S[^\n]*?)\s*(?=\n|$)/u;
const JS_ERROR_RE = /(?<![\p{L}\p{N}_])((?:Type|Reference|Syntax|Range|URI|Eval)?Error): ([^\n]+)/u;
const EXPECTED_LABEL_RE = /(?<=^|\n)\s*Expected:\s*(\S[^\n]*?)\s*(?=\n|$)/u;
const ELEMENT_COUNT_RE = /resolved to (\p{Nd}+) elements/u;
const AKA_RE = /(?<![\p{L}\p{N}_])aka (\S[^\n]*?)\s*(?=\n|$)/u;
const INTERCEPT_RE = /(<[^\n]*?>)(?: from <[^\n]*?> subtree)? intercepts pointer events/gu;
const RESOLVED_TO_RE = /locator resolved to (<[^\n]*>)\s*(?=\n|$)/u;
const NAVIGATING_TO_RE = /navigating to "([^"]+)"(?:, waiting until "([^"]+)")?/u;
const NET_ERROR_RE = /(?<![\p{L}\p{N}_])net::(ERR_[A-Z_]+)/u;
const TEST_TIMEOUT_MS_RE = /(?<![\p{L}\p{N}_])Test timeout of (\p{Nd}+)ms exceeded/u;
const WAITING_FOR_EVENT_RE = /(?<=^|\n)\s*(?:-\s*)?waiting for (response|request) (\S+)\s*(?=\n|$)/u;

const MISSING_SNAPSHOT: NarrativeResult = result(
  "toHaveScreenshot has no baseline image yet, so Playwright saved the actual screenshot instead of comparing it.",
  "Run npx playwright test --update-snapshots once, review the new baseline image, and commit it.",
);

const ACTIONABILITY_EXPLANATIONS: ReadonlyArray<readonly [string, string, string]> = [
  [
    "not a checkbox or radio button",
    "the element is not a checkbox or radio button",
    "Point {verb} at the checkbox or radio input itself, e.g. getByRole('checkbox', { name: ... }).",
  ],
  [
    "did not find some options",
    "the <select> has no option matching the requested value",
    "Select a value or label the <select> actually offers, or fix the data that populates its options.",
  ],
  [
    "not a <select> element",
    "the element is not a <select>",
    "Point {verb} at the <select> element itself.",
  ],
  [
    "not an <input>",
    "the element is not an input, textarea, or contenteditable element",
    "Point {verb} at the actual form field, e.g. getByLabel(...) or getByRole('textbox').",
  ],
  [
    "cannot type text into",
    "the input type does not accept typed text",
    "Use the matching API for this input type (setInputFiles, selectOption, or check).",
  ],
  [
    "not editable",
    "the element is not editable (readonly or disabled)",
    "Target an editable field, or perform the step that makes {target} editable before {verb}.",
  ],
  [
    "not enabled",
    "the element was still disabled when Playwright gave up",
    "Perform the step that enables {target} before acting on it.",
  ],
  [
    "not visible",
    "the element was never visible",
    "Make {target} visible before acting (open its menu, tab, or dialog), or target the visible copy of it.",
  ],
  [
    "not stable",
    "the element kept moving (animation or layout shift)",
    "Wait for the animation to finish, or disable animations for tests.",
  ],
  [
    "outside of the viewport",
    "the element is outside the viewport and could not be scrolled into view",
    "Check the layout around {target}; a fixed-size container may be clipping it.",
  ],
  [
    "element is detached",
    "the element was re-rendered and detached from the DOM during the action",
    "Wait for the UI to settle before acting, so {target} is not re-rendered mid-action.",
  ],
];

const NET_REASONS: Readonly<Record<string, readonly [string, string]>> = {
  ERR_CONNECTION_REFUSED: [
    "the connection was refused (nothing was listening at that address)",
    "Start the app server before the tests (e.g. webServer in playwright.config), or fix the host and port in {url}.",
  ],
  ERR_NAME_NOT_RESOLVED: [
    "the host name could not be resolved",
    "Fix the host name in the URL or baseURL, or the test environment's DNS.",
  ],
  ERR_TOO_MANY_REDIRECTS: [
    "the server redirected in a loop",
    "Fix the redirect loop at {url}; check the server's redirect rules and the cookies it expects.",
  ],
  ERR_CONNECTION_RESET: [
    "the server reset the connection",
    "Check the app server's logs; it dropped the connection mid-request.",
  ],
  ERR_ABORTED: [
    "the navigation was aborted (often by another navigation or a download)",
    "Check for a competing navigation, redirect, or download started by the page.",
  ],
};

function requestPhrase(record: NetworkRecord, run: TraceRun): string {
  const url = cleanFact(sanitizeUrlLike(record.url), 160);
  if (record.status > 0) {
    return `${record.method} ${url} returned ${record.status} ${record.status_text.trim()}`.trimEnd();
  }
  if (corsBlocked(record, run)) {
    return `${record.method} ${url} was blocked by the browser's CORS policy`;
  }
  const detail = record.failure ? ` (${cleanFact(record.failure, 80)})` : "";
  return `${record.method} ${url} failed without a response${detail}`;
}

function requestNext(record: NetworkRecord, run: TraceRun): string {
  const safe = sanitizeUrlLike(record.url);
  const request = `${record.method} ${cleanFact(urlPath(safe) || safe, 120)}`;
  if (record.status <= 0) {
    if (corsBlocked(record, run)) {
      return `Call ${request} from the page's own origin, or allow that origin in the server's CORS headers.`;
    }
    const routed = run.actions.some(
      (a) =>
        (["route", "setnetworkinterceptionpatterns"].includes(a.method.toLowerCase()) ||
          (a.title ?? "").startsWith("Route requests")) &&
        typeof a.params["url"] === "string" &&
        a.start_time > 0 &&
        a.start_time <= record.timestamp &&
        routeGlobMatches(a.params["url"], safe),
    );
    const abortedByRoute =
      routed &&
      run.actions.some(
        (a) =>
          a.class_name === "Route" &&
          a.method.toLowerCase() === "abort" &&
          Math.abs(a.start_time - record.timestamp) <= 2_000,
      );
    if (abortedByRoute) {
      return (
        `The test's own page.route() aborted ${request}; ` +
        "fulfill it with a realistic response, or drop the route if the request should reach the server."
      );
    }
    const content = record.resource_type === "document" || isApiResource(record.resource_type);
    const tail = content ? ", and that no page.route() mock aborts it, then rerun." : ", then rerun.";
    const addr = netloc(record.url) || "that address";
    return `${request} never got a response; check that the server is running and reachable at ${addr}${tail}`;
  }
  if (record.status >= 500) {
    return `Fix the server error behind ${request} (check the backend logs for it), then rerun.`;
  }
  if (record.status === 404) {
    return `Check that ${request} exists and that the test or app calls the right URL.`;
  }
  return `Check what the test sends to ${request}; the server rejected it with ${record.status}.`;
}

function describeLocatorComparison(
  failure: Failure,
  evidence: readonly Evidence[],
): LocatorComparison | null {
  const locator = requestedLocator(failure.message);
  if (locator === null) return null;
  const [role, requested, locatorExact] = locator;
  const primaryLabel = traceLabel(failure.run);
  const domItems = evidence.filter(
    (item) =>
      item.kind === "dom_snapshot" &&
      item.trace === primaryLabel &&
      (failure.action === null || evidenceCallId(item) === failure.action.call_id),
  );
  const names = domItems.flatMap((item) => [...domAccessibleNames(item, role)]);
  const count = domItems.reduce((sum, item) => sum + domAccessibleCount(item, role), 0);
  const roleLabel = role.toLowerCase();
  const wanted = `The locator requested a ${roleLabel} named ${displayValue(requested)}`;
  const exact = locatorExact || (failure.action !== null && actionLocatorIsExact(failure.action));

  if (names.some((candidate) => locatorNameMatches(requested, candidate, { exact }))) {
    return {
      kind: "compatible",
      summary:
        `${PRIMARY_SUMMARIES.locator_not_found} ` +
        "The captured DOM includes a compatible accessible name, so a name mismatch is not proven.",
    };
  }
  if (count === 1 && names.length === 1 && names[0] !== undefined) {
    return {
      kind: "single_candidate",
      summary: `${wanted}, while the captured DOM contained a ${roleLabel} labeled ${displayValue(names[0])}.`,
      role: roleLabel,
      requested,
      observed: names[0],
    };
  }
  if (count > 1) {
    const listed = names.slice(0, 6).map((name) => displayValue(name)).join(", ");
    return {
      kind: "multiple_candidates",
      summary:
        `${wanted}; the captured DOM contained ${count} comparable ${roleLabel}s: ${listed}. ` +
        "No single observed candidate can be identified as the intended target.",
      role: roleLabel,
      requested,
    };
  }
  if (evidence.some((item) => item.kind === "dom_snapshot")) {
    return {
      kind: "unreliable_snapshot",
      summary:
        `${wanted}, but the retained DOM snapshot could not be converted into a ` +
        "reliable accessible-name comparison.",
    };
  }
  return {
    kind: "no_snapshot",
    summary: `${wanted}, but no DOM snapshot survived the evidence budget.`,
  };
}

function summarizeNetworkEvidence(item: Evidence): string | null {
  const meta = evidenceMeta(item);
  if (meta?.method === undefined || meta.url === undefined || meta.status === undefined) return null;
  const statusPart = [String(meta.status), (meta.statusText ?? "").trim()].filter(Boolean).join(" ");
  return `The correlated request ${meta.method} ${meta.url} returned ${statusPart}.`;
}

export function primarySummary(
  category: DiagnosisCategory,
  failure: Failure,
  evidence: Evidence[],
): string {
  if (category === "assertion_mismatch") {
    const values = assertionValues(failure.message);
    if (values !== null) {
      const suffix = isTimeoutText(failure.message.toLowerCase()) ? " before its timeout" : "";
      return `The assertion expected ${displayValue(values[0])} but received ${displayValue(values[1])}${suffix}.`;
    }
  }
  if (category === "locator_not_found") {
    const comparison = describeLocatorComparison(failure, evidence);
    if (comparison !== null) return comparison.summary;
  }
  const decisive = evidence.filter((item) =>
    evidenceSupportsCategoryInContext(item, category, evidence, failure),
  );
  if (category === "http_failure") {
    const netItem = decisive.find((item) => item.kind === "network_failure");
    const summary = netItem ? summarizeNetworkEvidence(netItem) : null;
    if (summary !== null) return summary;
  }
  if (category === "page_error") {
    const item = decisive.find((entry) => entry.kind === "page_error");
    if (item !== undefined) {
      const raw = evidenceMeta(item)?.pageErrorText ?? "";
      const cleaned = truncateText(raw.replace(WHITESPACE_RUN_RE, " ").trim(), 300);
      return `A page exception occurred before the test failure: ${sentence(cleaned)}`;
    }
  }
  const failureItem = decisive.find(
    (item) => item.kind === "failed_action" || item.kind === "test_error" || item.kind === "action_log",
  );
  const detail = failureItem
    ? diffAwareExcerpt(redactText(failureItem.summary), 300, /^[ ;]+|[ ;]+$/gu)
    : "";
  if (detail) return `${PRIMARY_SUMMARIES[category]} Trace detail: ${sentence(detail)}`;
  const details = redactText(failure.message);
  return details.trim()
    ? `${PRIMARY_SUMMARIES[category]} Trace detail: ${sentence(diffAwareExcerpt(details, 360))}`
    : PRIMARY_SUMMARIES[category];
}

function buildContext(
  category: DiagnosisCategory,
  failure: Failure,
  evidence: Evidence[],
  bundle: ContextBundle,
): NarrativeContext {
  const action = failure.action;
  const title = action?.title ? sanitizeActionText(action, action.title) : "";
  const error = action ? sanitizeActionText(action, action.error ?? "") : redactText(failure.message);
  const logs = action ? action.logs.map((line) => sanitizeActionText(action, line)).join("\n") : "";
  const verb = actionVerb(action);
  const waitingForMatches = [error, logs].flatMap((text) =>
    [...text.matchAll(WAITING_FOR_RE)].reverse().map((m) => m[1] ?? ""),
  );
  const rawTarget = [
    LOCATOR_LABEL_RE.exec(error)?.[1] ?? "",
    ...waitingForMatches,
    action !== null && actionIsSensitive(action) ? error : "",
    verb && title.includes(" ") ? title.slice(title.indexOf(" ") + 1) : "",
  ]
    .map(firstLocator)
    .find(Boolean);
  const target = rawTarget ? cleanFact(rawTarget, 160) : null;
  const step = verb
    ? target
      ? `${verb} on ${target}`
      : verb
    : (action?.method.toLowerCase() === "expect" ? matcherCall(error, target) : null) ??
      (title ? `'${cleanFact(title, 80)}' step` : "failing step");
  return {
    category,
    failure,
    evidence,
    bundle,
    title,
    error,
    combined: `${error}\n${logs}`,
    target,
    step,
    verb: verb ?? "the action",
  };
}

function symptomClause({ failure, error, target, step }: NarrativeContext): string {
  const values = assertionValues(failure.message);
  if (values !== null) {
    const expected = displayValue(values[0], 180, { redacted: true });
    const received = displayValue(values[1], 180, { redacted: true });
    return target
      ? `so ${target} never showed the expected value (expected ${expected}, received ${received})`
      : `and the assertion then failed (expected ${expected}, received ${received})`;
  }
  const method = failure.action?.method.toLowerCase() ?? "";
  if (method !== "expect" && PASSIVE_METHODS.has(method)) {
    const timeout = TIMEOUT_MS_RE.exec(error);
    return `so the ${step} timed out${timeout ? ` after ${timeout[1] ?? ""}ms` : ""}`;
  }
  if (target) return `so ${target} never appeared`;
  const lead = trimDots(headline(error));
  return lead ? `and the test then failed: ${lead}` : "before the test failed";
}

function decisiveNetwork(
  failure: Failure,
  statuses: (status: number) => boolean,
): NetworkRecord | null {
  const api = apiResponseDependency(failure);
  if (api !== null && statuses(api.status)) return api;
  return (
    failure.run.network
      .filter(
        (r) =>
          statuses(r.status) &&
          WAITED_TYPES.has(r.resource_type) &&
          withinFailureWindow(r.timestamp, failure) &&
          networkRecordCorrelates(r, failure),
      )
      .sort((a, b) => a.timestamp - b.timestamp)[0] ?? null
  );
}

const forbiddenNarrative = (record: NetworkRecord, ctx: NarrativeContext): NarrativeResult =>
  result(
    `${requestPhrase(record, ctx.failure.run)}: the signed-in user is not allowed to do this, ${symptomClause(ctx)}.`,
    "Run this step as a user with the permission it needs, or fix the server's authorization " +
      "rule if this user should be allowed.",
  );

function symptomNarrative(context: NarrativeContext): NarrativeResult | null {
  const { category, failure, target, step } = context;
  const closed = category === "unknown" ? closedPopup(failure) : null;
  if (closed !== null) {
    const elapsed = Math.round((closed.closed_at || closed.opened_at) - closed.opened_at);
    return result(
      `The popup page closed ${elapsed}ms after it opened, before ${step} could check it.`,
      "Assert on the popup before it closes, or find what closes it (for example a window.close() call in the page).",
    );
  }
  const urlAssertion = failure.message.toLowerCase().includes("tohaveurl");
  const isPopupSymptom =
    (category === "assertion_mismatch" || category === "locator_not_found") &&
    (contentNeverAppeared(failure) || urlAssertion) &&
    popupOpenedDuring(failure) !== null;
  if (isPopupSymptom) {
    const values = assertionValues(failure.message);
    if (target || (urlAssertion && values !== null)) {
      const where =
        urlAssertion && values !== null
          ? `which stayed on ${displayValue(values[1], 180, { redacted: true })}`
          : `where ${target ?? ""} never appeared`;
      return result(
        `The last action opened a new page (popup), but the test kept checking the original page, ${where}.`,
        "Start waiting before the action that opens the popup " +
          "(const popupPromise = page.waitForEvent('popup')), await popupPromise after it, " +
          "and assert on that page instead.",
      );
    }
  }
  const dialog =
    category === "assertion_mismatch" || category === "locator_not_found" || category === "timeout"
      ? autoDismissedDialog(failure)
      : null;
  if (dialog !== null) {
    const msg = dialog.message ? ` (${displayValue(dialog.message, 120, { redacted: true })})` : "";
    return result(
      `A ${dialog.kind}() dialog${msg} opened after the last action and Playwright dismissed it ` +
        `automatically because the test had no dialog handler, ${symptomClause(context)}.`,
      "Accept the dialog before the action that opens it: page.once('dialog', (dialog) => dialog.accept()).",
    );
  }
  return null;
}

function actionabilityNarrative({ combined, step, target, verb }: NarrativeContext): NarrativeResult {
  const lowered = combined.toLowerCase();
  const lastIntercept = [...combined.matchAll(INTERCEPT_RE)].at(-1);
  const blocker = lastIntercept ? cleanFact(lastIntercept[1] ?? "", 100) : null;
  let [reason, advice, reasonAt] = ["", "", -1];
  for (const [phrase, phraseReason, phraseAdvice] of ACTIONABILITY_EXPLANATIONS) {
    const at = lowered.lastIndexOf(phrase);
    if (at > reasonAt) [reason, advice, reasonAt] = [phraseReason, phraseAdvice, at];
  }
  if (blocker !== null && (lastIntercept?.index ?? -1) > reasonAt) {
    reason = `${blocker} covers it and intercepts pointer events`;
    advice =
      `Dismiss or wait for ${blocker} to go away before ${verb}, ` +
      "or fix the layout that places it over the target.";
  }
  if (!reason) return EMPTY_NARRATIVE;
  const resolved = RESOLVED_TO_RE.exec(combined);
  const timeout = TIMEOUT_MS_RE.exec(combined);
  const resolvedNote =
    resolved && blocker === null ? ` (resolved to ${cleanFact(resolved[1] ?? "", 100)})` : "";
  const timeoutSuffix = timeout ? `; gave up after ${timeout[1] ?? ""}ms` : "";
  const formattedAdvice = advice.replace(/\{(target|verb)\}/gu, (_word, name: string) =>
    name === "target" ? target || "the element" : verb,
  );
  return result(`The ${step} could not run: ${reason}${resolvedNote}${timeoutSuffix}.`, formattedAdvice);
}

function locatorNotFoundNarrative({
  failure,
  evidence,
  combined,
  target,
}: NarrativeContext): NarrativeResult {
  const comparison = describeLocatorComparison(failure, evidence);
  if (comparison !== null) {
    switch (comparison.kind) {
      case "compatible":
        return result(
          comparison.summary,
          `The element exists, so check why ${target || "it"} was not usable: ` +
            "it may be hidden, inside another frame, or replaced while Playwright waited.",
        );
      case "single_candidate":
        return result(
          comparison.summary,
          `Use the name the page actually shows (${displayValue(comparison.observed)}), ` +
            `or fix the app if ${displayValue(comparison.requested)} is the intended label.`,
        );
      case "multiple_candidates":
        return result(
          comparison.summary,
          `No ${comparison.role} on the page is named ${displayValue(comparison.requested)}; ` +
            "check that the page is in the state this step expects, or use one of the names it shows.",
        );
      case "no_snapshot":
        return result(comparison.summary, null);
      case "unreliable_snapshot":
        break;
    }
  }
  const locator = requestedLocator(failure.message);
  const subject = locator !== null ? `${locator[0]} named ${displayValue(locator[1])}` : (target ?? "");
  if (!subject) return EMPTY_NARRATIVE;
  const url = snapshotUrl(failure);
  const where = url && !url.startsWith("about:") ? ` on ${url}` : "";
  const firstFrame = childFrameUrls(failure)[0];
  if (firstFrame !== undefined && !(target ?? "").startsWith("frameLocator(")) {
    return result(
      `No element matched ${subject}${where}${timeoutNote(combined)}; ` +
        `the page also contains an iframe (${firstFrame}), which page-level locators do not search.`,
      `If ${target || subject} lives inside that iframe, locate it through page.frameLocator(...) ` +
        "(or locator.contentFrame()); otherwise check that it is present, visible, and correctly named at this step.",
    );
  }
  return result(
    `No element matched ${subject}${where}${timeoutNote(combined)}.`,
    `Check that ${target || subject} is present, visible, and correctly named at this step; ` +
      "the trace's DOM snapshot shows what the page contained instead.",
  );
}

function assertionNarrative({ failure, title, error, target }: NarrativeContext): NarrativeResult {
  const titled = `${title}\n${error}`;
  if (titled.toLowerCase().includes("snapshot doesn't exist")) return MISSING_SNAPSHOT;
  const timeout = assertionWaitNote(error);
  if (error.toLowerCase().includes("element(s) not found")) {
    const expectedLabel = EXPECTED_LABEL_RE.exec(error);
    const subject = target || "the asserted element";
    const expectedPart = expectedLabel ? ` to be ${cleanFact(expectedLabel[1] ?? "", 40)}` : "";
    return result(
      `Expected ${subject}${expectedPart}, but no matching element was found${timeout}.`,
      `Check that ${subject} is rendered at this step; the trace's DOM snapshot shows what the page contained instead.`,
    );
  }
  const values = assertionValues(failure.message);
  if (values === null) {
    return titled.includes("sensitive values omitted") && target
      ? result(
          `expect(${target}).toHaveValue() failed; ` +
            "the expected and received values are withheld because form values can be sensitive.",
          `Compare the value of ${target} at this step in the trace viewer with the expectation; ` +
            "the app may reformat or reject what the test typed.",
        )
      : EMPTY_NARRATIVE;
  }
  const shownExpected = displayValue(values[0], 180, { redacted: true });
  const shownReceived = displayValue(values[1], 180, { redacted: true });
  const call = matcherCall(error, target);
  const lead = call ? `${call} failed` : "The assertion failed";
  let summary = `${lead}: expected ${shownExpected} but received ${shownReceived}${timeout}.`;
  const current = failure.action;
  if (current?.method.toLowerCase() === "expect") {
    const key = (a: Action): string =>
      a.stack[0] ? `frame\u0000${a.stack[0].file}\u0000${a.stack[0].line}` : `call\u0000${a.call_id}`;
    const lines = new Set(
      failedLeafActions(failure.run)
        .filter((a) => a !== current && a.method.toLowerCase() === "expect")
        .map(key),
    );
    if (current.stack[0]) lines.delete(key(current));
    if (lines.size) {
      summary += ` ${lines.size} more assertion${lines.size > 1 ? "s" : ""} also failed in this test.`;
    }
  }
  const producer =
    call?.startsWith("expect(received).") || call?.startsWith("expect(response).")
      ? "the code that computed"
      : "the app state that produced";
  return result(
    summary,
    `If ${shownExpected} is still correct, fix ${producer} ${shownReceived}; otherwise update the expectation.`,
  );
}

function fixtureNarrative({ failure, evidence, bundle, error }: NarrativeContext): NarrativeResult {
  const scope = failure.scope ?? failure.action;
  const label = scopeLabel(scope) || "Setup";
  let innerSummary: string | null = null;
  let innerNext: string | null = null;
  if (failure.action !== null && !isScopeStep(failure.action)) {
    const inner = newFailure({
      run: failure.run,
      action: failure.action,
      message: failure.message,
      frame: failure.frame,
      frames: failure.frames,
    });
    const [innerCategory] = classify([failure.run], inner);
    // Bounded to 1 level: inner drops scope so classify never recurses into fixture_failure.
    if (
      innerCategory !== "fixture_failure" &&
      innerCategory !== "unknown" &&
      innerCategory !== "flakiness"
    ) {
      const innerResult = narrative(innerCategory, inner, evidence, bundle);
      innerSummary = innerResult.summary;
      innerNext = innerResult.nextStep;
    }
  }
  if (innerSummary === null) {
    const thrown = headline(error);
    innerSummary = thrown ? `it threw "${trimDots(thrown)}"` : null;
  }
  const phase =
    scope !== null && inTeardown(scope, failure.run)
      ? "The test body had already finished; this failure is in teardown."
      : "The test body never ran.";
  if (innerSummary === null) return result(`${label} failed. ${phase}`, null, true);
  return result(
    `${label} failed: ${trimDots(lowerFirst(innerSummary))}. ${phase}`,
    innerNext || `Fix ${label} at the location under At, then rerun.`,
    true,
  );
}

function unknownNarrative({ failure, error }: NarrativeContext): NarrativeResult {
  const lead = headline(error);
  if (!lead) return EMPTY_NARRATIVE;
  if (error.toLowerCase().includes("snapshot doesn't exist")) return MISSING_SNAPSHOT;
  if (lead.toLowerCase().includes("enoent")) {
    return result(
      `A file the test needs does not exist: ${lead}.`,
      "Create the file or fix its path; " +
        "relative paths resolve from the directory Playwright runs in, not from the spec file.",
    );
  }
  const jsError = JS_ERROR_RE.exec(error);
  const method = failure.action?.method.toLowerCase() ?? "";
  if (failure.action !== null && (method.startsWith("evaluate") || method.startsWith("evalon"))) {
    const detail = jsError ? `${jsError[1] ?? ""}: ${cleanFact(jsError[2] ?? "", 160)}` : lead;
    return result(
      `page.evaluate() threw inside the page: ${detail}.`,
      "Fix the evaluated script, or wait for the page state it reads before calling evaluate().",
    );
  }
  const isTestCodeError =
    jsError !== null &&
    (failure.action === null ||
      (!failure.action.page_id &&
        (method === "expect" || method === "test.step" || failure.action.class_name === "Test")));
  if (isTestCodeError) {
    const msg = trimDots(cleanFact(jsError[2] ?? "", 160));
    return jsError[1] === "Error"
      ? result(
          `A check in the test code threw: ${msg}.`,
          "Decide whether the app state or the test's own check is wrong at the location under At, then fix that side.",
        )
      : result(
          `The test code threw ${trimDots(`${jsError[1] ?? ""}: ${msg}`)}.`,
          "Fix the test code at the location under At; this error came from test code, not from a Playwright action.",
        );
  }
  return EMPTY_NARRATIVE;
}

function timeoutNarrative(context: NarrativeContext): NarrativeResult {
  const { failure, combined, error, step, target } = context;
  const slow = pendingContentRequest(failure);
  if (slow !== null) {
    const req = `${slow.method} ${cleanFact(sanitizeUrlLike(slow.url), 140)}`;
    return result(
      `${req} had not responded when the ${step} gave up${assertionWaitNote(error)}, ${symptomClause(context)}.`,
      `Find out why ${req} is slow (check the server for it); if it is legitimately slow, ` +
        "wait for that response before asserting instead of raising the timeout everywhere.",
    );
  }
  const testTimeout = TEST_TIMEOUT_MS_RE.exec(combined);
  const event = WAITING_FOR_EVENT_RE.exec(combined);
  const waiting = event ? `${event[1] ?? ""} ${cleanFact(event[2] ?? "", 120)}` : target;
  const budget = testTimeout ? `The ${testTimeout[1] ?? ""}ms test timeout` : "The timeout";
  const summary = waiting
    ? `${budget} expired while waiting for ${waiting}.`
    : `${budget} expired during ${step}.`;
  const firstPending = pendingRequests(failure)[0];
  if (firstPending !== undefined) {
    const req = `${firstPending.method} ${cleanFact(sanitizeUrlLike(firstPending.url), 140)}`;
    return result(
      `${summary} ${req} was still waiting for a response at that point.`,
      `Find out why ${req} is slow or never answers (check the server for it); ` +
        "raise the timeout only if that wait is expected.",
    );
  }
  if (!waiting && failure.action === null) {
    return result(
      `${budget} expired while no Playwright step was running: ` +
        "the test was waiting on a call the trace does not record.",
      "Find out which await in the test or its fixtures never finished " +
        "(an API client, server or other non-Playwright call); " +
        "raise the timeout only if the wait is expected to be this slow.",
    );
  }
  return result(
    summary,
    `Find out why ${waiting || "this step"} did not happen in time ` +
      "(check the related request or server); " +
      "raise the timeout only if the wait is expected to be this slow.",
  );
}

const NARRATORS: Readonly<Record<DiagnosisCategory, (ctx: NarrativeContext) => NarrativeResult>> = {
  missing_await: ({ step }) =>
    result(
      `${step.charAt(0).toUpperCase()}${step.slice(1)} was still waiting when the test ended, ` +
        "so the call is most likely missing an `await`.",
      "Add `await` before this Playwright call at the location under At " +
        "(and before any helper that wraps it), then rerun.",
    ),
  fixture_failure: fixtureNarrative,
  locator_ambiguous: ({ combined, error, target, verb }) => {
    const count = ELEMENT_COUNT_RE.exec(combined);
    const aka = AKA_RE.exec(error);
    return result(
      `${target || "The locator"} matched ${count ? (count[1] ?? "") : "several"} elements, ` +
        `so Playwright's strict mode refused to pick one for ${verb}.`,
      aka
        ? `Make the locator match one element, e.g. ${cleanFact(aka[1] ?? "", 160)}.`
        : "Make the locator match exactly one element (scope it to a parent, add a filter, or use exact: true).",
    );
  },
  actionability: actionabilityNarrative,
  locator_not_found: locatorNotFoundNarrative,
  assertion_mismatch: assertionNarrative,
  http_failure: (ctx) => {
    const record = decisiveNetwork(ctx.failure, (status) => status >= 400 || status <= 0);
    if (record === null) return EMPTY_NARRATIVE;
    if (record.status === 403) return forbiddenNarrative(record, ctx);
    return result(
      `${requestPhrase(record, ctx.failure.run)}, ${symptomClause(ctx)}.`,
      requestNext(record, ctx.failure.run),
    );
  },
  page_error: (ctx) => {
    const first = contentPageErrors(ctx.failure)[0] ?? windowPageErrors(ctx.failure)[0];
    if (first === undefined) return EMPTY_NARRATIVE;
    return result(
      `The page threw an uncaught error (${cleanFact(first.text, 200)}), ${symptomClause(ctx)}.`,
      "Fix the uncaught page error named in the cause in the app code; the test failure is a downstream symptom.",
    );
  },
  missing_authentication: (ctx) => {
    const has = (needle: string): boolean =>
      ctx.bundle.files.some((s) => s.kind === "config" && s.content.includes(needle));
    const nextStep = has("storageState")
      ? "Regenerate the saved storage state (rerun the setup project) and confirm this project uses it; " +
        "the session was missing or expired."
      : has("dependencies")
        ? "Make the setup project sign in and save storageState, and set use.storageState for this project; " +
          "the config never loads a signed-in state."
        : "Sign in before this step: add a setup project that logs in and saves storageState, " +
          "or log in within a beforeEach. No storageState is configured.";
    const redirect = loginRedirect(ctx.failure);
    if (redirect !== null) {
      const fromUrl = cleanFact(sanitizeUrl(redirect.url), 140);
      const toUrl = cleanFact(sanitizeUrl(redirect.redirected_to ?? ""), 140);
      return result(
        `${redirect.method} ${fromUrl} redirected to ${toUrl}, so the test was not signed in when the ${ctx.step} ran.`,
        nextStep,
      );
    }
    const record = decisiveNetwork(ctx.failure, (status) => status === 401 || status === 403);
    if (record?.status === 403) return forbiddenNarrative(record, ctx);
    return result(
      record ? `${requestPhrase(record, ctx.failure.run)}, ${symptomClause(ctx)}.` : null,
      nextStep,
    );
  },
  navigation_failure: ({ combined }) => {
    const nav = NAVIGATING_TO_RE.exec(combined);
    const url = nav ? cleanFact(nav[1] ?? "", 160) : "the target URL";
    const netErr = NET_ERROR_RE.exec(combined);
    if (netErr) {
      const code = netErr[1] ?? "";
      const entry = NET_REASONS[code];
      const [reason, advice] = code.startsWith("ERR_CERT")
        ? [
            `the TLS certificate was rejected (${code})`,
            "Use a trusted certificate, or set ignoreHTTPSErrors for test environments.",
          ]
        : entry
          ? [entry[0], entry[1].replaceAll("{url}", url)]
          : [`it failed with net::${code}`, `Check that ${url} is reachable.`];
      return result(`Navigation to ${url} failed: ${reason}.`, advice);
    }
    const timeout = TIMEOUT_MS_RE.exec(combined);
    if (!timeout) return EMPTY_NARRATIVE;
    const waitEvent = nav?.[2] || "load";
    return result(
      `Navigation to ${url} did not reach the "${waitEvent}" event within ${timeout[1] ?? ""}ms.`,
      `Find out why ${url} loads slowly (server response time or a slow subresource); ` +
        "raise navigationTimeout only if that is expected.",
    );
  },
  timeout: timeoutNarrative,
  unknown: unknownNarrative,
  flakiness: () => EMPTY_NARRATIVE,
};

export function narrative(
  category: DiagnosisCategory,
  failure: Failure,
  evidence: Evidence[],
  bundle: ContextBundle,
): NarrativeResult {
  const context = buildContext(category, failure, evidence, bundle);
  return symptomNarrative(context) ?? NARRATORS[category](context);
}

export function flakinessNarrative(
  runs: TraceRun[],
  failure: Failure,
  evidence: Evidence[],
  bundle: ContextBundle,
): NarrativeResult {
  const [innerCategory] = classify([failure.run], failure);
  const inner = narrative(innerCategory, failure, evidence, bundle);
  const failedCount = runs.filter(runFailed).length;
  const lead =
    `${failedCount} of ${runs.length} attempts of the same test failed ` +
    "and the rest passed, so the test is flaky.";
  const passing = runs.filter((run) => !runFailed(run)).flatMap((run) => run.network);
  for (const record of failure.run.network) {
    if (record.status !== -1 || record.failure !== null || !WAITED_TYPES.has(record.resource_type)) {
      continue;
    }
    const done = passing.find(
      (other) => other.status > 0 && other.method === record.method && other.url === record.url,
    );
    if (done !== undefined) {
      const req = `${record.method} ${sanitizeUrl(record.url)}`;
      const attemptNote =
        inner.summary === null ? "" : ` The failing attempt: ${lowerFirst(inner.summary)}`;
      return result(
        `${lead}${attemptNote} ${req} got no response before the failing attempt ended; ` +
          `the passing attempt received ${done.status} in ${Math.round(done.duration_ms)}ms.`,
        `Fix the slow response of ${req}, or wait for that response (page.waitForResponse) ` +
          "before the step that failed; a retry only hides it.",
        inner.summary !== null && inner.hasPhaseNote,
      );
    }
  }
  if (inner.summary === null) return result(lead, null);
  return result(
    `${lead} The failing attempt: ${lowerFirst(inner.summary)}`,
    "Find what differs between attempts at that step (data, timing, or shared state) " +
      "and make the test wait for or set up that state explicitly; a retry only hides it.",
    inner.hasPhaseNote,
  );
}
