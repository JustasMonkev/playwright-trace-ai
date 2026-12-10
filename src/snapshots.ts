import { redactText, truncateText } from "./security/index.ts";
import {
  field,
  isJsonObject,
  stringField,
  type Action,
  type FrameSnapshot,
  type JsonObject,
  type JsonValue,
  type TraceRun,
} from "./types.ts";

const MAX_SNAPSHOT_NODES = 100_000;
const MAX_SNAPSHOT_DEPTH = 64;
const MAX_SNAPSHOTS_PER_CALL = 12;
const MAX_SNAPSHOTS_PER_NAME = 12;
const MAX_ACTION_SNAPSHOTS = 6;
const MAX_VISIBLE_TEXT_CHARS = 600;
const MAX_SEMANTIC_CANDIDATES = 100;
const MAX_ATTR_CHARS = 120;
const MAX_LABEL_CHARS = 120;
const MAX_NODE_TEXT_CHARS = 1_000;

const TEXTLESS_TAG_RE = /^(?:input|script|select|style|textarea)$/u;
const SKIPPED_TAG_RE = /^(?:script|style|noscript)$/u;
const DOCUMENT_SHELL_RE = /^(?:html|body|head)$/u;
const INTERACTIVE_TAG_RE = /^(?:a|button|input)$/u;
const INTERACTIVE_ROLE_RE = /^(?:button|link|textbox)$/u;
const TEXT_INPUT_TYPE_RE = /^(?:email|search|tel|text|url)$/u;
const IMPORTANT_RE = /\s*!\s*important\s*$/iu;

const DISPLAY_VALUES = new Set([
  "block",
  "contents",
  "flex",
  "flow-root",
  "grid",
  "inherit",
  "initial",
  "inline",
  "inline-block",
  "inline-flex",
  "inline-grid",
  "inline-table",
  "list-item",
  "none",
  "revert",
  "revert-layer",
  "ruby",
  "run-in",
  "table",
  "table-caption",
  "table-cell",
  "table-column",
  "table-column-group",
  "table-footer-group",
  "table-header-group",
  "table-row",
  "table-row-group",
  "unset",
]);

const VISIBILITY_VALUES = new Set([
  "collapse",
  "hidden",
  "inherit",
  "initial",
  "revert",
  "revert-layer",
  "unset",
  "visible",
]);

const VALID_CSS: Record<string, ReadonlySet<string>> = {
  display: DISPLAY_VALUES,
  visibility: VISIBILITY_VALUES,
};

const INPUT_ROLES: Record<string, string> = {
  button: "button",
  image: "button",
  reset: "button",
  submit: "button",
  checkbox: "checkbox",
  radio: "radio",
  number: "spinbutton",
};

const SUMMARY_ATTRS = ["role", "aria-label", "data-testid", "id", "name", "type"] as const;

const collapse = (value: string): string => redactText(value).replace(/\s+/gu, " ").trim();
const seqKey = (snapshot: FrameSnapshot): string => JSON.stringify([snapshot.page_id, snapshot.frame_id]);

function flattenNodes(value: JsonValue, out: JsonValue[] = []): JsonValue[] {
  if (out.length >= MAX_SNAPSHOT_NODES) return out;
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value) && typeof value[0] === "string") {
    const startIndex = isJsonObject(value[1]) ? 2 : 1;
    for (const child of value.slice(startIndex)) {
      flattenNodes(child, out);
    }
    if (out.length < MAX_SNAPSHOT_NODES) {
      out.push(value);
    }
  }
  return out;
}

