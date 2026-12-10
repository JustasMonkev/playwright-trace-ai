import { createHash } from "node:crypto";
import { closeSync } from "node:fs";
import { extname } from "node:path";
import { TraceValidationError } from "../errors.ts";
import { ARCHIVE_DEFAULTS, type ArchiveLimits } from "../limits.ts";
import {
  actionIsSensitive,
  redactText,
  sanitizeActionParams,
  sanitizeActionText,
  sanitizeUrl,
  stripAnsi,
  truncateText,
} from "../security/index.ts";
import * as T from "../types.ts";
import { validateTraceGroup } from "./group.ts";
import {
  readMember,
  resolveTracePath,
  traceError as err,
  validateArchive,
  type ValidatedArchive,
  type ZipEntry,
  type ZipSource,
} from "./zip.ts";

const UTF8 = new TextDecoder("utf-8", { fatal: true });

const MIN_TRACE_VERSION = 5;
const MAX_TRACE_VERSION = 10;
const DEFAULT_TRACE_VERSION = 6;
const MAX_JSON_DEPTH = 256;
const SNAPSHOT_PROBE_BYTES = 256;
const MAX_ACTION_LOG_CHARS = 2_000;
const MAX_ACTION_LOGS = 200;
const MAX_ACTION_TOTAL_LOG_CHARS = 64_000;
const MAX_STDIO_BASE64_CHARS = 64_000;
const MAX_STDIO_TEXT_CHARS = 16_000;
const MAX_PAGES = 1_000;
const MAX_DIALOGS = 1_000;
const MAX_DIALOG_KIND_CHARS = 40;
const MAX_DIALOG_MESSAGE_CHARS = 2_000;

const PHASE_PREFIX: Record<string, string> = { before: "before", action: "input", after: "after" };
const RAW_FRAME_SNAPSHOT_RE = /^[\t-\r ]*\{[\t-\r ]*"type"[\t-\r ]*:[\t-\r ]*"frame-snapshot"[\t-\r ]*[,}]/u;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const ERROR_PREFIX_BEFORE_EXPECT_RE = /(^|\n)[ \t]*Error:[ \t]*(?=expect\b)/giu;

const RAW = Symbol();
type RawSnapshot = { readonly [RAW]: true; readonly line: Buffer; readonly member: string };
type Context = T.TraceRun & {
  version: number;
  origin: string;
  action_map: Map<string, T.Action>;
  page_map: Map<string, T.PageRecord>;
};
type ParseState = { records: number; snapshots: Array<[Context, RawSnapshot | T.FrameSnapshot]> };

const num = (value: T.JsonValue | undefined, fallback = 0): number => (typeof value === "number" ? value : fallback);
const int = (value: T.JsonValue | undefined, fallback = 0): number =>
  typeof value === "number" && Number.isInteger(value) ? value : fallback;
const asObj = (value: T.JsonValue | undefined): T.JsonObject => (T.isJsonObject(value) ? value : {});

const makeFrame = (
  file: string,
  line: T.JsonValue | undefined,
  col: T.JsonValue | undefined,
  fn?: T.JsonValue,
): T.StackFrame =>
  T.newStackFrame({
    file,
    line: Math.max(0, int(line)),
    column: Math.max(0, int(col)),
    function: typeof fn === "string" ? fn : null,
  });

function parseFrames(value: T.JsonValue | undefined): T.StackFrame[] {
  if (!Array.isArray(value)) return [];
  const frames: T.StackFrame[] = [];
  for (const item of value) {
    if (!T.isJsonObject(item)) continue;
    const file = T.stringField(item, "file");
    if (file === null) continue;
    frames.push(makeFrame(file, T.field(item, "line"), T.field(item, "column"), T.field(item, "function")));
  }
  return frames;
}

function parseLocation(obj: T.JsonObject, lineKey: string, columnKey: string): T.StackFrame | null {
  const url = T.stringField(obj, "url");
  if (!url) return null;
  return makeFrame(sanitizeUrl(url), T.field(obj, lineKey), T.field(obj, columnKey));
}

