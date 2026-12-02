// Where Build Studio draws a unit's phases (088).
//
//   npm run test:unit -- tests/specs/phase-layout.test.ts
//
// Alex, 2026-11-27: "instead of showing the labels as today, show a miniature
// version of the workflow graph with colored nodes", then, on the mockup:
// "as compact as possible in the vertical direction … when collapsed, only one
// row is visible". The chip row drew phases in declared order, so OpenSpec's
// delta specs, design and UI — all available once the proposal exists — read
// as three consecutive steps. The layout puts a phase one column after what it
// depends on, and the collapsed row keeps the method's longest path visible
// with the rest of each column as dots.
//
// Run over the SHIPPED spec-kit pack through workflowGraph, the same edges the
// header gets, so a change to the pack's declarations shows up here.

import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { layoutPhases } from "../../src/lib/specs/method/phase-layout";
import { workflowGraph } from "../../src/lib/specs/method/graph";
import type { MethodDescriptor } from "../../src/lib/specs/method/types";

const OPENSPEC_ORDER = ["context", "proposal", "specs", "design", "ui", "tasks", "apply"];
const OPENSPEC_EDGES = [
  { from: "proposal", to: "specs", kind: "gate" as const },
  { from: "proposal", to: "design", kind: "gate" as const },
  { from: "proposal", to: "ui", kind: "gate" as const },
  { from: "specs", to: "tasks", kind: "gate" as const },
  { from: "tasks", to: "apply", kind: "gate" as const },
  { from: "design", to: "tasks", kind: "artifact" as const },
];

test("OpenSpec: what follows the proposal stacks in one column, and Tasks follows them (SC-001)", () => {
  const l = layoutPhases(OPENSPEC_ORDER, OPENSPEC_EDGES);
  expect(l.columns).toEqual([["context"], ["proposal"], ["specs", "design", "ui"], ["tasks"], ["apply"]]);
});

test("collapsed, a column shows the phase on the longest path — the first declared on a tie — and the rest as hidden", () => {
  const l = layoutPhases(OPENSPEC_ORDER, OPENSPEC_EDGES);
  expect(l.collapsed).toEqual([
    { shown: "context", hidden: [] },
    { shown: "proposal", hidden: [] },
    // specs and design are both on a 3-edge path; specs is declared first.
    { shown: "specs", hidden: ["design", "ui"] },
    { shown: "tasks", hidden: [] },
    { shown: "apply", hidden: [] },
  ]);
});

test("the shipped spec-kit pack: specify → plan → tasks → implement, its side phases stacked, the rest in order (SC-002)", () => {
  // BOS's spec-kit pipeline: the flavor since 090.
  const d = JSON.parse(readFileSync(join(process.cwd(), "seed/method-packs/spec-kit/flavors/bos/method.json"), "utf8")) as MethodDescriptor;
  const l = layoutPhases(d.phases.map((p) => p.id), workflowGraph(d).edges);
  // 091: BOS's steps hang off what they are made from (artifact `requires`) —
  // a mockup and a design from the spec, a review from the design, a test
  // record from the tasks — so each sits beside the step it accompanies.
  expect(l.columns).toEqual([
    ["constitution"],
    ["specify"],
    ["clarify", "ui-design", "design", "plan"],
    ["checklist", "review", "tasks"],
    ["analyze", "implement", "test"],
    ["converge"],
  ]);
  expect(l.collapsed.map((c) => c.shown)).toEqual(["constitution", "specify", "plan", "tasks", "implement", "converge"]);
  expect(l.collapsed[2].hidden).toEqual(["clarify", "ui-design", "design"]);
});

test("one edge per pair, the strongest kind: spec-kit declares specify → plan as both an artifact and a flow", () => {
  const d = JSON.parse(readFileSync(join(process.cwd(), "seed/method-packs/spec-kit/flavors/bos/method.json"), "utf8")) as MethodDescriptor;
  const l = layoutPhases(d.phases.map((p) => p.id), workflowGraph(d).edges);
  const pairs = l.edges.filter((e) => e.from === "specify" && e.to === "plan");
  expect(pairs).toEqual([{ from: "specify", to: "plan", kind: "artifact" }]);
  expect(l.edges.find((e) => e.from === "tasks" && e.to === "implement")?.kind).toBe("flow");
});

test("an edge from a later-declared phase does not move the phase it points to, so a cycle cannot hang the layout", () => {
  const l = layoutPhases(["a", "b", "c"], [
    { from: "a", to: "b", kind: "gate" },
    { from: "b", to: "c", kind: "flow" },
    { from: "c", to: "a", kind: "flow" }, // backwards: still drawn, never a reason to move `a`
  ]);
  expect(l.columns).toEqual([["a"], ["b"], ["c"]]);
  expect(l.edges.some((e) => e.from === "c" && e.to === "a")).toBe(true);
});

test("a method that declares no edges keeps its declared order, one phase per column", () => {
  const l = layoutPhases(["x", "y", "z"], []);
  expect(l.columns).toEqual([["x"], ["y"], ["z"]]);
  expect(l.collapsed).toEqual([{ shown: "x", hidden: [] }, { shown: "y", hidden: [] }, { shown: "z", hidden: [] }]);
});

test("collapsed, a column off the longest path shows its first linked phase", () => {
  // The longest path is a → b → c. Column 4 holds y (standalone, after x) and z (x → z): neither is on it, z is linked.
  const l = layoutPhases(["a", "b", "c", "x", "y", "z"], [
    { from: "a", to: "b", kind: "gate" },
    { from: "b", to: "c", kind: "gate" },
    { from: "x", to: "z", kind: "flow" },
  ]);
  expect(l.columns).toEqual([["a"], ["b"], ["c"], ["x"], ["y", "z"]]);
  expect(l.collapsed[4]).toEqual({ shown: "z", hidden: ["y"] });
});
