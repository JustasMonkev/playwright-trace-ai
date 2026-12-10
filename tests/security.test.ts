import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  actionIsSensitive,
  REDACTED,
  redactCredentials,
  redactObject,
  redactText,
  sanitizeActionParams,
  sanitizeActionText,
  sanitizeUrl,
  sanitizeUrlLike,
  sanitizeUrlPath,
  stripAnsi,
  truncateText,
} from "../src/security/index.ts";
import { newAction, type JsonObject, type JsonValue } from "../src/types.ts";

type RawAction = { call_id: string; method: string; params: JsonObject; title?: string; error?: string };
type SecurityGolden = {
  texts: Array<{
    s: string;
    redact_text: string;
    strip_ansi: string;
    redact_credentials: string;
    sanitize_url: string;
    sanitize_url_like: string;
    sanitize_url_path?: string;
    truncate: Array<[number, string]>;
  }>;
  params: Array<{
    method: string;
    params: JsonObject;
    default: JsonObject;
    sensitive: JsonObject;
    insensitive: JsonObject;
  }>;
  actions: Array<{ action: RawAction; sensitive: boolean; texts: Array<[string, string, string, string]> }>;
  objects: Array<{ value: JsonValue; default: JsonValue; action_values: JsonValue }>;
};

const golden: SecurityGolden = JSON.parse(readFileSync(join(import.meta.dirname, "goldens", "security.json"), "utf8"));

describe("security goldens", () => {
  it.each(golden.texts.map((c) => [JSON.stringify(c.s).slice(0, 60), c] as const))("text %s", (_label, c) => {
    expect({
      s: c.s,
      redact_text: redactText(c.s),
      strip_ansi: stripAnsi(c.s),
      redact_credentials: redactCredentials(c.s),
      sanitize_url: sanitizeUrl(c.s),
      sanitize_url_like: sanitizeUrlLike(c.s),
      sanitize_url_path: c.sanitize_url_path === undefined ? undefined : sanitizeUrlPath(c.s),
      truncate: c.truncate.map(([limit]) => [limit, truncateText(c.s, limit)]),
    }).toEqual(c);
  });

  it.each(golden.params.map((c) => [c.method, c] as const))("sanitize_action_params %s", (_m, c) => {
    expect(JSON.stringify(sanitizeActionParams(c.method, c.params))).toBe(JSON.stringify(c.default));
    expect(JSON.stringify(sanitizeActionParams(c.method, c.params, { sensitive: true }))).toBe(
      JSON.stringify(c.sensitive),
    );
    expect(JSON.stringify(sanitizeActionParams(c.method, c.params, { sensitive: false }))).toBe(
      JSON.stringify(c.insensitive),
    );
  });

  it.each(golden.actions.map((c) => [c.action.call_id, c] as const))("action %s", (_id, c) => {
    const action = newAction({
      call_id: c.action.call_id,
      method: c.action.method,
      params: c.action.params,
      title: c.action.title ?? null,
      error: c.action.error ?? null,
    });
    expect(actionIsSensitive(action)).toBe(c.sensitive);
    expect(
      c.texts.map(([t]) => [
        t,
        sanitizeActionText(action, t),
        sanitizeActionText(action, t, { sensitive: true }),
        sanitizeActionText(action, t, { sensitive: false }),
      ]),
    ).toEqual(c.texts);
  });

  it.each(golden.objects.map((c, i) => [i, c] as const))("redact_object %i", (_i, c) => {
    expect(JSON.stringify(redactObject(c.value))).toBe(JSON.stringify(c.default));
    expect(JSON.stringify(redactObject(c.value, { redactActionValues: true }))).toBe(JSON.stringify(c.action_values));
  });

  it("keeps __proto__ as an ordinary own key", () => {
    const input: JsonObject = JSON.parse('{"__proto__": {"password": "x"}, "safe": 1}');
    const redacted = redactObject(input);
    expect([Object.keys(redacted ?? {}), Object.getPrototypeOf(redacted), JSON.stringify(redacted)]).toEqual([
      ["__proto__", "safe"],
      Object.prototype,
      `{"__proto__":{"password":"${REDACTED}"},"safe":1}`,
    ]);
  });
});

