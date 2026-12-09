import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { analyzeDeterministically } from "../src/diagnosis/index.ts";
import {
  apiResponseDependency,
  autoDismissedDialog,
  isContentDependency,
  isTriggeredRequestFailure,
  loginPageWasUnexpected,
  networkRecordCorrelates,
  newFailure,
  pageHost,
  type Failure,
} from "../src/diagnosis/signals.ts";
import { firstLocator, routeGlobMatches, sameSite } from "../src/diagnosis/text.ts";
import { TraceValidationError } from "../src/errors.ts";
import { ARCHIVE_DEFAULTS } from "../src/limits.ts";
import {
  redactText,
  safeCutIndex,
  sanitizeActionText,
  sanitizeUrlLike,
  sanitizeUrlPath,
  truncateText,
} from "../src/security/index.ts";
import { parseTrace } from "../src/trace/parse.ts";
import {
  newAction,
  newConsoleRecord,
  newContextBundle,
  newDialogRecord,
  newFrameSnapshot,
  newNetworkRecord,
  newPageRecord,
  newSourceContext,
  newStackFrame,
  newTraceRun,
  type Action,
  type ContextBundle,
  type DialogRecord,
  type JsonObject,
  type NetworkRecord,
  type TraceRun,
} from "../src/types.ts";
import { writeZip } from "./helpers/trace-zip.ts";

const PAGE = "page@1";
const SITE = "https://shop.example.test";
const FRAME = newStackFrame({ file: "/repo/tests/example.spec.ts", line: 4, column: 3 });
const VALUE_MISMATCH =
  "Error: expect(locator).toHaveText(expected) failed\n\n" +
  "Locator: getByTestId('status')\n" +
  'Expected: "Welcome"\n' +
  'Received: "Email already taken"\n' +
  "Timeout: 1000ms";
const NOT_FOUND =
  "Error: expect(locator).toBeVisible() failed\n\n" +
  "Locator: getByTestId('price')\n" +
  "Expected: visible\n" +
  "Timeout: 1000ms\n" +
  "Error: element(s) not found";
const CONTEXT_RECORD = JSON.stringify({ type: "context-options", version: 8, origin: "library" });

function bundle(config = ""): ContextBundle {
  const files = [
    newSourceContext({
      path: "tests/example.spec.ts",
      kind: "test",
      content: "test('x', async ({ page }) => {});",
      reason: "failing trace stack",
      origin: "stack",
    }),
  ];
  if (config) {
    files.push(
      newSourceContext({
        path: "playwright.config.ts",
        kind: "config",
        content: config,
        reason: "nearest Playwright configuration",
        origin: "config",
      }),
    );
  }
  return newContextBundle({ root: "/repo", files });
}

const goto = (url: string, opts: { start?: number; callId?: string } = {}): Action =>
  newAction({
    call_id: opts.callId ?? "call@goto",
    start_time: opts.start ?? 1,
    end_time: (opts.start ?? 1) + 5,
    class_name: "Frame",
    method: "goto",
    page_id: PAGE,
    params: { url },
    logs: [`navigating to "${url}", waiting until "load"`],
    stack: [FRAME],
  });

const click = (opts: { start?: number; logs?: string[] } = {}): Action =>
  newAction({
    call_id: "call@click",
    start_time: opts.start ?? 10,
    end_time: (opts.start ?? 10) + 5,
    class_name: "Frame",
    method: "click",
    page_id: PAGE,
    title: "Click getByRole('button', { name: 'Join' })",
    logs: opts.logs ?? [],
    stack: [FRAME],
  });

const expectAction = (error: string, opts: { start?: number; callId?: string } = {}): Action =>
  newAction({
    call_id: opts.callId ?? "call@expect",
    start_time: opts.start ?? 30,
    end_time: (opts.start ?? 30) + 1_000,
    class_name: "Frame",
    method: "expect",
    page_id: PAGE,
    title: 'Expect "toHaveText"',
    error,
    logs: [error],
    stack: [FRAME],
  });

const net = (
  method: string,
  url: string,
  status: number,
  extra: Partial<NetworkRecord> = {},
): NetworkRecord =>
  newNetworkRecord({ method, url, status, resource_type: "fetch", timestamp: 12, ...extra });

const docRec = (url: string, opts: { timestamp?: number; status?: number } = {}): NetworkRecord =>
  net("GET", url, opts.status ?? 200, {
    resource_type: "document",
    timestamp: opts.timestamp ?? 3,
  });

const pageRun = (actions: Action[], network: NetworkRecord[] = []): TraceRun =>
  newTraceRun({ trace_path: "/tmp/run/trace.zip", actions, network });

const diagnose = (run: TraceRun, config = "") =>
  analyzeDeterministically([run], bundle(config)).diagnosis;

const writeTrace = (records: string[]): string => {
  const path = join(mkdtempSync(join(tmpdir(), "rules-trace-")), "trace.zip");
  writeZip(path, { "trace.trace": `${records.join("\n")}\n` }, 0);
  return path;
};

const snapshotRecord = (callId: string, html: unknown): string =>
  JSON.stringify({ type: "frame-snapshot", snapshot: { callId, pageId: PAGE, frameId: "f", html } });

