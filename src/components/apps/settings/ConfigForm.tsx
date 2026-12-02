"use client";

import { useEffect, useState } from "react";
import type { ConfigField, ConfigOption, ConfigSchemaView } from "@/lib/config/types";
import { writeConfigNamespace } from "@/lib/config/client";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { selectChoices } from "./select-choices";

// Generic settings form rendered from a registered config schema. Used for any
// namespace that doesn't provide a custom component, and by Settings → Voice
// for a plugin engine's settings.
//
// Save sends only the fields edited here. The same namespace can be open on two
// pages (an item's own page and Settings → Voice) or changed by the assistant,
// and a form that sent every value it loaded wrote the old ones back over
// those changes.
//
// What is shown is the user's EDITS over the LATEST stored values. A re-read
// of the page (Settings re-reads a page when it is opened) refreshes every
// field the user has not touched and never what they typed — the form used to
// be remounted by it, which threw away typing in flight. After a save, the
// latest values are the server's answer.
export function ConfigForm({ schema, onSaved }: { schema: ConfigSchemaView; onSaved?: () => void }) {
  const [latest, setLatest] = useState<Record<string, unknown>>(schema.values);
  // Adopt a re-read's values during render (not in an effect, which would
  // paint the stale ones first).
  const [seen, setSeen] = useState(schema.values);
  if (schema.values !== seen) {
    setSeen(schema.values);
    setLatest(schema.values);
  }
  const [edits, setEdits] = useState<Record<string, unknown>>({});
  const values = { ...latest, ...edits };
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  // Each save: a select's options may depend on what was saved (070 FR-020:
  // higgs-tts's voices are its NEW server's once its Server API changed).
  const [saves, setSaves] = useState(0);

  const set = (key: string, value: unknown) => setEdits((e) => ({ ...e, [key]: value }));

  const save = async () => {
    setSaving(true);
    setStatus(null);
    try {
      const stored = await writeConfigNamespace(schema.namespace, edits);
      setLatest(stored.values);
      setEdits({});
      setSaves((n) => n + 1);
      setStatus("Saved.");
      onSaved?.();
    } catch (err) {
      setStatus(`Error: ${(err as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      {schema.description && <p className="text-xs text-white/50">{schema.description}</p>}
      <div className="grid grid-cols-[140px_1fr] items-center gap-2">
        {schema.fields.map((f) => {
          const val = values[f.key];
          return (
            <FieldRow key={f.key} label={f.label}>
              {f.type === "select" ? (
                <SelectField field={f} value={val} onChange={(v) => set(f.key, v)} refresh={saves} />
              ) : f.type === "boolean" ? (
                <input type="checkbox" checked={!!val} onChange={(e) => set(f.key, e.target.checked)} />
              ) : f.type === "textarea" ? (
                <textarea
                  value={String(val ?? "")}
                  onChange={(e) => set(f.key, e.target.value)}
                  rows={4}
                  className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
                />
              ) : (
                <input
                  type={f.type === "password" ? "password" : f.type === "number" ? "number" : "text"}
                  value={String(val ?? "")}
                  onChange={(e) => set(f.key, e.target.value)}
                  placeholder={f.secret && schema.secretsSet[f.key] ? "•••••••• (saved — type to replace)" : f.placeholder}
                  className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
                />
              )}
            </FieldRow>
          );
        })}
      </div>
      <div className="flex items-center gap-2">
        <button onClick={save} disabled={saving} className="rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20 disabled:opacity-40">
          {saving ? "Saving…" : "Save"}
        </button>
        {status && <span className="text-xs text-white/60">{status}</span>}
      </div>
    </div>
  );
}

function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <label className="text-xs text-white/60">{label}</label>
      {children}
    </>
  );
}

// A <select> whose options are either declared inline on the field (static
// enum) or fetched from `field.optionsEndpoint` at render time (dynamic list,
// e.g. plugins whose options depend on external state). Renders "Loading…"
// while fetching and a fallback error option if the fetch fails.
function SelectField({
  field,
  value,
  onChange,
  refresh,
}: {
  field: ConfigField;
  value: unknown;
  onChange: (v: string) => void;
  /** Changes after each save: the options are fetched again. */
  refresh: number;
}) {
  const [dynamicOptions, setDynamicOptions] = useState<ConfigOption[] | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "error">(field.optionsEndpoint ? "loading" : "idle");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!field.optionsEndpoint) return;
    let cancelled = false;
    fetch(field.optionsEndpoint)
      .then(async (res) => {
        // An answer that is not JSON is told by its text — never read as "no options".
        const text = await res.text();
        const body = parseJsonOrUndefined(text) as { error?: string } | undefined;
        if (!res.ok) throw new Error(body?.error || text || `HTTP ${res.status}`);
        if (body === undefined) throw new Error(`the options are not JSON: ${text.slice(0, 120)}`);
        return body;
      })
      .then((body: unknown) => {
        if (cancelled) return;
        setDynamicOptions(normalizeOptions(body));
        setStatus("idle");
      })
      .catch((err: Error) => {
        if (cancelled) return;
        setErrorMsg(err.message || "Failed to load options");
        setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [field.optionsEndpoint, refresh]);

  const current = String(value ?? "");
  const { choices, unavailable } = selectChoices(dynamicOptions ?? field.options ?? [], current, status);

  return (
    <select
      value={current}
      onChange={(e) => onChange(e.target.value)}
      title={unavailable ? `"${current}" is not among this field's choices — pick another` : undefined}
      // Amber is the style guide's "needs attention" (§2): the saved value is not one the list offers.
      className={`rounded border px-2 py-1.5 text-xs outline-none ${unavailable ? "border-amber-400/20 bg-amber-400/10 text-amber-100 focus:border-amber-400/40" : "border-white/10 bg-black/30 focus:border-white/30"}`}
    >
      <option value="">
        {status === "loading" ? "Loading…" : status === "error" ? `— ${errorMsg} —` : ""}
      </option>
      {choices.map((o) => (
        <option key={o.value} value={o.value} disabled={o.disabled}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

// Normalize an optionsEndpoint response into ConfigOption[]. Accepted shapes:
//   { options: (string | { value, label })[] }
//   (string | { value, label })[]
function normalizeOptions(body: unknown): ConfigOption[] {
  const raw: unknown = Array.isArray(body)
    ? body
    : (body as { options?: unknown })?.options;
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    if (typeof item === "string") return { value: item, label: item };
    if (item && typeof item === "object" && "value" in item) {
      const o = item as { value: unknown; label?: unknown };
      const value = String(o.value);
      return { value, label: typeof o.label === "string" ? o.label : value };
    }
    return { value: String(item), label: String(item) };
  });
}
