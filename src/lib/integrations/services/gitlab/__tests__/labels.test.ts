import { test, expect } from "@playwright/test";
import {
  GITLAB_CLASSIFICATION_LABELS,
  GITLAB_CLASSIFICATION_WORKFLOWS,
  GITLAB_HUMAN_WAITING_STATUS_LABELS,
  GITLAB_SIDE_STATUS_LABELS,
  GITLAB_STATUS_LABELS,
  GITLAB_STATUS_LABEL_MEANINGS,
  GITLAB_TERMINAL_STATUS_LABEL,
  GITLAB_WORK_STAGE_STATUS_LABELS,
  classificationFromLabels,
  statusLabelsOn,
} from "../labels";

// T016 — the label sets are a shared contract (data-model §7): the skill
// documents them, the panel renders them as chips, and the dispatcher's docs
// name them. A drift in any one of the three is a user-visible inconsistency,
// so the exact sets are pinned here.
//
//   npm run test:unit -- src/lib/integrations/services/gitlab/__tests__/labels.test.ts

test.describe("gitlab labels", () => {
  test("exactly three classification labels (R2)", () => {
    expect([...GITLAB_CLASSIFICATION_LABELS]).toEqual(["Bug", "Feature", "Improvement"]);
  });

  // ── R8 (T032): the status set grew, and it grew into THREE KINDS ─────────
  //
  // Before R8 the eight status labels were one flat list because every one of
  // them meant the same kind of thing ("the agent is here"). R8 makes the KIND
  // load-bearing: in a work stage the pipeline advances on its own, while in a
  // human-waiting gate a GitLab comment is read as approval-or-feedback
  // (FR-027) and is the only thing that moves it. The skill routes on that
  // distinction and the panel renders the three groups separately (the mockup's
  // Labels card), so the partition is a contract, not a presentation detail.

  test("the R8 work stages are exact, in pipeline order (FR-014, data-model §7)", () => {
    expect([...GITLAB_WORK_STAGE_STATUS_LABELS]).toEqual([
      "Triage",
      "Analyzing",
      "Verifying",
      "Mockup",
      "Design",
      "Plan",
      "Tasks",
      "Implementing",
    ]);
  });

  test("the R8 human-waiting gates are exact — the four states a comment drives", () => {
    expect([...GITLAB_HUMAN_WAITING_STATUS_LABELS]).toEqual([
      "Fix Proposed",
      "Spec Drafted",
      "Design Complete",
      "Needs Review",
    ]);
  });

  test("the side states stay the two they were", () => {
    expect([...GITLAB_SIDE_STATUS_LABELS]).toEqual(["Needs Input", "Failed"]);
  });

  test("the full status set is exactly the three groups, with nothing in two of them", () => {
    // Derived, not retyped: a label added to a group must appear in the whole
    // set automatically, or `statusLabelsOn` (and therefore the single-active
    // invariant) would not see it.
    expect([...GITLAB_STATUS_LABELS]).toEqual([
      ...GITLAB_WORK_STAGE_STATUS_LABELS,
      ...GITLAB_HUMAN_WAITING_STATUS_LABELS,
      ...GITLAB_SIDE_STATUS_LABELS,
    ]);
    expect(new Set(GITLAB_STATUS_LABELS).size, "no label appears twice").toBe(GITLAB_STATUS_LABELS.length);
    expect(GITLAB_STATUS_LABELS).toHaveLength(14);
  });

  test("Needs Review is the PROMOTION gate — implementation-complete, not draft-complete (R8)", () => {
    // R5's `Needs Review` meant "the agent posted its deliverable". R8 moves
    // that meaning to `Spec Drafted`/`Fix Proposed` and re-points `Needs
    // Review` at the END of the implementation, where the user's promotion is
    // the only remaining act. A meaning left at the old one would tell a user
    // watching the board to review a draft that has since become a branch.
    expect(GITLAB_TERMINAL_STATUS_LABEL).toBe("Needs Review");
    expect(GITLAB_STATUS_LABELS).toContain(GITLAB_TERMINAL_STATUS_LABEL);
    expect(GITLAB_HUMAN_WAITING_STATUS_LABELS).toContain(GITLAB_TERMINAL_STATUS_LABEL);
    expect(GITLAB_STATUS_LABEL_MEANINGS["Needs Review"]).toMatch(/implementation/i);
    expect(GITLAB_STATUS_LABEL_MEANINGS["Needs Review"]).toMatch(/promot/i);
    // …and the two approval-1 gates are where a DRAFT waits.
    expect(GITLAB_STATUS_LABEL_MEANINGS["Spec Drafted"]).toMatch(/approval|approve/i);
    expect(GITLAB_STATUS_LABEL_MEANINGS["Fix Proposed"]).toMatch(/approval|approve/i);
    expect(GITLAB_STATUS_LABEL_MEANINGS["Design Complete"]).toMatch(/approval|approve/i);
  });

  test("every label the panel renders has a description to render with it", () => {
    // The chips are built by mapping the label arrays and looking the copy up
    // by label, so a label added without its line renders a blank tooltip
    // rather than failing anywhere visible.
    for (const label of GITLAB_STATUS_LABELS) expect(GITLAB_STATUS_LABEL_MEANINGS[label]).toBeTruthy();
    for (const label of GITLAB_CLASSIFICATION_LABELS) expect(GITLAB_CLASSIFICATION_WORKFLOWS[label]).toBeTruthy();
  });

  test("classification is read from the labels, case-insensitively", () => {
    expect(classificationFromLabels(["bug"])).toBe("Bug");
    expect(classificationFromLabels(["documentation", "Improvement"])).toBe("Improvement");
    expect(classificationFromLabels(["FEATURE"])).toBe("Feature");
  });

  test("an unrecognized label yields no classification — the agent infers instead", () => {
    expect(classificationFromLabels(["chore", "documentation"])).toBeUndefined();
    expect(classificationFromLabels([])).toBeUndefined();
  });

  test("status labels already on an issue are reported for the resume branch", () => {
    expect(statusLabelsOn(["Bug", "Analyzing"])).toEqual(["Analyzing"]);
    expect(statusLabelsOn(["Bug"])).toEqual([]);
    // Two active status labels is the invariant the skill is expected to keep;
    // the helper reports the truth so a caller can see the violation.
    expect(statusLabelsOn(["Triage", "needs review"])).toEqual(["Triage", "Needs Review"]);
  });

  // The single-active invariant is only as wide as the set the reader knows
  // about. Every R8 label added to the vocabulary but not to `statusLabelsOn`'s
  // source would be INVISIBLE to the swap procedure, so an issue moving
  // `Mockup` → `Design` would silently end up wearing both.
  test("the single-active invariant holds across the EXTENDED set (R8)", () => {
    for (const label of GITLAB_STATUS_LABELS) {
      expect(statusLabelsOn(["Feature", label]), `${label} is seen by statusLabelsOn`).toEqual([label]);
      expect(statusLabelsOn(["Feature", label.toUpperCase()]), `${label} matches case-insensitively`).toEqual([label]);
    }
    // The R8 stage swap a reader that only knew the old eight would miss.
    expect(statusLabelsOn(["Feature", "Mockup", "Design"])).toEqual(["Mockup", "Design"]);
    // Reported in the order they appear ON THE ISSUE, which is how the skill
    // reads them back before removing them.
    expect(statusLabelsOn(["Feature", "Design Complete", "Implementing"])).toEqual([
      "Design Complete",
      "Implementing",
    ]);
  });
});