describe("request correlation", () => {
  const failure = (action: Action | null, message: string, network: NetworkRecord[]): Failure =>
    newFailure({
      run: newTraceRun({ trace_path: "trace.zip", actions: action ? [action] : [], network }),
      action,
      message,
      frame: null,
    });

  test("rejects network correlation when failure has no action", () => {
    const rec = net("GET", `${SITE}/api`, 500, { timestamp: 5, resource_type: null });
    expect(networkRecordCorrelates(rec, failure(null, `GET ${SITE}/api`, [rec]))).toBe(false);
  });

  test("correlates document response with navigation but not click", () => {
    const doc = docRec(`${SITE}/other`, { timestamp: 5, status: 500 });
    const navAction = newAction({
      call_id: "c",
      start_time: 1,
      end_time: 9,
      method: "goto",
      error: "failed",
    });
    const clickAction = newAction({
      call_id: "c",
      start_time: 1,
      end_time: 9,
      method: "click",
      error: "failed",
    });
    expect(networkRecordCorrelates(doc, failure(navAction, "failed", [doc]))).toBe(true);
    expect(networkRecordCorrelates(doc, failure(clickAction, "failed", [doc]))).toBe(false);
  });

  test("requires HTTP method match in failure context for URL correlation", () => {
    const url = `${SITE}/api/orders`;
    const del = net("DELETE", url, 500, { timestamp: 5, resource_type: null });
    const act = newAction({ call_id: "c", start_time: 1, end_time: 9, method: "click", error: "x" });
    expect(networkRecordCorrelates(del, failure(act, `saw ${url}`, [del]))).toBe(false);
    expect(networkRecordCorrelates(del, failure(act, `DELETE ${url}`, [del]))).toBe(true);
  });

  test.each<[string, JsonObject, string, boolean]>([
    ["get", {}, "GET", true],
    ["get", {}, "POST", false],
    ["fetch", { method: "POST" }, "POST", true],
    ["fetch", { method: "POST" }, "GET", false],
    ["fetch", { options: { method: "PUT" } }, "PUT", true],
    ["fetch", {}, "GET", true],
  ])(
    "API request correlation requires method (%s %j %s)",
    (method, params, recordMethod, expected) => {
      const url = `${SITE}/api/orders`;
      const rec = net(recordMethod, url, 500, { timestamp: 5, resource_type: null });
      const action = newAction({
        call_id: "c",
        start_time: 1,
        end_time: 9,
        class_name: "APIRequestContext",
        method,
        params,
        error: "failed",
      });
      expect(
        networkRecordCorrelates(rec, failure(action, `${recordMethod} ${url} failed`, [rec])),
      ).toBe(expected);
    },
  );

  test.each<[JsonObject, string]>([
    [{ method: "POST" }, "POST"],
    [{ options: { method: "PUT" } }, "PUT"],
    [{}, "GET"],
  ])("failed toBeOK blames response with request method (%j)", (params, expected) => {
    const url = `${SITE}/api/orders`;
    const req = newAction({
      call_id: "call@fetch",
      start_time: 1,
      end_time: 5,
      class_name: "APIRequestContext",
      method: "fetch",
      params: { url, ...params },
      logs: ["← 500 Internal Server Error"],
    });
    const check = newAction({
      call_id: "call@expect",
      start_time: 6,
      end_time: 7,
      method: "expect",
      error: "x",
    });
    const network = ["GET", "POST", "PUT"].map((m) => net(m, url, 500, { timestamp: 3 }));
    const f = newFailure({
      run: newTraceRun({ trace_path: "trace.zip", actions: [req, check], network }),
      action: check,
      message: "expect(received).toBeOK() failed",
      frame: null,
    });
    expect(apiResponseDependency(f)?.method).toBe(expected);
  });
});