function implicitRole(tag: string, attrs: JsonObject, datalists: ReadonlySet<string>): string {
  if (tag === "button") return "button";
  if (tag === "textarea") return "textbox";
  if (tag === "a") return stringField(attrs, "href") !== null ? "link" : "";
  if (tag === "select") {
    const multiple = Object.hasOwn(attrs, "multiple");
    const size = Number.parseInt(stringField(attrs, "size") ?? "", 10);
    return multiple || size > 1 ? "listbox" : "combobox";
  }
  if (tag !== "input") return "";

  const inputType = Object.hasOwn(attrs, "type") ? (stringField(attrs, "type") ?? "").toLowerCase() : "text";
  const mappedRole = INPUT_ROLES[inputType];
  if (mappedRole) return mappedRole;
  if (!TEXT_INPUT_TYPE_RE.test(inputType)) return "";

  const listId = stringField(attrs, "list");
  if (listId !== null && datalists.has(listId)) return "combobox";
  return inputType === "search" ? "searchbox" : "textbox";
}

function semanticVisibility(tag: string, attrs: JsonObject, inherited: boolean): [boolean, boolean] {
  const ariaHidden = field(attrs, "aria-hidden");
  const isAriaHidden =
    ariaHidden === true || (typeof ariaHidden === "string" && ariaHidden.trim().toLowerCase() === "true");
  const isHiddenInput = tag === "input" && stringField(attrs, "type")?.toLowerCase() === "hidden";
  if (isAriaHidden || Object.hasOwn(attrs, "hidden") || Object.hasOwn(attrs, "inert") || isHiddenInput) {
    return [true, inherited];
  }

  const css = new Map<string, [boolean, string]>();
  for (const declaration of (stringField(attrs, "style") ?? "").split(";")) {
    const [rawName, ...rest] = declaration.split(":");
    if (!rest.length) continue;
    const rawValue = rest.join(":");
    const property = (rawName ?? "").trim().toLowerCase();
    const value = rawValue.replace(IMPORTANT_RE, "").trim().toLowerCase();
    const important = IMPORTANT_RE.test(rawValue);
    if (VALID_CSS[property]?.has(value) && (!css.get(property)?.[0] || important)) {
      css.set(property, [important, value]);
    }
  }

  const display = css.get("display")?.[1];
  if (display === "none") return [true, inherited];
  const visibility = css.get("visibility")?.[1];
  if (!visibility || visibility === "inherit" || visibility === "unset") {
    return [false, inherited];
  }
  return [false, visibility === "hidden" || visibility === "collapse"];
}

function memo<K, V>(cache: Map<FrameSnapshot, Map<K, V>>, snapshot: FrameSnapshot, key: K, compute: () => V): V {
  let inner = cache.get(snapshot);
  if (!inner) {
    inner = new Map<K, V>();
    cache.set(snapshot, inner);
  }
  const cached = inner.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const value = compute();
  inner.set(key, value);
  return value;
}

type TextBuffer = {
  add: (raw: string) => string;
  finish: () => string;
  isFull: () => boolean;
};

function textBuffer(limit: number): TextBuffer {
  const parts: string[] = [];
  let used = 0;
  const add = (raw: string): string => {
    const value = collapse(raw);
    if (value && used < limit) {
      const chunk = truncateText(value, limit - used);
      parts.push(chunk);
      used += chunk.length + 1;
    }
    return value;
  };
  return {
    add,
    finish: () => truncateText(parts.join(" "), limit),
    isFull: () => used >= limit,
  };
}

function appendBounded(
  map: Map<string, FrameSnapshot[]>,
  key: string,
  snapshot: FrameSnapshot,
  maxEntries = Infinity,
): void {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  if (list.length < maxEntries) {
    list.push(snapshot);
  }
}

function formatOpenTag(tag: string, attrs: JsonObject): string {
  const formattedAttrs: string[] = [];
  for (const attrName of SUMMARY_ATTRS) {
    const attrValue = stringField(attrs, attrName);
    if (attrValue) {
      formattedAttrs.push(` ${attrName}="${truncateText(attrValue, MAX_ATTR_CHARS)}"`);
    }
  }
  return `<${tag}${formattedAttrs.join("")}>`;
}

