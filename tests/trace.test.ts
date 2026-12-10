import { createHash } from "node:crypto";
import { copyFileSync, linkSync, mkdtempSync, readFileSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { TraceValidationError } from "../src/errors.ts";
import { ARCHIVE_DEFAULTS, type ArchiveLimits } from "../src/limits.ts";
import { validateTraceGroup } from "../src/trace/group.ts";
import { jsonLines, parseTrace, parseTraces } from "../src/trace/parse.ts";
import { validateArchive } from "../src/trace/zip.ts";
import type { TraceRun } from "../src/types.ts";
import { writeZip, type ZipMembers } from "./helpers/trace-zip.ts";

type GoldenCase = {
  name: string;
  members: Record<string, { text: string } | { base64: string }>;
  limits: Partial<ArchiveLimits>;
  expected: unknown;
};

const goldenCases: GoldenCase[] = JSON.parse(
  readFileSync(join(import.meta.dirname, "goldens", "trace-cases.json"), "utf8"),
);
const sha = (data: string): string => createHash("sha256").update(data).digest("hex");
const tempDir = (): string => mkdtempSync(join(tmpdir(), "trace-"));
const jsonl = (...records: object[]): string => records.map((record) => JSON.stringify(record)).join("\n");
const writeTrace = (members: ZipMembers): string => {
  const path = join(tempDir(), "trace.zip");
  writeZip(path, members);
  return path;
};
const library = { type: "context-options", version: 8, origin: "library", options: {} };

const summarize = (run: TraceRun): unknown =>
  JSON.parse(
    JSON.stringify({
      ...run,
      trace_path: "<trace>",
      archive_identity: null,
      snapshots: run.snapshots.map((snapshot) => ({ ...snapshot, html: sha(JSON.stringify(snapshot.html)) })),
      embedded_sources: Object.fromEntries([...run.embedded_sources].map(([key, value]) => [key, sha(value)])),
    }),
  );

function outcome(path: string, limits: ArchiveLimits): unknown {
  try {
    return summarize(parseTrace(path, limits));
  } catch (error) {
    if (!(error instanceof TraceValidationError)) throw error;
    return { error: error.message, recovery: error.recovery, required_value: error.requiredValue };
  }
}

describe("parseTrace golden cases", () => {
  test.each(goldenCases.map((item) => [item.name, item] as const))("%s", (_name, item) => {
    const members = Object.entries(item.members).map(
      ([name, value]) => [name, "text" in value ? value.text : Buffer.from(value.base64, "base64")] as const,
    );
    expect(outcome(writeTrace(members), { ...ARCHIVE_DEFAULTS, ...item.limits })).toEqual(item.expected);
  });
});

describe("archive validation and path handling", () => {
  test("enforces max_archives limit with recovery metadata", () => {
    const missing = join(tempDir(), "missing.zip");
    expect(() => parseTraces([missing, missing], { ...ARCHIVE_DEFAULTS, max_archives: 1 })).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("2 trace archives; limit is 1"),
        recovery: "increase_trace_count",
        requiredValue: 2,
      }),
    );
  });

  test("rejects duplicate trace archives across same path, hardlink, and copy", () => {
    const dup = writeTrace({ "test.trace": "" });
    const hardlink = join(tempDir(), "hardlink.zip");
    const copy = join(tempDir(), "copy.zip");
    linkSync(dup, hardlink);
    copyFileSync(dup, copy);
    for (const pair of [
      [dup, dup],
      [dup, hardlink],
      [dup, copy],
    ]) {
      expect(() => parseTraces(pair)).toThrow("Duplicate trace archive");
    }
  });

  test("rejects symlink loops when resolving trace paths", () => {
    const loop = join(tempDir(), "trace.zip");
    symlinkSync("trace.zip", loop);
    expect(() => parseTraces([loop])).toThrow("Cannot resolve trace archive");
  });

  test("reads from the validated file descriptor even if the path is swapped (TOCTOU)", () => {
    const trace = writeTrace({ "test.trace": jsonl({ type: "context-options", version: 8, title: "small" }) });
    const replacement = writeTrace({
      "test.trace": jsonl({ type: "context-options", version: 8, title: "replacement" }),
    });
    const validated = validateArchive(
      trace,
      { ...ARCHIVE_DEFAULTS, max_archive_bytes: 1_000 },
      { computeDigest: false },
    );
    unlinkSync(trace);
    renameSync(replacement, trace);
    const info = validated.entries.get("test.trace");
    if (!info) throw new Error("missing member");
    const records = [...jsonLines(validated.source, info, ARCHIVE_DEFAULTS, { records: 0, snapshots: [] }, [])];
    expect(records).toEqual([{ type: "context-options", version: 8, title: "small" }]);
    expect(parseTrace(trace).title).toBe("replacement");
  });
});