describe("root causes, authentication, hooks, actionability, and wording", () => {
  test("attributes triggered same-site 422 response as http_failure", () => {
    const diag = diagnose(
      pageRun(
        [goto(`${SITE}/join`), click(), expectAction(VALUE_MISMATCH)],
        [
          docRec(`${SITE}/join`),
          net("POST", `${SITE}/api/join`, 422, { status_text: "Unprocessable Entity" }),
        ],
      ),
    );
    expect(diag).toMatchObject({
      category: "http_failure",
      primary_root_cause: expect.stringMatching(
        new RegExp(`^POST ${SITE}/api/join returned 422 Unprocessable Entity`),
      ),
      suggested_checks: expect.arrayContaining([expect.stringContaining("/api/join")]),
    });
  });

  test("attributes sibling subdomain XHR failure as http_failure", () => {
    const diag = diagnose(
      pageRun(
        [goto(`${SITE}/join`), click(), expectAction(VALUE_MISMATCH)],
        [docRec(`${SITE}/join`), net("POST", "https://api.example.test/join", 503, { resource_type: "xhr" })],
      ),
    );
    expect(diag.category).toBe("http_failure");
  });

  test("explains CORS-blocked cross-origin fetch failure", () => {
    const api = "https://api.other.test/pricing";
    const corsRun = pageRun(
      [goto(`${SITE}/pricing`), expectAction(NOT_FOUND)],
      [docRec(`${SITE}/pricing`), net("GET", api, -1, { failure: "net::ERR_FAILED", timestamp: 8 })],
    );
    corsRun.console.push(
      newConsoleRecord({
        source: "browser",
        level: "error",
        text: `Access to fetch at '${api}' from origin '${SITE}' has been blocked by CORS policy`,
        timestamp: 9,
        page_id: PAGE,
      }),
    );
    expect(diagnose(corsRun)).toMatchObject({
      category: "http_failure",
      primary_root_cause: expect.stringContaining("blocked by the browser's CORS policy"),
      suggested_checks: expect.arrayContaining([expect.stringContaining("CORS headers")]),
    });
  });

  test("detects request aborted by the test's own page.route()", () => {
    const route = newAction({
      call_id: "call@route",
      start_time: 0.5,
      end_time: 0.6,
      class_name: "BrowserContext",
      method: "route",
      title: "Route requests",
      params: { url: "**/api/user" },
    });
    const abort = newAction({
      call_id: "call@abort",
      start_time: 8.2,
      class_name: "Route",
      method: "abort",
    });
    const run = pageRun(
      [route, goto(`${SITE}/profile`), expectAction(NOT_FOUND), abort],
      [
        docRec(`${SITE}/profile`),
        net("GET", `${SITE}/api/user`, -1, { failure: "net::ERR_CONNECTION_REFUSED", timestamp: 8 }),
      ],
    );
    expect(diagnose(run)).toMatchObject({
      category: "http_failure",
      suggested_checks: expect.arrayContaining([expect.stringContaining("page.route()")]),
    });
  });

  test("explains failure when action opens an unswitched popup", () => {
    const unswitched = pageRun([goto(`${SITE}/home`), click(), expectAction(NOT_FOUND)]);
    unswitched.pages = [
      newPageRecord({ page_id: PAGE, opened_at: 0.1 }),
      newPageRecord({ page_id: "page@2", opener_page_id: PAGE, opened_at: 14 }),
    ];
    expect(diagnose(unswitched)).toMatchObject({
      primary_root_cause: expect.stringContaining("opened a new page (popup)"),
      suggested_checks: expect.arrayContaining([expect.stringContaining("waitForEvent('popup')")]),
    });
  });

  test("explains failure when popup closes before assertion runs", () => {
    const check = expectAction(
      "Error: expect(locator).toBeVisible() failed\n\n" +
        "Locator: getByRole('heading')\nExpected: visible\nReceived: undefined",
    );
    check.page_id = null;
    const closed = pageRun([goto(`${SITE}/docs`), click(), check]);
    closed.pages = [
      newPageRecord({ page_id: PAGE, opened_at: 0.1 }),
      newPageRecord({ page_id: "page@2", opener_page_id: PAGE, opened_at: 14, closed_at: 20 }),
    ];
    expect(diagnose(closed)).toMatchObject({
      category: "unknown",
      primary_root_cause: expect.stringMatching(/^The popup page closed 6ms after it opened/u),
    });
  });

  test.each<[string, number, number]>([
    ["https://analytics.example.org/collect", 500, 12],
    [`${SITE}/api/join`, 404, 12],
    [`${SITE}/api/join`, 500, 0.5],
  ])("unrelated request does not displace assertion (%s %d at %d)", (url, status, timestamp) => {
    const diag = diagnose(
      pageRun(
        [goto(`${SITE}/join`), click(), expectAction(VALUE_MISMATCH)],
        [docRec(`${SITE}/join`), net("POST", url, status, { timestamp })],
      ),
    );
    expect(diag.category).toBe("assertion_mismatch");
  });

  function withLoginSnapshot(run: TraceRun): TraceRun {
    const last = run.actions.at(-1);
    if (last !== undefined) last.after_snapshot = "after@call@expect";
    run.snapshots.push(
      newFrameSnapshot({
        name: "after@call@expect",
        call_id: "call@expect",
        page_id: PAGE,
        frame_url: `${SITE}/login`,
        timestamp: 31,
        html: ["HTML", {}, ["BODY", {}, "Sign in"]],
      }),
    );
    return run;
  }

  test("does not classify intentional navigation to login as missing_authentication", () => {
    expect(
      diagnose(withLoginSnapshot(pageRun([goto(`${SITE}/login`), expectAction(NOT_FOUND)]))).category,
    ).not.toBe("missing_authentication");
    expect(
      diagnose(
        withLoginSnapshot(
          pageRun([
            goto(`${SITE}/home`),
            click({ logs: [`  navigated to "${SITE}/login"`] }),
            expectAction(NOT_FOUND),
          ]),
        ),
      ).category,
    ).not.toBe("missing_authentication");
  });

  test("explains afterEach teardown hook failure with inner location", () => {
    const hookErr =
      "TimeoutError: locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator('#logout')";
    const hookDiag = diagnose(
      newTraceRun({
        trace_path: "trace.zip",
        actions: [
          newAction({ call_id: "hook@1", method: "hook", title: "After Hooks", error: hookErr, start_time: 40 }),
          newAction({
            call_id: "hook@2",
            parent_id: "hook@1",
            method: "hook",
            title: "afterEach hook",
            error: hookErr,
            start_time: 41,
            stack: [newStackFrame({ file: "/repo/tests/example.spec.ts", line: 2 })],
          }),
          newAction({
            call_id: "call@9",
            parent_id: "hook@2",
            class_name: "Frame",
            method: "click",
            page_id: PAGE,
            error: hookErr,
            logs: ["waiting for locator('#logout')"],
            start_time: 42,
            end_time: 1_542,
            stack: [newStackFrame({ file: "/repo/tests/example.spec.ts", line: 3, column: 20 })],
          }),
        ],
      }),
    );
    expect(hookDiag).toMatchObject({
      category: "fixture_failure",
      primary_root_cause: expect.stringMatching(/^afterEach hook failed: no element matched.*teardown/u),
    });
    expect(hookDiag.relevant_code_locations[0]?.line).toBe(3);
  });

  test("strict mode violation suggests disambiguating locator from aka hint", () => {
    const strict = click();
    strict.error =
      "Error: locator.click: Error: strict mode violation: getByRole('button') resolved to 2 elements:\n" +
      "    1) <button>A</button> aka getByRole('button', { name: 'A' })\n" +
      "    2) <button>B</button> aka getByRole('button', { name: 'B' })\n";
    strict.logs = ["waiting for getByRole('button')"];
    expect(diagnose(pageRun([strict]))).toMatchObject({
      category: "locator_ambiguous",
      primary_root_cause: expect.stringContaining("matched 2 elements"),
      suggested_checks: expect.arrayContaining([
        expect.stringContaining("getByRole('button', { name: 'A' })"),
      ]),
    });
  });

  test("explains uncaught TypeError thrown in test code", () => {
    const codeErr = diagnose(
      newTraceRun({
        trace_path: "trace.zip",
        actions: [
          goto(`${SITE}/`),
          newAction({
            call_id: "expect@1",
            method: "expect",
            start_time: 20,
            error: "TypeError: Cannot read properties of undefined (reading 'map')",
            stack: [FRAME],
          }),
        ],
      }),
    );
    expect(codeErr).toMatchObject({
      category: "unknown",
      primary_root_cause:
        "The test code threw TypeError: Cannot read properties of undefined (reading 'map').",
    });
    expect(codeErr.confidence).toBeGreaterThanOrEqual(0.6);
    expect(codeErr.confidence).toBeLessThan(0.85);
  });

  test("counts distinct failing assertion lines across retries", () => {
    const other = expectAction(VALUE_MISMATCH, { start: 60, callId: "call@other" });
    other.stack = [newStackFrame({ file: "/repo/tests/example.spec.ts", line: 9 })];
    const retries = [0, 1, 2].map((i) =>
      expectAction(VALUE_MISMATCH, { start: 40 + i, callId: `call@retry${i}` }),
    );
    const cause = diagnose(pageRun([expectAction(VALUE_MISMATCH), ...retries, other])).primary_root_cause;
    expect(cause).toContain("1 more assertion also failed");
  });

  test.each<[string, string]>([
    ["export default { use: { storageState: 'auth.json' } }", "Regenerate the saved"],
    ["export default { projects: [{ dependencies: ['setup'] }] }", "set use.storageState"],
    ["export default {}", "No storageState is configured"],
  ])("redirect to login gives config-aware advice (%s)", (config, advice) => {
    const run = withLoginSnapshot(
      pageRun(
        [goto(`${SITE}/dashboard`), expectAction(NOT_FOUND)],
        [
          net("GET", `${SITE}/dashboard`, 302, {
            resource_type: "document",
            timestamp: 3,
            redirected_to: `${SITE}/login`,
          }),
        ],
      ),
    );
    expect(diagnose(run, config)).toMatchObject({
      category: "missing_authentication",
      primary_root_cause: expect.stringContaining(`GET ${SITE}/dashboard redirected to ${SITE}/login`),
      suggested_checks: expect.arrayContaining([expect.stringContaining(advice)]),
    });
  });

  test.each<[string, string]>([
    ['  <div id="cookie">…</div> intercepts pointer events', '<div id="cookie">…</div> covers it'],
    ["  element is not enabled", "still disabled when Playwright gave up"],
    ["  element is not visible", "the element was never visible"],
    ["  did not find some options", "no option matching"],
    ["Not a checkbox or radio button", "not a checkbox or radio button"],
  ])("actionability names blocker (%s)", (log, reason) => {
    const action = click();
    action.error =
      "TimeoutError: locator.click: Timeout 1500ms exceeded.\nCall log:\n" +
      "  - waiting for locator('#go')\n    - locator resolved to <button id=\"go\">Go</button>\n" +
      log;
    action.logs = ["waiting for locator('#go')", log];
    const d = diagnose(pageRun([action]));
    expect(d.category).toBe("actionability");
    expect(d.primary_root_cause).toMatch(/^The click\(\) on locator\('#go'\) could not run/u);
    expect(d.primary_root_cause).toContain(reason);
  });

  test.each<[string, string]>([
    [
      'Error: page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:4399/\n' +
        'Call log:\n  - navigating to "http://127.0.0.1:4399/", waiting until "load"',
      "the connection was refused",
    ],
    [
      'Error: page.goto: net::ERR_TOO_MANY_REDIRECTS at https://shop.example.test/a\n' +
        'Call log:\n  - navigating to "https://shop.example.test/a", waiting until "load"',
      "redirected in a loop",
    ],
    [
      'TimeoutError: page.goto: Timeout 3000ms exceeded.\n' +
        'Call log:\n  - navigating to "https://shop.example.test/slow", waiting until "load"',
      'did not reach the "load" event within 3000ms',
    ],
  ])("navigation failure is translated (%#)", (error, fragment) => {
    const action = goto(`${SITE}/a`);
    action.error = error;
    action.logs = error.split("\n").slice(-1);
    expect(diagnose(pageRun([action]))).toMatchObject({
      category: "navigation_failure",
      primary_root_cause: expect.stringContaining(fragment),
    });
  });
});

