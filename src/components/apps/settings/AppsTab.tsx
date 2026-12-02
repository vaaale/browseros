"use client";

import { useCallback, useEffect, useState } from "react";
import { Trash2, PackageX, ExternalLink, Puzzle, ShieldCheck, ChevronDown, ChevronRight } from "lucide-react";
import { DECLARATION_GATED_CAPABILITIES, type AppManifest, type AppCapability } from "@/os/types";
import { useOSStore } from "@/store/os-provider";
import { UninstallItemDialog, type UninstallOutcome } from "@/components/apps/UninstallItemDialog";
import { responseError } from "@/lib/http/response-error";
import { PLUGIN_USES, type PluginUse } from "@/lib/bos-plugins/types";
import { ALL_CAPABILITIES } from "@/components/apps/capability-labels";

// A declaration-gated capability (DECLARATION_GATED_CAPABILITIES, @/os/types)
// has its row only where the app's own app.json asks for it — presentation;
// PUT /api/apps/[id]/capabilities is the enforcement point. The words are the
// one vocabulary the Marketplace's install dialog uses too.

/** "A, B and C" — the declared-only capabilities, named as a list. Joining with
 *  " and " read "A and B and C" once there were three. */
const GATED_LABELS = new Intl.ListFormat("en", { type: "conjunction" }).format(
  ALL_CAPABILITIES.filter((cap) => DECLARATION_GATED_CAPABILITIES.has(cap.id)).map((cap) => cap.label),
);

interface InstalledItemView {
  id: string;
  name: string;
  description: string;
  version?: string;
  facets: string[];
  origin: "local" | "marketplace";
  marketplaceId?: string;
  broken: boolean;
  /** What its plugin declares it uses (065) — shown, never toggled (C-2). */
  uses: PluginUse[];
}

/** "Sends text to …" — a use's sentence, as a chip's title. */
const capitalized = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

interface ManagedApp {
  id: string;
  name: string;
  icon: string;
  status: "installed" | "uninstalled";
  capabilities?: AppCapability[];
  /** What the app's own app.json ASKS for, as opposed to what BOS has granted
   *  (`capabilities`). Only declaration-gated rows consult it (040, ADR-6). */
  declared?: AppCapability[];
  /** Absent/"local" = the user authored it; "marketplace" = its files belong to a marketplace. */
  origin?: "local" | "marketplace";
  marketplaceId?: string;
}

