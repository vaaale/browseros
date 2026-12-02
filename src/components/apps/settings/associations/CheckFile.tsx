"use client";

import { useCallback, useEffect, useState } from "react";
import { FileText } from "lucide-react";
import { associationsClient } from "@/lib/os-client";
import type { FileAnswer } from "@/os/associations";
import type { SettingsLinkRequest } from "@/os/settings-link";
import { checkFileModel } from "./model";

// "Check a file" (mockup screen 2, C): what Open will do with a file, and why — the
// type BOS resolved, the association (or the fallback) that decided, every app that
// can open it — with a button for each key an association could be made under.

export function CheckFile({ link, onAssociate }: { link?: SettingsLinkRequest; onAssociate: (key: string) => void }) {
  const [path, setPath] = useState("");
  const [answer, setAnswer] = useState<FileAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);

  const check = useCallback(async (p: string) => {
    if (!p.trim()) return;
    try {
      setAnswer(await associationsClient.file(p.trim()));
      setError(null);
    } catch (err) {
      setAnswer(null);
      setError((err as Error).message);
    }
  }, []);

  // A link from the Files app's "Change default…" opens this tab with the file.
  const linked = link?.item;
  const linkSeq = link?.seq;
  useEffect(() => {
    if (!linked) return;
    const id = setTimeout(() => {
      setPath(linked);
      void check(linked);
    }, 0);
    return () => clearTimeout(id);
  }, [linked, linkSeq, check]);

  const m = answer ? checkFileModel(answer) : null;

  return (
    <div className="mt-6" data-testid="associations-check-file">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">Check a file</h3>
      <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void check(path);
          }}
        >
          <input
            data-testid="check-file-path"
            aria-label="Path of a file to check"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="/Documents/notes.md"
            className="min-w-0 flex-1 rounded border border-white/10 bg-black/30 px-2 py-1.5 font-mono text-xs outline-none focus:border-white/30"
          />
          <button type="submit" data-testid="check-file-go" className="rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20">
            Check
          </button>
        </form>
        {error && <p className="mt-2 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400" data-testid="check-file-error">{error}</p>}
        {m && (
          <div data-testid="check-file-result">
            <div className="mt-3 flex flex-wrap gap-1.5">
              {m.chips.map((c) => (
                <span key={c.k} className="rounded-md border border-white/10 bg-white/5 px-2.5 py-1 font-mono text-[11px] text-white/70">
                  <span className="mr-1.5 text-white/40">{c.k}</span>
                  {c.v}
                </span>
              ))}
            </div>
            <div className="mt-3 grid grid-cols-[120px_1fr] gap-x-2 gap-y-1.5 text-xs">
              <span className="text-white/60">Open uses</span>
              <span className="text-white/80" data-testid="check-file-open-uses">{m.openUses}</span>
              <span className="text-white/60">Can open it</span>
              <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1 text-white/80">
                {m.canOpen.length === 0 ? <span className="text-white/40">no installed app declared it</span> : null}
                {m.canOpen.map((c) => (
                  <span key={c.appId} className="inline-flex items-center gap-1.5">
                    <FileText size={14} /> {c.label} <span className="text-[11px] text-white/40">via {c.via}</span>
                  </span>
                ))}
              </span>
            </div>
            {m.notes.map((n) => (
              <p key={n} className="mt-2 text-[11px] text-amber-200">{n}</p>
            ))}
            <div className="mt-3 flex flex-wrap gap-2">
              {m.associateKeys.map((k) => (
                <button
                  key={k}
                  type="button"
                  data-testid={`check-file-associate-${k}`}
                  onClick={() => onAssociate(k)}
                  className="rounded bg-white/10 px-2 py-1 text-[11px] hover:bg-white/20"
                >
                  Associate {k}…
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
