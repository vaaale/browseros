"use client";

import { useState } from "react";
import { Save } from "lucide-react";

// A hook set's settings, from its manifest's `configSchema` (Settings → Hooks).

interface SchemaProperty {
  type: string;
  title?: string;
  description?: string;
  enum?: string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
}

export function SchemaConfigForm({
  schema,
  values,
  onSave,
}: {
  schema: Record<string, unknown>;
  values: Record<string, unknown>;
  onSave: (config: Record<string, unknown>) => Promise<void>;
}) {
  const properties = (schema.properties ?? {}) as Record<string, SchemaProperty>;
  const [draft, setDraft] = useState<Record<string, unknown>>({ ...values });
  const [saving, setSaving] = useState(false);

  const updateField = (key: string, value: unknown) => setDraft((prev) => ({ ...prev, [key]: value }));

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave(draft);
    } finally {
      setSaving(false);
    }
  };

  if (Object.keys(properties).length === 0) return null;

  return (
    <div className="space-y-3">
      <h5 className="text-[11px] font-semibold uppercase tracking-wide text-white/40">
        {typeof schema.title === "string" ? schema.title : "Configuration"}
      </h5>
      {Object.entries(properties).map(([key, prop]) => (
        <div key={key} className="space-y-1">
          <label className="block text-xs text-white/60">
            {typeof prop.title === "string" ? prop.title : key}
            {prop.description && <span className="ml-1 text-white/30">— {prop.description}</span>}
          </label>
          {renderField(key, prop, draft[key] ?? prop.default, updateField)}
        </div>
      ))}
      <div className="pt-1">
        <button
          onClick={() => void handleSave()}
          disabled={saving}
          className="flex items-center gap-1 rounded bg-blue-500/20 px-3 py-1.5 text-xs text-blue-300 transition-colors hover:bg-blue-500/30 disabled:opacity-50"
        >
          <Save size={10} /> {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}

function renderField(key: string, prop: SchemaProperty, value: unknown, onChange: (key: string, value: unknown) => void) {
  if (prop.enum) {
    return (
      <select
        className="w-full rounded bg-white/10 px-2 py-1 text-xs text-white outline-none"
        value={String(value ?? "")}
        onChange={(e) => onChange(key, e.target.value)}
      >
        <option value="">— select —</option>
        {prop.enum.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
      </select>
    );
  }

  if (prop.type === "boolean") {
    return (
      <button
        onClick={() => onChange(key, !value)}
        className={`flex items-center gap-2 rounded px-2 py-1 text-xs transition-colors ${
          value ? "bg-green-500/20 text-green-300" : "bg-white/5 text-white/40 hover:bg-white/10"
        }`}
      >
        <span className={`inline-block h-3 w-5 rounded-full transition-colors ${value ? "bg-green-400" : "bg-white/20"}`} />
        {value ? "Enabled" : "Disabled"}
      </button>
    );
  }

  if (prop.type === "number") {
    return (
      <input
        type="number"
        className="w-full rounded bg-white/10 px-2 py-1 text-xs text-white outline-none"
        value={typeof value === "number" ? value : ""}
        min={prop.minimum}
        max={prop.maximum}
        onChange={(e) => {
          const n = e.target.value === "" ? undefined : Number(e.target.value);
          if (n !== undefined && !Number.isNaN(n)) onChange(key, n);
        }}
      />
    );
  }

  return (
    <input
      type="text"
      className="w-full rounded bg-white/10 px-2 py-1 text-xs text-white outline-none"
      value={String(value ?? "")}
      onChange={(e) => onChange(key, e.target.value)}
    />
  );
}