function errorMessage(value: T.JsonValue | undefined): string | null {
  if (!T.isJsonObject(value)) {
    return value ? redactText(typeof value === "string" ? value : JSON.stringify(value)) : null;
  }
  const candidates = [
    T.field(asObj(T.field(value, "error")), "message"),
    T.field(value, "message"),
    T.field(asObj(T.field(value, "value")), "s"),
  ];
  const message = candidates.find((item) => typeof item === "string");
  return typeof message === "string" ? redactText(message) : null;
}

function validateRecordObject(value: unknown, member: string): T.JsonObject {
  const name = JSON.stringify(member);
  if (!T.isJsonObject(value)) {
    throw err(`Trace record in ${name} must be an object`);
  }
  const check = (node: unknown, depth: number): void => {
    if (depth > MAX_JSON_DEPTH) {
      throw err(`JSON value in ${name} exceeds the ${MAX_JSON_DEPTH}-level depth limit`);
    }
    if (typeof node === "number" && !Number.isFinite(node)) {
      throw err(`JSON number in ${name} is outside the supported numeric range`);
    }
    if (typeof node === "object" && node !== null) {
      for (const child of Object.values(node)) {
        check(child, depth + 1);
      }
    }
  };
  check(value, 0);
  return value;
}

function decodeRecord(line: Uint8Array, member: string): T.JsonObject {
  let value: unknown;
  try {
    value = JSON.parse(UTF8.decode(line));
  } catch {
    throw err(`Invalid JSONL record in ${JSON.stringify(member)}`);
  }
  return validateRecordObject(value, member);
}

export function* jsonLines(
  source: ZipSource,
  info: ZipEntry,
  limits: ArchiveLimits,
  state: ParseState,
  limitations: string[],
): Generator<T.JsonObject | RawSnapshot> {
  const data = readMember(source, info);
  let pos = 0;
  let decoded = 0;
  while (pos < data.length) {
    const nl = data.indexOf(0x0a, pos);
    const line = data.subarray(pos, nl < 0 ? data.length : nl + 1);
    pos += line.length;
    if (line.length > limits.max_record_bytes) {
      throw err(`JSONL record in ${JSON.stringify(info.filename)} exceeds ${limits.max_record_bytes} bytes`, {
        recovery: "increase_record_bytes",
        requiredValue: limits.max_record_bytes,
      });
    }
    if (line.every((byte) => byte === 0x20 || (byte >= 0x09 && byte <= 0x0d))) {
      continue;
    }
    state.records += 1;
    if (state.records > limits.max_records) {
      throw err(`Trace exceeds the ${limits.max_records}-record limit`);
    }
    if (nl < 0 && decoded > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(UTF8.decode(line));
      } catch {
        limitations.push(
          `The last record in ${JSON.stringify(info.filename)} was cut off (interrupted run?) and was skipped`,
        );
        return;
      }
      decoded += 1;
      yield validateRecordObject(parsed, info.filename);
      continue;
    }
    decoded += 1;
    // Defer JSON parsing of frame-snapshot lines so snapshots dropped by the retention budget are never decoded.
    if (RAW_FRAME_SNAPSHOT_RE.test(line.toString("latin1", 0, SNAPSHOT_PROBE_BYTES))) {
      yield { [RAW]: true, line, member: info.filename };
    } else {
      yield decodeRecord(line, info.filename);
    }
  }
}

function appendLogs(
  ctx: Context,
  action: T.Action,
  values: readonly T.JsonValue[],
  sensitive: boolean | null = null,
): void {
  let chars = action.logs.reduce((total, entry) => total + entry.length, 0);
  for (const raw of values) {
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    let safe = sanitizeActionText(action, text, { sensitive });
    if (safe.length > MAX_ACTION_LOG_CHARS) {
      safe = `<omitted: action log exceeded ${MAX_ACTION_LOG_CHARS} characters>`;
    }
    if (action.logs.length >= MAX_ACTION_LOGS || chars + safe.length > MAX_ACTION_TOTAL_LOG_CHARS) {
      ctx.limitations.push("Action logs were truncated at the parser safety limit");
      return;
    }
    action.logs.push(safe);
    chars += safe.length;
  }
}

