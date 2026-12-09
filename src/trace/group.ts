import { basename, dirname } from "node:path";
import { TraceValidationError } from "../errors.ts";
import { redactText } from "../security/index.ts";
import type { TraceRun } from "../types.ts";

export type TestIdentity = readonly [string, string, string, string];

export const runFailed = (run: TraceRun): boolean =>
  run.errors.length > 0 || run.actions.some((action) => Boolean(action.error));

export const framePaths = (run: TraceRun): string[] =>
  [...run.actions, ...run.errors]
    .flatMap((entry) => entry.stack)
    .map((frame) => frame.file.replaceAll("\\", "/"));

export const identityKey = (identity: TestIdentity): string => identity.join("\u0000");

export const notFailed = (): TraceValidationError =>
  new TraceValidationError("Trace does not contain a failed action or test error; analyze a failed trace.zip", {
    recovery: "capture_trace",
    code: "trace_not_failed",
  });

export function testIdentity(run: TraceRun): TestIdentity | null {
  const browser = run.browser_name || "<unknown-browser>";
  const platform = run.platform || "<unknown-platform>";
  const paths = framePaths(run);
  const source = paths.find((path) => /(?:^|\/)[^/]+\.(?:spec|test)\.[cm]?[jt]sx?$/iu.test(path)) ?? paths[0];
  if (!run.title) {
    if (!source || run.browser_name) {
      return null;
    }
    const dirTitle = redactText(basename(dirname(run.trace_path)).replace(/-retry\p{Nd}+$/u, ""));
    return [dirTitle, source, browser, platform];
  }
  const location = /[^›]+?\.(?:spec|test)\.[cm]?[jt]sx?:\p{Nd}+/iu.exec(run.title)?.[0] ?? source;
  return location ? [run.title, location, browser, platform] : null;
}

export function validateTraceGroup(runs: readonly TraceRun[]): void {
  if (!runs.some(runFailed)) {
    throw notFailed();
  }
  if (runs.length < 2) {
    return;
  }
  if (runs.some((run) => !run.platform)) {
    throw new TraceValidationError(
      "Multiple traces need platform metadata to establish that they are attempts of the same target",
      { recovery: "analyze_separately" },
    );
  }
  const identities = runs.map(testIdentity);
  const distinct = new Set(identities.map((id) => (id ? identityKey(id) : null)));
  if (identities.includes(null) || distinct.size !== 1) {
    throw new TraceValidationError(
      "Multiple traces must be attempts of the same identified test, browser, and platform; " +
        "analyze unrelated or setup-project traces separately",
      { recovery: "analyze_separately" },
    );
  }
}
