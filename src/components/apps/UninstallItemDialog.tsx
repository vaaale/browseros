"use client";

// THE uninstall confirmation (057 FR-013, FR-018; design §3.11 screen 6) —
// behind every Uninstall button: Settings → Apps (app rows and plugin rows)
// and the Marketplace. It says what goes, from the item's installed facets,
// asks about the data (off by default), and sends the one uninstall op.
// A failure stays here with its cause; what the uninstall reported — warnings,
// the edited agents it kept — goes back to the page that opened it.

import { useEffect, useId, useState } from "react";
import { Overlay } from "@/components/ui/Overlay";
import { responseError } from "@/lib/http/response-error";

/** What GET /api/items says about the item. */
interface ItemView {
  id: string;
  name: string;
  facets: string[];
  hasData: boolean;
  agents: number;
}

export interface UninstallOutcome {
  warnings: string[];
  keptAgents: { id: string; name: string }[];
}

/** "Removes its app, its plugin and its hook sets, and the agents it brought —
 *  except agents you edited, which are kept." */
function whatGoes(view: ItemView | null): string {
  if (!view) return "Removes everything it installed.";
  const parts: string[] = [];
  if (view.facets.includes("app")) parts.push("its app");
  if (view.facets.includes("plugin")) parts.push("its plugin and its hook sets");
  if (view.facets.includes("service")) parts.push("its service");
  if (view.facets.includes("method")) parts.push("its method pack");
  if (view.agents > 0) parts.push("the agents it brought — except agents you edited, which are kept");
  if (parts.length === 0) return "Removes everything it installed.";
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
  return `Removes ${list}.`;
}

export function UninstallItemDialog({
  itemId,
  name,
  onClose,
  onUninstalled,
}: {
  itemId: string;
  name: string;
  onClose: () => void;
  onUninstalled: (outcome: UninstallOutcome) => void;
}) {
  const titleId = useId();
  const [view, setView] = useState<ItemView | null>(null);
  const [viewError, setViewError] = useState<string | null>(null);
  const [deleteData, setDeleteData] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const res = await fetch("/api/items");
      if (!res.ok) throw new Error(await responseError(res));
      const { items } = (await res.json()) as { items: ItemView[] };
      if (alive) setView(items.find((i) => i.id === itemId) ?? null);
    })().catch((err: Error) => {
      // The dialog still works without it — it says less, and offers no data
      // checkbox — but not silently.
      if (alive) setViewError(`Could not read what this item installed: ${err.message}`);
    });
    return () => {
      alive = false;
    };
  }, [itemId]);

  const uninstall = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/marketplace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "uninstall-item", itemId, deleteData }),
      });
      if (!res.ok) throw new Error(await responseError(res));
      const body = (await res.json()) as Partial<UninstallOutcome>;
      onUninstalled({ warnings: body.warnings ?? [], keptAgents: body.keptAgents ?? [] });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <Overlay onDismiss={busy ? () => undefined : onClose} labelledBy={titleId}>
      <h3 id={titleId} className="mb-2 text-sm font-semibold">
        Uninstall {name}?
      </h3>
      <p className="mb-4 text-xs leading-relaxed text-white/60">{whatGoes(view)} Reinstall it from the Marketplace at any time.</p>
      {viewError && <p className="mb-4 text-[11px] text-amber-200/80">{viewError}</p>}
      {view?.hasData && (
        <label className="mb-5 flex cursor-pointer items-start gap-2.5 rounded-lg border border-white/10 bg-white/5 p-3">
          <input type="checkbox" checked={deleteData} disabled={busy} onChange={(e) => setDeleteData(e.target.checked)} className="mt-0.5 accent-red-400" />
          <span>
            <span className="block text-xs font-medium">Also delete {name}&apos;s data</span>
            <span className="block text-[11px] leading-snug text-white/50">
              Everything {name} stored in its data folder. Left unticked, the data stays and a reinstall picks it up again. Deleting it cannot be undone.
            </span>
          </span>
        </label>
      )}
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
          disabled={busy}
          onClick={() => void uninstall()}
          className="rounded bg-red-500/20 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/30 disabled:opacity-40"
        >
          {busy ? "Uninstalling…" : "Uninstall"}
        </button>
      </div>
    </Overlay>
  );
}
