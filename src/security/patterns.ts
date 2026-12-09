const SPACE_CHARS = String.raw`\t\n\v\f\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;
const WORD_CHARS = String.raw`\p{L}\p{N}_`;
const WORD_START = `(?<![${WORD_CHARS}])`;
const WORD_END = `(?![${WORD_CHARS}])`;
const LINE_START = String.raw`(?<![^\n])`;
const LINE_END = String.raw`(?![^\n])`;
const BACKTICK = "`";

export const REDACTED = "<redacted>";
export const FRESH_SENTINEL = "\uE002";
export const PROTECT_START = "\uE000";
export const PROTECT_END = "\uE001";

// Unicode /iu folding omits Turkish İ/ı for ASCII i/I; widen i/I literals and positive classes so they match.
function widenTurkishI(source: string): string {
  let out = "";
  for (let i = 0; i < source.length; ) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      const esc = /^\\(?:[pP]\{[^}]*\}|k<[^>]*>|.)/.exec(source.slice(i))?.[0] ?? ch;
      out += esc;
      i += esc.length;
      continue;
    }
    if (source.startsWith("(?<", i)) {
      const nameEnd = source.indexOf(">", i + 3);
      if (nameEnd > i + 3 && /^[A-Za-z]/.test(source[i + 3] ?? "")) {
        out += source.slice(i, nameEnd + 1);
        i = nameEnd + 1;
        continue;
      }
    }
    if (ch === "[") {
      let end = i + 1;
      while (end < source.length && source[end] !== "]") {
        end += source[end] === "\\" ? 2 : 1;
      }
      const body = source.slice(i + 1, end);
      const widen = !body.startsWith("^") && /a-z|A-Z|(?<!\\)[iI]/.test(body);
      out += `[${widen ? "\u0130\u0131" : ""}${body}${end < source.length ? "]" : ""}`;
      i = end + 1;
      continue;
    }
    out += ch === "i" || ch === "I" ? "[iI\u0130\u0131]" : ch;
    i += 1;
  }
  return out;
}

const pattern = (source: string, flags: string): RegExp =>
  new RegExp(flags.includes("i") ? widenTurkishI(source) : source, flags);

const wordSet = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/u));

// --- Terminal escape & invisible character stripping ---

export const INVISIBLE_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

export const ESCAPED_UNI_RE = new RegExp(
  [
    String.raw`\\u([dD][89ABab][0-9A-Fa-f]{2})\\u([dD][C-Fc-f][0-9A-Fa-f]{2})`,
    String.raw`\\u(?:\{([0-9A-Fa-f]{1,6})\}|([0-9A-Fa-f]{4}))`,
    String.raw`\\x([0-9A-Fa-f]{2})`,
  ].join("|"),
  "gu",
);

export const ANSI_STRIP_PATTERNS: readonly RegExp[] = [
  // Bounded OSC body excludes ESC/BEL/ST/OSC so unterminated sequences stay O(n).
  pattern(String.raw`(?:\x1b\]|\x9d)[^\x07\x1b\x9c\x9d]{0,4096}(?:\x07|\x1b\\|\x9c)`, "gu"),
  // Bounded DCS/SOS/PM/APC body excludes ESC/ST/C1 introducers so unterminated sequences stay O(n).
  pattern(String.raw`(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x90\x98\x9c\x9e\x9f]{0,4096}(?:\x1b\\|\x9c)`, "gu"),
  pattern(String.raw`\x1b\[[0-?]*[ -/]*[@-~]`, "gu"),
  pattern(String.raw`\x1b[@-_]`, "gu"),
];

export const UNSAFE_CHARS_RE = pattern(
  String.raw`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029` +
    String.raw`\u202a-\u202e\u2066-\u2069\p{Cf}\p{Default_Ignorable_Code_Point}]`,
  "gu",
);

// --- Credentials, tokens & private keys ---

export const PRIVATE_KEY_RE =
  /-----BEGIN [^-\n]*PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END [^-\n]*PRIVATE KEY(?: BLOCK)?-----|$(?![^]))/gsu;

export const JWT_RE = pattern(
  `${WORD_START}eyJ[A-Za-z0-9_-]{8,}\\.` +
    `(?:[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{8,}\\.?[A-Za-z0-9_-]*)(?![A-Za-z0-9_])`,
  "gu",
);