export class SnapshotIndex {
  private readonly sequences = new Map<string, FrameSnapshot[]>();
  private readonly by_name = new Map<string, FrameSnapshot[]>();
  private readonly text_cache = new Map<FrameSnapshot, Map<number, string>>();
  private readonly semantics_cache = new Map<FrameSnapshot, Map<string | null, [string[], string]>>();
  readonly by_call = new Map<string, FrameSnapshot[]>();
  readonly node_cache = new Map<FrameSnapshot, JsonValue[]>();

  static build(run: TraceRun): SnapshotIndex {
    const index = new SnapshotIndex();
    for (const snapshot of run.snapshots) {
      if (snapshot.page_id && snapshot.frame_id) {
        appendBounded(index.sequences, seqKey(snapshot), snapshot);
      }
      appendBounded(index.by_call, snapshot.call_id, snapshot, MAX_SNAPSHOTS_PER_CALL);
      if (snapshot.name) {
        appendBounded(index.by_name, snapshot.name, snapshot, MAX_SNAPSHOTS_PER_NAME);
      }
    }
    return index;
  }

  private nodesFor(snapshot: FrameSnapshot): JsonValue[] {
    let nodes = this.node_cache.get(snapshot);
    if (!nodes) {
      nodes = flattenNodes(snapshot.html);
      this.node_cache.set(snapshot, nodes);
    }
    return nodes;
  }

  private walk<R>(
    snapshot: FrameSnapshot,
    empty: R,
    onText: (text: string, parent: string, state: boolean) => R,
    onElem: (tag: string, attrs: JsonObject, state: boolean, recurse: (next?: boolean) => R[]) => R,
    stop = (): boolean => false,
  ): R {
    const sequence = this.sequences.get(seqKey(snapshot)) ?? [snapshot];
    const resolving = new Set<string>();
    let visited = 0;

    const visit = (value: JsonValue, parent: string, pos: number, depth: number, state: boolean): R => {
      if (stop() || depth > MAX_SNAPSHOT_DEPTH || visited >= MAX_SNAPSHOT_NODES) {
        return empty;
      }
      visited += 1;
      if (typeof value === "string") {
        return onText(value, parent, state);
      }
      if (!Array.isArray(value) || !value.length) {
        return empty;
      }
      if (value.length === 1 && Array.isArray(value[0]) && value[0].length >= 2) {
        const [snapshotsAgo, nodeIndex] = value[0];
        if (
          typeof snapshotsAgo !== "number" ||
          typeof nodeIndex !== "number" ||
          !Number.isInteger(snapshotsAgo) ||
          !Number.isInteger(nodeIndex) ||
          snapshotsAgo < 0
        ) {
          return empty;
        }
        const refIndex = pos - snapshotsAgo;
        const refKey = `${refIndex},${nodeIndex}`;
        const refSnapshot = sequence[refIndex];
        if (!refSnapshot || resolving.has(refKey)) {
          return empty;
        }
        const node = this.nodesFor(refSnapshot)[nodeIndex];
        if (node === undefined) {
          return empty;
        }
        resolving.add(refKey);
        try {
          return visit(node, parent, refIndex, depth + 1, state);
        } finally {
          resolving.delete(refKey);
        }
      }

      const second = value[1];
      const attrs = isJsonObject(second) ? second : null;
      const tag = typeof value[0] === "string" ? value[0].toLowerCase() : "";
      const children = value.slice(attrs ? 2 : 1);
      return onElem(tag, attrs ?? {}, state, (next = state) =>
        children.map((child) => visit(child, tag, pos, depth + 1, next)),
      );
    };

    const startPos = sequence.includes(snapshot) ? sequence.indexOf(snapshot) : sequence.length - 1;
    return visit(snapshot.html, "", startPos, 0, false);
  }

