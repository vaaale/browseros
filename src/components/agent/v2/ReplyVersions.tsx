"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { stepTarget, type TurnVersions } from "@/lib/assistant/alternatives";
import { switchReply } from "@/lib/assistant/client/run-client";

// `‹ n / m ›` — the kept versions of a reply (spec 064 FR-012a, mockup screens
// 2–4, C-8). Drawn from the mockup's classes: the arrows in the action row's own
// icon-button class, the counter in its text size.
//
//   - the LAST turn, with more than one version — or with any version when its
//     current reply is not one (an error card, or nothing: `– / n`, C-8) —
//     shows the switch ALWAYS, not on hover: hidden, nobody would know a reply
//     has others. Its arrows are disabled while a reply is running (a switch is
//     refused then, FR-006);
//   - an OLDER turn's versions are kept, frozen (C-1, C-2): on hover only, the
//     count, dimmer, with no arrows.

const ICON = "rounded p-1 text-white/35 hover:bg-white/10 hover:text-white/70 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent";
const WAIT = "Wait for the reply to finish";

/** Whether a turn's versions are worth a switch at all. */
export function hasSwitch(view: TurnVersions | undefined): view is TurnVersions {
  if (!view) return false;
  return view.versions.length >= 2 || (view.activeIndex === null && view.versions.length >= 1);
}

export function ReplyVersions({
  view,
  conversationId,
  isLastTurn,
  running,
}: {
  view: TurnVersions;
  conversationId: string;
  isLastTurn: boolean;
  running: boolean;
}) {
  const count = view.versions.length;
  const shown = view.activeIndex === null ? "–" : String(view.activeIndex + 1);

  if (!isLastTurn) {
    if (count < 2) return null;
    return (
      <span
        data-testid="reply-versions-frozen"
        className="px-1 text-[11px] tabular-nums text-white/30"
        title={`Version ${shown} of ${count} — only the latest reply can be switched`}
      >
        {shown} / {count}
      </span>
    );
  }
  if (!hasSwitch(view)) return null;

  const prev = stepTarget(view, "prev");
  const next = stepTarget(view, "next");
  const go = (target: string | null) => {
    if (target) void switchReply(conversationId, view.turnId, target);
  };
  return (
    <span className="flex items-center" data-testid="reply-versions">
      <button
        type="button"
        aria-label="Previous version"
        title={running ? WAIT : "Previous version"}
        disabled={!prev}
        onClick={() => go(prev)}
        className={ICON}
      >
        <ChevronLeft size={13} />
      </button>
      <span data-testid="reply-versions-count" className="px-0.5 text-[11px] tabular-nums text-white/45">
        {shown} / {count}
      </span>
      <button
        type="button"
        aria-label="Next version"
        title={running ? WAIT : "Next version"}
        disabled={!next}
        onClick={() => go(next)}
        className={ICON}
      >
        <ChevronRight size={13} />
      </button>
    </span>
  );
}