const TOKEN_PATTERNS = [
  "sk-[A-Za-z0-9_-]{12,}",
  "[sr]k_(?:live|test)_[A-Za-z0-9]{16,}",
  "AIza[A-Za-z0-9_-]{35}",
  "glpat-[A-Za-z0-9_-]{20,}",
  "gh[opusr]_[A-Za-z0-9]{20,}",
  "github_pat_[A-Za-z0-9_]{20,}",
  "npm_[A-Za-z0-9]{20,}",
  "A(?:K|S)IA[0-9A-Z]{16}",
  "SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}",
  "xox[baprs]-[A-Za-z0-9-]{10,}",
  "whsec_[A-Za-z0-9]{16,}",
  "hf_[A-Za-z0-9]{30,}",
  "xapp-[A-Za-z0-9-]{10,}",
  "(?:bot)?[0-9]{6,12}:[A-Za-z0-9_-]{30,}",
].join("|");

export const TOKEN_RE = pattern(`${WORD_START}(?:${TOKEN_PATTERNS})(?![A-Za-z0-9_])`, "gu");

// --- Source input calls, call logs & sensitive key assignments ---

export const SRC_INPUT_CALLS = [".fill(", ".type(", ".pressSequentially(", ".insertText("] as const;

const QUOTED_ARG = [
  `'(?:\\\\.|[^'\\\\\\n])*'`,
  `"(?:\\\\.|[^"\\\\\\n])*"`,
  `${BACKTICK}(?:\\\\.|[^${BACKTICK}\\\\\\n])*${BACKTICK}`,
].join("|");

export const SRC_INPUT_RE = pattern(
  `(?<prefix>\\.(?:fill|type|pressSequentially|insertText)\\(` +
    `(?:[${SPACE_CHARS}]*(?:${QUOTED_ARG})[${SPACE_CHARS}]*,)?` +
    `[${SPACE_CHARS}]*(?<quote>['"${BACKTICK}]))` +
    `(?:\\\\.|(?!\\k<quote>)[^\\\\\\n])*(?=\\k<quote>)`,
  "gu",
);

export const CONCAT_RE = pattern(
  `(?<=<redacted>['"${BACKTICK}][${SPACE_CHARS}]*\\+[${SPACE_CHARS}]*(?<quote>['"${BACKTICK}]))` +
    `(?:\\\\.|(?!\\k<quote>)[^\\\\\\n])+(?=\\k<quote>)`,
  "gu",
);

export const CRED_RULES: ReadonlyArray<[RegExp, string, ((s: string) => boolean)?]> = [
  [JWT_RE, FRESH_SENTINEL],
  [TOKEN_RE, FRESH_SENTINEL],
  [pattern(`${WORD_START}Bearer[${SPACE_CHARS}]+[A-Za-z0-9._~+/=-]{8,}`, "giu"), `Bearer ${REDACTED}`],
  [
    pattern(`${WORD_START}Basic[${SPACE_CHARS}]+(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{8,}={0,2}`, "gu"),
    `Basic ${REDACTED}`,
    (s) => s.includes("Basic"),
  ],
  [
    pattern(
      `(?<prefix>${WORD_START}(?:hooks\\.slack\\.com/services|discord(?:app)?\\.com/api/webhooks)/)[A-Za-z0-9_/-]+`,
      "giu",
    ),
    `$<prefix>${REDACTED}`,
    (s) => /hooks\.slack|discord/iu.test(s),
  ],
  [
    pattern(
      `(?<prefix>(?<![A-Za-z0-9_$])(?:fill|insertText|elementHandle\\.press|elementHandle\\.type)\\(")` +
        `(?:[^\\n]*(?="\\))|[^\\n]*)`,
      "gu",
    ),
    `$<prefix>${REDACTED}`,
    (s) => s.includes('("'),
  ],
  [
    /(?<prefix>(?<![A-Za-z0-9_])(?:Fill|Type|Insert|Press sequentially) ")(?:\\.|[^"\\\n])*(?=")/gu,
    `$<prefix>${REDACTED}`,
    (s) => s.includes(' "'),
  ],
  [
    pattern(
      `(?<prefix>${WORD_START}value["']?[${SPACE_CHARS}]*:[${SPACE_CHARS}]*(?<quote>['"${BACKTICK}]))` +
        `(?:\\\\.|(?!\\k<quote>)[^\\\\\\n])*(?=\\k<quote>)`,
      "gu",
    ),
    `$<prefix>${REDACTED}`,
    (s) => s.includes("addCookies"),
  ],
];

export const CRED_HEADER_RE = pattern(
  `(${WORD_START}(?:authorization|proxy[_-]?authorization|cookie|set[_-]?cookie)` +
    `[${SPACE_CHARS}]*:[${SPACE_CHARS}]*)[^\\r\\n]*`,
  "giu",
);