describe("security cases", () => {
  it("redacts credentials from text, objects, urls and action values", () => {
    const raw =
      'password = "two words"; "api_token": "raw token"; ' +
      "Authorization: Bearer abcdefghijklmnop\nCookie: a=secret-one; b=secret-two";
    const text = redactText(raw);
    for (const secret of ["two words", "raw token", "abcdefghijklmnop", "secret-one", "secret-two"]) {
      expect(text).not.toContain(secret);
    }
    expect(
      redactObject({
        headers: { "x-api-key": "header-secret", refresh_token: "refresh-secret", safe: "visible" },
      }),
    ).toEqual({ headers: REDACTED });
    expect(
      sanitizeActionParams("fill", { selector: "#password", value: "typed-secret", nested: { text: "x" } }),
    ).toEqual({ selector: "#password", value: REDACTED, nested: { text: REDACTED } });
    expect(
      sanitizeActionParams("expect", {
        expression: "to.have.value",
        expectedText: [{ string: "password-secret" }],
      }),
    ).toEqual({ expression: "to.have.value", expectedText: REDACTED });
    expect(
      sanitizeActionParams("fetch", { url: "https://example.test", data: { arbitrary: "sensitive body" } }).data,
    ).toBe(REDACTED);
    const url = sanitizeUrl("https://user:pass@example.test/path?token=query-secret&safe=visible#part");
    for (const secret of ["user", "pass", "query-secret", "visible"]) expect(url).not.toContain(secret);
    expect(url).toBe("https://example.test/path?token=%3Credacted%3E&safe=%3Credacted%3E");
  });

  it("does not mistake an asserted literal named toHaveValue for the matcher", () => {
    const action = newAction({
      call_id: "expect@1",
      method: "expect",
      title: 'Expect "toHaveText"',
      params: { expression: "to.have.text" },
      error: 'Expected string: "documentation says toHaveValue"; Received: "other"',
    });
    expect(actionIsSensitive(action)).toBe(false);
    expect(sanitizeActionText(action, action.error ?? "")).toContain("documentation says toHaveValue");
  });

  it.each(["evaluateExpression", "evaluateExpressionHandle", "evalOnSelector", "evalOnSelectorAll"])(
    "redacts protocol evaluation method %s",
    (method) => {
      expect(
        sanitizeActionParams(method, {
          expression: "() => 'plain-eval-secret'",
          arg: { value: "plain-arg-secret" },
        }),
      ).toEqual({ expression: REDACTED, arg: REDACTED });
    },
  );

  it("redacts protocol headers, cookies, storage, bodies, passphrases and client certificates", () => {
    const redacted = sanitizeActionParams("fetch", {
      headers: [{ name: "authorization", value: "s" }],
      cookies: [{ name: "session", value: "s" }],
      storageState: { origins: ["s"] },
      formData: [{ name: "f", value: "s" }],
      multipartData: [{ name: "u", value: "s" }],
      json: { value: "s" },
      jsonData: { value: "s" },
      encodedParams: "query=s",
      params: { query: "s" },
    });
    expect(new Set(Object.values(redacted))).toEqual(new Set([REDACTED]));
    expect(redactText("passphrase='plain-passphrase-secret'")).not.toContain("plain-passphrase-secret");
    expect(
      redactObject({ clientCertificates: [{ passphrase: "p", pfx: "p", cert: "c", key: "k" }] }),
    ).toEqual({ clientCertificates: REDACTED });
  });

  it("strips terminal escapes, bidi controls and unquoted multiword assignments", () => {
    const rawEscaped = "before\x1b]52;c;c2VjcmV0\x07after\x1bPmalicious\x1b\\\x1b[31mred\x1b[0m\b\x00\r\nnext\tvalue";
    const sanitized = redactText(rawEscaped);
    expect(sanitized).toBe("beforeafterred\nnext\tvalue");
    expect(
      redactText("before\u061c\u200e\u200f\u2028\u2029\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069after"),
    ).toBe("beforeafter");
    expect(
      redactText(
        "password=correct horse battery staple\nconnection_string=server db.internal user admin password hunter2",
      ),
    ).toBe(`password=${REDACTED}\nconnection_string=${REDACTED}`);
  });

  it.each([
    "pass\u200bword=OPAQUE_SECRET",
    "connection\u2060_string=OPAQUE_SECRET",
    "api\ufeff_key=OPAQUE_SECRET",
    "pass\ufe0fword=OPAQUE_SECRET",
    "pass\u{e0100}word=OPAQUE_SECRET",
    "pass\u115fword=OPAQUE_SECRET",
    "pass\u3164word=OPAQUE_SECRET",
    "pass\ufff0word=OPAQUE_SECRET",
    String.raw`{"pass\u0077ord":"OPAQUE_SECRET"}`,
    String.raw`pass\u0077ord = OPAQUE_SECRET`,
    String.raw`api\x5fkey = OPAQUE_SECRET`,
    String.raw`{"pass\udb40\udd00word":"OPAQUE_SECRET"}`,
    String.raw`{"pass\uDB40\uDD00word":"OPAQUE_SECRET"}`,
    String.raw`password\u003dOPAQUE_SECRET`,
    String.raw`password\x3a OPAQUE_SECRET`,
    String.raw`password\u0020=OPAQUE_SECRET`,
    String.raw`{"password"\u003a"OPAQUE_SECRET"}`,
    String.raw`{\u0022password\u0022\u003a\u0022OPAQUE_SECRET\u0022}`,
    String.raw`pass\u005cu0077ord=OPAQUE_SECRET`,
    String.raw`{"password":"FIRST\u000aOPAQUE_SECRET"}`,
    String.raw`{"password":"FIRST\x0dOPAQUE_SECRET"}`,
    String.raw`{"password":"FIRST\"OPAQUE_SECRET"}`,
    String.raw`{'password':'FIRST\'OPAQUE_SECRET'}`,
  ])("normalizes obfuscated/escaped sensitive assignment %j", (value) => {
    const sanitized = redactText(value);
    expect(sanitized).not.toContain("OPAQUE_SECRET");
    expect(sanitized).not.toContain("FIRST");
    expect(sanitized).toContain(REDACTED);
  });

  it("redacts DSNs, paths, cloud creds, hyphen-ending tokens and preserves malformed lookalikes", () => {
    const awsSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const gho = "gho\u005fabcdefghijklmnopqrstuvwxyz1234567890";
    const npm = "npm_abcdefghijklmnopqrstuvwxyz1234567890";
    const sample = [
      "DATABASE_URL=postgres://admin:hunter2@db.internal/app",
      "/Users/alice/private/project/test.ts",
      "C:\\\\Users\\\\alice\\\\private\\\\test.ts",
      "xoxb\u002d123456789012-abcdefghijklmnop",
      "\ud800",
      "redis://:hunter2@cache/0",
      "https://token@example.test/path",
      "file:///Users/alice/private/test.ts",
      "C:/Users/alice/private/test.ts",
      "\\\\server\\share\\private\\test.ts",
      "/secret",
      `AWS_SECRET_ACCESS_KEY=${awsSecret}`,
      "AccountKey=account-secret-value",
      gho,
      npm,
      "callback=https://example.test/oauth/callback?code=oauth-secret&state=session-secret",
    ].join(" ");
    const text = redactText(sample);
    const forbidden = [
      "admin",
      "hunter2",
      "/Users/alice",
      "C:\\\\Users\\\\alice",
      "C:/Users/alice",
      "\\\\server\\share",
      "/secret",
      "xoxb\u002d123456789012-abcdefghijklmnop",
      "\ud800",
      "token@example.test",
      awsSecret,
      "account-secret-value",
      gho,
      npm,
      "oauth-secret",
      "session-secret",
    ];
    for (const s of forbidden) expect(text).not.toContain(s);
    expect(redactObject({ DATABASE_URL: "a", db_url: "b", dsn: "c", connection_string: "d" })).toEqual({
      DATABASE_URL: REDACTED,
      db_url: REDACTED,
      dsn: REDACTED,
      connection_string: REDACTED,
    });
    const hyphenTokens = [
      `sk-${"A".repeat(11)}-`,
      `AI\u007aa${"A".repeat(34)}-`,
      `glpat\u002d${"A".repeat(19)}-`,
      `SG.${"A".repeat(22)}.${"B".repeat(42)}-`,
      `xoxb\u002d${"A".repeat(9)}-`,
      `eyJ${"A".repeat(8)}.${"B".repeat(8)}.${"C".repeat(7)}-`,
    ];
    const redactedTokens = redactText(`leaked ${hyphenTokens.join(" ")}`);
    for (const token of hyphenTokens) expect(redactedTokens).not.toContain(token);
    expect(redactedTokens.split(REDACTED)).toHaveLength(hyphenTokens.length + 1);
    const publicLookalikes = [
      "pk\u005flive_51QWERTYUIOPASDFGHJKLZXCVBNM",
      "sk\u005flive_too_short",
      "AI\u007aa0123456789abcdefghijklmnopqrstuvwx",
      "glpat\u002dabcdefghijklmnopqrs",
      "SG.abcdefghijklmnopqrstu.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
    ].join(" ");
    expect(redactText(publicLookalikes)).toBe(publicLookalikes);
  });

  it.each([
    ["https://example.test/auth/login?next=private", "https://example.test/auth/login?next=%3Credacted%3E"],
    ["https://[::1]:8443/api", "https://[::1]:8443/api"],
    ["https://\ud800.invalid/path", REDACTED],
    [
      `https://example.test/path?${Array.from({ length: 300 }, (_, i) => `parameter${i}=secret${i}`).join("&")}`,
      REDACTED,
    ],
    ["https://alice:hunter2@example.test:notaport/path?safe=session-secret", REDACTED],
    ["https://[not-an-ipv6/path?token=session-secret", REDACTED],
    ["https://example.test\uff0f@evil.test/session-secret", REDACTED],
    ["https://example.test\\session-secret/path", REDACTED],
    [`https://${"a".repeat(64)}.example.test/session-secret`, REDACTED],
    ["https://a..example.test/session-secret", REDACTED],
    ["https://user@/session-secret", REDACTED],
    ["https://alice:hunter2@Example.TEST:8443/x?a~b=1#hunter2", "https://example.test:8443/x?a%7Eb=%3Credacted%3E"],
    ["https://alice\\x:hunter2@example.test/", REDACTED],
    ["https://x.com\\@evil.com/a", REDACTED],
    ['https://example.test/x"password=hunter2', `https://example.test/x"password=${REDACTED}`],
    ["https://example.test/pass\\u0077ord=hunter2", `https://example.test/password=${REDACTED}`],
  ])("sanitizeUrl(%j)", (input, expected) => expect(sanitizeUrl(input)).toBe(expected));

  it("redacts bare JWT query parameter names in sanitizeUrl, sanitizeUrlLike, and redactObject", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const url = `https://x.com/cb?${jwt}`;
    const expected = "https://x.com/cb?%3Credacted%3E=%3Credacted%3E";
    expect(sanitizeUrl(url)).toBe(expected);
    expect(sanitizeUrlLike(url)).toBe(expected);
    expect(redactObject({ url })).toEqual({ url: expected });
  });

  it("fails closed on backslash userinfo host-confusion URLs in redactText", () => {
    const redacted = redactText("GET https://x.com\\@evil.com/a failed");
    expect(redacted).toBe(`GET ${REDACTED} failed`);
    expect(redacted).not.toContain("evil.com");
  });
});

