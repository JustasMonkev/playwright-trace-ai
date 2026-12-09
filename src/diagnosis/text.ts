import { redactText, sanitizeUrlLike, truncateText } from "../security/index.ts";
import {
  newStackFrame,
  type Action,
  type DiagnosisCategory,
  type JsonValue,
  type StackFrame,
} from "../types.ts";

export const PRIMARY_SUMMARIES: Readonly<Record<DiagnosisCategory, string>> = Object.freeze({
  locator_not_found:
    "The failing Playwright action waited for a locator that never resolved to a usable element.",
  locator_ambiguous:
    "The locator matched multiple elements under Playwright's strict single-target rules.",
  assertion_mismatch: "The observed page value did not match the assertion's expected value.",
  actionability:
    "The locator resolved, but Playwright's actionability checks prevented the action.",
  http_failure: "A timed failed HTTP request preceded or overlapped the visible test failure.",
  page_error: "A timed uncaught page error preceded or overlapped the visible test failure.",
  missing_authentication:
    "Trace evidence indicates that the test reached missing or expired authenticated state.",
  navigation_failure:
    "The navigation itself failed or timed out before the expected page state was reached.",
  fixture_failure:
    "Fixture or hook setup failed before the test could reach its intended behavior.",
  timeout:
    "The trace proves a timeout but does not contain a more specific deterministic failure signal.",
  flakiness: "Supplied traces for the same identified test include passing and failing attempts.",
  missing_await:
    "A Playwright call was still running when the test ended, so it is most likely missing an `await`.",
  unknown:
    "The trace contains a failure, but retained deterministic evidence is insufficient to name a specific cause.",
});

const SUGGESTED_CHECKS: Readonly<Record<DiagnosisCategory, readonly string[]>> = {
  locator_not_found: [
    "Verify the target is present, visible, and correctly named before rerunning the test.",
    "Verify the page URL and authenticated state immediately before the action.",
  ],
  locator_ambiguous: [
    "Inspect every matched element and make the locator uniquely reflect user-visible semantics.",
    "Check whether a duplicate dialog, mobile layout, or hidden copy is rendered.",
  ],
  assertion_mismatch: [
    "Fix the expected value or the state producing the received value, then rerun.",
    "Check the preceding fetch/XHR and the fixture data that should drive the value.",
  ],
  actionability: [
    "Inspect the action log for the exact visibility, stability, enabled, or pointer blocker.",
    "Inspect the before/input DOM state for overlays and detached elements.",
  ],
  http_failure: [
    "Reproduce the cited request and inspect the server-side response/logs.",
    "Confirm whether the UI failure occurs only after that request fails.",
  ],
  page_error: [
    "Fix or instrument the first cited page exception before debugging later locator symptoms.",
    "Check whether a preceding failed request supplied invalid client data.",
  ],
  missing_authentication: [
    "Regenerate storage state through the configured setup project and verify it is not expired.",
    "Confirm the failing project depends on setup and points at the intended storageState path.",
  ],
  navigation_failure: [
    "Check the target URL, redirects, document response, and navigation timeout.",
    "Confirm the app server was ready before the navigation began.",
  ],
  fixture_failure: [
    "Run the cited fixture/setup in isolation and inspect its first failing dependency.",
    "Check whether fixture setup shares and exhausts the test timeout.",
  ],
  timeout: [
    "Identify which action, assertion, fixture, or hook consumed the timeout from the action timeline.",
    "Increase a timeout only after proving the operation is expected to be slow.",
  ],
  flakiness: [
    "Diff the earliest divergent action, request, console event, and DOM state across attempts.",
    "Remove dependence on shared state, timing races, or unstable locators revealed by that diff.",
  ],
  missing_await: [
    "Add `await` before the Playwright call at the location under At " +
      "(and before any helper that wraps it), then rerun.",
    "Check that helpers returning Playwright promises are awaited by their callers.",
  ],
  unknown: [
    "Capture a Playwright Test trace with sources, snapshots, and network enabled.",
    "Re-run the narrow failing test, then analyze its setup-project trace separately if applicable.",
  ],
};

export const suggestedChecks = (category: DiagnosisCategory): string[] => [
  ...SUGGESTED_CHECKS[category],
];