describe("trace schema versions", () => {
  test("rejects trace schema versions newer than 10 and older than 5", () => {
    expect(() => parseTrace(writeTrace({ "test.trace": jsonl({ type: "context-options", version: 11 }) }))).toThrow(
      "Trace schema version 11 is newer than supported version 10",
    );
    expect(() => parseTrace(writeTrace({ "test.trace": jsonl({ type: "context-options", version: 4 }) }))).toThrow(
      "older than supported",
    );
  });

  test("parses v5 and v6 library traces with browser and platform metadata", () => {
    for (const version of [5, 6]) {
      const trace = writeTrace({
        "trace.trace": jsonl(
          { type: "context-options", version, browserName: "chromium", platform: "linux", options: {} },
          {
            type: "action",
            callId: "call@1",
            startTime: 1,
            endTime: 2,
            apiName: "page.click",
            class: "Page",
            method: "click",
            error: { message: "boom" },
          },
        ),
      });
      expect(parseTrace(trace)).toMatchObject({
        browser_name: "chromium",
        platform: "linux",
        trace_versions: [version],
      });
    }
  });

  test("records pageClosed for a known page once the page cap is reached", () => {
    const pages = Array.from({ length: 1_000 }, (_, index) => ({
      type: "event",
      method: "page",
      time: 1,
      params: { pageId: `p${index}` },
    }));
    const trace = writeTrace({
      "trace.trace": jsonl(library, ...pages, { type: "event", method: "pageClosed", time: 5, params: { pageId: "p0" } }),
    });
    const run = parseTrace(trace);
    expect(run.pages).toHaveLength(1_000);
    expect(run.pages[0]).toMatchObject({ page_id: "p0", closed_at: 5 });
  });

  test("merges v10 runner and library actions with phased snapshots", () => {
    const v10 = writeTrace({
      "test.trace": jsonl(
        { type: "context-options", version: 10, origin: "testRunner" },
        { type: "before", callId: "id@2", startTime: 100, class: "Test", method: "pw:api", title: "Click", params: {} },
        { type: "after", callId: "id@2", endTime: 200, error: { message: "Timeout 1500ms exceeded." } },
      ),
      "1-trace.trace": jsonl(
        { type: "context-options", version: 10, origin: "library" },
        {
          type: "before",
          callId: "id@2",
          startTime: 100,
          class: "Frame",
          method: "click",
          params: { selector: "#go" },
        },
        {
          type: "frame-snapshot",
          snapshot: { callId: "id@2", phase: "before", pageId: "page@1", frameId: "frame@1", html: ["BODY"] },
        },
        {
          type: "frame-snapshot",
          snapshot: { callId: "id@2", phase: "action", pageId: "page@1", frameId: "frame@1", html: ["BODY"] },
        },
        { type: "after", callId: "id@2", endTime: 200, error: { message: "Timeout 1500ms exceeded." } },
        {
          type: "frame-snapshot",
          snapshot: { callId: "id@2", phase: "after", pageId: "page@1", frameId: "frame@1", html: ["BODY"] },
        },
      ),
    });
    const run = parseTrace(v10);
    expect(run.trace_versions).toEqual([10]);
    expect(run.actions).toHaveLength(1);
    expect(run.actions[0]).toMatchObject({
      call_id: "id@2",
      runner_category: "pw:api",
      page_id: "page@1",
      before_snapshot: "before@id@2",
      input_snapshot: "input@id@2",
      after_snapshot: "after@id@2",
    });
    expect(run.snapshots.map((snapshot) => snapshot.name)).toEqual(["before@id@2", "input@id@2", "after@id@2"]);
  });

  test("groups Playwright 1.65 v10 retry traces without error", () => {
    const retryPaths = ["attempt0", "attempt1", "attempt2"].map((name) =>
      join(import.meta.dirname, "fixtures", "v10-retry", `${name}.zip`),
    );
    const retries = parseTraces(retryPaths);
    expect(retries.map((run) => [run.browser_name, run.title])).toEqual(
      Array(3).fill(["chromium", "63-retries-flaky.spec.ts:2 › retries then fails always"]),
    );
    expect(() => validateTraceGroup(retries)).not.toThrow();
  });
});

