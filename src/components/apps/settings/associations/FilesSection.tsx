"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowRight, Folder, Loader2, X } from "lucide-react";
import { associationsClient } from "@/lib/os-client";
import { readConfigNamespace, writeConfigNamespace } from "@/lib/config/client";
import type { KeyCandidates } from "@/os/associations";
import type { SettingsLinkRequest } from "@/os/settings-link";
import { AddForm } from "./AddForm";
import { CheckFile } from "./CheckFile";
import { keyOrder, rowModel } from "./model";

// Settings → Associations → Files (086, mockup screens 1–2): one app per key, set
// only here. Rows are the user's associations; the last row states the fallback so
// what the tab shows is always what Open does. Container, row and control classes
// are copied from the neighbours the mockup names (RepositoriesTab, ConfigPanel).

const NAMESPACE = "app-associations";

const KIND_LABEL = { extension: "extension", type: "type", family: "family" } as const;

export function FilesSection({
  link,
  adding,
  prefillKey,
  onAddStart,
  onAddDone,
}: {
  link?: SettingsLinkRequest;
  adding: boolean;
  /** A key to start the Add form with ("Associate .py…" in Check a file). */
  prefillKey: string;
  onAddStart: (key: string) => void;
  onAddDone: () => void;
}) {
  const [files, setFiles] = useState<Record<string, string> | null>(null);
  const [candidates, setCandidates] = useState<Record<string, KeyCandidates>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Bumped by every request below, so a slow answer never overwrites a newer one.
  const seq = useRef(0);

  const learn = useCallback(async (map: Record<string, string>) => {
    const mine = ++seq.current;
    const entries = await Promise.all(Object.keys(map).map(async (key) => [key, await associationsClient.candidates(key)] as const));
    if (seq.current === mine) setCandidates(Object.fromEntries(entries));
  }, []);

  const apply = useCallback(
    async (view: { values: Record<string, unknown> }) => {
      const raw = view.values.files;
      const map = typeof raw === "object" && raw !== null ? (raw as Record<string, string>) : {};
      setFiles(map);
      await learn(map);
    },
    [learn],
  );

  const load = useCallback(async () => {
    try {
      await apply(await readConfigNamespace(NAMESPACE));
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [apply]);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);

  /** Save the whole map; the server judges it (an app that did not declare the key is refused, with the reason). */
  const save = useCallback(
    async (next: Record<string, string>): Promise<boolean> => {
      setBusy(true);
      try {
        await apply(await writeConfigNamespace(NAMESPACE, { files: next }));
        setError(null);
        return true;
      } catch (err) {
        setError((err as Error).message);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [apply],
  );

  if (files === null) {
    return error ? (
      <p data-testid="associations-error" className="rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">
        {error}
      </p>
    ) : (
      <div className="flex items-center gap-2 text-[11px] text-white/40">
        <Loader2 size={12} className="animate-spin" /> Loading…
      </div>
    );
  }

  const keys = keyOrder(Object.keys(files));

  return (
    <div data-testid="associations-files">
      {error && (
        <p data-testid="associations-error" className="mb-3 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {error}
        </p>
      )}

      {adding && (
        <div className="mb-4">
          <AddForm
            key={prefillKey}
            initialKey={prefillKey}
            busy={busy}
            existing={files}
            onCancel={onAddDone}
            onAdd={async (key, appId) => {
              if (await save({ ...files, [key]: appId })) onAddDone();
            }}
          />
        </div>
      )}

      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">Open files with</h3>
      <div className="overflow-hidden rounded-lg border border-white/10 bg-white/[0.02]">
        {keys.map((key) => {
          const c = candidates[key];
          const row = c ? rowModel(key, files[key], c) : null;
          return (
            <div key={key} data-testid={`association-${key}`} className="border-t border-white/5 px-3 py-2.5 first:border-t-0">
              <div className="flex items-center gap-3">
                <div className="flex w-[220px] shrink-0 items-center gap-2">
                  <span className="rounded-md border border-white/10 bg-white/5 px-2.5 py-1 font-mono text-[11px] text-white/70">{key}</span>
                  <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-white/50">{row ? KIND_LABEL[row.kind] : ""}</span>
                </div>
                <ArrowRight size={12} className="shrink-0 text-white/30" />
                <select
                  aria-label={`App for ${key}`}
                  data-testid={`association-app-${key}`}
                  disabled={busy || !row}
                  value={files[key]}
                  onChange={(e) => void save({ ...files, [key]: e.target.value })}
                  className="w-[260px] rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
                >
                  {(row?.options ?? [{ appId: files[key], label: files[key] }]).map((o) => (
                    <option key={o.appId} value={o.appId} disabled={o.unavailable}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <span className="min-w-0 flex-1 truncate text-[11px] text-white/35">{row?.appsText ?? ""}</span>
                <button
                  type="button"
                  title="Remove"
                  aria-label={`Remove the association for ${key}`}
                  data-testid={`association-remove-${key}`}
                  disabled={busy}
                  onClick={() => void save(Object.fromEntries(Object.entries(files).filter(([k]) => k !== key)))}
                  className="rounded p-1.5 text-white/40 hover:bg-white/10 hover:text-white/70 disabled:opacity-40"
                >
                  <X size={12} />
                </button>
              </div>
              {row?.problem && (
                <div className="mt-2 flex items-center gap-2 rounded border border-amber-400/20 bg-amber-400/10 px-2 py-1.5 text-[11px] text-amber-100">
                  <AlertTriangle size={12} className="shrink-0" />
                  <span className="flex-1">{row.problem}</span>
                </div>
              )}
            </div>
          );
        })}
        {/* The fallback: stated, not an association (and not editable). */}
        <div className="flex items-center gap-3 border-t border-white/5 bg-white/[0.02] px-3 py-2.5 first:border-t-0" data-testid="association-fallback">
          <div className="flex w-[220px] shrink-0 items-center gap-2 text-[11px] text-white/45">{keys.length ? "Everything else" : "Every file"}</div>
          <ArrowRight size={12} className="shrink-0 text-white/30" />
          <span className="inline-flex w-[260px] items-center gap-2 text-xs text-white/60">
            <Folder size={14} className="shrink-0 text-white/50" /> Files — image preview, or text editor
          </span>
          <span className="min-w-0 flex-1 truncate text-[11px] text-white/35">as before; not an association</span>
        </div>
      </div>
      <p className="mt-2 text-[11px] text-white/35">
        A file uses the first that applies: its extension, then its exact type, then its family. Only apps that declared they can handle a key are offered for it.
      </p>

      <CheckFile link={link} onAssociate={onAddStart} />
    </div>
  );
}
