import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { analyzeDeterministically } from "../src/diagnosis/index.ts";
import { retrieveRepositoryContext } from "../src/repository/retriever.ts";
import { parseTraces } from "../src/trace/parse.ts";
import type { Diagnosis } from "../src/types.ts";

const SCENARIOS = join(import.meta.dirname, "fixtures", "playwright_repo", "scenarios");

const EXPECTED: Readonly<Record<string, readonly [string, string, string]>> = {
  "01": ["locator_not_found", 'contained a button labeled "Log in"', '("Log in")'],
  "02": ["locator_ambiguous", "matched 2 elements", "getByRole('listitem')"],
  "03": ["actionability", "still disabled when Playwright gave up", "enables getByTestId"],
  "04": ["actionability", '<div id="cookie">…</div> covers it', "Dismiss or wait"],
  "05": ["actionability", "the element was never visible", "visible before acting"],
  "06": ["assertion_mismatch", 'expected "1" but received "0"', "app state"],
  "07": ["assertion_mismatch", "no matching element was found", "rendered at this step"],
  "09": ["assertion_mismatch", 'expected "Store" but received "Shop"', "app state"],
  "10": ["assertion_mismatch", 'expected "4" but received "3"', "app state"],
  "11": ["assertion_mismatch", 'expected "20" but received "15"', "code that computed"],
  "12": ["http_failure", "/api/user returned 500", "server error behind GET /api/user"],
  "13": ["http_failure", "ERR_CONNECTION_REFUSED", "page.route()"],
  "14": ["page_error", "reading 'items'", "uncaught page error"],
  "16": ["navigation_failure", "connection was refused", "Start the app server"],
  "17": ["navigation_failure", 'did not reach the "load" event within 3000ms', "loads slowly"],
  "18": ["timeout", "/api/slow-report was still waiting for a response", "slow or never"],
  "19": ["unknown", "TypeError: Cannot read properties of undefined", "Fix the test code"],
  "20": ["actionability", "not editable", "editable"],
  "21": ["actionability", "no option matching", "options"],
  "22": ["locator_not_found", 'labeled "Pay now"', '("Pay now")'],
  "23": ["http_failure", "/api/orders returned 404", "/api/orders exists"],
  "24": ["assertion_mismatch", "1 more assertion also failed", "app state"],
  "25": ["fixture_failure", 'Fixture "seededUser" failed', 'Fixture "seededUser"'],
  "26": ["fixture_failure", "beforeEach hook failed: no element matched", "input[name=username]"],
  "27": ["missing_authentication", "redirected to", "storageState"],
  "28": ["missing_authentication", "/api/me returned 401", "storageState"],
  "29": ["http_failure", "/api/orders returned 404", "/api/orders exists"],
  "30": ["assertion_mismatch", "dismissed it automatically", "page.once('dialog'"],
  "32": ["unknown", "ENOENT", "Create the file or fix its path"],
  "33": ["navigation_failure", "redirected in a loop", "redirect loop"],
  "34": ["http_failure", "/pricing returned 404", "/pricing exists"],
  "35": ["actionability", "not a checkbox or radio button", "checkbox or radio input"],
  "36": ["assertion_mismatch", "opened a new page (popup)", "waitForEvent('popup')"],
  "38": ["unknown", "Expected at least 5 products but found 2", "test's own check"],
  "39": ["fixture_failure", "this failure is in teardown", 'is named "Log out"'],
  "40": ["unknown", "page.evaluate() threw inside the page", "evaluated script"],
  "41": ["flakiness", "1 of 2 attempts", "differs between attempts"],
  "43": ["http_failure", "/api/join returned 422", "/api/join"],
  "44": ["http_failure", "blocked by the browser's CORS policy", "CORS headers"],
  "45": ["http_failure", "/api/checkout returned 409", "/api/checkout"],
  "46": ["unknown", "The popup page closed", "Assert on the popup"],
  "47": ["timeout", "/api/reports had not responded", "/api/reports is slow"],
  "48": ["locator_not_found", "the page also contains an iframe", "page.frameLocator"],
  "49": ["http_failure", "403 Forbidden: the signed-in user", "permission"],
  "50": ["missing_authentication", "/board redirected to", "storageState"],
};

function scenarioTraces(prefix: string): string[] {
  const results = join(SCENARIOS, "test-results");
  if (!existsSync(results)) {
    throw new Error(`Scenario traces are missing (${results}). Run: npm run traces`);
  }
  const traces = readdirSync(results)
    .filter((name) => name.startsWith(`${prefix}-`) && existsSync(join(results, name, "trace.zip")))
    .sort()
    .map((name) => join(results, name, "trace.zip"));
  if (traces.length === 0) {
    throw new Error(`scenario ${prefix} produced no failed trace. Run: npm run traces`);
  }
  return traces;
}

function diagnose(prefix: string): Diagnosis {
  const runs = parseTraces(scenarioTraces(prefix));
  return analyzeDeterministically(runs, retrieveRepositoryContext(SCENARIOS, runs)).diagnosis;
}

test("every scenario spec has an expectation", () => {
  const prefixes = new Set(
    readdirSync(join(SCENARIOS, "tests"))
      .filter((name) => name.endsWith(".spec.ts"))
      .map((name) => name.slice(0, 2)),
  );
  expect([...prefixes].sort()).toEqual(Object.keys(EXPECTED).sort());
});

describe("real trace diagnosis", () => {
  test.each(Object.keys(EXPECTED).sort())("scenario %s", (prefix) => {
    const [category, cause, check] = EXPECTED[prefix] ?? ["", "", ""];

    const diagnosis = diagnose(prefix);

    expect({ category: diagnosis.category, cause: diagnosis.primary_root_cause }).toEqual({
      category,
      cause: expect.stringContaining(cause),
    });
    expect(diagnosis.suggested_checks[0]).toContain(check);
    expect(diagnosis.primary_root_cause).not.toContain("Trace detail");
    expect(diagnosis.primary_root_cause).not.toContain("call_id=");
  });
});
