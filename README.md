# Playwright Trace AI

Node.js CLI for focused diagnosis of failed Playwright tests, for humans and
coding agents. It understands Playwright trace streams, action and assertion
logs, correlated network/page errors, DOM snapshot references, fixtures,
projects, retries, and source stacks. Deterministic rules produce the
diagnosis locally: nothing is sent over the network, and a coding agent reasons
over the ranked, redacted evidence report itself.

## Install

Requires Node.js 24 or newer.

```bash
npm i -D playwright-trace-ai
npx playwright-trace-ai analyze
```

Or run it once without installing: `npx playwright-trace-ai analyze`. The
package also exports a typed API: `analyzeTraces(traces, { repo })` runs the whole
pipeline, and the stages are `parseTraces`, `retrieveRepositoryContext` and
`analyzeDeterministically`.

## Use with Codex CLI or Claude Code

The package ships one Agent Skills-standard workflow in
`skills/playwright-trace-ai`. Codex discovers it in
`.agents/skills`; Claude Code discovers it in `.claude/skills`. To make it
available from every Playwright repository, link it into both user skill
directories from an install:

```bash
mkdir -p ~/.agents/skills ~/.claude/skills
ln -s "$(pwd)/node_modules/playwright-trace-ai/skills/playwright-trace-ai" ~/.agents/skills/playwright-trace-ai
ln -s "$(pwd)/node_modules/playwright-trace-ai/skills/playwright-trace-ai" ~/.claude/skills/playwright-trace-ai
```

Invoke `$playwright-trace-ai` in Codex or `/playwright-trace-ai` in Claude Code.
The skill runs `analyze --json` first and lets the host agent reason over the
JSON report.

## Analyze a failure

Run from the Playwright repository root after a failed traced test:

```bash
npx playwright-trace-ai analyze
```

The CLI finds the repository from `playwright.config.*` or a Playwright
dependency in `package.json`, then uses the latest usable failed
`test-results/**/trace.zip` (or the literal `outputDir` from
`playwright.config.*`) and names it on stderr (`Using latest failed trace: …`;
not printed under `--json`). Its default output gives a compact cause,
location, and next action. Use `--verbose` for
concise human-readable evidence and limitations, or `--json` for the complete
machine-readable report. Human output labels confidence as High, Medium, or Low
because the score is a rule heuristic, not a calibrated failure
probability; JSON retains the numeric score. On interactive terminals the
report headers and confidence are colorized; piped output stays plain, and
setting `NO_COLOR` disables styling everywhere.

If `outputDir` is computed rather than a plain string, pass the failed trace
(or its folder) explicitly:

```bash
npx playwright-trace-ai analyze <outputDir>/.../trace.zip --repo .
```

Or name the repository and return the report as JSON:

```bash
npx playwright-trace-ai analyze \
  /path/to/test-results/example/trace.zip \
  --repo /path/to/playwright-project \
  --json
```

Multiple distinct traces for the same identified test, browser, and platform
can be supplied to compare attempts and establish flakiness. Analyze unrelated
tests separately:

```bash
npx playwright-trace-ai analyze first/trace.zip retry1/trace.zip --repo .
```

When a single trace has a retry folder next to it, the report adds a limitation
naming the retry. For a flaky test, a request that the passing attempt received
but the failing attempt never got an answer for is named in the cause.

Analyze setup-project traces in a separate command so their failures are not
merged with the dependent test. A trace with no failed action or test error is
rejected instead of being presented as a low-confidence failure.

The cause names the decisive fact rather than restating the symptom. When an
assertion or locator fails because something upstream went wrong, the report
blames that upstream event: a same-site fetch/XHR or document that failed after
the test's last action (including CORS blocks and requests aborted by the
test's own `page.route()`), an uncaught page exception, a redirect to a login
page, a 403 for a signed-in user without permission, a `confirm()` dialog that
Playwright dismissed because nothing handled it, a same-site request that had
not answered when an assertion gave up, a popup the test never switched to, or
a popup that closed itself. Actionability failures name the blocker (an
overlay, a disabled or read-only element, a missing `<select>` option),
assertions name the matcher, locator, expected and received values, and hook or
fixture failures report the inner failure and whether the test body ran. The
first suggested check is specific to that failure. Requests that were still in
flight when the trace ended are never blamed, since long-polling and streaming
connections always look that way. A 403 for a signed-in user is
`http_failure`, not `missing_authentication`, and a page error after a 401
that is not about it is `page_error`. A test timeout while no Playwright step
ran names the unrecorded await. The page-error check points at the cause
instead of copying page text into an instruction.

Every full report contains one primary cause, confidence, evidence IDs,
verified code locations, alternatives, suggested checks, limitations, included
files, Playwright/schema versions, and budget usage.

## Output contract for scripts and agents

- stdout carries only the report. `--json` prints the complete report as one
  JSON document; `--verbose` never changes JSON.
