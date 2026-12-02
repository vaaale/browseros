"use client";

import { useEffect, useRef } from "react";
import { YoursChip, type ItemAgentView } from "./ItemPermissions";
import { ToolGroupList, type GroupMeta } from "../tools/ToolGroupList";
import type { CatalogSkill } from "./types";

export interface SkillsGridProps {
  all: CatalogSkill[];
  /** The agent's allowlist, read literally: an empty one is no skills (072).
   *  An entry `item:<id>` is every skill that item brings (073). */
  allowed: string[];
  onChange: (nextAllowed: string[]) => void;
  /** An installed item's agent (068): what the user changed carries "Yours". */
  item?: ItemAgentView;
}

const itemEntry = (itemId: string) => `item:${itemId}`;

/** A checkbox that can show "some" (the DOM's indeterminate state is not an attribute). */
function GroupCheckbox({ checked, partial, onChange, label }: { checked: boolean; partial: boolean; onChange: () => void; label: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = partial;
  }, [partial]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      onChange={onChange}
      aria-label={label}
      title="Allow every skill this item brings, including ones it adds later"
      className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-violet-500"
    />
  );
}

/**
 * Skill cards (checkbox + name + description). A card is checked exactly when
 * the allowlist names it (072). An installed item's skills are one group (073):
 * its checkbox writes `item:<id>`, which allows them all — now and after the
 * item's updates; the group's cards then show checked and read-only.
 */
export function SkillsGrid({ all, allowed, onChange, item }: SkillsGridProps) {
  const allowedSet = new Set(allowed);
  const toggle = (id: string) => onChange(allowedSet.has(id) ? allowed.filter((x) => x !== id) : [...allowed, id]);

  if (all.length === 0) {
    return (
      <p className="rounded border border-white/10 bg-white/[0.02] px-3 py-2 text-[11px] text-white/40">
        No skills registered.
      </p>
    );
  }

  const own = all.filter((s) => !s.sourceItemId);
  const fromItems = all.filter((s): s is CatalogSkill & { sourceItemId: string } => !!s.sourceItemId).map((s) => ({ ...s, group: s.sourceItemId }));
  const groups: GroupMeta[] = [...new Map(fromItems.map((s) => [s.sourceItemId, { id: s.sourceItemId, name: s.itemName ?? s.sourceItemId }])).values()];

  const card = (skill: CatalogSkill, wholeItem: boolean) => {
    const checked = wholeItem || allowedSet.has(skill.id);
    return (
      <label
        key={skill.id}
        className={`flex flex-col items-start rounded-md border border-white/10 bg-white/5 p-2 transition-colors ${wholeItem ? "opacity-80" : "cursor-pointer hover:border-white/20 hover:bg-white/10"}`}
      >
        <div className="mb-1 flex w-full items-center">
          <input
            type="checkbox"
            checked={checked}
            disabled={wholeItem}
            onChange={() => toggle(skill.id)}
            className="mr-1.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-violet-500 disabled:cursor-default"
          />
          <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-white">{skill.name}</span>
          <YoursChip field="skills" entry={skill.id} effective={allowed} item={item} />
        </div>
        <span className="block text-[10px] leading-snug text-white/50">{skill.description || "No description available"}</span>
      </label>
    );
  };

  return (
    <>
      {allowed.length === 0 && (
        <p data-testid="skills-none" className="mb-3 rounded border border-white/10 bg-white/[0.02] px-3 py-2 text-[11px] text-white/40">
          No skills allowed. An agent has only the skills checked here — none are given by default.
        </p>
      )}
      {groups.length > 0 && (
        <div className="mb-3">
          <ToolGroupList
            items={fromItems}
            groups={groups}
            noun="skill"
            renderHeaderActions={(members, group) => {
              const whole = allowedSet.has(itemEntry(group.id));
              const some = !whole && members.some((m) => allowedSet.has(m.id));
              const ids = new Set(members.map((m) => m.id));
              const allowWhole = () => onChange([...allowed.filter((x) => !ids.has(x)), itemEntry(group.id)]);
              return (
                <div className="flex items-center gap-1.5">
                  {whole && <span className="shrink-0 rounded bg-white/10 px-1.5 py-[1px] text-[9px] font-semibold uppercase tracking-wide text-white/50">Whole item</span>}
                  {some && (
                    <button
                      type="button"
                      onClick={allowWhole}
                      className="rounded px-1.5 py-0.5 text-[10px] text-white/50 transition-colors hover:bg-white/10 hover:text-white/80"
                    >
                      Use the whole item
                    </button>
                  )}
                  <GroupCheckbox
                    checked={whole}
                    partial={some}
                    label={`Allow every skill of ${group.name}`}
                    onChange={() => (whole ? onChange(allowed.filter((x) => x !== itemEntry(group.id))) : allowWhole())}
                  />
                </div>
              );
            }}
            renderItems={(members, group) => (
              <div className="grid gap-1.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))" }}>
                {members.map((s) => card(s, allowedSet.has(itemEntry(group.id))))}
              </div>
            )}
          />
        </div>
      )}
      {own.length > 0 && (
        <>
          {groups.length > 0 && <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">Your skills</h3>}
          <div className="grid gap-1.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))" }}>
            {own.map((s) => card(s, false))}
          </div>
        </>
      )}
    </>
  );
}