function applyOutcome(ctx: Context, action: T.Action, record: T.JsonObject): void {
  const rawError = errorMessage(T.field(record, "error"));
  if (rawError) {
    action.error = rawError;
  }
  const sensitive = actionIsSensitive(action);
  if (sensitive) {
    action.params = sanitizeActionParams(action.method, action.params, { sensitive: true });
    action.title =
      action.method.toLowerCase() === "expect"
        ? "Expect toHaveValue"
        : `${action.class_name}.${action.method}`.replace(/^\.+|\.+$/gu, "");
    action.logs = action.logs.map((entry) => sanitizeActionText(action, entry, { sensitive: true }));
  }
  if (rawError) {
    action.error = sanitizeActionText(action, rawError, { sensitive });
  }
  const logs = T.field(record, "log");
  if (Array.isArray(logs)) {
    appendLogs(ctx, action, logs, sensitive);
  }
}

function frameSnapshot(record: T.JsonObject, phased: boolean): T.FrameSnapshot | null {
  const data = T.field(record, "snapshot");
  if (!T.isJsonObject(data)) return null;
  const callId = T.stringField(data, "callId");
  if (callId === null) return null;
  // v9+ emits snapshot phases (before/action/after) instead of explicit snapshotName strings.
  const prefix = phased ? PHASE_PREFIX[T.stringField(data, "phase") ?? ""] : undefined;
  return T.newFrameSnapshot({
    name: T.stringField(data, "snapshotName") ?? (prefix ? `${prefix}@${callId}` : null),
    call_id: callId,
    page_id: T.stringField(data, "pageId") ?? "",
    frame_id: T.stringField(data, "frameId") ?? "",
    frame_url: sanitizeUrl(T.stringField(data, "frameUrl") ?? ""),
    timestamp: num(T.field(data, "timestamp")),
    html: T.field(data, "html") ?? null,
  });
}

function applyContextOptions(ctx: Context, record: T.JsonObject): void {
  // v5/v6 traces omit the origin field and always represent library-side browser traces.
  const version = int(T.field(record, "version"), DEFAULT_TRACE_VERSION);
  if (version > MAX_TRACE_VERSION) {
    throw err(`Trace schema version ${version} is newer than supported version ${MAX_TRACE_VERSION}`, {
      recovery: "upgrade",
    });
  }
  if (version < MIN_TRACE_VERSION) {
    throw err(`Trace schema version ${version} is older than supported version ${MIN_TRACE_VERSION}`);
  }
  const testTimeout = num(T.field(record, "testTimeout"), -1);
  Object.assign(ctx, {
    version,
    origin: version <= DEFAULT_TRACE_VERSION || T.field(record, "origin") === "library" ? "library" : "testRunner",
    title: T.stringField(record, "title"),
    playwright_version: T.stringField(record, "playwrightVersion"),
    browser_name: T.stringField(record, "browserName"),
    platform: T.stringField(record, "platform"),
    test_timeout_ms: testTimeout >= 0 ? testTimeout : null,
  });
}

