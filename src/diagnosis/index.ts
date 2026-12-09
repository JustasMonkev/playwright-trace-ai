import { conservativeTokenCount, EVIDENCE_DEFAULTS, type EvidenceLimits } from "../limits.ts";
import { truncateText } from "../security/index.ts";
import { runFailed } from "../trace/group.ts";
import {
  newAlternative,
  type Alternative,
  type AnalysisReport,
  type ContextBundle,
  type Diagnosis,
  type DiagnosisCategory,
  type Evidence,
  type TraceRun,
} from "../types.ts";
import {
  buildEvidence,
  codeLocations,
  evidenceIds,
  evidenceSupportsCategoryInContext,
  hasPrimarySignal,
} from "./evidence.ts";
import {
  flakinessNarrative,
  narrative,
  primarySummary,
  type NarrativeResult,
} from "./narrative.ts";
import {
  classify,
  firstFailure,
  inTeardown,
  networkRecordCorrelates,
  scopeLabel,
  windowPageErrors,
  withinFailureWindow,
  type Failure,
} from "./signals.ts";
import { safePath, suggestedChecks, WAITED_TYPES } from "./text.ts";

type AlternativeRule = readonly [DiagnosisCategory, string, number];
type Verdict = {
  category: DiagnosisCategory;
  requested: DiagnosisCategory;
  budgetCouldHelp: boolean;
  baseConfidence: number;
};

const UNRELATED_TAIL: readonly AlternativeRule[] = [
  [
    "locator_not_found",
    "The locator itself may be wrong and the failure above unrelated to it.",
    0.18,
  ],
  [
    "assertion_mismatch",
    "The expected value itself may be wrong and the failure above unrelated to it.",
    0.16,
  ],
];

const ALTERNATIVES: Readonly<Record<DiagnosisCategory, readonly AlternativeRule[]>> = {
  locator_not_found: [
    ["missing_authentication", "The page may be on a login state instead of the expected screen.", 0.2],
    ["actionability", "The target may exist but remain hidden or blocked.", 0.15],
    ["http_failure", "A request tied to the failed action may have prevented the target from rendering.", 0.2],
  ],
  locator_ambiguous: [
    ["locator_not_found", "The intended element may have been renamed while a broader match remained.", 0.12],
    ["actionability", "A visible duplicate or overlay may be creating the extra match.", 0.12],
  ],
  assertion_mismatch: [
    ["http_failure", "Async data may not have reached the page because a request failed.", 0.22],
    ["fixture_failure", "Fixture state may have supplied an unexpected initial value.", 0.18],
  ],
  actionability: [
    ["locator_ambiguous", "A duplicate match may be targeting the wrong element.", 0.18],
    ["page_error", "A page exception may have left the UI blocked.", 0.16],
  ],
  http_failure: [
    ["missing_authentication", "The HTTP failure may be caused by expired authenticated state.", 0.28],
    ["page_error", "Client-side error handling may be the direct UI blocker.", 0.14],
    ...UNRELATED_TAIL,
  ],
  page_error: [
    ["http_failure", "A failed request may have triggered the page exception.", 0.24],
    ["fixture_failure", "Setup data may have put the page into the crashing state.", 0.12],
    ...UNRELATED_TAIL,
  ],
  missing_authentication: [
    ["http_failure", "The service may reject the request independently of browser state.", 0.2],
    ["fixture_failure", "The setup project may not have produced usable storage state.", 0.18],
    ...UNRELATED_TAIL,
  ],
  navigation_failure: [
    ["http_failure", "The target document or redirect may have failed at the network layer.", 0.24],
    ["missing_authentication", "An auth redirect may have prevented the expected navigation.", 0.18],
  ],
  fixture_failure: [
    ["http_failure", "A fixture dependency may have failed over HTTP.", 0.2],
    ["timeout", "Fixture setup may simply exceed its configured timeout.", 0.15],
  ],
  timeout: [
    ["locator_not_found", "A locator wait may have consumed the test timeout.", 0.3],
    ["fixture_failure", "Fixture or hook time may have exhausted the shared test budget.", 0.2],
  ],
  flakiness: [
    ["actionability", "A transient overlay or unstable element may vary by attempt.", 0.25],
    ["http_failure", "Intermittent backend responses may vary by attempt.", 0.22],
  ],
  missing_await: [],
  unknown: [
    ["timeout", "The failure may be a timeout with incomplete trace closure.", 0.22],
    ["fixture_failure", "The failure may originate in setup outside captured browser actions.", 0.18],
  ],
};

