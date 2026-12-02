"use client";

// A labelled single-choice list — the rows Build Studio's PromptDialog asks
// with, and (071) the chat's branch card, so the agent's card and the user's
// own dialog ask "which marketplace?" identically. Generic on purpose: it does
// not know what a choice MEANS.

export interface Choice {
  id: string;
  label: string;
  hint?: string;
}

export function ChoiceList({
  label,
  choices,
  value,
  onChange,
  disabled = false,
  scroll = false,
}: {
  label?: string;
  choices: Choice[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  /** Cap the height and scroll — for a dialog that may list many. */
  scroll?: boolean;
}) {
  return (
    <div>
      {label && <div className="mb-1 text-[11px] uppercase tracking-wide text-white/40">{label}</div>}
      <div className={`space-y-0.5 ${scroll ? "max-h-52 overflow-auto" : ""}`}>
        {choices.map((c) => (
          <label
            key={c.id}
            className={`flex cursor-pointer items-start gap-2 rounded px-2 py-1.5 text-xs ${
              value === c.id ? "bg-white/10 text-white/85" : "text-white/60 hover:bg-white/5"
            }`}
          >
            <input type="radio" className="mt-0.5" checked={value === c.id} disabled={disabled} onChange={() => onChange(c.id)} />
            <span className="min-w-0">
              <span className="block">{c.label}</span>
              {c.hint && <span className="block text-[10px] leading-snug text-white/35">{c.hint}</span>}
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}