const SENSITIVE_KEY_NAMES = [
  "authorization",
  "proxy[_-]?authorization",
  "cookie",
  "set[_-]?cookie",
  "[A-Za-z0-9_-]*(?:password|passwd)",
  "pwd",
  "auth",
  "credentials?",
  "session[_-]?id",
  "otp",
  "pass",
  "pin",
  "[A-Za-z0-9-]*_pass",
  "[A-Za-z0-9_-]*(?:secret|token|api[_-]?key)",
  "passphrase",
  "[A-Za-z0-9_-]*(?:(?:access|account|private)[_-]?key)",
  "[A-Za-z0-9_-]*(?:database|db)[_-]?url",
  "[A-Za-z0-9_-]*dsn",
  "[A-Za-z0-9_-]*connection[_-]?(?:string|uri)",
].join("|");

const buildAssignPattern = (separator: string): RegExp =>
  pattern(
    `(?<prefix>(?<![A-Za-z0-9_-])["']?(?<key>(?:${SENSITIVE_KEY_NAMES}))["']?` +
      `[${SPACE_CHARS}]*${separator}[${SPACE_CHARS}]*)` +
      `(?<value>"(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*'|` +
      `${FRESH_SENTINEL}(?=[${SPACE_CHARS}]|$)|[^\\r\\n]+)`,
    "giu",
  );

export const COLON_ASSIGN_RE = buildAssignPattern(":");
export const EQ_ASSIGN_RE = buildAssignPattern("=");
export const SENSITIVE_HINT_RE = pattern(
  "(?:auth|cook|pass|pwd|secret|token|key|url|dsn|connect|cred|session|otp|pin)",
  "iu",
);

// --- URLs, userinfo & filesystem paths ---

const URL_TOKEN_SEGMENTS = [
  "reset",
  "verify",
  "verification",
  "magic",
  "token",
  "tokens",
  "invite",
  "invitation",
  "confirm",
  "activate",
  "unsubscribe",
].join("|");

export const URL_PATH_TOKEN_RE = new RegExp(
  `(?<prefix>\\/(?:${URL_TOKEN_SEGMENTS})(?:[-_][A-Za-z]+)*\\/)` +
    `(?=[A-Za-z_-]*\\d)(?=[0-9_-]*[A-Za-z])[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])`,
  "giu",
);

// Bounded RFC 3986 scheme length prevents O(n^2) backtracking on repeated a-/a./a+ inputs.
const URL_SCHEME = "[a-z][a-z0-9+.-]{0,31}";
const ABS_URL_SOURCE = `${WORD_START}${URL_SCHEME}://[^${SPACE_CHARS}'"<>]+`;