describe("redaction and trace parsing", () => {
  test.each<[string, string | null, string | null]>([
    ['Navigate to "/login"', '"/login"', null],
    ["Seeding failed: GET /api/orders returned 404", "GET /api/orders", null],
    ['waiting for response "**/api/report"', '"**/api/report"', null],
    ["Expected pattern: /\\/dashboard/", "/\\/dashboard/", null],
    ["getByRole('button', { name: /Retry now/i })", "/Retry now/i", null],
    ["POST /reset?password=hunter2", "POST /reset?password=", "hunter2"],
    ["GET /home/alice/.ssh/id_rsa", null, "/home/alice"],
    ["name: /Users/bob/project/test.ts", null, "/Users/bob"],
    ["see /secret", null, "/secret"],
    ["0 /secret", null, "/secret"],
    ['Received string: "/app/node_modules/x/secret.txt"', "<redacted-path>", null],
    ['Expected substring: "/__w/acme/acme/out/report.csv"', "<redacted-path>", null],
    ["GET /workspaces/alice/project", "<redacted-path>", null],
  ])("redacts filesystem paths while keeping URL paths (%s)", (text, kept, hidden) => {
    const redacted = redactText(text);
    expect(redacted).toContain(kept ?? "");
    expect(redacted).not.toContain(hidden ?? "\u0000");
  });

  test("redacts filled input values while preserving locator label", () => {
    const filled = sanitizeActionText(
      newAction({ call_id: "c", method: "fill", params: { value: "s3cret" } }),
      'Fill "s3cret"\nCall log:\n  - waiting for getByLabel(\'Password\')\n',
    );
    expect(filled).toContain("getByLabel('Password')");
    expect(filled).not.toContain("s3cret");
  });

  test("withholds sensitive evaluate error messages while keeping safe ones", () => {
    const cases: ReadonlyArray<readonly [string, string, string | null]> = [
      [
        "page.evaluate: TypeError: Cannot read properties of undefined (reading 'cart')",
        "TypeError: Cannot read properties of undefined (reading 'cart')",
        null,
      ],
      [
        'page.evaluate: SyntaxError: Unexpected token \'c\', "customer-p"... is not valid JSON',
        "SyntaxError (message withheld)",
        "customer",
      ],
      [
        "page.evaluate: RangeError: Invalid array length secret-42",
        "RangeError (message withheld)",
        "secret-42",
      ],
      [
        "page.evaluate: ReferenceError: appState is not defined",
        "ReferenceError: appState is not defined",
        null,
      ],
    ];
    for (const [err, kept, hidden] of cases) {
      const sanitized = sanitizeActionText(newAction({ call_id: "c", method: "evaluate" }), err);
      expect(sanitized).toContain(kept);
      expect(sanitized).not.toContain(hidden ?? "\u0000");
    }
  });

  test("truncates text without splitting ZWJ emoji sequences", () => {
    const emoji = truncateText("ab 👨‍👩‍👧 family", 6, { redact: false });
    expect(emoji.endsWith("…")).toBe(true);
    expect(emoji.slice(0, -1).endsWith("‍")).toBe(false);
    expect(truncateText("short", 10, { redact: false })).toBe("short");
    expect(truncateText("alpha beta gamma", 12, { redact: false })).toBe("alpha beta…");
  });

  test("evicts older DOM snapshots under byte limit and rejects truncated JSONL", () => {
    const big = ["DIV", {}, "x".repeat(4_000)];
    const r1 = parseTrace(
      writeTrace([
        CONTEXT_RECORD,
        JSON.stringify({ type: "before", callId: "call@1", method: "click" }),
        `{"type":"frame-snapshot","snapshot":{"callId":"call@1",${"x".repeat(4_000)}`,
        snapshotRecord("call@1", big),
        snapshotRecord("call@1", big),
        JSON.stringify({ type: "after", callId: "call@1", error: { message: "failed" } }),
      ]),
      { ...ARCHIVE_DEFAULTS, max_retained_snapshot_bytes: 5_500 },
    );
    expect(r1.snapshots.map((s) => s.call_id)).toEqual(["call@1"]);
    expect(r1.limitations.some((l) => l.includes("Older DOM snapshots were omitted"))).toBe(true);

    const escapedBody = "\\u0061".repeat(2_000);
    const escaped = writeTrace([
      CONTEXT_RECORD,
      `{"type":"frame-snapshot","snapshot":{"callId":"call@1","pageId":"p","html":["P",{},"${escapedBody}"]}}`,
    ]);
    expect(
      parseTrace(escaped, { ...ARCHIVE_DEFAULTS, max_retained_snapshot_bytes: 5_500 }).snapshots,
    ).toHaveLength(1);

    const bad = writeTrace([CONTEXT_RECORD, '{"type":"frame-snapshot","snapshot":{']);
    expect(() => parseTrace(bad)).toThrow(TraceValidationError);
    expect(() => parseTrace(bad)).toThrow(/Invalid JSONL record/u);
  });

  test("redacts secrets in dialog messages within length cap", () => {
    const trace = writeTrace([
      CONTEXT_RECORD,
      JSON.stringify({
        type: "event",
        time: 5,
        class: "BrowserContext",
        method: "dialog",
        params: {
          pageId: PAGE,
          type: "prompt",
          message: `${"x".repeat(1_989)} sk-abcdefghijklmnopqrstuvwx`,
        },
      }),
    ]);
    const dlgMsg = parseTrace(trace).dialogs[0]?.message ?? "";
    expect(dlgMsg).not.toContain("sk-abc");
    expect(dlgMsg.length).toBeLessThanOrEqual(2_000);
  });

  test("tracks popup opener and page close timestamps", () => {
    const trace = writeTrace([
      CONTEXT_RECORD,
      JSON.stringify({
        type: "event",
        time: 5,
        class: "BrowserContext",
        method: "page",
        params: { pageId: "page@a" },
      }),
      JSON.stringify({
        type: "event",
        time: 9,
        class: "BrowserContext",
        method: "page",
        params: { pageId: "page@b", openerPageId: "page@a" },
      }),
      JSON.stringify({
        type: "event",
        time: 12,
        class: "BrowserContext",
        method: "pageClosed",
        params: { pageId: "page@b" },
      }),
    ]);
    const pages = new Map(parseTrace(trace).pages.map((p) => [p.page_id, p]));
    expect(pages.get("page@a")?.opener_page_id).toBeNull();
    expect(pages.get("page@b")).toMatchObject({
      opener_page_id: "page@a",
      opened_at: 9,
      closed_at: 12,
    });
  });
});

