import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { byRecency } from "../src/diagnosis/signals.ts";
import { SnapshotIndex } from "../src/snapshots.ts";
import {
  newAction,
  newFrameSnapshot,
  newTraceRun,
  type Action,
  type FrameSnapshot,
  type JsonValue,
} from "../src/types.ts";

type SnapshotQuery = {
  snapshot: number;
  text_1800: string;
  text_40: string;
  semantics: Record<string, [string[], string]>;
};

type SnapshotCase = {
  name: string;
  snapshots: Array<{
    name: string | null;
    call_id: string;
    page_id: string;
    frame_id: string;
    timestamp: number;
    html: JsonValue;
  }>;
  results: SnapshotQuery[];
  actions?: Array<{ action: Action; for_action: number[]; recency: Array<[number, number, string]> }>;
};

const ROLES = [
  null,
  "button",
  "BUTTON",
  "checkbox",
  "textbox",
  "combobox",
  "listbox",
  "searchbox",
  "spinbutton",
  "link",
  "radio",
];
const cases: SnapshotCase[] = JSON.parse(
  readFileSync(join(import.meta.dirname, "goldens", "snapshot-cases.json"), "utf8"),
);
const snapshot = (fields: {
  name?: string | null;
  call_id?: string;
  page_id?: string;
  frame_id?: string;
  timestamp?: number;
  html: JsonValue;
}): FrameSnapshot => newFrameSnapshot({ call_id: "call@1", page_id: "page@1", frame_id: "frame@1", ...fields });
const build = (...snapshots: FrameSnapshot[]): SnapshotIndex =>
  SnapshotIndex.build(newTraceRun({ trace_path: "trace.zip", snapshots }));
const count = (text: string, needle: string): number => text.split(needle).length - 1;
const compareKeys = (a: [number, number, string] | undefined, b: [number, number, string] | undefined): number => {
  if (!a || !b) throw new Error("bad golden recency");
  return a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0);
};

describe("SnapshotIndex golden cases", () => {
  test.each(cases.map((item) => [item.name, item] as const))("%s", (_name, item) => {
    const snapshots = item.snapshots.map((fields) => newFrameSnapshot(fields));
    const index = build(...snapshots);
    for (const query of item.results) {
      const target = snapshots[query.snapshot];
      if (!target) throw new Error("bad golden index");
      expect(index.text(target, 1_800)).toEqual(query.text_1800);
      expect(index.text(target, 40)).toEqual(query.text_40);
      const semantics = Object.fromEntries(ROLES.map((role) => [String(role), index.semantics(target, role)]));
      expect(semantics).toEqual(query.semantics);
    }
    for (const { action, for_action: forAction, recency } of item.actions ?? []) {
      const subject = newAction(action);
      expect(index.forAction(subject).map((found) => snapshots.indexOf(found))).toEqual(forAction);
      const positions = (sorted: FrameSnapshot[]): number[] => sorted.map((found) => snapshots.indexOf(found));
      const expected = snapshots.toSorted((a, b) =>
        compareKeys(recency[snapshots.indexOf(a)], recency[snapshots.indexOf(b)]),
      );
      expect(positions(snapshots.toSorted(byRecency(subject)))).toEqual(positions(expected));
    }
  });
});