- stderr carries the discovery notice and errors. When no report is
  possible, stdout is empty. Under `--json` the discovery notice is not printed
  and an error is exactly one JSON line (see below).
- `--json` output is one object with `report_schema_version` (currently `1`),
  `diagnosis` (`category`, `primary_root_cause`, `confidence`,
  `evidence_ids`, `relevant_code_locations`, `alternatives`,
  `suggested_checks`, `limitations`), `evidence`, `included_files`,
  `excluded_paths`, `playwright_versions`, `trace_versions` and `budget_usage`
  (evidence and source characters and conservative tokens, source file count).
  The version is bumped when a field is renamed or removed or its type changes,
  so an integration can pin to it rather than to individual field names.
  `relevant_code_locations[].path` is `null` when the trace captured no
  repository source frame, and confidence is then capped at 0.6. An excluded
  or hard-denied file is still named as a location, marked as not retrieved.
- `diagnosis.category` is one of `locator_not_found`, `locator_ambiguous`,
  `assertion_mismatch`, `actionability`, `http_failure`, `page_error`,
  `missing_authentication`, `navigation_failure`, `fixture_failure`, `timeout`,
  `flakiness`, `missing_await`, `unknown`. `missing_await` means a
  Playwright call was still running when the test ended.
- Field names: `relevant_code_locations[].path` is a repository-relative path
  the CLI resolved; `evidence[].location.file` is the frame as the trace
  recorded it (made repository-relative when possible), or `location` is
  `null`. `evidence[].trace` is the trace's folder and file name plus `#` and
  the first 10 hex digits of the SHA-256 of its full path, so two traces with
  the same folder name stay distinct without printing the full path.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | A report was printed, or `--help` / `--version` (`-h` / `-V`). |
| `2` | A trace, repository, or usage error prevented a report. |
| `1` | Unexpected error: `error: internal: …` (the stack is printed only with `--verbose`). |

### Errors under `--json`

When `--json` is passed and the exit code is not `0`, stderr holds exactly one
JSON line and nothing else (no `error:` or `Next:` prose), so
`2>&1 | jq` and whole-stderr parsing work:

```json
{"error":{"code":"trace_too_large","message":"Trace archive is 300000000 bytes; limit is 268435456","recovery":"increase_trace_bytes","required_value":300000000,"next":["increase --max-trace-bytes to at least 300000000."],"exit_code":2}}
```

`message` is redacted, single-line and at most 500 characters. `next` holds the
same hints as the human `Next:` / `Then:` lines, without the prefix.
`recovery` and `required_value` are `null` when absent. Codes are API: they are
never renamed, only added.

| `code` | When | Exit |
|---|---|---|
| `trace_not_found` | recovery `provide_trace` | 2 |
| `trace_group_mismatch` | `analyze_separately` | 2 |
| `trace_too_large` | `increase_trace_bytes` | 2 |
| `too_many_traces` | `increase_trace_count` | 2 |
| `record_too_large` | `increase_record_bytes` | 2 |
| `trace_schema_unsupported` | `upgrade` | 2 |
| `no_trace_found` | `capture_trace` | 2 |
| `trace_not_failed` | `capture_trace`; the trace passed | 2 |
| `trace_invalid` | trace validation error without recovery | 2 |
| `repository_invalid` | repository error | 2 |
| `usage` | command-line parse or flag error | 2 |
| `internal` | anything else | 1 |

### Environment

| Variable | Effect |
|---|---|
| `NO_COLOR` | Disables terminal styling. `FORCE_COLOR` is ignored. |
| `COLUMNS` | Width for wrapping human output (minimum 40). |

## Context and budget controls

Source retrieval starts at failing stack frames. It follows static relative
imports and configured TypeScript/JavaScript path aliases, then adds only the
nearest `playwright.config.*`, bounded setup/authentication project source, and
Playwright package metadata. It does not follow runtime-computed imports or
walk repository/test directories; dynamic setup patterns and unresolved static
imports are reported as limitations. NodeNext `.js` specifiers and dotted
basenames (`save.page`) resolve to TypeScript files; binary or non-UTF-8 files
are skipped. On Windows and in worker threads source is not read from disk,
because secure directory-relative opening is unavailable there.

Repeat `--include` or `--exclude` to constrain repository-relative globs. Hard
denials for dependencies, VCS data, build/test output, `.env*`, auth state,
credentials, keys, and out-of-root symlinks cannot be overridden by
`--include`.

The principal limits are configurable (positive integers):

```text
--max-trace-bytes             compressed archive bytes            (268435456)
--max-traces                  trace archives per analysis         (16)
--max-record-bytes            bytes per trace JSONL record        (2097152)
--max-source-files            retrieved files                     (24)
--max-source-characters       total source characters             (60000)
--max-source-tokens           conservative source-token bound     (20000)
--max-imports-per-file        static import fan-out per file      (128)
--max-evidence-items          ranked evidence records             (32)
--max-evidence-characters     evidence characters                 (18000)
--max-evidence-tokens         conservative evidence-token bound   (18000)
```