export const WS = "\\s";
export const NOT_WORD_BEFORE = "(?<![\\p{L}\\p{N}_])";
export const NOT_WORD_AFTER = "(?![\\p{L}\\p{N}_])";
export const WHITESPACE_RUN_RE = /\s+/gu;
export const TEARDOWN_TITLES = new RegExp(
  `${NOT_WORD_BEFORE}(?:after(?:all|each)|after hooks|worker cleanup)${NOT_WORD_AFTER}`,
  "iu",
);
export const ASSERTION_MATCHER_RE = new RegExp(
  `${NOT_WORD_BEFORE}(?:` +
    `tohave(?:text|value|attribute|count|url|title|screenshot)${NOT_WORD_AFTER}|` +
    `expect\\((?:received|response)\\)\\.(?:not\\.)?to[a-z]+\\(|` +
    `(?:tobeok|tomatchsnapshot)${NOT_WORD_AFTER})`,
  "u",
);
export const NAVIGATION_METHODS = new Set(["goto", "waitforurl", "waitfornavigation"]);
export const PASSIVE_METHODS = new Set([
  "expect",
  "__waitinfo__",
  "waitforevent",
  "waitforfunction",
  "waitforloadstate",
  "waitfornavigation",
  "waitforselector",
  "waitfortimeout",
  "waitforurl",
]);
export const AUTHENTICATION_PHRASES = [
  "authentication required",
  "not authenticated",
  "storage state is missing",
  "storage state has expired",
  "unauthorized",
];
export const WAITED_TYPES = new Set<string | null>([null, "document", "fetch", "xhr"]);
export const TIMEOUT_MS_RE = /(?<![\p{L}\p{N}_])Timeout (\p{Nd}+)ms exceeded/u;

const ACTION_VERBS = new Map(
  [
    "click",
    "dblclick",
    "tap",
    "hover",
    "fill",
    "type",
    "press",
    "pressSequentially",
    "check",
    "uncheck",
    "setChecked",
    "selectOption",
    "setInputFiles",
    "focus",
    "dragTo",
    "scrollIntoViewIfNeeded",
  ].map((verb) => [verb.toLowerCase(), `${verb}()`]),
);

const SHARED_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.kr",
  "com.br",
  "com.cn",
  "com.mx",
  "com.in",
  "co.za",
  "com.tr",
  "github.io",
  "gitlab.io",
  "pages.dev",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
  "azurewebsites.net",
  "cloudfront.net",
  "web.app",
  "firebaseapp.com",
  "fly.dev",
  "onrender.com",
  "appspot.com",
  "amazonaws.com",
]);