function appendActionRecord(ctx: Context, kind: string, record: T.JsonObject, params: T.JsonObject): void {
  if (kind === "before" || kind === "action") {
    const callId = T.stringField(record, "callId");
    if (!callId) {
      ctx.limitations.push(`Ignored ${kind} event without callId`);
      return;
    }
    const method = T.stringField(record, "method") ?? "";
    const title = T.stringField(record, "title") ?? T.stringField(record, "apiName");
    // v10 omits stepId when it matches callId, so fall back to callId for runner/library merging.
    const stepId = T.stringField(record, "stepId") ?? (ctx.version >= 10 ? callId : null);
    const action = T.newAction({
      call_id: callId,
      start_time: num(T.field(record, "startTime")),
      end_time: num(T.field(record, "endTime")),
      title: title === null ? null : redactText(title),
      class_name: T.stringField(record, "class") ?? "",
      method,
      params: sanitizeActionParams(method, params),
      step_id: stepId,
      parent_id: T.stringField(record, "parentId"),
      group: T.stringField(record, "group"),
      page_id: T.stringField(record, "pageId"),
      before_snapshot: T.stringField(record, "beforeSnapshot"),
      input_snapshot: T.stringField(record, "inputSnapshot"),
      after_snapshot: T.stringField(record, "afterSnapshot"),
      stack: parseFrames(T.field(record, "stack")),
    });
    applyOutcome(ctx, action, record);
    ctx.action_map.set(callId, action);
    ctx.actions.push(action);
    return;
  }

  const action = ctx.action_map.get(T.stringField(record, "callId") ?? "");
  if (!action) {
    ctx.limitations.push(`Ignored ${kind} event without matching action`);
    return;
  }
  const point = T.field(record, "point");
  if (kind !== "log" && T.isJsonObject(point)) {
    action.point = Object.fromEntries(Object.entries(point).map(([key, value]) => [key, num(value)]));
  }
  if (kind === "log") {
    const logMessage = T.field(record, "message");
    if (typeof logMessage === "string") {
      appendLogs(ctx, action, [logMessage]);
    }
  } else if (kind === "input") {
    action.input_snapshot = T.stringField(record, "inputSnapshot") ?? action.input_snapshot;
  } else if (kind === "after") {
    action.end_time = num(T.field(record, "endTime"), action.end_time);
    action.after_snapshot = T.stringField(record, "afterSnapshot") ?? action.after_snapshot;
    applyOutcome(ctx, action, record);
  }
}

function stacksMatchOrUnconstrained(left: readonly T.StackFrame[], right: readonly T.StackFrame[]): boolean {
  if (!left.length || !right.length) return true;
  return left.some((lhs) => right.some((rhs) => lhs.file === rhs.file && lhs.line === rhs.line));
}

function appendErrorRecord(ctx: Context, record: T.JsonObject): void {
  const message = T.stringField(record, "message");
  if (!message) return;
  const stack = parseFrames(T.field(record, "stack"));
  const normalizedMessage = stripAnsi(message).replace(ERROR_PREFIX_BEFORE_EXPECT_RE, "$1");
  const messageAction = T.newAction({ call_id: "", method: "expect", error: normalizedMessage });
  const sensitiveAction = actionIsSensitive(messageAction)
    ? messageAction
    : ctx.actions.findLast(
        (action) =>
          actionIsSensitive(action) &&
          (Boolean(action.error) || action.method.toLowerCase() === "expect") &&
          stacksMatchOrUnconstrained(stack, action.stack),
      );
  ctx.errors.push(
    T.newTraceError({
      message: sensitiveAction ? sanitizeActionText(sensitiveAction, message) : redactText(message),
      stack,
    }),
  );
}

function decodeStdioText(record: T.JsonObject): string {
  const text = T.stringField(record, "text");
  if (text) return text;
  const encoded = T.stringField(record, "base64");
  if (encoded === null || encoded.length > MAX_STDIO_BASE64_CHARS) return "";
  if (!BASE64_RE.test(encoded)) return "<invalid base64 stdio>";
  return Buffer.from(encoded, "base64").subarray(0, MAX_STDIO_TEXT_CHARS).toString("utf8");
}

