"use client";

import { Tags } from "lucide-react";
import {
  GITLAB_CLASSIFICATION_LABELS,
  GITLAB_CLASSIFICATION_WORKFLOWS,
  GITLAB_HUMAN_WAITING_STATUS_LABELS,
  GITLAB_SIDE_STATUS_LABELS,
  GITLAB_STATUS_LABEL_MEANINGS,
  GITLAB_TERMINAL_STATUS_LABEL,
  GITLAB_WORK_STAGE_STATUS_LABELS,
} from "@/lib/integrations/services/gitlab/labels";

// The label vocabulary, as a reference card.
//
// Read-only on purpose: nothing here is a control. The labels are applied to
// the ISSUE, in GitLab, by the triage agent — this card exists so the user
// knows which labels to create in their project and what each one means when
// it turns up on the board.
//
// Sourced from `labels.ts` rather than retyped, so the panel, the skill and
// the docs cannot drift apart.

type Tone = "classification" | "stage" | "gate" | "terminal" | "side";

const TONE_STYLES: Record<Tone, string> = {
  classification: "border-violet-400/30 bg-violet-500/15 text-violet-200",
  // Work stages are the quiet ones: the agent is mid-flight and nobody is
  // being asked for anything.
  stage: "border-white/15 bg-white/10 text-white/75",
  // A gate is where the board is WAITING ON THE READER, so it is the one thing
  // on this card that should catch the eye.
  gate: "border-sky-400/30 bg-sky-500/15 text-sky-200",
  terminal: "border-emerald-400/30 bg-emerald-500/15 text-emerald-200",
  side: "border-amber-400/30 bg-amber-500/15 text-amber-200",
};

function Chip({ label, title, tone }: { label: string; title: string; tone: Tone }) {
  return (
    <span title={title} className={`rounded-full border px-2 py-0.5 text-[11px] ${TONE_STYLES[tone]}`}>
      {label}
    </span>
  );
}

/** One labelled row of chips, so the three status groups cannot drift apart in
 *  markup the way they would as three hand-written blocks. */
function ChipGroup({
  caption,
  labels,
  tone,
  note,
}: {
  caption: string;
  labels: readonly string[];
  tone: Tone | ((label: string) => Tone);
  note?: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <span className="block text-[11px] text-white/60">{caption}</span>
      <div className="flex flex-wrap gap-1.5">
        {labels.map((label) => (
          <Chip
            key={label}
            label={label}
            title={GITLAB_STATUS_LABEL_MEANINGS[label as keyof typeof GITLAB_STATUS_LABEL_MEANINGS]}
            tone={typeof tone === "function" ? tone(label) : tone}
          />
        ))}
      </div>
      {note ? <span className="block text-[10px] text-white/40">{note}</span> : null}
    </div>
  );
}

export function GitLabLabelsReference() {
  return (
    <section
      data-testid="gitlab-labels-reference"
      className="rounded-lg border border-white/10 bg-white/[0.03] p-3"
    >
      <h4 className="mb-3 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wide text-white/40">
        <Tags size={12} /> Labels
      </h4>

      <div className="space-y-3">
        <div className="space-y-1.5">
          <span className="block text-[11px] text-white/60">Classification (issue type)</span>
          <div className="flex flex-wrap gap-1.5">
            {GITLAB_CLASSIFICATION_LABELS.map((label) => (
              <Chip key={label} label={label} title={GITLAB_CLASSIFICATION_WORKFLOWS[label]} tone="classification" />
            ))}
          </div>
          <span className="block text-[10px] text-white/40">
            Added once and kept. One of these picks the workflow; anything else on the issue is ignored, and an
            unlabelled issue is classified by the agent from its title and description.
          </span>
        </div>

        {/* Three groups, not one list. The split is the user-facing half of
            R8: a work stage means "nothing is expected of you", a gate means
            "this is waiting on your comment". Rendering all fourteen as one
            undifferentiated row would hide exactly the thing a person watching
            the board needs to act on. */}
        <ChipGroup
          caption="Work stages (the agent advances these — one active)"
          labels={GITLAB_WORK_STAGE_STATUS_LABELS}
          tone="stage"
        />

        <ChipGroup
          caption="Human-waiting (your comment drives it)"
          labels={GITLAB_HUMAN_WAITING_STATUS_LABELS}
          tone={(label) => (label === GITLAB_TERMINAL_STATUS_LABEL ? "terminal" : "gate")}
          note={
            <>
              A comment here is read as approval (advance) or feedback (revise, stay). Two gates: approve the
              deliverable → the agent branches and writes the real spec, ending at{" "}
              <span className="text-sky-300/80">Design Complete</span>; approve the design → it plans, tasks and
              implements, ending at <span className="text-emerald-300/80">{GITLAB_TERMINAL_STATUS_LABEL}</span>.
              Promotion is always yours.
            </>
          }
        />

        <ChipGroup caption="Side states" labels={GITLAB_SIDE_STATUS_LABELS} tone="side" />
      </div>
    </section>
  );
}
