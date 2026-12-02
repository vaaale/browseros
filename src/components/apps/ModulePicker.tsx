"use client";

import { useId, useState } from "react";
import { Package } from "lucide-react";
import { Overlay } from "@/components/ui/Overlay";
import { closeSelection, impliedBy, isDefaultModule } from "@/lib/specs/method/types";

// The module choice of a method pack (075 FR-002) — replaces a `window.prompt`
// that took a comma-separated list. Cards are the Settings capability grids'
// checkbox card (SkillsGrid); the shell is the one modal (Overlay); the title
// row and buttons are PluginConsentDialog's. A required module is checked and
// cannot be unchecked. Asked before the consent dialog, as the prompt was.

export interface PickerModule {
  id: string;
  label?: string;
  description?: string;
  default?: boolean;
  required?: boolean;
  implies?: string[];
}

export function ModulePicker({
  itemName,
  modules,
  selected: initial,
  onConfirm,
  onCancel,
}: {
  itemName: string;
  modules: PickerModule[];
  /** The stored selection on a reinstall; undefined on a first install. */
  selected?: string[];
  onConfirm: (ids: string[]) => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const [chosen, setChosen] = useState<Set<string>>(
    () => new Set(initial ?? modules.filter((m) => isDefaultModule(m)).map((m) => m.id)),
  );
  const toggle = (id: string) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // Required modules, and what a chosen one brings with it (083).
  const ids = closeSelection(modules, chosen);
  const effective = new Set(ids);

  return (
    <Overlay
      onDismiss={onCancel}
      labelledBy={titleId}
      panelClassName="flex max-h-[85vh] w-[640px] max-w-[92vw] flex-col rounded-2xl border border-white/10 bg-[#15171e] p-6 text-sm shadow-2xl"
    >
      <div className="mb-2 flex items-center gap-2">
        <Package className="h-4 w-4 text-white/60" aria-hidden />
        <h3 id={titleId} className="text-sm font-semibold">
          Install {itemName}
        </h3>
      </div>
      <div className="mb-3 text-xs leading-relaxed text-white/60">
        Choose the modules you want. You can change this later — and answer each module&apos;s setup questions — in Build
        Studio → Workflows → {itemName} → Setup.
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="grid gap-1.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))" }}>
          {modules.map((m) => (
            <label
              key={m.id}
              data-testid={`module-card-${m.id}`}
              className={`flex flex-col items-start rounded-md border border-white/10 bg-white/5 p-2 transition-colors ${m.required ? "" : "cursor-pointer hover:border-white/20 hover:bg-white/10"}`}
            >
              <div className="mb-1 flex w-full items-center">
                <input
                  type="checkbox"
                  checked={effective.has(m.id)}
                  disabled={m.required === true || impliedBy(modules, effective, m.id).length > 0}
                  onChange={() => toggle(m.id)}
                  className="mr-1.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-violet-500 disabled:cursor-default"
                />
                <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-white">{m.label ?? m.id}</span>
                {m.required ? (
                  <span className="shrink-0 rounded bg-white/10 px-1.5 py-[1px] text-[9px] font-semibold uppercase tracking-wide text-white/50">
                    Required
                  </span>
                ) : impliedBy(modules, effective, m.id).length ? (
                  <span className="shrink-0 text-[10px] text-white/35">with {impliedBy(modules, effective, m.id).map((x) => x.label ?? x.id).join(", ")}</span>
                ) : null}
              </div>
              <span className="block text-[10px] leading-snug text-white/50">{m.description || m.id}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button onClick={onCancel} className="rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20">
          Cancel
        </button>
        <button onClick={() => onConfirm(ids)} className="rounded bg-purple-600 px-3 py-1.5 text-xs font-medium hover:bg-purple-500">
          Install
        </button>
      </div>
    </Overlay>
  );
}