function appendEventRecord(ctx: Context, kind: string, record: T.JsonObject, params: T.JsonObject): void {
  if (kind === "console") {
    const text = T.stringField(record, "text");
    if (text === null) return;
    ctx.console.push(
      T.newConsoleRecord({
        source: "browser",
        level: T.stringField(record, "messageType") ?? "info",
        text: redactText(text),
        timestamp: num(T.field(record, "time")),
        page_id: T.stringField(record, "pageId"),
        location: parseLocation(asObj(T.field(record, "location")), "lineNumber", "columnNumber"),
      }),
    );
  } else if (kind === "stdout" || kind === "stderr") {
    const text = decodeStdioText(record);
    if (!text) return;
    ctx.console.push(
      T.newConsoleRecord({
        source: kind,
        level: kind === "stderr" ? "error" : "info",
        text: redactText(text.slice(0, MAX_STDIO_TEXT_CHARS)),
        timestamp: num(T.field(record, "timestamp")),
      }),
    );
  } else if (kind === "event:page" || kind === "event:pageClosed") {
    const pageId = T.stringField(params, "pageId");
    if (pageId === null) return;
    if (kind === "event:page") {
      if (ctx.page_map.size >= MAX_PAGES) return;
      ctx.page_map.set(
        pageId,
        T.newPageRecord({
          page_id: pageId,
          opener_page_id: T.stringField(params, "openerPageId"),
          opened_at: num(T.field(record, "time")),
        }),
      );
    } else {
      const page = ctx.page_map.get(pageId);
      if (page) {
        page.closed_at = num(T.field(record, "time"));
      }
    }
  } else if (kind === "event:dialog") {
    const dialogType = T.stringField(params, "type");
    if (dialogType === null || ctx.dialogs.length >= MAX_DIALOGS) return;
    ctx.dialogs.push(
      T.newDialogRecord({
        page_id: T.stringField(params, "pageId"),
        kind: dialogType.slice(0, MAX_DIALOG_KIND_CHARS),
        message: truncateText(T.stringField(params, "message") ?? "", MAX_DIALOG_MESSAGE_CHARS),
        timestamp: num(T.field(record, "time")),
      }),
    );
  } else if (kind === "event:pageError") {
    ctx.console.push(
      T.newConsoleRecord({
        source: "page_error",
        level: "error",
        text: errorMessage(T.field(params, "error")) || "Unknown page error",
        timestamp: num(T.field(record, "time")),
        page_id: T.stringField(record, "pageId"),
        location: parseLocation(asObj(T.field(params, "location")), "line", "column"),
      }),
    );
  }
}

function appendResourceSnapshot(ctx: Context, record: T.JsonObject): void {
  const snapshot = asObj(T.field(record, "snapshot"));
  const request = asObj(T.field(snapshot, "request"));
  const response = asObj(T.field(snapshot, "response"));
  const url = T.stringField(request, "url");
  if (!url) return;
  const failureText = T.stringField(response, "_failureText");
  const redirectUrl = T.stringField(response, "redirectURL");
  ctx.network.push(
    T.newNetworkRecord({
      method: T.stringField(request, "method") ?? "GET",
      url: sanitizeUrl(url),
      status: int(T.field(response, "status"), -1),
      status_text: redactText(T.stringField(response, "statusText") ?? ""),
      failure: failureText === null ? null : redactText(failureText),
      resource_type: T.stringField(snapshot, "_resourceType"),
      timestamp: num(T.field(snapshot, "_monotonicTime")),
      duration_ms: num(T.field(snapshot, "time")),
      redirected_to: redirectUrl ? sanitizeUrl(redirectUrl) : null,
      page_id: T.stringField(snapshot, "pageref"),
    }),
  );
}

function appendRecord(ctx: Context, record: T.JsonObject, state: ParseState): void {
  const recordType = T.stringField(record, "type");
  const kind = recordType === "event" ? `event:${T.stringField(record, "method") ?? ""}` : (recordType ?? "");
  const params = asObj(T.field(record, "params"));

  if (kind === "context-options") {
    applyContextOptions(ctx, record);
  } else if (kind === "before" || kind === "action" || kind === "input" || kind === "log" || kind === "after") {
    appendActionRecord(ctx, kind, record, params);
  } else if (kind === "error") {
    appendErrorRecord(ctx, record);
  } else if (kind === "resource-snapshot") {
    appendResourceSnapshot(ctx, record);
  } else if (kind === "frame-snapshot") {
    const snapshot = frameSnapshot(record, ctx.version >= 9);
    if (snapshot) {
      state.snapshots.push([ctx, snapshot]);
    }
  } else {
    appendEventRecord(ctx, kind, record, params);
  }
}