const ADDRESS_LITERAL_RE = /^(?:[\p{Nd}.]+|\[[0-9a-f:]+\]|localhost)$/u;
const REGEX_LITERAL_RE = /^\/(?:\\[^\n]|[^/\n])+\/[dgimsuvy]*$/u;
const NEXT_LABEL_RE = new RegExp(`[ \\t]+(?:expected|received|actual)${NOT_WORD_AFTER}[^:]*:`, "iu");
const REQUESTED_ROLE_RE = /getbyrole\(\s*(['"])(?<role>[a-z][a-z0-9_-]{0,31})\1/iu;
const REQUESTED_NAME_RE = new RegExp(`${NOT_WORD_BEFORE}name\\s*:\\s*(['"])(?<name>[^\\n]*?)\\1`, "iu");
const REQUESTED_EXACT_RE = new RegExp(`${NOT_WORD_BEFORE}exact\\s*:\\s*true${NOT_WORD_AFTER}`, "iu");
const EXACT_SELECTOR_RE = /\[name=(?:"(?:\\[^\n]|[^"])*"|'(?:\\[^\n]|[^'])*')s\]/u;
const JSON_STRING = String.raw`"(?:[^"\\]|\\.)*"`;
const JSON_SCALAR_RE = new RegExp(
  String.raw`${JSON_STRING}|\[(?:[^"\]]|${JSON_STRING})*\]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null`,
  "uy",
);
const MATCHER_CALL_RE =
  /(?<![\p{L}\p{N}_])expect\((locator|page|received|response)\)\.((?:not\.)?to[A-Za-z]+)\(/u;
const API_PREFIX_RE =
  /^(?:(?:[A-Za-z]*Error|Error):\s*)?(?:[a-z][A-Za-z]*\.[A-Za-z]+:\s*)?(?:(?:[A-Za-z]*Error|Error):\s*)?/u;
const LOCATOR_START_RE = /(?<![\p{L}\p{N}_])(?:locator|getBy[A-Z][A-Za-z]*|frameLocator)\(/gu;
const NAME_PART_RE = /[\p{L}\p{N}_$]/u;
const CALL_LOG_LINE_RE = /^[ \t]*Call log:/u;
const DIFF_KEY_RE = /^[ \t]*([-+])[ \t]+("(?:\\.|[^"\\\n])*"|[\w$]+):/u;
const INTERNAL_PREFIX_RE = /^call_id="(?:\\.|[^"\\])*"; start_time=[^;]*; /u;
const DIFF_LINE_RE =
  /^[ \t]*(?:[-+][ \t]+(?!Expected\b|Received\b)\S|(?:Expected|Received)\b[^:\n]*:)/u;

export const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const trimDots = (value: string): string => value.replace(/\.+$/u, "");
export const lowerFirst = (value: string): string =>
  /^[A-Z][a-z]/u.test(value) ? value.charAt(0).toLowerCase() + value.slice(1) : value;
export const cleanFact = (value: string, limit = 160): string =>
  truncateText(value.replace(WHITESPACE_RUN_RE, " ").trim(), limit, { redact: false });
export const unquote = (value: string): string =>
  value.trim().replace(/^["']+|["']+$/gu, "").trim();
export const firstLine = (text: string): string =>
  text
    .split(/\r?\n|\r/u)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
export const sentence = (value: string): string => (/[.!?…]$/u.test(value) ? value : `${value}.`);
export const isTimeoutText = (text: string): boolean =>
  text.includes("timeout") || text.includes("timed out");
export const isApiResource = (type: string | null): boolean => type === "fetch" || type === "xhr";
export const actionVerb = (action: Action | null): string | undefined =>
  action ? ACTION_VERBS.get(action.method.toLowerCase()) : undefined;
export const isLoginUrl = (value: string): boolean =>
  /(?:^|[/_.-])(?:login|sign[-_]?in)(?:$|[/?.#_-])/iu.test(value);
export const urlPath = (url: string): string =>
  url.includes("://") ? (URL.parse(url)?.pathname ?? "") : url;
export const host = (url: string): string => URL.parse(url)?.hostname ?? "";
export const netloc = (url: string): string => URL.parse(sanitizeUrlLike(url))?.host ?? "";
export const safePath = (value: string): string =>
  truncateText(
    redactText(value)
      .replaceAll("\\", "/")
      .replace(/[\r\n\t]+/gu, " ")
      .trim() || "unknown",
    512,
  );

export const safeFrame = (frame: StackFrame, file = frame.file): StackFrame =>
  newStackFrame({
    file: safePath(file),
    line: frame.line,
    column: frame.column,
    function: frame.function
      ? truncateText(redactText(frame.function).replace(/[\r\n\t]+/gu, " ").trim(), 240)
      : frame.function,
  });

export const actionLocatorIsExact = (action: Action): boolean =>
  action.params["exact"] === true ||
  (typeof action.params["selector"] === "string" && EXACT_SELECTOR_RE.test(action.params["selector"]));

export function sameSite(first: string, second: string): boolean {
  if (!first || !second) return false;
  if (first === second) return true;
  if (ADDRESS_LITERAL_RE.test(first) || ADDRESS_LITERAL_RE.test(second)) return false;
  const site = (value: string): string => {
    const labels = value.split(".");
    const count = SHARED_SUFFIXES.has(labels.slice(-2).join(".")) ? -3 : -2;
    return labels.slice(count).join(".");
  };
  return site(first) === site(second);
}

export function routeGlobMatches(pattern: string, url: string): boolean {
  const regexBody = pattern
    .split(/(\*\*|\*)/u)
    .map((part) => (part === "**" ? "[^\\n]*" : part === "*" ? "[^/]*" : RegExp.escape(part)))
    .join("");
  const full = new RegExp(`^(?:${regexBody})$`, "u");
  return full.test(url) || full.test(urlPath(url));
}

export function headline(error: string): string {
  const line = error
    .split(/\r?\n|\r/u)
    .map((raw) => raw.trim())
    .find((text) => text && !text.startsWith("="));
  return line ? cleanFact(line.replace(API_PREFIX_RE, "") || line, 200) : "";
}

export function displayValue(
  value: string,
  limit = 180,
  options: { redacted?: boolean } = {},
): string {
  const redacted = options.redacted ?? false;
  let shown = (redacted ? value : redactText(value)).replace(/^[\r\n]+|[\r\n]+$/gu, "");
  if (shown.length >= 2 && shown[0] === shown.at(-1) && (shown[0] === '"' || shown[0] === "'")) {
    shown = shown.slice(1, -1);
  } else if (REGEX_LITERAL_RE.test(shown) && shown.length <= limit) {
    return shown;
  }
  return JSON.stringify(truncateText(shown, limit, { redact: !redacted }));
}

function labeledAssertionValue(value: string, label: string): string | null {
  const match = new RegExp(`${NOT_WORD_BEFORE}${label}(?:\\s+[a-z]+){0,2}\\s*:[ \\t]*`, "iu").exec(
    value,
  );
  if (!match) return null;
  const start = match.index + match[0].length;
  let line = value.slice(start).split(/[\r\n]/u)[0] ?? "";
  const nextLabel = NEXT_LABEL_RE.exec(line);
  if (nextLabel) line = line.slice(0, nextLabel.index);
  const opening = line.trim()[0];
  if (opening !== "[" && opening !== "{") return line.trim() || null;
  const closing = opening === "[" ? "]" : "}";
  const blockStart = start + line.indexOf(opening);
  // Cap multiline block scan at 4,000 chars so malformed or huge diffs stay bounded.
  const blockEnd = Math.min(value.length, blockStart + 4_000);
  let [depth, quote, escaped] = [0, "", false];
  for (let i = blockStart; i < blockEnd; i++) {
    const ch = value.charAt(i);
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === opening) {
      depth += 1;
    } else if (ch === closing && --depth === 0) {
      return value.slice(blockStart, i + 1).trim();
    }
  }
  return null;
}

export function assertionValues(value: string): [string, string] | null {
  const safe = redactText(value);
  const expected = labeledAssertionValue(safe, "expected");
  const received = labeledAssertionValue(safe, "(?:received|actual)");
  return !expected || !received || expected === received ? null : [expected, received];
}

export function requestedLocator(value: string): [string, string, boolean] | null {
  const role = REQUESTED_ROLE_RE.exec(value);
  const expr = role ? value.slice(role.index, role.index + 600) : "";
  const name = role ? REQUESTED_NAME_RE.exec(expr) : null;
  if (!role || !name) return null;
  const safeName = redactText(name.groups?.["name"] ?? "");
  if (safeName.length > 180) return null;
  return [(role.groups?.["role"] ?? "").toLowerCase(), safeName, REQUESTED_EXACT_RE.test(expr)];
}

function jsonMarker(value: string, marker: string): JsonValue {
  const start = value.indexOf(marker);
  if (start < 0) return null;
  JSON_SCALAR_RE.lastIndex = start + marker.length;
  const match = JSON_SCALAR_RE.exec(value);
  try {
    return match === null ? null : JSON.parse(match[0]);
  } catch {
    return null;
  }
}

function domHeaderPrefix(value: string): string {
  const visibleAt = value.indexOf("; visible_text=");
  return visibleAt < 0 ? value : value.slice(0, visibleAt);
}

export const domCandidatesFromText = (value: string, role: string): string[] => {
  const parsed = jsonMarker(domHeaderPrefix(value), `; accessible_names[${role.toLowerCase()}]=`);
  return Array.isArray(parsed)
    ? parsed.filter((n): n is string => typeof n === "string").slice(0, 100)
    : [];
};

export const domCandidateCountFromText = (value: string, role: string): number => {
  const parsed = jsonMarker(domHeaderPrefix(value), `; accessible_count[${role.toLowerCase()}]=`);
  if (typeof parsed === "boolean") return Number(parsed);
  return typeof parsed === "number" && Number.isInteger(parsed) && parsed >= 0 && parsed <= 100
    ? parsed
    : 0;
};

export const domVisibleText = (value: string): string => {
  const parsed = jsonMarker(value, "; visible_text=");
  return typeof parsed === "string" ? parsed : "";
};

export const locatorNameMatches = (
  requested: string,
  observed: string,
  { exact }: { exact: boolean },
): boolean => {
  const norm = (t: string): string => t.replace(WHITESPACE_RUN_RE, " ").trim().toLowerCase();
  return exact ? norm(requested) === norm(observed) : norm(observed).includes(norm(requested));
};

export const matcherCall = (error: string, target: string | null): string | null => {
  const match = MATCHER_CALL_RE.exec(error);
  if (!match) return null;
  const subject = match[1] === "locator" && target ? target : (match[1] ?? "");
  return `expect(${subject}).${match[2] ?? ""}()`;
};

export const timeoutNote = (text: string): string => {
  const ms = TIMEOUT_MS_RE.exec(text)?.[1];
  return ms ? ` within ${ms}ms` : "";
};

export const assertionWaitNote = (text: string): string => {
  const ms = /(?<=^|\n)\s*Timeout:\s*(\d+)ms\s*(?=\n|$)/u.exec(text)?.[1];
  return ms ? ` after retrying for ${ms}ms` : timeoutNote(text);
};

export function firstLocator(text: string): string | null {
  for (const match of text.matchAll(LOCATOR_START_RE)) {
    let end = match.index;
    let balanced = true;
    for (;;) {
      if (!/[A-Za-z_$]/u.test(text[end] ?? "")) break;
      let i = end + 1;
      while (i < text.length && NAME_PART_RE.test(text[i] ?? "")) i += 1;
      if (text[i] !== "(") break;
      i += 1;
      let [depth, quote] = [1, ""];
      // Cap scan at 400 chars and treat '/' after a delimiter as a regex literal to balance locator args.
      while (i < text.length && depth && i - match.index < 400) {
        const ch = text[i] ?? "";
        if (quote) {
          if (ch === "\\") i += 1;
          else if (ch === quote) quote = "";
        } else if (ch === "'" || ch === '"' || ch === "`") {
          quote = ch;
        } else if (ch === "/" && /[(,:[{]\s*$/u.test(text.slice(match.index, i))) {
          quote = "/";
        } else if (ch === "(" || ch === "[" || ch === "{") {
          depth += 1;
        } else if (ch === ")" || ch === "]" || ch === "}") {
          depth -= 1;
        }
        i += 1;
      }
      if (depth) {
        balanced = false;
        break;
      }
      end = i;
      if (text[end] !== ".") break;
      end += 1;
    }
    const expr = balanced ? trimDots(text.slice(match.index, end)) : "";
    if (expr.endsWith(")")) return expr;
  }
  return null;
}

export function diffAwareExcerpt(text: string, limit: number, edges = /^ +| +$/gu): string {
  const flat = (value: string): string => value.replace(WHITESPACE_RUN_RE, " ").replace(edges, "");
  const whole = truncateText(flat(text), limit);
  const lines = text.split("\n");
  const callLog = lines.findIndex((line) => CALL_LOG_LINE_RE.test(line));
  const body = callLog < 0 ? lines : lines.slice(0, callLog);
  const first = body.findIndex((line) => DIFF_LINE_RE.test(line));
  if (!whole.endsWith("…") || first < 0) return whole;
  const diffLines = body.slice(first).filter((line) => DIFF_LINE_RE.test(line));
  const keyed = diffLines.map((line) => [line, DIFF_KEY_RE.exec(line)] as const);
  const removed = new Set(keyed.flatMap(([, m]) => (m?.[1] === "-" ? [m[2]] : [])));
  const selectedDiff =
    removed.size === 0
      ? diffLines
      : keyed
          .filter(([, m]) => m === null || m[1] === "-" || removed.has(m[2]))
          .map(([line]) => line);
  const diff = flat(selectedDiff.join("\n"));
  if (whole.includes(diff)) return whole;
  const head = flat(lines.slice(0, first).join("\n").replace(INTERNAL_PREFIX_RE, ""));
  const diffBudget = Math.max(Math.floor(limit / 2), limit - head.length - 1);
  const changed = truncateText(diff, diffBudget).replace(/,+$/u, "");
  return `${truncateText(head, limit - changed.length - 1)} ${changed}`;
}
