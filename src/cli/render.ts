import {
  domCandidateCountFromText,
  domCandidatesFromText,
  domVisibleText,
  NOT_WORD_AFTER,
  NOT_WORD_BEFORE,
  PRIMARY_SUMMARIES,
  suggestedChecks,
  WS,
} from "../diagnosis/text.ts";
import type {
  AnalysisReport,
  CodeLocation,
  Diagnosis,
  DiagnosisCategory,
  Evidence,
  EvidenceKind,
} from "../types.ts";
import { styled, terminalWidth, type Io, type Style } from "./io.ts";

const S = `[${WS}]`;
const CALL_ID_VALUE = String.raw`"(?:\\[^\n]|[^"])*"|'(?:\\[^\n]|[^'])*'|(?:(?!${S})[^;])+`;
const NUMBER_VALUE = String.raw`-?(?:\p{Nd}+(?:\.\p{Nd}*)?|\.\p{Nd}+)`;
const META_RE = new RegExp(
  String.raw`${NOT_WORD_BEFORE}(?:call_id${S}*=${S}*(?:${CALL_ID_VALUE})|` +
    String.raw`start_time${S}*=${S}*${NUMBER_VALUE})${S}*;?${S}*`,
  "gu",
);
const PARAMS_RE = new RegExp(String.raw`${S}*;?${S}*${NOT_WORD_BEFORE}params${S}*=[\s\S]*$`, "u");
const CITED_RE = new RegExp(
  String.raw`${NOT_WORD_BEFORE}cited${NOT_WORD_AFTER}|${NOT_WORD_BEFORE}E\p{Nd}{3,}${NOT_WORD_AFTER}`,
  "u",
);

const NEXT_OVERRIDES: Partial<Record<DiagnosisCategory, string>> = {
  http_failure:
    "Open the trace Network panel, inspect the earliest failed request, fix its server or routing cause, then rerun.",
  page_error: "Open the trace Console panel, fix the earliest uncaught page error, then rerun.",
  fixture_failure:
    "Rerun only the test shown under At—or its setup project—then fix the first fixture dependency that fails.",
};

const CATEGORY_OVERRIDES: Partial<Record<DiagnosisCategory, string>> = {
  locator_ambiguous: "ambiguous locator",
  actionability: "element not actionable",
  http_failure: "HTTP failure",
  fixture_failure: "fixture or hook failure",
  flakiness: "flaky test",
};

const EVIDENCE_LABELS: Partial<Record<EvidenceKind, string>> = {
  failed_action: "Failed action",
  test_error: "Test error",
  action_log: "Action log",
  network_failure: "Network",
  page_error: "Page error",
  retry_comparison: "Retry comparison",
};

function stripEmbedded(path: string): string {
  return path.startsWith("embedded/") ? path.slice(9) : path;
}

function titleCase(value: string): string {
  return value.replaceAll("_", " ").replace(/\b\w/gu, (char) => char.toUpperCase());
}

function cleanDetail(value: string): string {
  return value
    .replace(META_RE, "")
    .replace(PARAMS_RE, "")
    .replaceAll("internal:", "")
    .replace(/^[ ;]+|[ ;]+$/gu, "");
}

function evidenceDetail(item: Evidence): string {
  return cleanDetail(item.summary).split("\n", 1)[0]?.trim() ?? "";
}

function withPlainMarkers(_key: string, value: unknown): unknown {
  if (typeof value !== "string") return value;
  return value.replaceAll("%3Credacted%3E<redacted>", "<redacted>").replaceAll("%3Credacted%3E", "<redacted>");
}

function humanNext({ category, suggested_checks, relevant_code_locations }: Diagnosis): string {
  const first = suggested_checks[0] ?? "";
  const isCustomCheck = !suggestedChecks(category).includes(first) && !CITED_RE.test(first);
  const action = isCustomCheck ? first : (NEXT_OVERRIDES[category] ?? first);
  const embeddedPath = relevant_code_locations.find((loc) => loc.reason.includes("embedded source"))?.path ?? "";
  const path = stripEmbedded(embeddedPath);
  if (!path) return action;
  return `Locate or restore ${path} in the checkout, then ${action.charAt(0).toLowerCase()}${action.slice(1)}`;
}

function humanCause({ category, primary_root_cause }: Diagnosis): string {
  const summary = PRIMARY_SUMMARIES[category];
  const prefix = `${summary} Trace detail:`;
  if (!primary_root_cause.startsWith(prefix)) return primary_root_cause;
  const detail = cleanDetail(primary_root_cause.slice(prefix.length));
  return [summary, detail].filter(Boolean).join(" ");
}

function humanLocation({ path, line, column, reason }: CodeLocation): string {
  if (path === null) return "unavailable — trace did not capture a repository source frame";
  if (reason.includes("placeholder")) return `${path} — trace did not capture a valid source line`;
  const loc = `${path}:${line}${column ? `:${column}` : ""}`;
  if (reason.includes("embedded source")) return `${stripEmbedded(loc)} (captured in trace; absent from checkout)`;
  if (reason.startsWith("source excluded")) return `${loc} — source excluded by --exclude or a hard denial`;
  if (reason === "closest retrieved source") return `${loc} — closest retrieved source; trace had no source frame`;
  return loc;
}