describe("SnapshotIndex cases", () => {
  test("resolves cross-snapshot node references and datalist combobox semantics", () => {
    const previous = snapshot({
      name: "before@call@1",
      html: [
        "HTML",
        {},
        [
          "BODY",
          {},
          ["DATALIST", { id: "cities" }, ["OPTION", {}, "Vilnius"]],
          ["INPUT", { type: "search", list: "cities", "aria-label": "City" }],
          ["BUTTON", {}, "Search"],
        ],
      ],
    });
    const current = snapshot({ name: "after@call@1", html: [[1, 6]] });
    const index = build(previous, current);
    expect(index.text(current, 1_800)).toContain("Vilnius");
    expect(index.semantics(current, "combobox")).toEqual([["City"], expect.stringContaining("Search")]);
  });

  test("resolves intra-snapshot node references", () => {
    const same = snapshot({
      name: "same",
      call_id: "call@2",
      page_id: "page@2",
      frame_id: "frame@2",
      html: ["DIV", {}, "same-snapshot-marker", [[0, 0]]],
    });
    expect(count(build(same).text(same, 1_800), "same-snapshot-marker")).toBe(2);
  });

  test("guards against cyclic, out-of-range, negative, and cross-frame references", () => {
    const cyclic = snapshot({ name: "cycle", html: ["DIV", {}, [[0, 0]], [[0, 99]], [[-1, 0]]] });
    const otherFrame = snapshot({ name: "other", frame_id: "frame@2", html: ["DIV", {}, "cross-frame-marker"] });
    const index = build(cyclic, otherFrame);
    expect(count(index.text(cyclic, 1_800), "<div>")).toBeLessThanOrEqual(2);
    expect(index.text(cyclic, 1_800).length).toBeLessThan(100);
    expect(index.semantics(cyclic, "button")).toEqual([[], expect.not.stringContaining("cross-frame-marker")]);
  });

  test("ignores future and frame-less snapshot references", () => {
    const current = snapshot({ name: "current", html: ["DIV", {}, [[-1, 0]]] });
    const future = snapshot({ name: "future", call_id: "call@2", html: ["DIV", {}, "future-marker"] });
    const unindexedBase = snapshot({
      name: "unknown-base",
      call_id: "call@3",
      page_id: "",
      frame_id: "",
      html: ["DIV", {}, "unrelated-marker"],
    });
    const unindexedCurrent = snapshot({
      name: "unknown-current",
      call_id: "call@4",
      page_id: "",
      frame_id: "",
      html: ["DIV", {}, [[1, 0]]],
    });
    const index = build(current, future, unindexedBase, unindexedCurrent);
    expect(index.text(current, 1_800)).not.toContain("future-marker");
    expect(index.text(unindexedCurrent, 1_800)).not.toContain("unrelated-marker");
  });

  test("caches flattened nodes per referenced snapshot and filters forAction by page", () => {
    const main = snapshot({
      name: "after@call@1",
      page_id: "main",
      frame_id: "frame@main",
      html: ["DIV", {}, "main-marker"],
    });
    const popup = snapshot({
      name: "after@call@1",
      page_id: "popup",
      frame_id: "frame@popup",
      html: ["DIV", {}, "popup-marker"],
    });
    const ref = snapshot({
      name: "current",
      call_id: "call@2",
      page_id: "main",
      frame_id: "frame@main",
      html: ["DIV", {}, [[1, 0]], [[1, 0]]],
    });
    const index = build(main, popup, ref);
    expect(count(index.text(ref, 1_800), "main-marker")).toBe(2);
    expect([...index.node_cache.keys()]).toEqual([main]);
    expect(index.forAction(newAction({ call_id: "call@1", page_id: "main" }))).toEqual([main]);
  });

  test("caps indexed snapshots per call at 12", () => {
    const many = Array.from({ length: 500 }, (_, index) =>
      snapshot({ name: `snapshot-${index}`, call_id: "shared-call", html: ["button", {}, "Submit"] }),
    );
    expect(build(...many).by_call.get("shared-call")).toHaveLength(12);
  });

  test("never ranks an unnamed snapshot as a preferred snapshot", () => {
    const unnamed = snapshot({ name: null, timestamp: 2, html: ["DIV", {}, "unnamed"] });
    const before = snapshot({ name: "before@c1", timestamp: 1, html: ["DIV", {}, "before"] });
    const action = newAction({ call_id: "call@1", before_snapshot: "before@c1", after_snapshot: null });
    expect(build(unnamed, before).forAction(action)).toEqual([before, unnamed]);
  });

  test("bounds text work when references fan out to the same nodes", () => {
    const levels = Array.from({ length: 40 }, (_, level) =>
      level === 39 ? ["BODY", {}] : ["BODY", {}, [[0, level + 2]], [[0, level + 2]]],
    );
    const fanOut = snapshot({ name: "fan-out", html: ["BODY", {}, ...levels] });
    expect(build(fanOut).text(fanOut, 1_800)).toBe("");
  }, 2_000);
});