function attachStacks(archive: ValidatedArchive, prefix: string, ctx: Context, limits: ArchiveLimits): void {
  const stacksInfo = archive.entries.get(`${prefix}.stacks`);
  if (!stacksInfo) return;
  const stacksName = JSON.stringify(stacksInfo.filename);
  if (stacksInfo.file_size > limits.max_record_bytes) {
    throw err(`Stack metadata in ${stacksName} exceeds ${limits.max_record_bytes} bytes`);
  }
  const value = decodeRecord(readMember(archive.source, stacksInfo), stacksInfo.filename);
  const files = T.field(value, "files");
  const stacks = T.field(value, "stacks");
  if (!Array.isArray(files) || !files.every((item) => typeof item === "string")) {
    throw err(`Stack metadata in ${stacksName} has invalid files`);
  }
  if (!Array.isArray(stacks)) {
    throw err(`Stack metadata in ${stacksName} has invalid stacks`);
  }

  const byCall = new Map<string, T.StackFrame[]>();
  for (const item of stacks) {
    if (!Array.isArray(item) || item.length !== 2 || !Array.isArray(item[1])) continue;
    if (typeof item[0] !== "number" && typeof item[0] !== "string") continue;
    const frames: T.StackFrame[] = [];
    for (const rawFrame of item[1]) {
      if (!Array.isArray(rawFrame) || rawFrame.length < 4) continue;
      const file = files[int(rawFrame[0], -1)];
      if (file !== undefined) {
        frames.push(makeFrame(file, rawFrame[1], rawFrame[2], rawFrame[3]));
      }
    }
    byCall.set(`call@${item[0]}`, frames);
  }

  for (const action of ctx.actions) {
    if (!action.stack.length) {
      const frames = byCall.get(action.call_id);
      if (frames) {
        action.stack = frames;
      }
    }
  }
}

function parseContext(archive: ValidatedArchive, prefix: string, limits: ArchiveLimits, state: ParseState): Context {
  const ctx: Context = {
    ...T.newTraceRun({ trace_path: "" }),
    version: DEFAULT_TRACE_VERSION,
    origin: "testRunner",
    action_map: new Map(),
    page_map: new Map(),
  };
  for (const name of [`${prefix}.trace`, `${prefix}.network`]) {
    const info = archive.entries.get(name);
    if (!info) continue;
    for (const record of jsonLines(archive.source, info, limits, state, ctx.limitations)) {
      if (RAW in record) {
        state.snapshots.push([ctx, record]);
      } else {
        appendRecord(ctx, record, state);
      }
    }
  }
  attachStacks(archive, prefix, ctx, limits);
  return ctx;
}

function retainSnapshots(
  snapshots: ReadonlyArray<[Context, RawSnapshot | T.FrameSnapshot]>,
  maxRetainedBytes: number,
): void {
  const kept: Array<[Context, T.FrameSnapshot]> = [];
  let used = 0;
  for (const [ctx, payload] of snapshots.toReversed()) {
    const snapshot =
      RAW in payload ? frameSnapshot(decodeRecord(payload.line, payload.member), ctx.version >= 9) : payload;
    if (!snapshot) continue;
    const size = JSON.stringify(snapshot).length;
    if (size > maxRetainedBytes) {
      ctx.limitations.push("A DOM snapshot was omitted at the retained snapshot memory limit");
      continue;
    }
    used += size;
    if (used > maxRetainedBytes) {
      ctx.limitations.push("Older DOM snapshots were omitted at the retained snapshot memory limit");
      break;
    }
    kept.push([ctx, snapshot]);
  }

  for (const [ctx, snapshot] of kept.toReversed()) {
    // v9+ attaches snapshot names and page IDs onto actions from phased frame-snapshot records.
    const action = ctx.version >= 9 && snapshot.name ? ctx.action_map.get(snapshot.call_id) : undefined;
    if (action && snapshot.name) {
      if (snapshot.name.startsWith("before@")) {
        action.before_snapshot ??= snapshot.name;
      } else if (snapshot.name.startsWith("input@")) {
        action.input_snapshot ??= snapshot.name;
      } else if (snapshot.name.startsWith("after@")) {
        action.after_snapshot ??= snapshot.name;
      }
    }
    if (action && snapshot.page_id) {
      action.page_id ??= snapshot.page_id;
    }
    ctx.snapshots.push(snapshot);
  }
}