describe("ReDoS resilience", () => {
  it.each([
    ["unterminated OSC", () => stripAnsi("\x1b]a".repeat(17_000))],
    ["unterminated C1 OSC", () => stripAnsi("\x9da".repeat(17_000))],
    ["unterminated DCS", () => stripAnsi("\x1bPa".repeat(17_000))],
    ["repeated a- scheme prefix", () => redactText("a-".repeat(25_000))],
    ["repeated a- with trailing ://", () => redactText(`${"a-".repeat(25_000)}://x`)],
    ["repeated a. with trailing ://", () => redactText(`${"a.".repeat(25_000)}://x`)],
    ["repeated a+ with trailing ://", () => redactText(`${"a+".repeat(25_000)}://x`)],
    ["repeated a-token- with trailing ://", () => redactText(`${"a-token-".repeat(6_250)}://x`)],
    ["reset path token + a1- repeated", () => redactText(`/reset/${"a1-".repeat(17_000)}`)],
    ["SG. repeated with trailing ://", () => redactText(`${"SG.".repeat(17_000)}://x`)],
  ])("completes 50KB adversarial input %s in < 100ms", (_label, run) => {
    const start = performance.now();
    run();
    expect(performance.now() - start).toBeLessThan(100);
  });
});

describe("readable redaction", () => {
  it.each([
    ["api_key=sk-test1234567890abcdef1234567890abcd failed (see log)", `api_key=${REDACTED} failed (see log)`],
    ['Error: password = "hunter 2" failed', `Error: password = "${REDACTED}" failed`],
    ['{"password":"pa\\"ss","user":"ann"}', `{"password":"${REDACTED}","user":"ann"}`],
    [
      "await request.get('/api/x?id=5'); await page.route('**/api/tasks', r);",
      "await request.get('/api/x?id=%3Credacted%3E'); await page.route('**/api/tasks', r);",
    ],
    ["/**\n * Copyright", "/**\n * Copyright"],
    ["at /Users/ann/repo/tests/a.spec.ts and '/home/ann/x'", "at <redacted-path> and '<redacted-path>'"],
    [
      "ENOENT: no such file or directory, open '/Users/ann/repo/seed-data.json'",
      "ENOENT: no such file or directory, open '<redacted-path>/seed-data.json'",
    ],
    [
      'Call log:\n  - fill("Hunter2!pass")\n  - insertText("SuperSecret!")\n  - elementHandle.press("Hunter2!")\n' +
        '  - elementHandle.type("a\\"b) c")\n  - fill("cut-off\n  - insertText("cut-off',
      `Call log:\n  - fill("${REDACTED}")\n  - insertText("${REDACTED}")\n  - elementHandle.press("${REDACTED}")\n` +
        `  - elementHandle.type("${REDACTED}")\n  - fill("${REDACTED}\n  - insertText("${REDACTED}`,
    ],
    [
      "Completed before failure: Fill \"SuperSecretPassw0rd!\" getByLabel('Password')",
      `Completed before failure: Fill "${REDACTED}" getByLabel('Password')`,
    ],
    [
      'Insert "Zq9vLm2Xw"; Type "a\\"b"; Press sequentially "Yp8uKn1Vv"',
      `Insert "${REDACTED}"; Type "${REDACTED}"; Press sequentially "${REDACTED}"`,
    ],
    ['Press "Enter"', 'Press "Enter"'],
    ["GET https://app.test/verify/email", "GET https://app.test/verify/email"],
    ["pin the version: 1.2", "pin the version: 1.2"],
    ["auth: session expired, redirecting to /login", "auth: session expired, redirecting to <redacted-path>"],
    ["auth: Zq9vLm2Xw8f3 rejected", `auth: ${REDACTED}`],
    ["otp: 482913", `otp: ${REDACTED}`],
  ])("preserves readability for %j", (input, expected) => expect(redactText(input)).toBe(expected));

  it("keeps the file name when an errno message is redacted twice", () => {
    const once = redactText("ENOENT: no such file or directory, open '/Users/ann/.t3/repo/tests/seed-data.json'");
    expect([once, redactText(once)]).toEqual([
      "ENOENT: no such file or directory, open '<redacted-path>/seed-data.json'",
      once,
    ]);
  });

  it("redacts all common secret shapes in text, source, URLs and responses", () => {
    const secrets: Array<[string, string]> = [
      ["DB_PASSWORD=Zq9vLm2Xw", "Zq9vLm2Xw"],
      ["userPassword=Zq9vLm2Xw", "Zq9vLm2Xw"],
      ["STRIPE_SECRET=Zq9vLm2Xw", "Zq9vLm2Xw"],
      ["GITHUB_TOKEN=Zq9vLm2Xw", "Zq9vLm2Xw"],
      ["post https://hooks.slack.com\u002fservices/T000/B000/Zq9vLm2XwQ1", "Zq9vLm2XwQ1"],
      ["post https://discord.com/api/webhooks/123/Zq9vLm2XwQ1", "Zq9vLm2XwQ1"],
      ["Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA=="],
      ["sk\u005ftest_4eC39HqLyjWDarjtT1zdp7dc", "4eC39HqLyjWDarjtT1zdp7dc"],
      ["rk\u005flive_4eC39HqLyjWDarjtT1zdp7dc", "4eC39HqLyjWDarjtT1zdp7dc"],
      ["whsec\u005f4eC39HqLyjWDarjtT1zdp7dc", "4eC39HqLyjWDarjtT1zdp7dc"],
      ["hf\u005fabcdefghijklmnopqrstuvwxyzABCDEF", "abcdefghijklmnopqrstuvwxyzABCDEF"],
      ["xapp\u002d1-A0000-123-abcdef0123", "abcdef0123"],
      ["ASI\u0041ABCDEFGHIJKLMNOP", "ABCDEFGHIJKLMNOP"],
      ["Stripe rejected sk\u005flive_51QWERTYUIOPASDFGHJKLZXCVBNM", "QWERTYUIOPASDFGHJKLZXCVBNM"],
      ["retry with rk\u005flive_51MNBVCXZLKJHGFDSAPOIUYTREWQ", "MNBVCXZLKJHGFDSAPOIUYTREWQ"],
      ["Google request failed with AI\u007aa0123456789abcdefghijklmnopqrstuvwxy", "0123456789abcdefghijklmnopqrstuvwxy"],
      ["GitLab rejected glpat\u002dabcdefghijklmnopqrst", "abcdefghijklmnopqrst"],
      ["-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBF0\n-----END PGP PRIVATE KEY BLOCK-----", "lQOYBF0"],
      ["-----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN", "MIIEvQIBADAN"],
      [
        '{"auth":"Zq9vLm2Xw","credentials":"Yp8uKn1Vv","sessionId":"Xo7tJm0Uu","otp":"482913"}',
        "Zq9vLm2Xw|Yp8uKn1Vv|Xo7tJm0Uu|482913",
      ],
      ["await page.getByLabel('Password').fill('Zq9vLm2Xw');", "Zq9vLm2Xw"],
      ["await context.addCookies([{ name: 'sid', value: 'Zq9vLm2Xw', url }]);", "Zq9vLm2Xw"],
      ["await page.keyboard.insertText('Zq9vLm2Xw');", "Zq9vLm2Xw"],
      ['await context.addCookies([{ "name":"sid","value":"Zq9vLm2Xw" }]);', "Zq9vLm2Xw"],
      ['{"pass":"Zq9vLm2Xw","pin":"4829","user_pass":"Yp8uKn1Vv"}', "Zq9vLm2Xw|4829|Yp8uKn1Vv"],
      [
        "GET https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage",
        "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
      ],
      ["await page.fill('#pw', 'Zq9vLm2Xw' + 'Yp8uKn1Vv' + \"Xo7tJm0Uu\");", "Zq9vLm2Xw|Yp8uKn1Vv|Xo7tJm0Uu"],
      ["token eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjM0NTY3ODkwIn0. sent", "eyJzdWIiOiIxMjM0NTY3ODkwIn0"],
      ["GET https://app.test/reset/8f3kQ2zLx9Vb7nM4pW1s", "8f3kQ2zLx9Vb7nM4pW1s"],
      ["GET https://app.test/auth/verify/Zq9vLm2Xw8f3kQ2zLx9V?x=1", "Zq9vLm2Xw8f3kQ2zLx9V"],
      ["await page.goto('/magic/aB3dE5fG7hJ9kL1mN3pQ');", "aB3dE5fG7hJ9kL1mN3pQ"],
      ["GET http://localhost/invite/x7Yb2Qz9Lm4Np6Rt8Vw0", "x7Yb2Qz9Lm4Np6Rt8Vw0"],
    ];
    for (const [text, secret] of secrets) expect.soft(redactText(text), text).not.toMatch(new RegExp(secret, "u"));
    expect(redactText("pk\u005flive_51QWERTYUIOPASDFGHJKLZXCVBNM")).toBe("pk\u005flive_51QWERTYUIOPASDFGHJKLZXCVBNM");
  });
});

