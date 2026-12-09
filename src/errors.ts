export type TraceRecovery =
  | "provide_trace"
  | "analyze_separately"
  | "increase_trace_bytes"
  | "increase_trace_count"
  | "increase_record_bytes"
  | "upgrade"
  | "capture_trace";

export class TraceValidationError extends Error {
  override name = "TraceValidationError";
  readonly recovery: TraceRecovery | null;
  readonly requiredValue: number | null;
  readonly code: string | null;

  constructor(
    message: string,
    options: {
      recovery?: TraceRecovery | null;
      requiredValue?: number | null;
      code?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.recovery = options.recovery ?? null;
    this.requiredValue = options.requiredValue ?? null;
    this.code = options.code ?? null;
  }
}

export class RepositoryError extends Error {
  override name = "RepositoryError";
}