describe("actions, clock alignment, events, and embedded sources", () => {
  test("parses split runner actions, sanitizes network records, and loads embedded sources", () => {
    const sourcePath = "/repo/tests/example.spec.ts";
    const sourceName = `resources/src@${createHash("sha1").update(sourcePath).digest("hex")}.txt`;
    const split = parseTrace(
      writeTrace({
        "test.trace": jsonl(
          {
            type: "context-options",
            version: 8,
            origin: "testRunner",
            browserName: "",
            platform: "linux",
            playwrightVersion: "1.61.0",
            wallTime: 0,
            monotonicTime: 10,
            testTimeout: 1000,
            options: {},
          },
          {
            type: "before",
            callId: "expect@1",
            stepId: "expect@1",
            startTime: 20,
            title: "Expect toHaveText",
            class: "Test",
            method: "expect",
            params: { expected: "Ready" },
            stack: [{ file: sourcePath, line: 4, column: 2 }],
          },
          {
            type: "after",
            callId: "expect@1",
            endTime: 30,
            error: { message: "\u001b[31mExpected Ready, received Pending\u001b[0m" },
          },
          {
            type: "error",
            message: "Expected Ready, received Pending",
            stack: [{ file: sourcePath, line: 4, column: 2 }],
          },
        ),
        "test.network": jsonl({
          type: "resource-snapshot",
          snapshot: {
            _monotonicTime: 25,
            time: 12,
            _resourceType: "fetch",
            request: {
              method: "GET",
              url: "https://example.test/api?token=secret-value",
              headers: [{ name: "authorization", value: "Bearer secret" }],
              postData: { text: "password=never-store-this" },
            },
            response: {
              status: 500,
              statusText: "Server Error",
              headers: [],
              content: { text: "sensitive body" },
            },
          },
        }),
        [sourceName]: "import { test } from '@playwright/test';\ntest('x', () => {});\n",
      }),
    );
    expect(split.playwright_version).toBe("1.61.0");
    expect(split.actions[0]?.error).toBe("Expected Ready, received Pending");
    expect(split.network[0]?.url).toBe("https://example.test/api?token=%3Credacted%3E");
    expect(JSON.stringify(summarize(split))).not.toContain("sensitive body");
    expect(split.embedded_sources.get(sourcePath)).toMatch(/^import \{ test \}/u);
  });

  test("aligns library action and network timestamps to the runner clock", () => {
    const aligned = parseTrace(
      writeTrace({
        "browser.trace": jsonl(library, {
          type: "before",
          callId: "call@1",
          stepId: "step@1",
          startTime: 100,
          title: "Click",
          class: "Page",
          method: "click",
        }),
        "browser.network": jsonl({
          type: "resource-snapshot",
          snapshot: {
            _monotonicTime: 102,
            time: 1,
            _resourceType: "fetch",
            request: { method: "GET", url: "https://example.test/api" },
            response: { status: 500, statusText: "Error" },
          },
        }),
        "test.trace": jsonl(
          { type: "context-options", version: 8, origin: "testRunner", options: {} },
          {
            type: "before",
            callId: "test@1",
            stepId: "step@1",
            startTime: 1_000,
            title: "Click",
            class: "Test",
            method: "pw:api",
          },
        ),
      }),
    );
    expect([aligned.actions[0]?.start_time, aligned.network[0]?.timestamp]).toEqual([1_000, 1_002]);
  });

  test("records pageError, browser console, and redacted stderr events", () => {
    const events = parseTrace(
      writeTrace({
        "test.trace": jsonl(
          library,
          {
            type: "event",
            method: "pageError",
            time: 4,
            params: {
              error: { message: "TypeError: boom" },
              location: { url: "https://example.test/app.js?token=secret", line: 9, column: 2 },
            },
          },
          { type: "console", messageType: "warning", text: "browser warning", time: 5, location: {} },
          { type: "stderr", text: 'password="never send"', timestamp: 6 },
        ),
      }),
    );
    expect(events.console.map((entry) => entry.source)).toEqual(["page_error", "browser", "stderr"]);
    expect(events.console[0]?.location?.file).toMatch(/\?token=%3Credacted%3E$/u);
    expect(events.console[2]?.text).not.toContain("never send");
  });

  test("skips binary embedded source files with a limitation", () => {
    const sourcePath = "/repo/tests/example.spec.ts";
    const sourceName = `resources/src@${createHash("sha1").update(sourcePath).digest("hex")}.txt`;
    const binary = parseTrace(
      writeTrace({
        "test.trace": jsonl(
          { type: "context-options", version: 8, origin: "testRunner" },
          {
            type: "before",
            callId: "c1",
            startTime: 1,
            class: "Test",
            method: "step",
            title: "Click",
            stack: [{ file: sourcePath, line: 1, column: 1 }],
          },
          { type: "after", callId: "c1", endTime: 2, error: { message: "Error: boom" } },
        ),
        [sourceName]: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff]),
      }),
    );
    expect(binary.embedded_sources.size).toBe(0);
    expect(binary.limitations).toContain(`Skipped embedded source for ${sourcePath}: not a text file`);
  });
});

