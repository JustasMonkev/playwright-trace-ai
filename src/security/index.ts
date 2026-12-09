import type { Action, JsonObject, JsonValue } from "../types.ts";
import {
  ABS_URL_FULL_RE,
  ABS_URL_PARTS_RE,
  ABS_URL_RE,
  ACTION_VALUE_KEYS,
  ACTIONABILITY_PHRASES,
  ALWAYS_SENSITIVE_KEYS,
  ANSI_STRIP_PATTERNS,
  CODE_QUOTES,
  COLON_ASSIGN_RE,
  CONCAT_RE,
  CRED_HEADER_RE,
  CRED_RULES,
  ENGINE_ERR_RE,
  ENGINE_KIND_RE,
  EQ_ASSIGN_RE,
  ESCAPED_UNI_RE,
  FRESH_SENTINEL,
  FS_ROOTS,
  hasActionabilityPhrase,
  INVISIBLE_RE,
  isAmbiguousLocatorText,
  JWT_RE,
  NON_POSIX_PATH_RE,
  POSIX_PATH_RE,
  PRIVATE_KEY_RE,
  PROSE_KEYS,
  PROTECT_END,
  PROTECT_START,
  PROTECTED_RE,
  REDACTED,
  REGEX_CTX_RE,
  SAFE_LOCATOR_RE,
  SENSITIVE_HINT_RE,
  SENSITIVE_KEYS,
  SENSITIVE_METHODS,
  SENSITIVE_SUFFIXES,
  SRC_INPUT_CALLS,
  SRC_INPUT_RE,
  TOKEN_RE,
  UNSAFE_CHARS_RE,
  URI_USERINFO_RE,
  URL_CTX_PATH_RE,
  URL_PATH_TOKEN_RE,
  VALUE_ASSERT_RE,
} from "./patterns.ts";

export { hasActionabilityPhrase, isAmbiguousLocatorText, REDACTED };

// Bounded memo cache avoids re-redacting repeated stack/action strings without unbounded memory growth.
const redactedTexts = new Map<string, string>();
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const quotedRedacted = (value: string): string =>
  (value[0] === '"' || value[0] === "'") && value.length > 1 && value.endsWith(value[0])
    ? `${value[0]}${REDACTED}${value[0]}`
    : REDACTED;

