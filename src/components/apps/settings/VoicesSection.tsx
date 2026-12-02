"use client";

// Settings → Voice: the active engine's voices (066 FR-013, FR-014, C-7, C-9;
// mockup screen 3). Listed from the one voice library, with how many
// conversations use each — fetched when the engine changes and after a clone
// or a delete, never per render. Drawn outside any accordion: a collapsed
// component does not run (design heuristics).

import { useCallback, useEffect, useState } from "react";
import { AudioLines, Trash2 } from "lucide-react";
import { deleteVoiceRequest, fetchVoiceLibrary } from "@/lib/voice/client/voice-library";
import type { EngineVoices, LibraryVoice } from "@/lib/voice/types";
import { CloneVoiceDialog } from "./CloneVoiceDialog";

const SUBHEAD = "mb-2 text-[11px] font-semibold uppercase tracking-wide text-white/30";
const BTN = "rounded-md bg-white/10 px-3 py-1.5 text-xs text-white/70 hover:bg-white/15 disabled:opacity-40";
const ROW = "flex items-center gap-2 rounded border border-white/10 bg-white/[0.03] px-2.5 py-1.5";

const conversations = (n: number) => `${n} conversation${n === 1 ? "" : "s"}`;

export function VoicesSection({ engineId }: { engineId: string }) {
  const [entry, setEntry] = useState<EngineVoices | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [cloning, setCloning] = useState(false);

  const load = useCallback(async () => {
    try {
      const [found] = (await fetchVoiceLibrary({ engine: engineId, usage: true })).engines;
      setEntry(found ?? null);
      setLoadError(null);
    } catch (err) {
      setEntry(undefined);
      setLoadError((err as Error).message);
    }
  }, [engineId]);

  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load]);

  const remove = useCallback(async (voice: LibraryVoice) => {
    setBusy(voice.id);
    setDeleteError(null);
    try {
      await deleteVoiceRequest(engineId, voice.id);
      setArmed(null);
      await load();
    } catch (err) {
      setDeleteError(`Could not delete “${voice.label}”: ${(err as Error).message}`);
    } finally {
      setBusy(null);
    }
  }, [engineId, load]);

  if (loadError) {
    return <p data-testid="voices-error" className="text-xs text-rose-400">Voices could not be listed: {loadError}</p>;
  }
  // Still loading, or an engine that takes no per-conversation voice.
  if (!entry) return null;

  const voices = entry.voices ?? [];
  return (
    <div data-testid="voices-section">
      <p className={SUBHEAD}>{entry.canList ? `Voices (${voices.length})` : "Voices"}</p>
      {entry.error && <p className="mb-2 text-xs text-rose-400">✗ {entry.displayName}: {entry.error}</p>}
      {!entry.canList && (
        <p className="mb-2 text-[11px] text-white/35">{entry.displayName} has no voice list; a conversation names its voice by the engine&apos;s own id.</p>
      )}
      {voices.length > 0 && (
        <div className="space-y-1">
          {voices.map((v) => {
            const deletable = entry.canDelete && v.cloned;
            const isArmed = armed === v.id;
            return (
              <div key={v.id} data-testid="voice-row" data-voice-id={v.id} className={ROW}>
                <AudioLines className="h-3.5 w-3.5 shrink-0 text-white/40" aria-hidden />
                <span className="flex-1 truncate text-xs">
                  {v.label}
                  {v.cloned && <span className="ml-1.5 text-white/30">cloned{v.reference ? ` · ${v.reference}` : ""}</span>}
                </span>
                {v.default && <span className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-white/50">default</span>}
                {!!v.usage && <span data-testid="voice-usage" className="shrink-0 text-[10px] text-white/35">{conversations(v.usage)}</span>}
                {deletable && !isArmed && (
                  <button
                    type="button"
                    data-testid="voice-delete"
                    disabled={busy !== null}
                    // A voice in use asks first, naming how many conversations
                    // lose it; one in no conversation goes at once.
                    onClick={() => (v.usage ? setArmed(v.id) : void remove(v))}
                    className="flex shrink-0 items-center gap-1 rounded px-2 py-1 text-[11px] text-red-300 hover:bg-red-500/15 disabled:opacity-40"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden /> Delete
                  </button>
                )}
                {isArmed && (
                  <span className="flex shrink-0 items-center gap-1">
                    <span data-testid="voice-delete-confirm-text" className="text-[11px] text-red-200">
                      {conversations(v.usage ?? 0)} {v.usage === 1 ? "uses" : "use"} it — {v.usage === 1 ? "it" : "they"} will not be spoken until given another voice.
                    </span>
                    <button
                      type="button"
                      data-testid="voice-delete-confirm"
                      disabled={busy !== null}
                      onClick={() => void remove(v)}
                      className="rounded bg-red-500/20 px-2 py-1 text-[11px] text-red-200 hover:bg-red-500/30 disabled:opacity-40"
                    >
                      Delete
                    </button>
                    <button type="button" onClick={() => setArmed(null)} className="rounded px-2 py-1 text-[11px] text-white/60 hover:bg-white/10">
                      Cancel
                    </button>
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
      {deleteError && <p data-testid="voice-delete-error" className="mt-1 text-xs text-rose-400">{deleteError}</p>}
      {entry.canClone && (
        <div className="mt-2 flex gap-2">
          <button type="button" data-testid="clone-voice-open" className={BTN} onClick={() => setCloning(true)}>
            Clone a voice…
          </button>
        </div>
      )}
      <p className="mt-1 text-[11px] text-white/35">
        A conversation can be given any of these in its Voice options; apps set their own chats&apos; voices.
        {entry.canDelete && " Deleting a voice a conversation uses leaves that conversation unspoken until it gets another."}
      </p>
      {cloning && (
        <CloneVoiceDialog
          engine={entry}
          onClose={() => setCloning(false)}
          onCloned={() => {
            setCloning(false);
            void load();
          }}
        />
      )}
    </div>
  );
}
