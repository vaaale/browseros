"use client";

import { useEffect, useMemo, useState } from "react";
import { associationsClient } from "@/lib/os-client";
import type { KeyCandidates } from "@/os/associations";
import { addFormModel } from "./model";

// The inline "Add association" form (mockup screen 2, A–B): one key field — what is
// typed decides the kind, and the line under it says what BOS resolved it to — and
// an app select that lists only apps that declared the key.

export function AddForm({
  initialKey,
  busy,
  existing,
  onAdd,
  onCancel,
}: {
  initialKey: string;
  busy: boolean;
  existing: Record<string, string>;
  onAdd: (key: string, appId: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [keyText, setKeyText] = useState(initialKey);
  const [picked, setPicked] = useState("");
  const [result, setResult] = useState<{ asked: string; candidates: KeyCandidates | null; error: Error | null } | null>(null);

  // Ask what the typed key is, after a short pause; a slow answer for an old key is dropped.
  useEffect(() => {
    const asked = keyText.trim();
    if (!asked) return;
    let current = true;
    const id = setTimeout(() => {
      associationsClient.candidates(asked).then(
        (candidates) => current && setResult({ asked, candidates, error: null }),
        (error: Error) => current && setResult({ asked, candidates: null, error }),
      );
    }, 250);
    return () => {
      current = false;
      clearTimeout(id);
    };
  }, [keyText]);

  const model = useMemo(
    () => addFormModel(keyText, result && result.asked === keyText.trim() ? result.candidates : null, result && result.asked === keyText.trim() ? result.error : null),
    [keyText, result],
  );
  const appId = model.options.some((o) => o.appId === picked) ? picked : (model.options[0]?.appId ?? "");
  const replaces = model.key !== null && model.key in existing;

  return (
    <div className="space-y-2 rounded-lg border border-white/10 bg-white/[0.03] p-3" data-testid="association-add-form">
      <div className="grid grid-cols-[120px_1fr] items-center gap-2">
        <label className="text-xs text-white/60" htmlFor="association-key">Extension or type</label>
        <input
          id="association-key"
          data-testid="association-key"
          value={keyText}
          onChange={(e) => setKeyText(e.target.value)}
          placeholder=".md, text/markdown or video/*"
          autoFocus
          className="rounded border border-white/10 bg-black/30 px-2 py-1.5 font-mono text-xs outline-none focus:border-white/30"
        />
        <span />
        <span className="text-[11px] text-white/40" data-testid="association-key-hint">
          {model.hint ?? ""}
          {replaces ? " · replaces the association you have for it" : ""}
        </span>
        <label className="text-xs text-white/60" htmlFor="association-app">Open with</label>
        <select
          id="association-app"
          data-testid="association-app"
          value={appId}
          disabled={model.options.length === 0}
          onChange={(e) => setPicked(e.target.value)}
          className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30 disabled:text-white/40"
        >
          {model.options.length === 0 ? <option>{model.noApps ? "No installed app can handle it" : ""}</option> : null}
          {model.options.map((o) => (
            <option key={o.appId} value={o.appId}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20">
          Cancel
        </button>
        <button
          type="button"
          data-testid="association-add"
          disabled={!model.canAdd || busy}
          onClick={() => model.key && void onAdd(model.key, appId)}
          className="rounded bg-violet-500/80 px-3 py-1.5 text-xs font-medium hover:bg-violet-500 disabled:opacity-40"
        >
          Add
        </button>
      </div>
    </div>
  );
}
