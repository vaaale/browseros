"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Brain } from "lucide-react";
import { setConversationReasoningEffort, useActiveConversation } from "@/lib/agent/conversations";
import { DEFAULT_AGENT_ID } from "@/lib/agent/agent-ids";
import type { ReasoningEffort } from "@/lib/agent/reasoning";
import type { ProviderType } from "@/lib/agent/provider-meta";
import {
  providerDefaultEffort,
  reasoningButtonLabel,
  reasoningIsEngaged,
  reasoningMenuItems,
  reasoningSupported,
  reasoningUnsupportedLabel,
} from "./ReasoningEffortMenu";

// The per-conversation reasoning control (065 FR-004, FR-007 – FR-009).
//
// An ICON BUTTON IN THE COMPOSER'S CONTROLS ROW, beside the mic, the speaker
// and the camera — not a settings strip of its own above it. The row is where
// a user already looks for "something about this conversation", and a control
// that needs its own band of chrome is one the user has to notice first.
// Clicking it opens the menu; the four levels and the clear are all one click
// deep.
//
// ONE component, rendered once by `ChatInputV2` — which is the Assistant app's
// composer, Build Studio's, and every other agentic window's, because they are
// all the same chat. That is the whole of FR-009: a control added there is in
// all of them, and cannot be in one and not another.
//
// The DECISIONS (which rows, which is ticked, what the button says, whether the
// provider has this at all) live in `ReasoningEffortMenu.ts` so the unit suite
// can pin them — this file is the pixels and the wiring. See that file's header
// for why the split is not optional.

interface ProviderDefault {
  provider: ProviderType;
  reasoningEffort?: string;
}

export function ReasoningEffortControl({ agentId = DEFAULT_AGENT_ID }: { agentId?: string }) {
  const conv = useActiveConversation(agentId);
  const [cfg, setCfg] = useState<ProviderDefault | null>(null);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // The default is read from the server, never guessed: it is the other half
  // of what the menu is telling the user, and a stale copy here would claim
  // the conversation is doing something it is not.
  const load = useCallback(async () => {
    const res = await fetch("/api/agent/provider")
      .then((r) => r.json() as Promise<{ config?: ProviderDefault }>)
      .catch((err: Error) => {
        // Contained deliberately: the provider settings failing to load must
        // not take the composer with it. The menu still works — the "Use
        // default" row just cannot name the level it falls back to.
        console.warn("[BOS] reasoning control: could not read the provider default", err);
        return null;
      });
    if (res?.config) setCfg(res.config);
  }, []);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);

  // Dismissal, both ways round: a click anywhere else, and Escape. Without the
  // second the menu is a trap for anyone not using a mouse.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  if (!conv) return null;

  // `reasoningSupported` answers `true` for a provider it has not been told
  // yet, so the unsupported branch below is only ever reached with a `cfg` in
  // hand — no assertion needed to name the provider in it.
  const unsupportedFor = cfg && !reasoningSupported(cfg.provider) ? cfg.provider : null;
  const providerDefault = providerDefaultEffort(cfg?.reasoningEffort);
  const override = conv.reasoningEffort;
  const engaged = reasoningIsEngaged(providerDefault, override);
  const supported = unsupportedFor === null;
  const label = supported
    ? reasoningButtonLabel(providerDefault, override)
    : reasoningUnsupportedLabel(unsupportedFor);

  const choose = (value: ReasoningEffort | null) => {
    setOpen(false);
    void setConversationReasoningEffort(conv.id, value);
  };

  return (
    <div ref={ref} className="relative flex items-center">
      <button
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={supported ? "reasoning-effort-button" : "reasoning-effort-unsupported"}
        // FR-011: a menu that cannot do anything is worse than none. The button
        // stays in place rather than vanishing — the row must not reflow when
        // the user switches provider — but it does not open, and says why.
        disabled={!supported}
        onClick={() => {
          // Re-read on open, not only on mount: the default may have been
          // changed in Settings since this chat was opened, and the row that
          // names it is about to be shown.
          void load();
          setOpen((v) => !v);
        }}
        className={`rounded-lg p-1.5 transition-colors disabled:opacity-40 ${
          engaged
            ? "text-violet-300/90 hover:bg-white/10 hover:text-violet-200"
            : "text-white/40 hover:bg-white/10 hover:text-white/70"
        }`}
      >
        <Brain size={15} />
      </button>

      {open && supported && (
        <div
          role="menu"
          aria-label="Reasoning effort"
          data-testid="reasoning-effort-menu"
          className="absolute bottom-full left-0 z-50 mb-1 min-w-[180px] rounded-lg border border-white/15 bg-[#1a1a2e]/95 p-1 shadow-xl backdrop-blur-sm"
        >
          <p className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-white/40">
            Reasoning effort
          </p>
          {reasoningMenuItems(providerDefault, override).map((item) => (
            <button
              key={item.value ?? "default"}
              type="button"
              role="menuitemradio"
              aria-checked={item.selected}
              data-testid={`reasoning-effort-option-${item.value ?? "default"}`}
              onClick={() => choose(item.value)}
              className={`flex w-full items-center justify-between gap-3 rounded px-2 py-1 text-left text-xs transition-colors ${
                item.selected ? "bg-white/15 text-white/90" : "text-white/70 hover:bg-white/10 hover:text-white/90"
              }`}
            >
              <span>{item.label}</span>
              {item.selected && <span aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