function loadEmbeddedSources(
  archive: ValidatedArchive,
  contexts: readonly Context[],
  maxSourceBytes: number,
): { sources: Map<string, string>; limitations: string[] } {
  const sources = new Map<string, string>();
  const limitations: string[] = [];
  const files = new Set(
    contexts.flatMap((ctx) => [...ctx.actions, ...ctx.errors].flatMap((entry) => entry.stack)).map((f) => f.file),
  );
  for (const file of files) {
    const digest = createHash("sha1").update(file).digest("hex");
    const info =
      archive.entries.get(`resources/src@${digest}.txt`) ?? archive.entries.get(`src/${digest}${extname(file)}`);
    if (!info) continue;
    if (info.file_size > maxSourceBytes) {
      limitations.push(`Skipped oversized embedded source for ${file}`);
      continue;
    }
    try {
      const raw = readMember(archive.source, info);
      if (raw.includes(0)) {
        limitations.push(`Skipped embedded source for ${file}: not a text file`);
      } else {
        sources.set(file, raw.toString("utf8"));
      }
    } catch (error) {
      if (!(error instanceof TraceValidationError)) throw error;
      limitations.push(`Could not read embedded source for ${file}: ${error.message}`);
    }
  }
  return { sources, limitations };
}

function alignClocks(
  libraryContexts: readonly Context[],
  runnerActions: readonly T.Action[],
  libraryByStep: ReadonlyMap<string, T.Action>,
): void {
  const pair = runnerActions.find((action) => action.start_time && libraryByStep.get(action.step_id ?? "")?.start_time);
  const delta = pair ? pair.start_time - (libraryByStep.get(pair.step_id ?? "")?.start_time ?? 0) : 0;
  if (!delta) return;

  const shift = (timestamp: number): number => (timestamp ? timestamp + delta : timestamp);
  for (const ctx of libraryContexts) {
    for (const action of ctx.actions) {
      action.start_time = shift(action.start_time);
      action.end_time = shift(action.end_time);
    }
    for (const timed of [...ctx.console, ...ctx.network, ...ctx.snapshots, ...ctx.dialogs]) {
      if (timed.timestamp) {
        timed.timestamp += delta;
      }
    }
    for (const page of ctx.page_map.values()) {
      page.opened_at = shift(page.opened_at);
      if (page.closed_at) {
        page.closed_at += delta;
      }
    }
  }
}

function mergeRunnerIntoLibrary(
  libraryActions: T.Action[],
  runnerActions: readonly T.Action[],
  libraryByStep: ReadonlyMap<string, T.Action>,
): T.Action[] {
  const remap = new Map<string, string>();
  for (const runnerAction of runnerActions) {
    const libraryAction = libraryByStep.get(runnerAction.step_id ?? "");
    const parentId = runnerAction.parent_id ? (remap.get(runnerAction.parent_id) ?? runnerAction.parent_id) : null;
    if (libraryAction) {
      Object.assign(libraryAction, {
        start_time: runnerAction.start_time || libraryAction.start_time,
        end_time: runnerAction.end_time || libraryAction.end_time,
        error: runnerAction.error || libraryAction.error,
        stack: libraryAction.stack.length ? libraryAction.stack : runnerAction.stack,
        title: libraryAction.title || runnerAction.title,
        group: runnerAction.group || libraryAction.group,
        runner_category: runnerAction.method,
        parent_id: parentId ?? libraryAction.parent_id,
      });
      remap.set(runnerAction.call_id, libraryAction.call_id);
    } else {
      if (parentId) {
        runnerAction.parent_id = parentId;
      }
      libraryActions.push(runnerAction);
    }
  }
  return libraryActions;
}

