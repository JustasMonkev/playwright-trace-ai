import { RepositoryError, TraceValidationError, type TraceRecovery } from "../errors.ts";
import { redactCredentials } from "../security/index.ts";
import { styled, type Io } from "./io.ts";

type FailureContext = {
  traces: readonly string[];
  repo: string | undefined;
  json: boolean;
  verbose: boolean;
};

type Hint = readonly ["Next: " | "Then: " | "  ", string];

type RecoverySpec = {
  code: string;
  hints: (requiredValue: number | null, context: FailureContext) => string | Hint[];
};

type JsonErrorPayload = {
  code: string;
  message: string;
  next: string[];
  exit_code?: number;
  recovery?: string | null;
  required_value?: number | null;
};

const PROVIDE_TRACE = "playwright-trace-ai analyze <failed-trace.zip> --repo <project-root>";
const CAPTURE_TRACE = "npx playwright test --trace=retain-on-failure";

function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", `'"'"'`)}'`;
}

function formatSingleTraceCommand(trace: string, context: FailureContext): string {
  const args = ["playwright-trace-ai", "analyze", trace];
  if (context.repo !== undefined) args.push("--repo", context.repo);
  if (context.json) args.push("--json");
  if (context.verbose) args.push("--verbose");
  return boundedErrorText(args.map(shellQuote).join(" "));
}

export function boundedErrorText(value: string): string {
  const cleaned = redactCredentials(value).replaceAll("\n", " ").trim();
  return cleaned.length > 500 ? `${cleaned.slice(0, 499)}…` : cleaned;
}

const RECOVERY: Record<TraceRecovery, RecoverySpec> = {
  provide_trace: {
    code: "trace_not_found",
    hints: () => PROVIDE_TRACE,
  },
  analyze_separately: {
    code: "trace_group_mismatch",
    hints: (_n, context) => [
      ["Next: ", "analyze each trace separately:"],
      ...context.traces.map((trace): Hint => ["  ", formatSingleTraceCommand(trace, context)]),
    ],
  },
  increase_trace_bytes: {
    code: "trace_too_large",
    hints: (required) => `increase --max-trace-bytes to at least ${required}.`,
  },
  increase_trace_count: {
    code: "too_many_traces",
    hints: (required) => `increase --max-traces to at least ${required}, or analyze fewer traces.`,
  },
  increase_record_bytes: {
    code: "record_too_large",
    hints: (required) => `increase --max-record-bytes above ${required}.`,
  },
  upgrade: {
    code: "trace_schema_unsupported",
    hints: () => "upgrade playwright-trace-ai, or use a supported Playwright version.",
  },
  capture_trace: {
    code: "no_trace_found",
    hints: () => [
      ["Next: ", CAPTURE_TRACE],
      ["Then: ", PROVIDE_TRACE],
    ],
  },
};

function emitJsonError(io: Io, payload: JsonErrorPayload): void {
  const error = {
    code: payload.code,
    message: payload.message,
    recovery: payload.recovery ?? null,
    required_value: payload.required_value ?? null,
    next: payload.next,
    exit_code: payload.exit_code ?? 2,
  };
  io.writeErr(`${JSON.stringify({ error })}\n`);
}

export function reportFailure(
  io: Io,
  error: RepositoryError | TraceValidationError,
  context: {
    traces: readonly string[];
    repo: string | undefined;
    json: boolean;
    verbose: boolean;
  },
): number {
  const message = boundedErrorText(error.message);
  const trace = error instanceof TraceValidationError ? error : undefined;
  const spec = trace?.recovery ? RECOVERY[trace.recovery] : undefined;
  const rawHints = trace
    ? (spec ? spec.hints(trace.requiredValue, context) : CAPTURE_TRACE)
    : "check --repo, then rerun from the Playwright project root.";
  const hints: Hint[] = typeof rawHints === "string" ? [["Next: ", rawHints]] : rawHints;

  if (context.json) {
    emitJsonError(io, {
      code: trace ? (trace.code ?? spec?.code ?? "trace_invalid") : "repository_invalid",
      message,
      next: hints.map(([, text]) => text),
      exit_code: 2,
      recovery: trace?.recovery ?? null,
      required_value: trace?.requiredValue ?? null,
    });
  } else {
    const header = styled(io, "err", `error: ${message}`, "red");
    const guidance = hints.map(([label, text]) => `${label}${text}\n`).join("");
    io.writeErr(`${header}\n${guidance}`);
  }
  return 2;
}

export function reportUsage(io: Io, message: string, helpCommand: string): void {
  emitJsonError(io, {
    code: "usage",
    message: boundedErrorText(message.replace(/^error: /u, "")),
    next: [helpCommand],
  });
}

export function reportInternal(
  io: Io,
  error: unknown,
  options: { json: boolean; verbose: boolean },
): number {
  const message = boundedErrorText(error instanceof Error ? error.message : String(error));
  if (options.json) {
    emitJsonError(io, { code: "internal", message, next: [], exit_code: 1 });
  } else {
    const header = styled(io, "err", `error: internal: ${message}`, "red");
    const stack = options.verbose && error instanceof Error && error.stack
      ? `${redactCredentials(error.stack)}\n`
      : "";
    io.writeErr(`${header}\n${stack}`);
  }
  return 1;
}
