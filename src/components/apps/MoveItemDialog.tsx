"use client";

// "Move to…" — moving one of the user's items to another of their
// marketplaces (071, FR-100; mockup screen 3). Laid out like
// UninstallItemDialog, its neighbour on the same card. It says, before the
// click, what the move does and which branch of each repository it commits
// straight to; the one move op (POST /api/items/move) does the rest.

import { useEffect, useId, useState } from "react";
import { Overlay } from "@/components/ui/Overlay";
import { ChoiceList } from "@/components/ui/ChoiceList";
import { responseError } from "@/lib/http/response-error";

export interface MoveOutcome {
  ok: boolean;
  /** One line for the page: what happened, or where it stopped and where the
   *  item is now. */
  message: string;
}

interface Described {
  refused?: string;
  from?: { id: string; label: string; branch: string };
  to?: { id: string; label: string; branch: string };
  pushes?: { source: boolean; target: boolean };
}

interface MoveResponse {
  ok?: boolean;
  from?: string;
  to?: string;
  failedAt?: string;
  error?: string;
  state?: { inSource: boolean; inTarget: boolean; installed: boolean };
}

export function MoveItemDialog({
  itemId,
  name,
  targets,
  onClose,
  onMoved,
}: {
  itemId: string;
  name: string;
  /** The OTHER marketplaces of the user's. */
  targets: Array<{ id: string; label: string }>;
  onClose: () => void;
  onMoved: (outcome: MoveOutcome) => void;
}) {
  const titleId = useId();
  const [to, setTo] = useState(targets.length === 1 ? targets[0].id : "");
  const [about, setAbout] = useState<Described | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!to) return;
    let alive = true;
    void (async () => {
      const r = await fetch(`/api/items/move?itemId=${encodeURIComponent(itemId)}&to=${encodeURIComponent(to)}`);
      if (!r.ok) throw new Error(await responseError(r));
      const d = (await r.json()) as Described;
      if (alive) setAbout(d);
    })().catch((err: Error) => {
      if (alive) setError(`Could not check the move: ${err.message}`);
    });
    return () => {
      alive = false;
    };
  }, [itemId, to]);

  const move = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/items/move", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ itemId, to }) });
      const d = (await r.json()) as MoveResponse;
      if (d.ok) {
        onMoved({ ok: true, message: `Moved ${name} to ${about?.to?.label ?? to}.${about?.pushes?.target ? "" : ` ${about?.to?.label ?? to} is not pushed automatically.`}` });
        return;
      }
      // Where it stopped, and where the item is NOW — never left to be inferred.
      const where = d.state
        ? ` ${about?.to?.label ?? d.to} ${d.state.inTarget ? "has it, committed" : "does not have it"}. ${about?.from?.label ?? d.from} ${d.state.inSource ? "still has it too" : "no longer has it"}. ${name} is ${d.state.installed ? "installed" : "not installed"}. Nothing was rolled back.`
        : "";
      onMoved({ ok: false, message: `Moving ${name} stopped at "${d.failedAt ?? "?"}": ${d.error ?? `HTTP ${r.status}`}.${where}` });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <Overlay onDismiss={busy ? () => undefined : onClose} labelledBy={titleId}>
      <h3 id={titleId} className="mb-2 text-sm font-semibold">
        Move {name} to…
      </h3>
      <p className="mb-3 text-xs leading-relaxed text-white/60">
        It is uninstalled, moved, and installed again from the marketplace you pick. Its data, settings and spec go with it.
      </p>
      <div className="mb-3">
        <ChoiceList
          label="To"
          choices={targets.map((t) => ({ id: t.id, label: t.label, hint: t.id }))}
          value={to}
          onChange={(id) => {
            setAbout(null);
            setTo(id);
          }}
          disabled={busy}
        />
      </div>
      {about?.refused ? (
        <p role="alert" className="mb-4 rounded bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {about.refused}
        </p>
      ) : about?.from && about.to ? (
        <p className="mb-4 text-[11px] leading-relaxed text-amber-200/80">
          This commits directly to <code className="font-mono">{about.to.branch}</code> of {about.to.label} and{" "}
          <code className="font-mono">{about.from.branch}</code> of {about.from.label}. There is no feature branch to
          discard — moving it back is another move.{" "}
          {about.pushes?.target ? `${about.to.label} pushes automatically.` : `${about.to.label} is not pushed automatically.`}
        </p>
      ) : null}
      {error && (
        <p role="alert" className="mb-4 rounded bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button disabled={busy} onClick={onClose} className="rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20 disabled:opacity-40">
          Cancel
        </button>
        <button
          disabled={busy || !about?.to || !!about.refused}
          onClick={() => void move()}
          className="rounded bg-sky-500/25 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/40 disabled:opacity-40"
        >
          {busy ? "Moving…" : "Move"}
        </button>
      </div>
    </Overlay>
  );
}