describe("site, route, timing, status, URL, dialog, and edge-case boundaries", () => {
  const boundaryFailure = (
    records: NetworkRecord[],
    opts: { error?: string; start?: number } = {},
  ): Failure => {
    const error = opts.error ?? VALUE_MISMATCH;
    const action = expectAction(error, { start: opts.start ?? 30 });
    return newFailure({
      run: pageRun([goto(`${SITE}/join`), click(), action], records),
      action,
      message: error,
      frame: null,
    });
  };

  test.each<[string, string, boolean]>([
    ["shop.example.test", "shop.example.test", true],
    ["api.example.test", "shop.example.test", true],
    ["example.test", "other.test", false],
    ["127.0.0.1", "127.0.0.2", false],
    ["localhost", "127.0.0.1", false],
    ["127.0.0.1", "localhost", false],
    ["[::1]", "[::2]", false],
    ["", "", false],
    ["shop.example.test", "", false],
    ["shop.example.co.uk", "api.example.co.uk", true],
    ["example.co.uk", "other.co.uk", false],
    ["app.github.io", "tracker.github.io", false],
  ])("sameSite(%j, %j) === %s", (a, b, same) => expect(sameSite(a, b)).toBe(same));

  test.each<[string, string, boolean]>([
    ["**/api/user", `${SITE}/api/user`, true],
    ["**/api/**", `${SITE}/api/v2/users/7`, true],
    ["**/api/*", `${SITE}/api/v2/users`, false],
    ["**/api/*", `${SITE}/api/users`, true],
    ["/api/user", `${SITE}/api/user`, true],
    ["**/api/user", `${SITE}/api/users`, false],
    ["**/a.b", `${SITE}/axb`, false],
  ])("routeGlobMatches(%s, %s) === %s", (pattern, url, matches) =>
    expect(routeGlobMatches(pattern, url)).toBe(matches),
  );

  test.each<[number, boolean]>([
    [399, false],
    [400, true],
    [404, false],
    [409, true],
    [500, true],
    [0, true],
    [1, false],
  ])("triggered status %d", (status, blamed) => {
    const rec = net("POST", `${SITE}/api/join`, status, {
      failure: status <= 0 ? "net::ERR_FAILED" : null,
      resource_type: "xhr",
    });
    expect(isTriggeredRequestFailure(rec, boundaryFailure([docRec(`${SITE}/join`), rec]))).toBe(
      blamed,
    );
  });

  test.each<[number, boolean]>([
    [9.9, false],
    [10, true],
    [1_030, true],
    [1_030.1, false],
  ])("triggered timestamp %d", (timestamp, blamed) => {
    const rec = net("POST", `${SITE}/api/join`, 500, { timestamp });
    expect(isTriggeredRequestFailure(rec, boundaryFailure([docRec(`${SITE}/join`), rec]))).toBe(
      blamed,
    );
  });

  test.each<[string, number, boolean]>([
    ["xhr", 500, true],
    ["fetch", 499, false],
    ["fetch", 401, true],
    ["fetch", 403, true],
    ["fetch", 404, false],
    ["document", 404, true],
    ["document", 302, false],
    ["image", 500, false],
  ])("content dependency (%s %d)", (resource_type, status, blamed) => {
    const rec = net("GET", `${SITE}/api/x`, status, { resource_type });
    expect(isContentDependency(rec, boundaryFailure([rec], { error: NOT_FOUND }))).toBe(blamed);
  });

  test.each<[string, string]>([
    ["**/api/user", "**/api/user"],
    ["*/api/user", "*/api/user"],
    ["/api/user?token=abc", "/api/user?token=%3Credacted%3E"],
    [`${SITE}/api/user?q=1`, `${SITE}/api/user?q=%3Credacted%3E`],
    ["//cdn.example.test/home/alice", "<redacted-path>"],
    ["**/home/alice/notes", "<redacted-path>"],
    ["relative/path", "relative/path"],
  ])("sanitizeUrlLike(%s) === %s", (v, exp) => expect(sanitizeUrlLike(v)).toBe(exp));

  test.each<[string, number, string | null, number | null, boolean]>([
    ["confirm", 12, PAGE, null, true],
    ["prompt", 12, PAGE, null, true],
    ["beforeunload", 12, null, null, true],
    ["alert", 12, PAGE, null, false],
    ["confirm", 9, PAGE, null, false],
    ["confirm", 1_031, PAGE, null, false],
    ["confirm", 12, "page@other", null, false],
    ["confirm", 12, PAGE, 12.5, false],
    ["confirm", 12, PAGE, 11, true],
  ])(
    "autoDismissedDialog(%s at %d on %s, handled %s)",
    (kind, timestamp, page_id, handledAt, dismissed) => {
      const action = expectAction(VALUE_MISMATCH);
      const run = pageRun([goto(`${SITE}/a`), click(), action]);
      const dialog: DialogRecord = newDialogRecord({ page_id, kind, message: "Sure?", timestamp });
      run.dialogs = [dialog];
      if (handledAt !== null) {
        run.actions.push(
          newAction({
            call_id: "call@accept",
            start_time: handledAt,
            class_name: "Dialog",
            method: "accept",
          }),
        );
      }
      const f = newFailure({ run, action, message: VALUE_MISMATCH, frame: null });
      expect(autoDismissedDialog(f) === dialog).toBe(dismissed);
    },
  );

  test.each<[string, string | null]>([
    ["waiting for getByText('a \\'quoted\\' (x)') now", "getByText('a \\'quoted\\' (x)')"],
    ["locator('div', { has: locator('p') }).nth(2).click", "locator('div', { has: locator('p') }).nth(2)"],
    [
      "getByRole('row').filter({ hasText: /a)b/ }).first() x",
      "getByRole('row').filter({ hasText: /a)b/ }).first()",
    ],
    ["locator('unterminated", null],
    [`locator('${"a".repeat(500)}')`, null],
    ["no locator here", null],
    ["xlocator('a') then getByTestId('b')", "getByTestId('b')"],
  ])("firstLocator(%#) balances quotes and brackets", (text, expected) =>
    expect(firstLocator(text)).toBe(expected),
  );

  test.each([5, 12, 20, 33])("truncation to %d keeps redaction markers whole", (limit) => {
    const value = "see <redacted-path> and <redacted> then more words here";
    const result = truncateText(value, limit, { redact: false });
    expect(result.length).toBeLessThanOrEqual(limit);
    expect(result.endsWith("…")).toBe(true);
    for (const frag of ["<redacted-p", "<redac"]) {
      const keptWhole =
        !result.includes(frag) || result.includes("<redacted-path>") || result.includes("<redacted>");
      expect(keptWhole).toBe(true);
    }
    expect(result.slice(0, -1)).toBe(value.slice(0, result.length - 1).replace(/[ ,;:]+$/u, ""));
  });

  test("triggered request failure ignores document resources, active actions, and missing actions", () => {
    const docFail = net("POST", `${SITE}/api/join`, 500, { resource_type: "document" });
    const f = boundaryFailure([docRec(`${SITE}/join`), docFail]);
    const fetchRec = { ...docFail, resource_type: "fetch" };
    expect(isTriggeredRequestFailure(docFail, f)).toBe(false);
    expect(
      isTriggeredRequestFailure(
        fetchRec,
        newFailure({ run: f.run, action: f.run.actions[1] ?? null, message: "failed", frame: null }),
      ),
    ).toBe(false);
    expect(
      isTriggeredRequestFailure(
        fetchRec,
        newFailure({ run: f.run, action: null, message: "x", frame: null }),
      ),
    ).toBe(false);
  });

  test("content dependency requires request at or after navigation and missing content", () => {
    const beforeNav = net("GET", `${SITE}/api/x`, 500, { timestamp: 0.5 });
    const atNav = { ...beforeNav, timestamp: 1 };
    const fNav = boundaryFailure([beforeNav, atNav], { error: NOT_FOUND });
    expect(isContentDependency(beforeNav, fNav)).toBe(false);
    expect(isContentDependency(atNav, fNav)).toBe(true);
    expect(isContentDependency(atNav, boundaryFailure([atNav]))).toBe(false);
  });

  test("pageHost prefers main-frame snapshot and ignores cross-origin iframes", () => {
    const docs = [
      docRec("https://previous.test/a", { timestamp: 0.5 }),
      docRec(`${SITE}/join`, { timestamp: 3 }),
      docRec("https://payments.other.test/frame", { timestamp: 5 }),
      docRec("https://later.test/b", { timestamp: 2_000 }),
    ];
    expect(pageHost(boundaryFailure(docs))).toBe("shop.example.test");
    expect(pageHost(boundaryFailure([]))).toBe("");

    const snapHost = boundaryFailure([docRec("https://payments.other.test/frame", { timestamp: 3 })]);
    if (snapHost.action !== null) snapHost.action.after_snapshot = "after@call@expect";
    snapHost.run.snapshots.push(
      newFrameSnapshot({
        name: "after@call@expect",
        call_id: "call@expect",
        page_id: PAGE,
        frame_id: "main",
        frame_url: `${SITE}/join`,
        timestamp: 30,
        html: ["HTML", {}],
      }),
      newFrameSnapshot({
        name: "after@call@expect",
        call_id: "call@expect",
        page_id: PAGE,
        frame_id: "child",
        frame_url: "https://x.test/f",
        timestamp: 31,
        html: ["HTML", {}],
      }),
    );
    expect(pageHost(snapHost)).toBe("shop.example.test");
  });

  test("ignores cross-origin iframe documents and third-party failures during diagnosis", () => {
    const withIframe = pageRun(
      [goto(`${SITE}/join`), click(), expectAction(VALUE_MISMATCH)],
      [
        docRec(`${SITE}/join`, { timestamp: 2 }),
        docRec("https://payments.other.test/frame", { timestamp: 11 }),
        net("POST", `${SITE}/api/join`, 422),
      ],
    );
    expect(diagnose(withIframe).category).toBe("http_failure");

    const thirdPartyOnly = pageRun(
      [goto(`${SITE}/join`), expectAction(NOT_FOUND)],
      [
        docRec(`${SITE}/join`, { timestamp: 2 }),
        net("POST", "https://analytics.other.test/collect", 500, { timestamp: 8 }),
        net("GET", "https://auth.other.test/me", 401, { timestamp: 9 }),
      ],
    );
    expect(diagnose(thirdPartyOnly).category).toBe("assertion_mismatch");
  });

  test("loginPageWasUnexpected checks document redirect timestamp and resource type", () => {
    const redirect = net("GET", `${SITE}/dashboard`, 302, {
      resource_type: "document",
      timestamp: 1_030,
      redirected_to: `${SITE}/login`,
    });
    const unexpectedWith = (r: NetworkRecord) => {
      const act = expectAction(NOT_FOUND);
      return loginPageWasUnexpected(act, pageRun([goto(`${SITE}/login`), act], [r]));
    };
    expect(unexpectedWith(redirect)).toBe(true);
    expect(unexpectedWith({ ...redirect, timestamp: 1_030.5 })).toBe(false);
    expect(unexpectedWith({ ...redirect, resource_type: "fetch" })).toBe(false);
  });

  test("sanitizeUrlPath strips fragments, redacts long or tmp paths, and handles empty query", () => {
    expect([
      sanitizeUrlPath("/a#secret-fragment"),
      sanitizeUrlPath(`/${"a".repeat(2_001)}`),
      sanitizeUrlPath("/tmp/x"),
      sanitizeUrlPath("/a?"),
    ]).toEqual(["/a", "<redacted-path>", "<redacted-path>", "/a"]);
  });

  test("safeCutIndex clamps bounds and avoids splitting combining marks or regional indicators", () => {
    const cases: ReadonlyArray<readonly [string, number, number]> = [
      ["abc", -5, 0],
      ["abc", 9, 3],
      ["a\u0301\u0301b", 2, 0],
      ["x\u{1f1f1}\u{1f1f9}\u{1f1f1}\u{1f1fb}", 3, 1],
    ];
    for (const [value, index, expected] of cases) {
      expect(safeCutIndex(value, index)).toBe(expected);
    }
  });

  test("ignores stale closed popup from earlier step when diagnosing 401 failure", () => {
    const check = expectAction(
      "Error: expect(locator).toHaveText(expected) failed\n\n" +
        'Locator: locator(\'#who\')\nExpected: "Hi Ann"\nReceived: ""\nTimeout: 1000ms',
    );
    check.page_id = null;
    const oldPopup = pageRun(
      [goto(`${SITE}/account`), click(), check],
      [docRec(`${SITE}/account`), net("GET", `${SITE}/api/me`, 401)],
    );
    oldPopup.pages = [
      newPageRecord({ page_id: PAGE, opened_at: 0.1 }),
      newPageRecord({ page_id: "page@oauth", opener_page_id: PAGE, opened_at: 2, closed_at: 4 }),
    ];
    expect(diagnose(oldPopup).category).not.toBe("unknown");
  });

  test("preserves hook root error message over child wait timeout", () => {
    const diag = diagnose(
      newTraceRun({
        trace_path: "trace.zip",
        actions: [
          newAction({
            call_id: "hook@each",
            method: "hook",
            title: "beforeEach hook",
            start_time: 1,
            end_time: 1_010,
            error: "Error: seed failed",
            stack: [newStackFrame({ file: "/repo/tests/example.spec.ts", line: 2 })],
          }),
          newAction({
            call_id: "call@wait",
            parent_id: "hook@each",
            class_name: "Frame",
            method: "waitForSelector",
            start_time: 5,
            end_time: 1_005,
            error: "TimeoutError: page.waitForSelector: Timeout 1000ms exceeded.",
            stack: [newStackFrame({ file: "/repo/tests/example.spec.ts", line: 3 })],
          }),
        ],
      }),
    );
    expect(diag.primary_root_cause).toContain("seed failed");
  });

  test("credits page.route() abort only when matching route and abort both occurred", () => {
    const route = newAction({
      call_id: "call@route",
      start_time: 0.5,
      class_name: "Page",
      method: "setNetworkInterceptionPatterns",
      title: "Route requests",
      params: { url: "**/api/**" },
    });
    const failedFetch = net("GET", `${SITE}/api/user`, -1, {
      failure: "net::ERR_CONNECTION_REFUSED",
      timestamp: 8,
    });
    const routeRun = pageRun(
      [route, goto(`${SITE}/profile`), expectAction(NOT_FOUND)],
      [docRec(`${SITE}/profile`), failedFetch],
    );
    expect(diagnose(routeRun).suggested_checks[0]).not.toContain("test's own page.route()");

    routeRun.actions.push(
      newAction({ call_id: "call@abort", start_time: 8.2, class_name: "Route", method: "abort" }),
    );
    expect(diagnose(routeRun).suggested_checks[0]).toContain("test's own page.route()");

    const abortOnly = pageRun(
      [
        goto(`${SITE}/api/user`),
        expectAction(NOT_FOUND),
        newAction({ call_id: "call@abort", start_time: 8.2, class_name: "Route", method: "abort" }),
      ],
      [failedFetch],
    );
    expect(diagnose(abortOnly).suggested_checks[0]).not.toContain("test's own page.route()");
  });

  test("ignores earlier API 404 after an intervening passing assertion", () => {
    const diag = diagnose(
      newTraceRun({
        trace_path: "trace.zip",
        actions: [
          newAction({
            call_id: "call@get",
            start_time: 1,
            end_time: 2,
            class_name: "APIRequestContext",
            method: "fetch",
            logs: ["← 404 Not Found"],
          }),
          newAction({ call_id: "expect@ok", start_time: 3, end_time: 4, method: "expect" }),
          newAction({
            call_id: "expect@bad",
            start_time: 10,
            end_time: 11,
            method: "expect",
            error: "Error: expect(received).toBe(expected)\n\nExpected: 3\nReceived: 2",
            stack: [FRAME],
          }),
        ],
        network: [net("GET", `${SITE}/missing`, 404, { timestamp: 1.5, resource_type: null })],
      }),
    );
    expect(diag.category).toBe("assertion_mismatch");
  });

  test("keeps failed_action first despite burst of unrelated third-party 500s", () => {
    const beacons = Array.from({ length: 80 }, (_, i) =>
      net("GET", `https://beacon.other.test/${i}`, 500, { timestamp: 5 + i * 0.1 }),
    );
    const burst = analyzeDeterministically(
      [pageRun([goto(`${SITE}/join`), expectAction(VALUE_MISMATCH)], beacons)],
      bundle(),
    );
    expect(burst.diagnosis.category).toBe("assertion_mismatch");
    expect(burst.evidence[0]?.kind).toBe("failed_action");
  });

  test("labels teardown fixture failure as teardown rather than test body never ran", () => {
    const teardown = diagnose(
      newTraceRun({
        trace_path: "trace.zip",
        actions: [
          newAction({ call_id: "hook@after", method: "hook", title: "After Hooks", start_time: 50 }),
          newAction({
            call_id: "fixture@temp",
            parent_id: "hook@after",
            method: "fixture",
            title: 'Fixture "tempProject"',
            start_time: 51,
            error: "Error: cleanup failed: DELETE project 10 -> 409",
            stack: [newStackFrame({ file: "/repo/src/fixtures.ts", line: 9 })],
          }),
        ],
      }),
    ).primary_root_cause;
    expect(teardown).toMatch(/^Fixture "tempProject" failed.*this failure is in teardown/u);
    expect(teardown).not.toContain("never ran");
  });

  test("ignores earlier login redirect after subsequent successful navigation", () => {
    const redir = net("GET", `${SITE}/account`, 302, {
      resource_type: "document",
      timestamp: 3,
      redirected_to: `${SITE}/login`,
    });
    const recovered = pageRun(
      [goto(`${SITE}/account`), expectAction(NOT_FOUND)],
      [redir, docRec(`${SITE}/home`, { timestamp: 8 })],
    );
    expect(diagnose(recovered).category).not.toBe("missing_authentication");
    recovered.network = [redir];
    expect(diagnose(recovered).category).toBe("missing_authentication");

    const laterNav = pageRun(
      [
        goto(`${SITE}/account`),
        goto(`${SITE}/shop`, { start: 20, callId: "call@goto2" }),
        expectAction(NOT_FOUND, { start: 40 }),
      ],
      [redir],
    );
    expect(diagnose(laterNav).category).not.toBe("missing_authentication");
  });

  test("does not blame confirm dialog opened during the failing click itself", () => {
    const clicked = click({ start: 10 });
    clicked.error = "TimeoutError: locator.click: Timeout 1500ms exceeded.";
    clicked.end_time = 1_510;
    const dlgRun = pageRun([goto(`${SITE}/a`), clicked]);
    dlgRun.dialogs = [
      newDialogRecord({ page_id: PAGE, kind: "confirm", message: "Sure?", timestamp: 12 }),
    ];
    const f = newFailure({ run: dlgRun, action: clicked, message: clicked.error, frame: null });
    expect(autoDismissedDialog(f)).toBeNull();
  });

  test("reports the latest actionability blocker after retry logs", () => {
    const log = [
      "waiting for locator('#go')",
      '  locator resolved to <button id="go">Go</button>',
      "  element is not enabled",
      "retrying click action",
      "  element is visible, enabled and stable",
      "  element is outside of the viewport",
    ];
    const retryAct = click();
    retryAct.error =
      "TimeoutError: locator.click: Timeout 1500ms exceeded.\nCall log:\n" +
      log.map((l) => `  - ${l.trim()}`).join("\n");
    retryAct.logs = log;
    const retryCause = diagnose(pageRun([retryAct])).primary_root_cause;
    expect(retryCause).toContain("outside the viewport");
    expect(retryCause).not.toContain("disabled");
  });

  test("ignores failed network requests from another page/tab", () => {
    const otherTab = net("POST", `${SITE}/api/join`, 500, { page_id: "page@other" });
    const tabRun = pageRun(
      [goto(`${SITE}/join`), click(), expectAction(VALUE_MISMATCH)],
      [docRec(`${SITE}/join`), otherTab],
    );
    expect(diagnose(tabRun).category).toBe("assertion_mismatch");
    tabRun.network = [docRec(`${SITE}/join`), { ...otherTab, page_id: PAGE }];
    expect(diagnose(tabRun).category).toBe("http_failure");
  });

  test("matches API response dependency by both URL and HTTP method", () => {
    const diag = diagnose(
      newTraceRun({
        trace_path: "trace.zip",
        actions: [
          newAction({
            call_id: "call@get",
            start_time: 1,
            end_time: 3,
            class_name: "APIRequestContext",
            method: "fetch",
            params: { url: "/expected", method: "GET" },
            logs: ["← 500 Internal Server Error"],
          }),
          newAction({
            call_id: "expect@ok",
            start_time: 10,
            end_time: 11,
            method: "expect",
            error: "Error: expect(received).toBeTruthy()\n\nReceived: false",
            stack: [FRAME],
          }),
        ],
        network: [
          net("POST", `${SITE}/unrelated`, 500, { timestamp: 1.5, resource_type: null }),
          net("GET", `${SITE}/expected`, 500, { timestamp: 2, resource_type: null }),
        ],
      }),
    );
    expect(diag).toMatchObject({
      category: "http_failure",
      primary_root_cause: expect.stringMatching(new RegExp(`^GET ${SITE}/expected returned 500`)),
    });
  });
});