export function AppsTab() {
  const registerApp = useOSStore((s) => s.registerApp);
  const unregisterApp = useOSStore((s) => s.unregisterApp);
  const launch = useOSStore((s) => s.launch);
  const [apps, setApps] = useState<ManagedApp[]>([]);
  /** Every installed item, as /api/items sees it — for the plugin-only list
   *  and for what each app's plugin declares it uses (065). */
  const [itemViews, setItemViews] = useState<InstalledItemView[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  /** What the last action reported: an error, or warnings — problems that did
   *  not stop an uninstall but the user must hear about (055 D-5). */
  const [notice, setNotice] = useState<{ kind: "error" | "warning"; text: string } | null>(null);
  /** The item whose uninstall is being confirmed (UninstallItemDialog). */
  const [uninstalling, setUninstalling] = useState<{ id: string; name: string; isApp: boolean } | null>(null);
  // Derived after the hooks: between two useState calls, the React compiler
  // stops treating the later setters as stable.
  /** Installed items that are NOT apps — a voice engine or integration has no
   *  window to open, so nothing else in the UI ever listed it and it looked
   *  uninstalled while being active. */
  const pluginItems = itemViews.filter((i) => i.facets.includes("plugin") && !i.facets.includes("app"));
  /** What each item's plugin declares — an app's id is its item's id
   *  (listInstalledManifests). */
  const usesById = new Map(itemViews.map((i) => [i.id, i.uses]));

  /** Read a purge response: an error is shown and returned false; warnings
   *  are shown; a clean result clears the notice. */
  const reportUninstall = useCallback(async (res: Response): Promise<boolean> => {
    if (!res.ok) {
      setNotice({ kind: "error", text: await responseError(res) });
      return false;
    }
    const body = (await res.json()) as { warnings?: string[] };
    const warnings = body.warnings ?? [];
    setNotice(warnings.length ? { kind: "warning", text: warnings.join("\n") } : null);
    return true;
  }, []);

  const loadItemViews = useCallback(async () => {
    const res = await fetch("/api/items");
    if (!res.ok) {
      setNotice({ kind: "error", text: `Could not list the installed items: ${await responseError(res)}` });
      return;
    }
    const body = (await res.json()) as { items?: InstalledItemView[] };
    setItemViews(body.items ?? []);
  }, []);

  const load = useCallback(async () => {
    void loadItemViews();
    const appsRes = await fetch("/api/apps");
    if (!appsRes.ok) {
      setNotice({ kind: "error", text: `Could not list the apps: ${await responseError(appsRes)}` });
      return;
    }
    const res = (await appsRes.json()) as { apps?: ManagedApp[] };
    const rawApps: ManagedApp[] = res.apps ?? [];
    // A capabilities read that fails is reported, never shown as "no
    // capabilities" — the grant checkboxes would then lie (055 D-5).
    const capFailures: string[] = [];
    const withCaps = await Promise.all(
      rawApps.map(async (a) => {
        if (a.status !== "installed") return a;
        try {
          const r = await fetch(`/api/apps/${encodeURIComponent(a.id)}/capabilities`);
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const caps = (await r.json()) as { capabilities?: AppCapability[]; declared?: AppCapability[] };
          return { ...a, capabilities: caps.capabilities ?? [], declared: caps.declared ?? [] };
        } catch (err) {
          capFailures.push(`${a.name}: ${(err as Error).message}`);
          return a;
        }
      }),
    );
    if (capFailures.length) setNotice({ kind: "error", text: `Could not read capabilities — ${capFailures.join("; ")}` });
    setApps(withCaps);
  }, [loadItemViews]);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);

  /** The uninstall happened (UninstallItemDialog): refresh, and say what it
   *  reported — warnings, and the edited agents it kept (057 FR-018). */
  const uninstalled = useCallback(
    async (item: { id: string; isApp: boolean }, outcome: UninstallOutcome) => {
      setUninstalling(null);
      if (item.isApp) unregisterApp(item.id); // live desktop/dock refresh
      const lines = [...outcome.warnings];
      if (outcome.keptAgents.length) lines.push(`Kept the agents you edited: ${outcome.keptAgents.map((a) => a.name).join(", ")}`);
      setNotice(lines.length ? { kind: "warning", text: lines.join("\n") } : null);
      await load();
    },
    [load, unregisterApp],
  );

  const toggleCap = async (id: string, cap: AppCapability, current: AppCapability[]) => {
    const next = current.includes(cap) ? current.filter((c) => c !== cap) : [...current, cap];
    const r = await fetch(`/api/apps/${encodeURIComponent(id)}/capabilities`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capabilities: next }),
    });
    if (!r.ok) {
      // The grant was not written: the checkbox stays as it was.
      setNotice({ kind: "error", text: `Could not change ${cap}: ${await responseError(r)}` });
      return;
    }
    const res = (await r.json()) as { app?: AppManifest };
    if (res.app) registerApp(res.app);
    // Trust the SERVER's grant set, not `next`: a declaration-gated capability
    // (040, ADR-6) can come back rejected, and echoing `next` would leave the
    // checkbox ticked for a grant that was never written.
    const granted = res.app?.capabilities ?? next;
    setApps((prev) => prev.map((a) => (a.id === id ? { ...a, capabilities: granted } : a)));
  };

  const purge = async (id: string, name: string) => {
    if (!confirm(`Permanently delete "${name}" and its files? This cannot be undone.`)) return;
    setBusy(id);
    try {
      const res = await fetch(`/api/apps?id=${encodeURIComponent(id)}&purge=1`, { method: "DELETE" });
      await reportUninstall(res);
      await load();
    } finally {
      setBusy(null);
    }
  };


  // Installed state IS the item symlink (035), so every listed app is installed —
  // uninstalling removes it from this list entirely.
  const installed = apps.filter((a) => a.status === "installed");

  return (
    <div className="space-y-6">
      {notice && (
        <p
          data-testid="apps-notice"
          className={`whitespace-pre-line rounded px-3 py-2 text-xs ${
            notice.kind === "error" ? "bg-red-500/10 text-red-400" : "border border-amber-400/20 bg-amber-400/10 text-amber-100"
          }`}
        >
          {notice.text}
        </p>
      )}
      <p className="text-xs text-white/50">
        Apps are built by the assistant, or installed from the Marketplace. Uninstalling removes an app completely — to get it
        back, install it again from the Marketplace. Purge additionally deletes the files, and is only available for apps you
        authored yourself (a marketplace app&apos;s files belong to its marketplace).
      </p>

      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">Installed ({installed.length})</h3>
        {installed.length === 0 && <p className="text-xs text-white/40">No apps installed.</p>}
        <div className="space-y-1">
          {installed.map((a) => (
            <div key={a.id}>
              <Row app={a} busy={busy === a.id}>
                <button
                  onClick={() => launch(a.id)}
                  className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-white/70 hover:bg-white/10 hover:text-white"
                >
                  <ExternalLink size={12} /> Open
                </button>
                <button
                  onClick={() => setExpanded(expanded === a.id ? null : a.id)}
                  className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-blue-300 hover:bg-blue-400/15"
                  title="Manage capabilities"
                >
                  <ShieldCheck size={12} />
                  {expanded === a.id ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </button>
                <button
                  onClick={() => setUninstalling({ id: a.id, name: a.name, isApp: true })}
                  disabled={busy === a.id}
                  className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-amber-200 hover:bg-amber-400/15 disabled:opacity-40"
                >
                  <PackageX size={12} /> Uninstall
                </button>
                {a.origin !== "marketplace" && (
                  <button
                    onClick={() => purge(a.id, a.name)}
                    disabled={busy === a.id}
                    title="Delete this app's files permanently"
                    className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-red-300 hover:bg-red-500/15 disabled:opacity-40"
                  >
                    <Trash2 size={12} /> Purge
                  </button>
                )}
              </Row>
              {expanded === a.id && (
                <div className="ml-4 mt-0.5 rounded border border-white/10 bg-white/[0.02] p-3 space-y-2">
                  <p className="text-[10px] text-white/40 mb-2">BOS SDK capability grants — only checked permissions are available to this app.</p>
                  {ALL_CAPABILITIES.filter(
                    (cap) => !DECLARATION_GATED_CAPABILITIES.has(cap.id) || (a.declared ?? []).includes(cap.id),
                  ).map((cap) => (
                    <label key={cap.id} className="flex items-start gap-2.5 cursor-pointer group">
                      <input
                        type="checkbox"
                        className="mt-0.5 accent-blue-500"
                        checked={a.capabilities?.includes(cap.id) ?? false}
                        onChange={() => toggleCap(a.id, cap.id, a.capabilities ?? [])}
                      />
                      <span className="text-[11px] leading-tight">
                        <span className="text-white/80 font-medium">{cap.label}</span>
                        <span className="text-white/40 ml-1">— {cap.description}</span>
                      </span>
                    </label>
                  ))}
                  {ALL_CAPABILITIES.some((cap) => DECLARATION_GATED_CAPABILITIES.has(cap.id) && (a.declared ?? []).includes(cap.id)) && (
                    <p className="pt-1 text-[10px] text-white/30">
                      {GATED_LABELS}{" "}
                      are offered only to an app that declares them.
                    </p>
                  )}
                  {(usesById.get(a.id) ?? []).length > 0 && (
                    // Not a checkbox: what the item's PLUGIN declares, agreed to
                    // with the install consent — not a grant BOS gives per app (C-2).
                    <div className="mt-2 border-t border-white/10 pt-2">
                      <p className="text-[10px] text-white/40">Its plugin also uses</p>
                      {(usesById.get(a.id) ?? []).map((use) => (
                        <p key={use} className="mt-1 text-[11px] leading-tight">
                          <span className="text-white/80 font-medium">{PLUGIN_USES[use].label}</span>
                          <span className="text-white/40 ml-1">— {PLUGIN_USES[use].settings}</span>
                        </p>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      {pluginItems.length > 0 && (
        <section>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">
            Plugins ({pluginItems.length})
          </h3>
          <p className="mb-2 text-[11px] text-white/40">
            Installed from the Marketplace, with no window of their own — a voice engine or an
            integration. Each one configures itself on its own Settings page.
          </p>
          <div className="space-y-1">
            {pluginItems.map((i) => (
              <div
                key={i.id}
                className="flex items-center gap-2 rounded border border-white/10 bg-white/[0.03] px-2.5 py-1.5"
              >
                <Puzzle size={14} className="shrink-0 text-white/40" />
                <span className="flex-1 truncate text-xs">
                  {i.name}
                  {i.version && <span className="ml-1.5 text-white/30">v{i.version}</span>}
                  {i.broken && <span className="ml-1.5 text-red-300">— files missing</span>}
                </span>
                {i.uses.map((use) => (
                  <span
                    key={use}
                    title={capitalized(PLUGIN_USES[use].settings)}
                    className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-white/50"
                  >
                    {use}
                  </span>
                ))}
                <span className="shrink-0 rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] text-rose-300">plugin</span>
                <button
                  onClick={() => setUninstalling({ id: i.id, name: i.name, isApp: false })}
                  disabled={busy === i.id}
                  className="flex shrink-0 items-center gap-1 rounded px-2 py-1 text-[11px] text-amber-200 hover:bg-amber-400/15 disabled:opacity-40"
                >
                  <PackageX size={12} /> Uninstall
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {uninstalling && (
        <UninstallItemDialog
          itemId={uninstalling.id}
          name={uninstalling.name}
          onClose={() => setUninstalling(null)}
          onUninstalled={(outcome) => void uninstalled(uninstalling, outcome)}
        />
      )}
    </div>
  );
}

function Row({ app, busy, dim, children }: { app: ManagedApp; busy: boolean; dim?: boolean; children: React.ReactNode }) {
  return (
    <div
      className={`flex items-center gap-2 rounded border border-white/10 bg-white/[0.03] px-2.5 py-1.5 ${
        dim ? "opacity-60" : ""
      } ${busy ? "animate-pulse" : ""}`}
    >
      <Puzzle size={14} className="shrink-0 text-white/40" />
      <span className="flex-1 truncate text-xs">{app.name}</span>
      {children}
    </div>
  );
}