`playwright-trace-ai analyze --help` lists all options. Conservative token
counts use UTF-8 bytes as a strict content upper bound. The newest DOM
snapshots are retained per trace up to 16 MiB of serialized JSON; older ones
are dropped with a limitation.

## Security model

- ZIP members are processed in place, never extracted. Traversal, absolute or
  duplicate paths, encrypted/symlink entries, ZIP64 archives, compression
  methods other than stored and deflate, suspicious compression ratios,
  excessive entries, declared uncompressed size, and oversized records are
  rejected.
- Network request/response bodies, headers, cookies, and storage state are not
  retained. URL credentials/fragments are removed and every query value is
  redacted, harmless ones such as `?view=billing` or `?next=/dashboard` too: a
  parameter name cannot tell a token from a setting.
- Absolute filesystem paths are redacted. A root-relative path is kept only in
  a position that holds a URL, such as `GET /api/orders`, `Navigate to
  "/login"`, a URL assertion, or a `url` parameter, and is still scrubbed of
  tokens and query values; a path under a filesystem root such as `/home` or
  `/Users` is redacted even there. Quoted routes and globs (`'/api/orders'`,
  `'**/api'`, `/**`) are scrubbed like URL paths; an errno message keeps the
  file name (`<redacted-path>/seed.json`).
- Common API keys/tokens, JWTs, private keys, authorization/cookie headers,
  password/secret assignments, and typed form/evaluation values are redacted
  before evidence ranking. A quoted secret is replaced between its quotes and
  the rest of the line is kept.
- Redacted secrets include typed values in Playwright call-log lines
  (`fill("…")`, `elementHandle.press/type("…")`) and in `Fill "…"`, `Type "…"`,
  `Insert "…"` and `Press sequentially "…"` step titles (`Press "Enter"`
  stays); `*_PASSWORD`, `userPassword`, `*_SECRET`, `*_TOKEN`, `auth`,
  `credentials`, `sessionId`, `otp`, `pass`, `pin` and `*_pass` keys;
  Slack/Discord webhooks, bare `Basic` tokens, Stripe `sk_`/`rk_`/`whsec_`,
  `hf_`, `xapp-`, AWS `ASIA…`, Telegram bot tokens, unsigned JWTs, PGP and
  truncated PEM private keys; literal `.fill('…')`, `.type`,
  `.pressSequentially`, `.insertText('…')` values, each part of
  `.fill('a' + 'b')`, and `addCookies` `value:` or JSON-quoted `"value"` in
  retrieved source; a long random path segment after `/reset/`, `/verify/`,
  `/magic/`, `/token/`, `/invite/`, `/confirm/`, `/activate/` or
  `/unsubscribe/`. Public `pk_` keys stay. A plain word after `auth:`,
  `credentials:`, `otp:`, `pass:` or `pin:` is prose and kept
  (`auth: session expired`); a token-shaped one is redacted with the rest of
  the line.
- The CLI makes no network requests and reads no credential files.

## Trace schemas

Schemas 5 to 10 are read. Schema 11+ is rejected with `Trace schema version N
is newer than supported version 10`. Schemas 9 and 10 (Playwright 1.62+)
changed three things, and the reader maps each back to the schema-8 shape
before the rules run:

- Actions no longer name their DOM snapshots; each `frame-snapshot` carries a
  `phase` (`before`, `action`, `after`) instead. The reader rebuilds the old
  names (`before@<callId>`, `input@<callId>`, `after@<callId>`).
- Actions no longer carry `pageId`. The reader takes it from the action's own
  snapshot.
- Schema 10 drops `stepId`: the library call and the test-runner step share one
  call id, so the runner step and the library call are merged on that id.

Embedded sources are also read from Playwright 1.65's `src/<sha1 of path><ext>`
members. A cut-off last record (interrupted run) and an embedded source that is
not text or uses an unreadable compression are skipped with a limitation.

Real Playwright 1.65 (schema 10) traces in `tests/fixtures` (`v65-embedded`,
`slow-flaky`, `v10-retry`, `missing-await`) cover this in the unit tests.

## Development and verification

```bash
npm ci
npm run traces      # generate real fixture traces (Playwright 1.61, Chromium)
npm run traces -- --playwright 1.65.0 --dest /tmp/pw165   # same suite on another Playwright version
npm run check       # oxlint, tsc, knip, unit and real-trace scenario tests, build
npm run test:e2e    # packed-tarball install test
```

The fixture project in `tests/fixtures/playwright_repo` contains two
intentionally failing tests and 45 scenario specs, each failing (or flaking) in
a different realistic way against a small local app. The end-to-end suite pins
the category, the decisive fact in the cause, and the first suggested check of
every trace, and installs the packed tarball into a fresh project to check the
diagnosed source lines and secret exclusions.

Licensed under [MIT](LICENSE).