function humanEvidence(item: Evidence): string | null {
  if (item.kind === "source") return null;
  if (item.kind === "dom_snapshot") {
    const role = /; accessible_count\[([^\]]+)\]=/u.exec(item.summary)?.[1];
    const count = role ? domCandidateCountFromText(item.summary, role) : null;
    const names = role ? domCandidatesFromText(item.summary, role) : [];
    if (role && count && names.length > 0) {
      const plural = count === 1 ? "" : "s";
      return `DOM: ${count} ${role}${plural} named ${names.map((name) => JSON.stringify(name)).join(", ")}`;
    }
    const visible = domVisibleText(item.summary);
    return visible ? `Page text: ${JSON.stringify(visible)}` : null;
  }
  const summary = evidenceDetail(item);
  if (!summary) return null;
  const label = EVIDENCE_LABELS[item.kind] ?? titleCase(item.kind);
  return `${label}: ${summary}`;
}

function tidyRenderText(value: string): string {
  return value
    .replace(/ -> -1 ;(?! failure=)/gu, " -> no response (still pending when trace ended);")
    .replace(/ -> -1 ;/gu, " -> no response;")
    .replace(/ -> (\d+) ;/gu, " -> $1;")
    .replace(/; duration=-1(?:\.0)?ms/gu, "")
    .replace(/duration=(\d+\.\d{2,})ms/gu, (_match, ms: string) => `duration=${Number(Number(ms).toFixed(1))}ms`)
    .replace(/\btimeout=(\d+)\.0\b/gu, "timeout=$1")
    .trimEnd();
}

function wrapParagraph(text: string, width: number, indent: string, nextIndent: string): string {
  const lines: string[] = [];
  let line = "";

  for (const word of text.split(/\s+/u).filter(Boolean)) {
    if (line && line.length + 1 + word.length <= width) {
      line += ` ${word}`;
      continue;
    }
    if (line) lines.push(line);
    const prefix = lines.length === 0 ? indent : nextIndent;
    line = `${prefix}${word}`;
    while (line.length > width) {
      lines.push(line.slice(0, width));
      line = `${nextIndent}${line.slice(width)}`;
    }
  }

  if (line) lines.push(line);
  return lines.join("\n");
}

function wrapLines(value: string, width: number, indent: string, nextIndent = indent): string[] {
  return tidyRenderText(value)
    .split(/\r?\n/u)
    .map((paragraph) => wrapParagraph(paragraph, width, indent, nextIndent));
}

function citedEvidence(report: AnalysisReport): string[] {
  const citedIds = new Set([
    ...report.diagnosis.evidence_ids,
    ...report.diagnosis.alternatives.flatMap((alt) => alt.evidence_ids),
  ]);
  const items = report.evidence.filter((item) => citedIds.has(item.id));
  const failedSummaries = items
    .filter((item) => item.kind === "failed_action")
    .map((item) => evidenceDetail(item).toLowerCase());

  const filtered = items.filter((item) => {
    if (item.kind !== "test_error" && item.kind !== "action_log") return true;
    const detail = evidenceDetail(item).toLowerCase();
    if (!detail) return true;
    return !failedSummaries.some((summary) => detail === summary || (detail.length >= 12 && summary.includes(detail)));
  });

  const formatted = filtered.map(humanEvidence).filter((line): line is string => line !== null);
  return [...new Set(formatted)];
}

function confidenceBadge(confidence: number): { label: string; color: Style } {
  if (confidence >= 0.85) return { label: "High", color: "green" };
  if (confidence >= 0.6) return { label: "Medium", color: "yellow" };
  return { label: "Low", color: "red" };
}

function visibleLimitations(diagnosis: Diagnosis): string[] {
  if (diagnosis.category === "fixture_failure" || diagnosis.category === "missing_authentication") {
    return diagnosis.limitations;
  }
  return diagnosis.limitations.filter((item) => !item.startsWith("Dynamic setup-project testMatch"));
}

export function printJson(report: AnalysisReport, io: Io): void {
  io.writeOut(`${JSON.stringify(report, withPlainMarkers, 2)}\n`);
}

export function printHuman(encoded: AnalysisReport, verbose: boolean, io: Io): void {
  const report: AnalysisReport = JSON.parse(JSON.stringify(encoded, withPlainMarkers));
  const width = terminalWidth(io);
  const { diagnosis } = report;
  const kind =
    diagnosis.category === "unknown"
      ? ""
      : (CATEGORY_OVERRIDES[diagnosis.category] ?? diagnosis.category.replaceAll("_", " "));
  const confidence = confidenceBadge(diagnosis.confidence);
  const lines: string[] = [];

  const pushSection = (heading: string, items: string[], indent = "  ", next = indent, optional = false): void => {
    if (optional && items.length === 0) return;
    lines.push(styled(io, "out", heading, "bold"));
    for (const item of items) {
      lines.push(...wrapLines(item, width, indent, next));
    }
  };

  pushSection(kind ? `Cause (${kind})` : "Cause", [humanCause(diagnosis)]);
  pushSection("At", diagnosis.relevant_code_locations.map(humanLocation));
  pushSection("Next", [humanNext(diagnosis)], "  - ", "    ");
  lines.push(styled(io, "out", `Confidence: ${confidence.label} (heuristic)`, confidence.color));

  if (verbose) {
    pushSection("Evidence", citedEvidence(report), "  ", "  ", true);
    const alternatives = diagnosis.alternatives.map(
      (alt) => `${titleCase(alt.category)} (${Math.round(alt.confidence * 100)}%): ${alt.summary}`,
    );
    pushSection("Alternatives:", alternatives, "  - ", "    ", true);
    pushSection("Limitations:", visibleLimitations(diagnosis), "  - ", "    ", true);
  }

  io.writeOut(`${lines.join("\n")}\n`);
}
