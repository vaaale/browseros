import { FILE_ASSOCIATION, type CapableEventApp, type EventsListing, type EventTypeRow } from "@/os/associations";

// 086, Settings → Associations → Events (mockup screen 3): how the known event types
// are grouped, what each row's select offers, what it says when a namespace's
// association is what a type gets. The framework-free half of the section — the
// components only draw it, so the wording is pinned by
// tests/components/events-section-model.test.ts.

/** Presentation only: a type's namespace is its type minus the last segment — three
 *  segments under `com.`, two elsewhere (`com.bos.self-heal`, `gitlab.issue`). */
export function namespaceOf(type: string): string {
  const parts = type.split(".");
  const n = type.startsWith("com.") ? 3 : 2;
  return parts.slice(0, Math.max(1, Math.min(n, parts.length - 1))).join(".");
}

export interface SelectOption {
  value: string;
  label: string;
  /** The user's own choice, which can no longer be chosen. */
  unavailable?: boolean;
}

export interface EventRowModel {
  type: string;
  displayName: string;
  undeclared: boolean;
  hasFile: boolean;
  /** The select's value: "" (nothing of its own), an app id, or `@file`. */
  value: string;
  /** The type has an association of its own (not just what its namespace gives it). */
  hasOwn: boolean;
  options: SelectOption[];
}

export interface EventGroup {
  namespace: string;
  header: string;
  namespaceRow: { key: string; value: string; options: SelectOption[] };
  rows: EventRowModel[];
}

const NOTHING = "Event Viewer — nothing set";

/** "Build Studio — Review the fix": the app, and its handler's own name when that adds something. */
const appLabel = (a: CapableEventApp, withHandler: boolean): string => (withHandler && a.label !== a.name ? `${a.name} — ${a.label}` : a.name);

function declaredBy(rows: EventTypeRow[]): string {
  const who = [...new Set(rows.map((r) => (r.declaredBy === "core" ? "BOS" : r.declaredBy === "seen" ? "seen, undeclared" : (r.declaredById ?? r.declaredBy))))];
  return who.length === 1 && who[0] === "seen, undeclared" ? who[0] : `declared by ${who.filter((w) => w !== "seen, undeclared").join(", ")}`;
}

function withSavedChoice(options: SelectOption[], value: string, apps: CapableEventApp[]): SelectOption[] {
  if (!value || value === FILE_ASSOCIATION || apps.some((a) => a.appId === value)) return options;
  // Kept in the select, marked: the row must not silently show another app.
  return [options[0], { value, label: `${value} (cannot handle this)`, unavailable: true }, ...options.slice(1)];
}

export function groupEvents(listing: EventsListing): EventGroup[] {
  const byNs = new Map<string, EventTypeRow[]>();
  for (const t of listing.types) byNs.set(namespaceOf(t.type), [...(byNs.get(namespaceOf(t.type)) ?? []), t]);
  return [...byNs.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([namespace, rows]) => {
      const nsKey = `${namespace}.*`;
      const nsApps = new Map<string, CapableEventApp>();
      for (const r of rows) for (const a of r.capable) if (!nsApps.has(a.appId)) nsApps.set(a.appId, a);
      const nsValue = listing.associations[nsKey] ?? "";
      const nsOptions: SelectOption[] = [{ value: "", label: NOTHING }, ...[...nsApps.values()].map((a) => ({ value: a.appId, label: appLabel(a, false) }))];
      return {
        namespace,
        header: `${rows.length} ${rows.length === 1 ? "type" : "types"} · ${declaredBy(rows)}`,
        namespaceRow: { key: nsKey, value: nsValue, options: withSavedChoice(nsOptions, nsValue, [...nsApps.values()]) },
        rows: rows.map((r) => {
          const inheritedApp = r.inherited ? r.capable.find((a) => a.appId === r.inherited!.appId) : undefined;
          const unset: SelectOption = {
            value: "",
            label: r.inherited ? `${inheritedApp ? appLabel(inheritedApp, false) : r.inherited.appId} — from ${r.inherited.key}` : NOTHING,
          };
          const options: SelectOption[] = [
            unset,
            ...r.capable.map((a) => ({ value: a.appId, label: appLabel(a, true) })),
            ...(r.file ? [{ value: FILE_ASSOCIATION, label: "Open the file — its own default" }] : []),
          ];
          const value = r.own ?? "";
          return {
            type: r.type,
            displayName: r.displayName,
            undeclared: r.undeclared,
            hasFile: Boolean(r.file),
            value,
            hasOwn: r.own !== null,
            options: withSavedChoice(options, value, r.capable),
          };
        }),
      };
    });
}