describe("secret redaction and safety caps", () => {
  test("redacts typed secrets from fill action title and params", () => {
    const filled = parseTrace(
      writeTrace({
        "test.trace": jsonl(library, {
          type: "before",
          callId: "call@1",
          startTime: 1,
          title: "Fill password-secret",
          class: "Locator",
          method: "fill",
          params: { selector: "#password", value: "password-secret" },
        }),
      }),
    );
    expect(filled.actions[0]?.title).toBe("Locator.fill");
    expect(filled.actions[0]?.params).toEqual({ selector: "#password", value: "<redacted>" });
  });

  test("caps action logs at 200 entries and redacts sensitive payloads", () => {
    const capped = parseTrace(
      writeTrace({
        "test.trace": jsonl(
          library,
          {
            type: "before",
            callId: "call@1",
            startTime: 1,
            title: "Fill arbitrary-secret-title",
            class: "Locator",
            method: "fill",
            params: { value: "arbitrary-secret-param" },
            log: Array.from({ length: 500 }, (_, index) => `typed-arbitrary-secret-${index}`),
          },
          {
            type: "after",
            callId: "call@1",
            endTime: 2,
            error: { message: "typed arbitrary-secret-error then timed out" },
          },
        ),
      }),
    );
    expect(capped.actions[0]?.logs).toHaveLength(200);
    expect(capped.limitations.join(" ")).toContain("parser safety limit");
    expect(JSON.stringify(summarize(capped))).not.toContain("arbitrary-secret");
  });

  test("omits sensitive toHaveValue payloads across before, after, and error events", () => {
    const frame = { file: "tests/checkout.spec.ts", line: 12, column: 5 };
    const cases: Array<[object[], string[]]> = [
      [
        [
          { type: "context-options", version: 8, origin: "testRunner", options: {} },
          {
            type: "before",
            callId: "e1",
            startTime: 1,
            title: "Expect toHaveValue arbitrary-expected-secret",
            class: "Test",
            method: "expect",
            params: { expression: "to.have.value", expectedText: [{ string: "arbitrary-expected-secret" }] },
          },
          {
            type: "after",
            callId: "e1",
            endTime: 2,
            error: {
              message:
                "expect(locator).toHaveValue\nExpected: arbitrary-expected-secret\nReceived: arbitrary-received-secret",
            },
          },
          { type: "error", message: "Expected: arbitrary-expected-secret\nReceived: arbitrary-received-secret" },
        ],
        ["arbitrary-expected-secret", "arbitrary-received-secret"],
      ],
      [
        [
          library,
          {
            type: "before",
            callId: "e1",
            startTime: 1,
            title: "Expect assertion",
            class: "Test",
            method: "expect",
            params: { expression: "opaque-expression-value", expectedText: [{ string: "opaque-param-value" }] },
            log: ["checking opaque-log-value"],
          },
          {
            type: "after",
            callId: "e1",
            endTime: 2,
            error: {
              message: "expect(locator).toHaveValue\nExpected: opaque-expected-value\nReceived: opaque-received-value",
            },
            log: ["received opaque-after-log-value"],
          },
        ],
        [
          "opaque-expected-value",
          "opaque-received-value",
          "opaque-param-value",
          "opaque-expression-value",
          "opaque-log-value",
          "opaque-after-log-value",
        ],
      ],
      [
        [
          library,
          {
            type: "before",
            callId: "e1",
            title: "Expect toHaveValue title-secret",
            class: "Test",
            method: "expect",
            params: {},
          },
          {
            type: "after",
            callId: "e1",
            error: { message: "Expected: bare-expected-secret\nReceived: bare-received-secret" },
          },
        ],
        ["title-secret", "bare-expected-secret", "bare-received-secret"],
      ],
      [
        [
          library,
          {
            type: "before",
            callId: "e1",
            title: "Expect toHaveValue",
            class: "Test",
            method: "expect",
            params: { expression: "to.have.value" },
            stack: [frame],
          },
          { type: "after", callId: "e1", error: { message: "expect(locator).toHaveValue mismatch" } },
          { type: "error", message: "Expected: pin-expected-secret\nReceived: pin-received-secret", stack: [frame] },
        ],
        ["pin-expected-secret", "pin-received-secret"],
      ],
      [
        [
          library,
          {
            type: "before",
            callId: "e1",
            title: "Expect toHaveValue",
            class: "Test",
            method: "expect",
            params: { expression: "to.have.value" },
          },
          { type: "after", callId: "e1", error: { message: "expect(locator).toHaveValue mismatch" } },
          {
            type: "error",
            message: "Expected: stackless-expected-secret\nReceived: stackless-received",
            stack: [frame],
          },
        ],
        ["stackless-expected-secret", "stackless-received"],
      ],
    ];
    for (const [records, secrets] of cases) {
      const result = parseTrace(writeTrace({ "test.trace": jsonl(...records) }));
      const payload = JSON.stringify(summarize(result));
      for (const secret of secrets) {
        expect(payload).not.toContain(secret);
      }
      expect(payload).toContain("sensitive values omitted");
      expect(result.actions[0]?.title).toBe("Expect toHaveValue");
    }
  });

  test("redacts standalone error events prefixed with Error: before expect(locator).toHaveValue", () => {
    const result = parseTrace(
      writeTrace({
        "test.trace": jsonl(library, {
          type: "error",
          message:
            "Error: expect(locator).toHaveValue(expected)\n" +
            "Expected: standalone-expected-secret\nReceived: standalone-received-secret",
        }),
      }),
    );
    const payload = JSON.stringify(summarize(result));
    expect(payload).not.toContain("standalone-expected-secret");
    expect(payload).not.toContain("standalone-received-secret");
    expect(result.errors[0]?.message).toContain("sensitive values omitted");
  });

  test("redacts error events after a toHaveValue before action with no after error", () => {
    const result = parseTrace(
      writeTrace({
        "test.trace": jsonl(
          library,
          {
            type: "before",
            callId: "e1",
            startTime: 1,
            title: "Expect toHaveValue",
            class: "Test",
            method: "expect",
            params: { expression: "to.have.value", expectedText: [{ string: "midstep-expected-secret" }] },
          },
          {
            type: "error",
            message: "Expected: midstep-expected-secret\nReceived: midstep-received-secret",
          },
        ),
      }),
    );
    const payload = JSON.stringify(summarize(result));
    expect(payload).not.toContain("midstep-expected-secret");
    expect(payload).not.toContain("midstep-received-secret");
    expect(result.errors[0]?.message).toContain("sensitive values omitted");
  });

  test("does not redact unrelated error events after a successful fill action", () => {
    const unrelated = parseTrace(
      writeTrace({
        "test.trace": jsonl(
          library,
          { type: "before", callId: "c1", class: "Locator", method: "fill", params: { value: "typed-secret" } },
          { type: "after", callId: "c1" },
          { type: "error", message: "Expected: Ready\nReceived: Pending" },
        ),
      }),
    );
    expect(unrelated.errors[0]?.message).toBe("Expected: Ready\nReceived: Pending");
  });
});
