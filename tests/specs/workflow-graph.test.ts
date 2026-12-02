// 051 T001/T002/T003 — a workflow's pipeline as a graph, pinned against the
// packs BOS actually ships.
//
// This file exists because the feature's first design was WRONG, and wrong in a
// way only measurement catches. It asserted that `phases[].requires` is the edge
// set. Two of the three installed packs — including the default — declare zero
// such edges, because an unsatisfied one makes a phase `blocked` and that would
// flip 120 live features. The structure is declared in three places instead.
//
// So these tests measure the real descriptors rather than a fixture that agrees
// with whatever the implementation happens to do.
//   npm run test:unit -- tests/specs/workflow-graph.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { workflowGraph } from "../../src/lib/specs/method/graph";
import { loadSpeckitBos } from "./_speckit-bos";
import type { MethodDescriptor } from "../../src/lib/specs/method/types";

// BOS's spec-kit pipeline: the flavor since 090.
const SPEC_KIT = loadSpeckitBos() as MethodDescriptor;


test("spec-kit: the DEFAULT method declares no gates at all", () => {
  const g = workflowGraph(SPEC_KIT);
  expect(SPEC_KIT.phases, "upstream's nine and BOS's four (091)").toHaveLength(13);
  expect(g.edges.filter((e) => e.kind === "gate"), "and ZERO gates — the fact the first design missed").toEqual([]);

  // `specify->plan`, `plan->tasks`, `design->review` and `tasks->test` are each
  // declared twice, once as an artifact dependency and once as data flow. Both
  // are kept — collapsing them would hide an enforced edge behind a derived
  // one, which matters for OpenSpec.
  expect(g.edges.map((e) => `${e.from}->${e.to}:${e.kind}`).sort()).toEqual([
    "design->review:artifact",
    "design->review:flow",
    "plan->tasks:artifact",
    "plan->tasks:flow",
    "specify->clarify:flow",
    "specify->design:artifact",
    "specify->plan:artifact",
    "specify->plan:flow",
    "specify->ui-design:artifact",
    "tasks->implement:flow",
    "tasks->test:artifact",
    "tasks->test:flow",
  ]);
  expect(new Set(g.edges.map((e) => `${e.from}->${e.to}`)).size, "8 links, which is what the UI counts").toBe(8);
  expect(g.unreadable, "every file reference in spec-kit is understood").toEqual([]);
});

test("spec-kit: 4 of 13 phases are isolated, each with a reason", () => {
  // Reporting this honestly is the point. It answers a question nothing else in
  // BOS does: which steps can BOS actually observe?
  const g = workflowGraph(SPEC_KIT);
  const byId = Object.fromEntries(g.isolated.map((i) => [i.id, i.reason]));
  expect(Object.keys(byId).sort()).toEqual(["analyze", "checklist", "constitution", "converge"]);

  expect(byId.analyze, "declares rules: [] — it never reports automatically").toBe("no-rules");
  expect(byId.converge, "upstream's: it appends tasks, which nothing can tell from tasks.md (091 D3)").toBe("no-rules");
  expect(byId.constitution, "reads a store-scoped file no phase here produces").toBe("reads-outside");
  expect(byId.checklist, "its checklists feed no other phase").toBe("unconnected");
});

test("a store-scoped read never matches a unit-scoped write of the same name", () => {
  // R6. spec-kit reads a store-scoped constitution and writes a store-scoped
  // discrepancies.md. Matching on filename alone would draw a plausible-looking
  // arrow that is simply false.
  const descriptor: MethodDescriptor = {
    ...SPEC_KIT,
    artifacts: [{ id: "notes.md", generates: "writer" }], // unit-scoped
    phases: [
      { id: "writer", label: "Writer", requires: [], rules: [] },
      // reads the STORE-scoped file of the same name — a different file
      { id: "reader", label: "Reader", requires: [], rules: [{ when: { kind: "exists", file: { rel: "notes.md", scope: "store" } }, then: "done" }] },
    ],
  };
  const g = workflowGraph(descriptor);
  expect(g.edges, "same name, different scope — not the same file").toEqual([]);

  // The control: same name AND same scope does connect.
  const same = workflowGraph({
    ...descriptor,
    phases: [
      descriptor.phases[0],
      { id: "reader", label: "Reader", requires: [], rules: [{ when: { kind: "exists", file: { rel: "notes.md" } }, then: "done" }] },
    ],
  });
  expect(same.edges.map((e) => `${e.from}->${e.to}`)).toEqual(["writer->reader"]);
});

test("an artifact with no producer is normal, not malformed", () => {
  // spec-kit ships three: research.md, data-model.md, quickstart.md. An earlier
  // design listed "an artifact no phase generates" as a structural error, which
  // would have flagged the default method as broken.
  const orphans = SPEC_KIT.artifacts.filter((a) => !a.generates).map((a) => a.id);
  expect(orphans).toEqual(["research.md", "data-model.md", "quickstart.md"]);
  expect(() => workflowGraph(SPEC_KIT)).not.toThrow();
});

// The shipped packs' own structure (BMAD's optional steps, OpenSpec's gates)
// is pinned in each item's tests (081 D7) — it used to be read here from
// ../bos-marketplace, and skipped wherever that checkout was absent.

test("the same pair can be BOTH a gate and a data flow, and both survive", () => {
  // A phase that requires another AND reads the file it produces: collapsing
  // the two would hide the ENFORCED edge behind the derived one.
  const d: MethodDescriptor = {
    ...SPEC_KIT,
    id: "gate-and-flow",
    artifacts: [{ id: "tasks.md", generates: "tasks", requires: [] }],
    artifactOrder: ["tasks.md"],
    phases: [
      { id: "tasks", label: "Tasks", requires: [], rules: [{ when: { kind: "nonEmpty", file: { rel: "tasks.md" } }, then: "done" }] },
      { id: "apply", label: "Apply", requires: ["tasks"], rules: [{ when: { kind: "checklist", file: { rel: "tasks.md" }, quantifier: "all" }, then: "done" }] },
    ],
  };
  const g = workflowGraph(d);
  const kinds = g.edges.filter((e) => e.from === "tasks" && e.to === "apply").map((e) => e.kind).sort();
  expect(kinds).toEqual(["flow", "gate"]);
});