export const ABS_URL_RE = pattern(ABS_URL_SOURCE, "giu");
export const ABS_URL_FULL_RE = pattern(`^(?:${ABS_URL_SOURCE})$`, "iu");
// Userinfo excludes backslash so WHATWG host-confusion URLs (https://x.com\@evil.com/a) fail closed.
export const ABS_URL_PARTS_RE =
  /^([a-z][a-z0-9+.-]{0,31}):\/\/([^/?#\\]*@)?([^/?#@\\]+)(\/[^?#]*)?(?:\?([^#]*))?(?:#.*)?$/isu;
export const URI_USERINFO_RE = pattern(
  `${WORD_START}(?<scheme>${URL_SCHEME}://)(?<userinfo>[^/${SPACE_CHARS}]*@)`,
  "giu",
);

export const NON_POSIX_PATH_RE = pattern(
  [
    `${WORD_START}file:(?://+)?(?:[A-Z]:)?[/\\\\][^${SPACE_CHARS}'"<>]*`,
    `${WORD_START}[A-Z]:(?:[/\\\\]+[^/\\\\\\r\\n<>:"|?*]+)+`,
    `(?:(?<![A-Za-z0-9_:])//|\\\\\\\\)(?:[^/\\\\${SPACE_CHARS}'"<>]+[/\\\\])+[^/\\\\${SPACE_CHARS}'"<>]+`,
  ].join("|"),
  "giu",
);

export const POSIX_PATH_RE = pattern(
  `(?<![A-Za-z0-9_:/<.])(?<!<redacted-path>)/(?!/)(?:[^/${SPACE_CHARS}'"<>:;,)\\]}]+/)*` +
    `[^/${SPACE_CHARS}'"<>:;,)\\]}]+`,
  "gu",
);

const URL_CTX_PREFIX = [
  `${WORD_START}(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)`,
  `${WORD_START}Navigate to`,
  `${WORD_START}navigat(?:ing|ed) to`,
  `${WORD_START}waiting for (?:response|request|navigation to|URL)`,
  `${WORD_START}(?:goto|waitForURL|toHaveURL)\\(`,
].join("|");

export const URL_CTX_PATH_RE = pattern(
  `(?<prefix>(?:${URL_CTX_PREFIX})[ \\t]*["'${BACKTICK}]?\\**)(?<path>/(?!/)[^${SPACE_CHARS}"'${BACKTICK}<>]*)`,
  "gu",
);

const REGEX_CTX_PREFIX = [
  `${WORD_START}(?:name|hasText|hasNotText)[${SPACE_CHARS}]*:[${SPACE_CHARS}]*`,
  `${WORD_START}getBy[A-Z][A-Za-z]*\\([${SPACE_CHARS}]*`,
  `${WORD_START}to(?:Have|Contain)[A-Za-z]*\\([${SPACE_CHARS}]*`,
  `${WORD_START}Expected (?:pattern|string|substring)[${SPACE_CHARS}]*:[${SPACE_CHARS}]*`,
  `${LINE_START}[${SPACE_CHARS}]*Expected[${SPACE_CHARS}]*:[${SPACE_CHARS}]*`,
].join("|");

export const REGEX_CTX_RE = pattern(
  `(?<prefix>(?:${REGEX_CTX_PREFIX}))(?<literal>/(?![/*${SPACE_CHARS}])(?:\\\\[^\\n]|[^/\\\\\\n])+/[dgimsuvy]*)` +
    `(?![${WORD_CHARS}/])`,
  "gu",
);

export const PROTECTED_RE = new RegExp(`${PROTECT_START}([0-9]+)${PROTECT_END}`, "gu");

// --- Action text & error sanitization ---

export const SAFE_LOCATOR_RE = pattern(
  `waiting for ((?:locator|getBy(?:Role|TestId|Label|Placeholder|AltText|Title)|frameLocator)\\([^\\n]{0,200}?\\))` +
    `(?=[${SPACE_CHARS}]*(?:${LINE_END}|;))`,
  "u",
);

export const ENGINE_ERR_RE = pattern(
  `${WORD_START}(?:TypeError|ReferenceError): ` +
    `(?:Cannot read properties of (?:undefined|null) \\(reading '[${WORD_CHARS}$]{1,64}'\\)|` +
    `[${WORD_CHARS}$.]{1,64} is not (?:defined|a function))(?=[${SPACE_CHARS}.;]|$)`,
  "u",
);

export const ENGINE_KIND_RE = pattern(
  `${WORD_START}(TypeError|ReferenceError|SyntaxError|RangeError|EvalError|URIError|AggregateError)${WORD_END}`,
  "u",
);

export const VALUE_ASSERT_RE = pattern(
  `${LINE_START}[${SPACE_CHARS}]*expect${WORD_END}(?:\\([^\\n)]*\\))?[${SPACE_CHARS}."']*` +
    `to(?:\\.have\\.value|havevalue)${WORD_END}`,
  "iu",
);

// --- Sensitive key, path & method word sets ---

export const PROSE_KEYS = wordSet("auth credential credentials otp pass pin");
export const CODE_QUOTES = wordSet(`' " ${BACKTICK} *`);

export const FS_ROOTS = wordSet(`
  Applications Library System Users Volumes __w app bin boot builds code data dev etc
  github home lib mnt nix opt private proc root run runner sbin srv sys tmp usr var
  work workspaces workspace
`);

export const SENSITIVE_KEYS = wordSet(`
  authorization proxyauthorization cookie setcookie databaseurl dburl dsn
  connectionstring connectionuri clientcertificates auth credential credentials
  sessionid otp
`);

export const SENSITIVE_SUFFIXES: readonly string[] = [
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "apikey",
  "accesskey",
  "accountkey",
  "privatekey",
  "passphrase",
];

export const ACTION_VALUE_KEYS = wordSet(
  "arg expectedtext expectedvalue expression files html payload text value values",
);

export const ALWAYS_SENSITIVE_KEYS = wordSet(`
  body clientcertificates cookies data form formdata headers json jsondata
  multipart multipartdata encodedparams params postdata storagestate
`);

export const SENSITIVE_METHODS = wordSet(`
  evalonselector evalonselectorall evaluate evaluateexpression evaluateexpressionhandle
  evaluatehandle fill inserttext presssequentially setcontent setinputfiles type
`);

export const ACTIONABILITY_PHRASES: readonly string[] = [
  "intercepts pointer events",
  "not enabled",
  "not editable",
  "not stable",
  "not visible",
  "outside of the viewport",
  "element is detached",
  "not a checkbox or radio button",
  "not a <select> element",
  "not an <input>",
  "did not find some options",
  "cannot type text into",
  "cannot fill",
];

export const isAmbiguousLocatorText = (text: string): boolean =>
  text.includes("strict mode violation") || /resolved to \p{Nd}+ elements/u.test(text);

export const hasActionabilityPhrase = (text: string): boolean =>
  ACTIONABILITY_PHRASES.some((phrase) => text.includes(phrase));