export function stripAnsi(value: string): string {
  if (/^[\t\n\x20-\x5b\x5d-\x7e]*$/u.test(value)) return value;
  let result = value;
  for (let round = 0; round < 4 && result.includes("\\"); round += 1) {
    const decoded = result.replace(
      ESCAPED_UNI_RE,
      (esc, hi?: string, lo?: string, a?: string, b?: string, c?: string) => {
        const cp =
          hi && lo
            ? 0x10000 + ((Number.parseInt(hi, 16) - 0xd800) << 10) + Number.parseInt(lo, 16) - 0xdc00
            : Number.parseInt(a ?? b ?? c ?? "", 16);
        const ch = cp > 0x10ffff ? "\uFFFD" : String.fromCodePoint(cp);
        return cp > 0x10ffff || INVISIBLE_RE.test(ch) || (!hi && /^[A-Za-z0-9\\_\-=: \t"']$/u.test(ch)) ? ch : esc;
      },
    );
    if (decoded === result) break;
    result = decoded;
  }
  return ANSI_STRIP_PATTERNS.reduce((acc, rx) => acc.replace(rx, ""), result)
    .replace(/\r\n?/gu, "\n")
    .replace(UNSAFE_CHARS_RE, "");
}

export function redactCredentials(value: string): string {
  // Strip private-use sentinel from untrusted input so callers cannot spoof fresh redaction markers.
  let result = stripAnsi(value)
    .replaceAll(FRESH_SENTINEL, "")
    .toWellFormed()
    .replace(PRIVATE_KEY_RE, (key) => REDACTED + "\n".repeat(key.split("\n").length - 1));
  for (const [rx, replacement, guard] of CRED_RULES) {
    if (!guard || guard(result)) result = result.replace(rx, replacement);
  }
  if (SRC_INPUT_CALLS.some((call) => result.includes(call))) {
    result = result.replace(SRC_INPUT_RE, `$<prefix>${REDACTED}`);
    for (let next = result.replace(CONCAT_RE, REDACTED); next !== result; next = result.replace(CONCAT_RE, REDACTED)) {
      result = next;
    }
  }
  if (SENSITIVE_HINT_RE.test(result)) {
    if (result.includes(":")) {
      result = result
        .replace(CRED_HEADER_RE, `$1${REDACTED}`)
        .replace(COLON_ASSIGN_RE, (match: string, prefix: string, key: string, val: string) => {
          const isProse =
            PROSE_KEYS.has(key.toLowerCase()) &&
            !/^["'\uE002]/u.test(val) &&
            !/\d|^[A-Za-z0-9._~+/=-]{16,}$/u.test(val.split(/\s/u, 1)[0] ?? "");
          return isProse ? match : `${prefix}${quotedRedacted(val)}`;
        });
    }
    if (result.includes("=")) {
      result = result.replace(EQ_ASSIGN_RE, (_m: string, prefix: string, _k: string, val: string) => {
        return `${prefix}${quotedRedacted(val)}`;
      });
    }
  }
  return result.replaceAll(FRESH_SENTINEL, REDACTED);
}

const redactUrlPath = (value: string): string =>
  stripAnsi(value)
    .toWellFormed()
    .replace(JWT_RE, REDACTED)
    .replace(TOKEN_RE, REDACTED)
    .replace(URL_PATH_TOKEN_RE, `$<prefix>${REDACTED}`)
    .replace(EQ_ASSIGN_RE, `$<prefix>${REDACTED}`);

const redactQuery = (query: string): string =>
  new URLSearchParams(
    [...new URLSearchParams(query).keys()].map((name) => [
      stripAnsi(name).replace(JWT_RE, REDACTED).replace(TOKEN_RE, REDACTED),
      REDACTED,
    ]),
  ).toString();

export function sanitizeUrlPath(value: string): string {
  const [, path = "", query = ""] = /^([^?#]*)(?:\?([^#]*))?/su.exec(value) ?? [];
  const firstSegment = path.replace(/^\/+/u, "").split("/", 1)[0] ?? "";
  if (FS_ROOTS.has(firstSegment) || value.length > 2_000) return "<redacted-path>";
  const names = redactQuery(query);
  return names ? `${redactUrlPath(path)}?${names}` : redactUrlPath(path);
}

export function sanitizeUrl(value: string): string {
  const parts = value.length <= 2_000 ? ABS_URL_PARTS_RE.exec(value.replace(/[\t\n\r]/gu, "")) : null;
  if (!parts) return REDACTED;
  const [, scheme = "", userinfo = "", hostPort = "", path = "", query = ""] = parts;
  // NFKC-check authority so fullwidth delimiters (e.g. U+FF0F) cannot smuggle host confusion past URL.parse.
  const authorityClean = !/[/?#@:]/u.test(`${userinfo}${hostPort}`.replace(/[@:]/gu, "").normalize("NFKC"));
  const host = hostPort.isWellFormed() && authorityClean ? URL.parse(`http://${hostPort}`)?.hostname : undefined;
  if (!host || host.split(".").some((label, i, all) => label.length > 63 || (label === "" && i < all.length - 1))) {
    return REDACTED;
  }
  const port = Number(/:(\d+)$/u.exec(hostPort)?.[1] ?? 0);
  const names = redactQuery(query);
  const portPart = port ? `:${port}` : "";
  const queryPart = names ? `?${names}` : "";
  const sanitized = `${scheme.toLowerCase()}://${host}${portPart}${redactUrlPath(path)}${queryPart}`;
  return sanitized.length <= 2_000 ? sanitized : REDACTED;
}

export function sanitizeUrlLike(value: string): string {
  if (ABS_URL_FULL_RE.test(value)) return sanitizeUrl(value);
  const stripped = value.replace(/^\*+/u, "");
  if (!stripped.startsWith("/") || stripped.startsWith("//")) return redactText(value);
  const safe = sanitizeUrlPath(stripped);
  return safe === "<redacted-path>" ? safe : value.slice(0, value.length - stripped.length) + safe;
}

export function redactText(value: string): string {
  const cached = redactedTexts.get(value);
  if (cached !== undefined) return cached;
  let result = redactCredentials(value);
  if (result.includes("://")) {
    result = result.replace(ABS_URL_RE, sanitizeUrl).replace(URI_USERINFO_RE, `$<scheme>${REDACTED}@`);
  }
  // Strip private-use placeholder sentinels from input before protecting regex/URL paths.
  result = result
    .replace(NON_POSIX_PATH_RE, "<redacted-path>")
    .replaceAll(PROTECT_START, "")
    .replaceAll(PROTECT_END, "");
  const saved: string[] = [];
  const protect = (prefix: string, safe: string): string =>
    `${prefix}${PROTECT_START}${saved.push(safe) - 1}${PROTECT_END}`;
  if (result.includes("/")) {
    if (/name|hasText|hasNotText|getBy|toHave|toContain|Expected/u.test(result)) {
      result = result.replace(REGEX_CTX_RE, (_m: string, prefix: string, literal: string) =>
        protect(prefix, redactUrlPath(literal)),
      );
    }
    const urlCtxHint =
      /GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Navigate to|navigat|waiting for |goto\(|waitForURL\(|toHaveURL\(/u;
    if (urlCtxHint.test(result)) {
      result = result.replace(URL_CTX_PATH_RE, (_m: string, prefix: string, path: string) =>
        protect(prefix, sanitizeUrlPath(path)),
      );
    }
  }
  result = result
    .replace(POSIX_PATH_RE, (path: string, offset: number, input: string) => {
      const segments = path.slice(1).split("/");
      const first = segments[0] ?? "";
      const name = segments.at(-1) ?? "";
      const isFile = /^[^/]+\.[A-Za-z0-9]{1,8}$/u.test(name);
      if (/^\*+$/u.test(first)) return path;
      if (CODE_QUOTES.has(input.charAt(offset - 1)) && !FS_ROOTS.has(first) && !isFile) {
        return sanitizeUrlPath(path);
      }
      return segments.length > 1 && isFile && /\bE[A-Z]{3,}: /u.test(input)
        ? `<redacted-path>/${name}`
        : "<redacted-path>";
    })
    .replace(PROTECTED_RE, (_m: string, index: string) => saved[Number(index)] ?? "");
  if (value.length <= 4096 && redactedTexts.size < 8192) redactedTexts.set(value, result);
  return result;
}

export const safeCutIndex = (value: string, index: number): number => {
  const clamped = Math.min(Math.max(index, 0), value.length);
  return graphemes.segment(value).containing(clamped)?.index ?? clamped;
};

export function truncateText(value: string, limit: number, options: { redact?: boolean } = {}): string {
  const text = (options.redact ?? true) ? redactText(value) : value;
  if (text.length <= limit) return text;
  if (limit <= 1) return "…".slice(0, limit);
  let cut = safeCutIndex(text, limit - 1);
  for (const marker of [REDACTED, "<redacted-path>"]) {
    const start = text.lastIndexOf(marker, cut);
    if (start >= 0 && cut < start + marker.length) cut = start;
  }
  const space = Math.max(text.lastIndexOf(" ", cut - 1), text.lastIndexOf("\n", cut - 1));
  if (space >= Math.max(1, Math.floor(cut / 2))) cut = space;
  return `${text.slice(0, cut).replace(/[ \t\r\n,;:]+$/u, "")}…`;
}

const redactMembers = (value: JsonObject, redactActionValues: boolean): JsonObject =>
  Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const lower = key.toLowerCase();
      const norm = lower.replace(/[^a-z0-9]/g, "");
      const isSensitive =
        SENSITIVE_KEYS.has(norm) ||
        SENSITIVE_SUFFIXES.some((suffix) => norm.endsWith(suffix)) ||
        ALWAYS_SENSITIVE_KEYS.has(lower) ||
        (redactActionValues && ACTION_VALUE_KEYS.has(lower));
      if (isSensitive) return [key, REDACTED];
      if (norm === "url" && typeof item === "string") return [key, sanitizeUrlLike(item)];
      return [key, redactObject(item, { redactActionValues })];
    }),
  );

export const redactObject = (
  value: JsonValue,
  { redactActionValues = false }: { redactActionValues?: boolean } = {},
): JsonValue => {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactObject(item, { redactActionValues }));
  if (value !== null && typeof value === "object") return redactMembers(value, redactActionValues);
  return value;
};

const isValueAssert = (value: string): boolean =>
  /^(?:to\.have\.value|tohavevalue)$/i.test(value.trim()) || VALUE_ASSERT_RE.test(value);

export function sanitizeActionParams(
  method: string,
  params: JsonObject,
  options: { sensitive?: boolean | null } = {},
): JsonObject {
  const norm = method.toLowerCase();
  const expr = norm === "expect" && typeof params.expression === "string" ? params.expression : undefined;
  const valueAssert = expr !== undefined && isValueAssert(expr);
  const sensitive = options.sensitive ?? (SENSITIVE_METHODS.has(norm) || valueAssert);
  const result = redactMembers(params, sensitive);
  if (expr !== undefined && (!sensitive || valueAssert)) result.expression = redactText(expr);
  return result;
}

export function actionIsSensitive(action: Action): boolean {
  const method = action.method.toLowerCase();
  const expr = typeof action.params.expression === "string" ? action.params.expression : undefined;
  return (
    SENSITIVE_METHODS.has(method) ||
    (method === "expect" && [expr, action.title, action.error].some((v) => typeof v === "string" && isValueAssert(v)))
  );
}

export function sanitizeActionText(
  action: Action,
  value: string,
  options: { sensitive?: boolean | null } = {},
): string {
  const safe = redactText(value);
  const sensitiveAction = actionIsSensitive(action);
  const valueAssert = action.method.toLowerCase() === "expect" && (sensitiveAction || isValueAssert(safe));
  if (!(options.sensitive ?? (sensitiveAction || valueAssert))) return safe;
  const text = safe.toLowerCase();
  const loc = SAFE_LOCATOR_RE.exec(safe);
  const isEval = action.method.toLowerCase().startsWith("eval");
  const evalKind = isEval ? ENGINE_KIND_RE.exec(safe)?.[1] : undefined;
  const locatorFact = loc
    ? `waiting for ${loc[1] ?? ""}`
    : /waiting for (?:locator|getby)|locator\./.test(text)
      ? "waiting for a locator"
      : "";
  const evalFact = isEval
    ? ENGINE_ERR_RE.exec(safe)?.[0] ?? (evalKind ? `${evalKind} (message withheld)` : "")
    : "";
  const facts = [
    valueAssert ? "expect(locator).toHaveValue assertion mismatch; sensitive values omitted" : "",
    isAmbiguousLocatorText(text) ? "strict mode violation: locator resolved to multiple elements" : "",
    locatorFact,
    evalFact,
    ...ACTIONABILITY_PHRASES.filter((phrase) => text.includes(phrase)),
    /timeout|timed out/.test(text) ? "action timed out" : "",
  ].filter(Boolean);
  return [...new Set(facts)].join("; ") || "sensitive input action detail omitted";
}