function parseTraceAt(path: string, limits: ArchiveLimits, computeDigest: boolean): T.TraceRun {
  const tracePath = resolveTracePath(path);
  const archive = validateArchive(tracePath, limits, { computeDigest });
  try {
    const state: ParseState = { records: 0, snapshots: [] };
    const contexts = archive.prefixes.map((prefix) => parseContext(archive, prefix, limits, state));
    retainSnapshots(state.snapshots, limits.max_retained_snapshot_bytes);
    const { sources, limitations: sourceLimitations } = loadEmbeddedSources(archive, contexts, limits.max_source_bytes);

    const libraryContexts = contexts.filter((ctx) => ctx.origin === "library");
    const runnerContexts = contexts.filter((ctx) => ctx.origin === "testRunner");
    const libraryActions = libraryContexts.flatMap((ctx) => ctx.actions);
    const runnerActions = runnerContexts.flatMap((ctx) => ctx.actions);
    const libraryByStep = new Map(
      libraryActions.flatMap((action) => (action.step_id ? [[action.step_id, action] as const] : [])),
    );

    alignClocks(libraryContexts, runnerActions, libraryByStep);
    const actions = mergeRunnerIntoLibrary(libraryActions, runnerActions, libraryByStep);

    const byTime = (left: { timestamp: number }, right: { timestamp: number }): number =>
      left.timestamp - right.timestamp;
    const network = new Map(
      contexts
        .flatMap((ctx) => ctx.network)
        .map((record) => [JSON.stringify([record.method, record.url, record.status, record.timestamp]), record]),
    );
    const library = libraryContexts.find((ctx) => ctx.browser_name) ?? libraryContexts[0];
    const runner = runnerContexts[0];
    const versions = [...new Set(contexts.map((ctx) => ctx.version))].sort((a, b) => a - b);
    const limitations = [
      ...sourceLimitations,
      ...contexts.flatMap((ctx) => ctx.limitations),
      ...(versions.length > 1 ? [`Archive contains multiple trace schema versions: [${versions.join(", ")}]`] : []),
    ];

    return T.newTraceRun({
      trace_path: tracePath,
      archive_identity: archive.identity,
      archive_digest: archive.digest,
      title: libraryContexts.find((ctx) => ctx.title)?.title ?? (library ?? runner)?.title ?? null,
      playwright_version: contexts.find((ctx) => ctx.playwright_version)?.playwright_version ?? null,
      trace_versions: versions,
      browser_name: library?.browser_name ?? null,
      platform: (library ?? runner)?.platform ?? null,
      test_timeout_ms: runner?.test_timeout_ms ?? null,
      actions: actions.sort((a, b) => a.start_time - b.start_time || a.end_time - b.end_time),
      errors: contexts.flatMap((ctx) => ctx.errors),
      console: contexts.flatMap((ctx) => ctx.console).sort(byTime),
      network: [...network.values()].sort(byTime),
      snapshots: contexts.flatMap((ctx) => ctx.snapshots),
      pages: contexts.flatMap((ctx) => [...ctx.page_map.values()]),
      dialogs: contexts.flatMap((ctx) => ctx.dialogs),
      embedded_sources: sources,
      limitations: [...new Set(limitations)],
    });
  } finally {
    closeSync(archive.source.fd);
  }
}

const duplicateArchiveError = (): TraceValidationError =>
  err("Duplicate trace archive supplied; each attempt needs a distinct trace.zip");

export const parseTrace = (tracePath: string, limits: ArchiveLimits = ARCHIVE_DEFAULTS): T.TraceRun =>
  parseTraceAt(tracePath, limits, false);

export function parseTraces(tracePaths: readonly string[], limits: ArchiveLimits = ARCHIVE_DEFAULTS): T.TraceRun[] {
  if (!tracePaths.length) {
    throw err("At least one trace archive is required");
  }
  if (tracePaths.length > limits.max_archives) {
    throw err(`Received ${tracePaths.length} trace archives; limit is ${limits.max_archives}`, {
      recovery: "increase_trace_count",
      requiredValue: tracePaths.length,
    });
  }
  const normalized = tracePaths.map(resolveTracePath);
  if (new Set(normalized).size !== normalized.length) {
    throw duplicateArchiveError();
  }
  const seen = new Set<string>();
  return normalized.map((tracePath) => {
    const run = parseTraceAt(tracePath, limits, normalized.length > 1);
    for (const key of [run.archive_identity?.join(":"), run.archive_digest]) {
      if (!key) continue;
      if (seen.has(key)) {
        throw duplicateArchiveError();
      }
      seen.add(key);
    }
    return run;
  });
}

export function parseFailedTraces(tracePaths: readonly string[], limits: ArchiveLimits): T.TraceRun[] {
  const runs = parseTraces(tracePaths, limits);
  validateTraceGroup(runs);
  return runs;
}
