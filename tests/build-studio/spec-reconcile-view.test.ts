// What the version bar's Specs item shows for a branch's spec reconciliation (093).
//
//   npm run test:unit -- tests/build-studio/spec-reconcile-view.test.ts
//
// Four states, as the approved mockup draws them: reconciling, reconciled with
// nothing found, findings (a pill per kind: spec updates, questions, code
// findings), failed. The tooltip says the counts in words; nothing is shown for
// a branch never reconciled.
import { test, expect } from "@playwright/test";
import { specsItemView } from "../../src/components/desktop/spec-reconcile-view";

const base = { branch: "bos/testfixture-high-scores", key: "k", repos: [{ id: "bos", root: "/r", base: "claude", head: "3f2a91c0aa" }], startedAt: 1 };

test("never reconciled: no item", () => {
  expect(specsItemView(null)).toBeUndefined();
});

test("reconciling: the state, and what is running where", () => {
  const v = specsItemView({ ...base, state: "reconciling" })!;
  expect(v.kind).toBe("reconciling");
  expect(v.title).toContain("3f2a91c");
});

test("reconciled with nothing found: clean", () => {
  const v = specsItemView({ ...base, state: "reconciled", counts: { specUpdates: 0, agreed: 0, questions: 0, codeFindings: 0 } })!;
  expect(v.kind).toBe("clean");
  expect(v.pills).toEqual([]);
});

test("findings: a pill per kind that has any, and the counts in words", () => {
  const v = specsItemView({ ...base, state: "reconciled", counts: { specUpdates: 2, agreed: 1, questions: 1, codeFindings: 0 } })!;
  expect(v.kind).toBe("findings");
  expect(v.pills).toEqual([
    { count: 2, tone: "sky" },
    { count: 1, tone: "amber" },
  ]);
  expect(v.title).toBe("2 spec updates · 1 question · 0 code findings — click for the report");
});

test("failed: its reason", () => {
  const v = specsItemView({ ...base, state: "failed", error: "the model provider refused the request (401)" })!;
  expect(v.kind).toBe("failed");
  expect(v.title).toContain("the model provider refused the request (401)");
});