function rawRecordsSupportCategory(category: DiagnosisCategory, failure: Failure): boolean {
  if (category === "page_error") return windowPageErrors(failure).length > 0;
  if (category !== "http_failure" && category !== "missing_authentication") return false;
  return failure.run.network.some((r) => {
    const statusMatches =
      category === "missing_authentication"
        ? r.status === 401 || r.status === 403
        : r.status >= 400 || r.status <= 0;
    return (
      WAITED_TYPES.has(r.resource_type) &&
      withinFailureWindow(r.timestamp, failure) &&
      statusMatches &&
      networkRecordCorrelates(r, failure)
    );
  });
}

function judgeVerdict(
  runs: readonly TraceRun[],
  bundle: ContextBundle,
  limits: EvidenceLimits,
  failure: Failure,
  evidence: readonly Evidence[],
  [requested, rawConfidence]: [DiagnosisCategory, number],
): Verdict {
  const hasDirect = evidence.length > 0 && hasPrimarySignal(evidence, requested, evidence, failure);
  const category: DiagnosisCategory = hasDirect ? requested : "unknown";
  let budgetCouldHelp = false;
  if (evidence.length > 0 && !hasDirect) {
    const full = buildEvidence(runs, bundle, limits, {
      category: requested,
      failure,
      applyBudget: false,
    });
    budgetCouldHelp =
      hasPrimarySignal(full, requested, full, failure) || rawRecordsSupportCategory(requested, failure);
  }
  const baseConfidence =
    evidence.length === 0 ? 0 : hasDirect ? rawConfidence : Math.min(rawConfidence, 0.35);
  return { category, requested, budgetCouldHelp, baseConfidence };
}

function buildRootCause(
  runs: readonly TraceRun[],
  category: DiagnosisCategory,
  failure: Failure,
  evidence: Evidence[],
  result: NarrativeResult,
): string {
  let cause = result.summary || primarySummary(category, failure, evidence);
  if (category !== "fixture_failure" && failure.scope !== null && !result.hasPhaseNote) {
    const label = scopeLabel(failure.scope) || "setup";
    const phase = inTeardown(failure.scope, failure.run)
      ? `This happened in ${label} teardown, after the test body finished.`
      : `This happened in ${label}, so the test body never ran.`;
    cause = `${cause} ${phase}`;
  }
  if (runs.length > 1 && category !== "flakiness" && runs.every(runFailed)) {
    cause += ` All ${runs.length} supplied attempts failed, so the failure is consistent rather than flaky.`;
  }
  return cause;
}

function buildChecks(
  category: DiagnosisCategory,
  requested: DiagnosisCategory,
  nextStep: string | null,
  evidence: readonly Evidence[],
  budgetCouldHelp: boolean,
): string[] {
  const defaults = suggestedChecks(category);
  const baseChecks = nextStep ? [nextStep, ...defaults.filter((c) => c !== nextStep)] : defaults;
  if (evidence.length === 0) {
    return [
      "Increase the evidence budget options so at least one complete evidence record is retained, then rerun.",
      ...baseChecks,
    ];
  }
  if (budgetCouldHelp) {
    const label = requested.replaceAll("_", " ");
    return [
      `Increase --max-evidence-items or the evidence character/token budgets until direct ${label} ` +
        "support is retained, then rerun.",
      ...baseChecks,
    ];
  }
  return baseChecks;
}

function buildLimitations(
  runs: readonly TraceRun[],
  bundle: ContextBundle,
  category: DiagnosisCategory,
  requested: DiagnosisCategory,
  evidence: readonly Evidence[],
  budgetCouldHelp: boolean,
): string[] {
  const items = [...runs.flatMap((run) => run.limitations), ...bundle.limitations];
  if (evidence.length === 0) {
    items.push("The evidence budget excluded every complete candidate record.");
  } else if (category !== requested) {
    items.push(
      `The retained ledger did not contain direct support for ${requested}; the diagnosis was downgraded to unknown.`,
    );
    if (!budgetCouldHelp) {
      items.push(
        `Raising the evidence budgets would not retain direct ${requested} support; ` +
          "the trace does not contain a corroborating record.",
      );
    }
  }
  const hasUntimedFailedNetwork = runs.some((run) =>
    run.network.some((r) => r.timestamp <= 0 && (r.status >= 400 || r.status <= 0 || Boolean(r.failure))),
  );
  if (hasUntimedFailedNetwork) {
    items.push("Some failed network records lacked timestamps and were not treated as causal.");
  }
  if (category === "locator_not_found" && !evidence.some((i) => i.kind === "dom_snapshot")) {
    items.push("No DOM snapshot survived the evidence budget for the failed locator.");
  }
  if (runs.length === 1) {
    items.push("One trace attempt cannot establish cross-retry flakiness.");
  }
  items.push("The analysis does not execute application or server code.");
  const unique = [...new Set(items.map((value) => truncateText(value, 500)))];
  return unique.length > 64
    ? [...unique.slice(0, 64), `${unique.length - 64} additional limitations omitted.`]
    : unique;
}