describe("review fixes", () => {
  it("redacts the same sensitive keys in objects as in text", () => {
    const secrets = { db_pass: "hunter2", pin: "4821", pass: "hunter2", userPwd: "hunter2", "Set-Cookie": "a=b" };
    expect(redactObject(secrets)).toEqual(Object.fromEntries(Object.keys(secrets).map((key) => [key, REDACTED])));
    for (const [key, value] of Object.entries(secrets)) expect(redactText(`${key}=${value}`)).not.toContain(value);
    const certificates = [{ pfx: "BINARY_CERT", key: "PRIVATE_KEY" }];
    expect(redactObject({ client_certificates: certificates, "client-certificates": certificates })).toEqual({
      client_certificates: REDACTED,
      "client-certificates": REDACTED,
    });
    const harmless = { passed: "yes", pinned: "top", spin: "left", compass: "north", bypass: "off" };
    expect(redactObject(harmless)).toEqual(harmless);
  });

  it("leaves no stray marker after a URL whose query holds a sensitive key", () => {
    expect(redactText("http://localhost:3000/a?x=1&token=abc")).toBe(
      "http://localhost:3000/a?x=%3Credacted%3E&token=%3Credacted%3E",
    );
    expect(redactText("GET /api/orders?token=abc&x=1")).toBe("GET /api/orders?token=%3Credacted%3E");
  });
});
