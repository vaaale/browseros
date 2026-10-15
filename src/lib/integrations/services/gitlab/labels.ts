// The GitLab label vocabulary — the one place the three classification labels
// and the fourteen status labels are written down.
//
// Framework-free on purpose: the settings panel renders these as chips, the
// docs quote them, and the tests pin them. The party that actually APPLIES
// them is the `gitlab-issue-triage` skill running inside an agent, over the
// GitLab MCP server — so nothing here enforces anything. These constants are
// the shared vocabulary, not a mechanism (design §3.8 / ADR-12).

/** Issue type. Additive and persistent: the agent never removes one. */
export const GITLAB_CLASSIFICATION_LABELS = ["Bug", "Feature", "Improvement"] as const;
export type GitLabClassificationLabel = (typeof GITLAB_CLASSIFICATION_LABELS)[number];

/**
 * Pipeline stages the agent advances through on its OWN — nothing outside the
 * run moves them. Ordered as the pipeline runs, not alphabetically. R8 added
 * the five spec-pipeline stages (`Mockup` … `Implementing`), which are the
 * post-approval work the agent does on the feature branch.
 */
export const GITLAB_WORK_STAGE_STATUS_LABELS = [
  "Triage",
  "Analyzing",
  "Verifying",
  "Mockup",
  "Design",
  "Plan",
  "Tasks",
  "Implementing",
] as const;

/**
 * The states where the pipeline STOPS and a human's comment is the only thing
 * that moves it (R8). This is the distinction R8 added to the vocabulary, and
 * it is the one the skill routes on: in one of these a comment is read as
 * approval-or-feedback (FR-027), everywhere else a comment is just context.
 *
 * Two of the four are approval gates the agent passes THROUGH (`Fix Proposed`
 * and `Spec Drafted` → the branch + real artifacts; `Design Complete` → plan,
 * tasks, implementation); `Needs Review` is where it stops for good, because
 * the act that follows it — promotion — is the user's alone (FR-028).
 */
export const GITLAB_HUMAN_WAITING_STATUS_LABELS = [
  "Fix Proposed",
  "Spec Drafted",
  "Design Complete",
  "Needs Review",
] as const;

/** Reachable from any stage, and both are stops rather than detours. */
export const GITLAB_SIDE_STATUS_LABELS = ["Needs Input", "Failed"] as const;

/**
 * Pipeline stage. Transient, and EXACTLY ONE is meant to be active at a time
 * (FR-014) — the skill swaps them by removing the current one before adding
 * the next.
 *
 * DERIVED from the three groups rather than retyped. `statusLabelsOn` reads
 * this list, and the swap procedure ("remove every status label present, then
 * add the new one") is only as wide as what that function can see — a label
 * added to a group but missing here would be invisible to the swap, and an
 * issue moving `Mockup` → `Design` would silently end up wearing both.
 */
export const GITLAB_STATUS_LABELS = [
  ...GITLAB_WORK_STAGE_STATUS_LABELS,
  ...GITLAB_HUMAN_WAITING_STATUS_LABELS,
  ...GITLAB_SIDE_STATUS_LABELS,
] as const;
export type GitLabStatusLabel = (typeof GITLAB_STATUS_LABELS)[number];

export const GITLAB_TERMINAL_STATUS_LABEL: GitLabStatusLabel = "Needs Review";

// The ORDER of the two pipelines is not encoded here, on purpose: nothing in
// BOS walks it. The agent follows it from the skill, which is the one place it
// can be edited, and a duplicate here would be a second source of truth that
// no code reads and nobody would think to update.

/** One-line description per status label, for the panel's reference card. */
export const GITLAB_STATUS_LABEL_MEANINGS: Record<GitLabStatusLabel, string> = {
  Triage: "Received — being classified.",
  Analyzing: "Analyzing the report (Bug).",
  Verifying: "Assessing plausibility and likely root cause (Bug).",
  Mockup: "Writing mockup.html on the feature branch (UI-surface features).",
  Design: "Writing design.md on the feature branch.",
  Plan: "Writing plan.md on the feature branch.",
  Tasks: "Writing tasks.md on the feature branch.",
  Implementing: "The implementation is running on the feature branch.",
  "Fix Proposed": "A proposed fix was posted as a comment (Bug) — awaiting your approval to branch and write the real spec.",
  "Spec Drafted":
    "A draft spec was posted as a comment (Feature / Improvement) — awaiting your approval to branch and write the real spec.",
  "Design Complete":
    "The real spec, mockup and design are on the feature branch — awaiting your approval to plan, task and implement.",
  "Needs Review": "The implementation is complete and the preview is healthy — promotion is yours to make.",
  "Needs Input": "Blocked — the agent needs more information from the reporter.",
  Failed: "The run errored; a failure note was posted.",
};

/** Which pipeline a classification label selects. */
export const GITLAB_CLASSIFICATION_WORKFLOWS: Record<GitLabClassificationLabel, string> = {
  Bug: "Analyze the report, verify it, and propose a fix.",
  Feature: "Draft a specification for the requested new feature.",
  Improvement: "Draft a specification to improve the existing feature.",
};

function canonical<T extends string>(candidates: readonly T[], value: string): T | undefined {
  const key = value.trim().toLowerCase();
  return candidates.find((c) => c.toLowerCase() === key);
}

/**
 * The classification a set of GitLab labels declares, if any. Matching is
 * case-insensitive and everything outside the three labels is ignored — an
 * issue tagged only `documentation` returns undefined, which is the signal for
 * the agent to infer the type from title + description instead.
 *
 * If more than one classification label is present, the first in
 * {@link GITLAB_CLASSIFICATION_LABELS} order wins, so the answer never depends
 * on GitLab's label ordering.
 */
export function classificationFromLabels(labels: readonly string[]): GitLabClassificationLabel | undefined {
  const present = new Set(labels.map((l) => l.trim().toLowerCase()));
  return GITLAB_CLASSIFICATION_LABELS.find((c) => present.has(c.toLowerCase()));
}

/**
 * The status labels currently on an issue, canonicalized. Normally zero or one
 * — more than one means the single-active invariant was broken, and the caller
 * gets to see that rather than have it hidden.
 */
export function statusLabelsOn(labels: readonly string[]): GitLabStatusLabel[] {
  const out: GitLabStatusLabel[] = [];
  for (const label of labels) {
    const match = canonical(GITLAB_STATUS_LABELS, label);
    if (match && !out.includes(match)) out.push(match);
  }
  return out;
}