  text(snapshot: FrameSnapshot, limit: number): string {
    return memo(this.text_cache, snapshot, limit, () => {
      const buffer = textBuffer(limit);
      this.walk<void>(
        snapshot,
        undefined,
        (text, parent) => {
          if (!TEXTLESS_TAG_RE.test(parent)) {
            buffer.add(text);
          }
        },
        (tag, attrs, _state, recurse) => {
          if (SKIPPED_TAG_RE.test(tag)) return;
          if (tag && !DOCUMENT_SHELL_RE.test(tag)) {
            buffer.add(formatOpenTag(tag, attrs));
          }
          recurse();
          const role = stringField(attrs, "role") ?? "";
          if (INTERACTIVE_TAG_RE.test(tag) || INTERACTIVE_ROLE_RE.test(role)) {
            buffer.add(`</${tag}>`);
          }
        },
        buffer.isFull,
      );
      return buffer.finish();
    });
  }

  semantics(snapshot: FrameSnapshot, role: string | null): [string[], string] {
    const target = role ? role.toLowerCase() : null;
    return memo(this.semantics_cache, snapshot, target, () => {
      const datalists = new Set<string>();
      const candidates: string[] = [];
      const visibleText = textBuffer(MAX_VISIBLE_TEXT_CHARS);

      this.walk<void>(
        snapshot,
        undefined,
        () => undefined,
        (tag, attrs, _state, recurse) => {
          if (tag === "datalist") {
            const id = stringField(attrs, "id");
            if (id) datalists.add(id);
          }
          recurse();
        },
      );

      this.walk(
        snapshot,
        "",
        (text, parent, hidden) =>
          hidden || parent === "datalist" || TEXTLESS_TAG_RE.test(parent) ? "" : visibleText.add(text),
        (tag, attrs, inherited, recurse) => {
          if (tag === "datalist" || SKIPPED_TAG_RE.test(tag)) return "";
          const [prune, hidden] = semanticVisibility(tag, attrs, inherited);
          if (prune) return "";

          const text = recurse(hidden).join(" ").replace(/\s+/gu, " ").trim();
          const explicitRole = stringField(attrs, "role")?.trim().split(/\s+/u)[0]?.toLowerCase();
          const semanticRole = explicitRole || implicitRole(tag, attrs, datalists);
          if (!hidden && target !== null && semanticRole === target && candidates.length < MAX_SEMANTIC_CANDIDATES) {
            const fallbackLabel =
              tag === "input" && semanticRole === "button" ? (stringField(attrs, "value") ?? text) : text;
            const label = collapse(stringField(attrs, "aria-label") ?? fallbackLabel);
            if (label) {
              candidates.push(truncateText(label, MAX_LABEL_CHARS));
            }
          }
          return text ? truncateText(text, MAX_NODE_TEXT_CHARS) : "";
        },
      );

      return [candidates, visibleText.finish()];
    });
  }

  forAction(action: Action): FrameSnapshot[] {
    const preferredOrder = new Map<string | null, number>([
      [action.after_snapshot, 0],
      [action.input_snapshot, 1],
      [action.before_snapshot, 2],
    ]);
    const rank = (snapshot: FrameSnapshot): number =>
      snapshot.name === null ? 3 : (preferredOrder.get(snapshot.name) ?? 3);

    const byNameMatches = [action.after_snapshot, action.input_snapshot, action.before_snapshot].flatMap((name) =>
      name ? (this.by_name.get(name) ?? []) : [],
    );
    const uniqueSnapshots = [...new Set([...(this.by_call.get(action.call_id) ?? []), ...byNameMatches])];

    return uniqueSnapshots
      .filter((snapshot) => !action.page_id || snapshot.page_id === action.page_id)
      .sort((a, b) => {
        const rankDiff = rank(a) - rank(b);
        if (rankDiff !== 0) return rankDiff;
        const timeDiff = a.timestamp - b.timestamp;
        if (timeDiff !== 0) return timeDiff;
        const nameA = a.name ?? "";
        const nameB = b.name ?? "";
        return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
      })
      .slice(0, MAX_ACTION_SNAPSHOTS);
  }
}