function buildAlternatives(
  category: DiagnosisCategory,
  failure: Failure,
  evidence: readonly Evidence[],
): Alternative[] {
  return ALTERNATIVES[category].flatMap(([alt, altSummary, altConf]) => {
    const supporting = evidence.filter((item) =>
      evidenceSupportsCategoryInContext(item, alt, evidence, failure),
    );
    return hasPrimarySignal(supporting, alt, evidence, failure)
      ? [
          newAlternative({
            category: alt,
            summary: altSummary,
            confidence: altConf,
            evidence_ids: supporting.slice(0, 2).map((item) => item.id),
          }),
        ]
      : [];
  });
}

function diagnose(
  runs: TraceRun[],
  bundle: ContextBundle,
  limits: EvidenceLimits,
  failure: Failure,
  evidence: Evidence[],
  classification: [DiagnosisCategory, number],
): Diagnosis {
  const { category, requested, budgetCouldHelp, baseConfidence } = judgeVerdict(
    runs,
    bundle,
    limits,
    failure,
    evidence,
    classification,
  );
  const narrativeResult =
    category === "flakiness"
      ? flakinessNarrative(runs, failure, evidence, bundle)
      : narrative(category, failure, evidence, bundle);
  const confidence =
    category === "unknown" && narrativeResult.summary !== null && evidence.length > 0
      ? Math.max(baseConfidence, 0.7)
      : baseConfidence;
  const locations = codeLocations(failure, bundle);
  return {
    category,
    primary_root_cause: buildRootCause(runs, category, failure, evidence, narrativeResult),
    confidence: locations.every((l) => l.path === null) ? Math.min(confidence, 0.6) : confidence,
    evidence_ids: evidenceIds(evidence, category, failure),
    relevant_code_locations: locations,
    alternatives: buildAlternatives(category, failure, evidence),
    suggested_checks: buildChecks(
      category,
      requested,
      narrativeResult.nextStep,
      evidence,
      budgetCouldHelp,
    ),
    limitations: buildLimitations(runs, bundle, category, requested, evidence, budgetCouldHelp),
  };
}

function boundedPaths(values: readonly string[], max: number, label: string): string[] {
  const selected = [...new Set(values.slice(0, max).map(safePath))].sort();
  if (values.length > max) selected.push(`<${values.length - max} additional ${label} omitted>`);
  return selected;
}

export function analyzeDeterministically(
  runs: TraceRun[],
  bundle: ContextBundle,
  limits: EvidenceLimits = EVIDENCE_DEFAULTS,
): AnalysisReport {
  const failure = firstFailure(runs);
  const classification = classify(runs, failure);
  const evidence = buildEvidence(runs, bundle, limits, { category: classification[0], failure });
  const diagnosis = diagnose(runs, bundle, limits, failure, evidence, classification);
  const evidenceText = evidence.map((item) => JSON.stringify(item)).join("");
  const firstRuns = runs.slice(0, 16);
  const playwrightVersions = [
    ...new Set(
      firstRuns.flatMap((r) => (r.playwright_version ? [truncateText(r.playwright_version, 120)] : [])),
    ),
  ].sort();
  const traceVersions = [
    ...new Set(firstRuns.flatMap((r) => r.trace_versions.slice(0, 64))),
  ].sort((a, b) => a - b);

  return {
    report_schema_version: 1,
    diagnosis,
    evidence,
    included_files: boundedPaths(bundle.files.map((s) => s.path), 64, "included paths"),
    excluded_paths: boundedPaths(bundle.excluded_paths, 128, "excluded paths"),
    playwright_versions: playwrightVersions,
    trace_versions: traceVersions,
    budget_usage: {
      evidence_characters: evidenceText.length,
      evidence_conservative_tokens: conservativeTokenCount(evidenceText),
      source_files: bundle.files.length,
      source_characters: bundle.characters,
      source_conservative_tokens: bundle.conservative_tokens,
    },
  };
}
