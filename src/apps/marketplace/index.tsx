"use client";

import { useCallback, useEffect, useState } from "react";
import { useOSStore } from "@/store/os-provider";
import type { AppCapability, AppManifest } from "@/os/types";
import { CAPABILITY_LABELS, capabilitiesIn } from "@/components/apps/capability-labels";
import { PLUGIN_USES, isPluginUse, type PluginUse } from "@/lib/bos-plugins/types";
import { PluginConsentDialog } from "@/components/apps/PluginConsentDialog";
import { ModulePicker, type PickerModule } from "@/components/apps/ModulePicker";
import { MoveItemDialog } from "@/components/apps/MoveItemDialog";
import { UninstallItemDialog, type UninstallOutcome } from "@/components/apps/UninstallItemDialog";
import { describeItemUpdate, type ItemUpdateResult } from "@/system/items/update-summary";

// Marketplace app (028): browse registered marketplaces and their items, add a
// marketplace by git URL, sync/remove, and ADOPT a spec (fork into the user spec
// store). App install/run is a follow-on increment; app items are shown as such.

interface Item {
  id: string;
  name: string;
  description: string;
  tags?: string[];
  app?: { version: string; icon?: string };
  spec?: { version: string };
  skill?: { version: string };
  services?: { version: string };
  // BOS plugin facets. An item can be plugin-ONLY (Live Avatar is a voice engine
  // with no app of its own), so leaving these out of the installable set made such
  // an item look like it had nothing to install.
  voiceEngine?: { version: string; engineId?: string };
  integration?: { version: string };
  serverPlugin?: { version: string };
  /** 045 FR-012: a spec-framework pack. An item can be method-ONLY, so it has
   *  to count as installable or no Install button renders. */
  method?: { id: string; version: string; modules?: PickerModule[] };
}

/** Does this item ship a BOS plugin (voice engine, integration or server plugin)?
 *  All three install through the same `install-item` op. */
function hasPluginFacet(item: Item): boolean {
  return !!(item.voiceEngine || item.integration || item.serverPlugin);
}

interface Catalog {
  id: string;
  name: string;
  url: string;
  lastSynced: string | null;
  items: Item[];
  error?: string;
  /** One of the user's OWN marketplaces (071) — told by the server, never
   *  decided here from an id: it has Rescan, not Sync, and is removed in
   *  Settings → Repositories, not here. */
  writable?: boolean;
}

const API = "/api/marketplace";

/** A failed op, keeping the server's answer: its `code` is what the consent
 *  dialog keys on (057 FR-005a). */
class OpError extends Error {
  constructor(
    message: string,
    readonly body: Record<string, unknown>,
  ) {
    super(message);
  }
}

const CONSENT_REQUIRED = "plugin-consent-required";

/** What the consent dialog asks about: an install, or a sync that would change
 *  the code of items the user consented to. */
type ConsentAsk =
  | {
      kind: "install";
      marketplaceId: string;
      marketplaceName: string;
      commit: string;
      item: Item;
      modules?: string[];
      /** Its server code — empty when it ships none and is asked about only for `capabilities`. */
      ships: string[];
      uses: PluginUse[];
      /** What its app asks for, which "Trust and install" grants (035). */
      capabilities: AppCapability[];
    }
  | { kind: "sync"; marketplaceId: string; marketplaceName: string; commit: string; items: { itemId: string; itemName: string; addsUses: PluginUse[] }[] };

/** The server's declared uses, kept to the ones this client can name. */
const usesIn = (v: unknown): PluginUse[] => (Array.isArray(v) ? v.filter(isPluginUse) : []);

/** A use's consent sentence, its term in bold (065, mockup screen 1). */
function UseConsent({ use }: { use: PluginUse }) {
  const { consent, term } = PLUGIN_USES[use];
  const at = consent.indexOf(term);
  return (
    <>
      {consent.slice(0, at)}
      <b className="text-white/80">{term}</b>
      {consent.slice(at + term.length)}
    </>
  );
}

/** The code an item ships, as the consent dialog names it: a plugin and a
 *  service run inside BOS's process; a method's tools are programs agents run
 *  with run_command. */
function shipsText(ships: string[]): string {
  const parts = [
    ships.includes("plugin") ? "a plugin" : "",
    ships.includes("service") ? "a service" : "",
    ships.includes("tools") ? "executable tools" : "",
  ].filter(Boolean);
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "code");
}
const SKILLS_API = "/api/skills";
const SERVICES_API = "/api/services";

// These throw rather than answering an empty set: "could not ask" read as
// "nothing installed", so every installed skill and service was offered for
// install again. The callers show the error.
async function fetchSkillIds(): Promise<Set<string>> {
  const r = await fetch(SKILLS_API);
  if (!r.ok) throw new Error(`Could not list installed skills (HTTP ${r.status})`);
  const d = (await r.json()) as { skills?: Array<{ id: string }> };
  return new Set((d.skills ?? []).map((s) => s.id));
}

async function fetchInstalledServiceIds(): Promise<Set<string>> {
  const r = await fetch(SERVICES_API);
  if (!r.ok) throw new Error(`Could not list installed services (HTTP ${r.status})`);
  const d = (await r.json()) as { services?: Array<{ id: string; installed?: boolean }> };
  return new Set((d.services ?? []).filter((s) => s.installed).map((s) => s.id));
}

export default function MarketplaceApp() {
  const registerApp = useOSStore((s) => s.registerApp);
  const launch = useOSStore((s) => s.launch);
  const unregisterApp = useOSStore((s) => s.unregisterApp);
  const installedApps = useOSStore((s) => s.apps);

  const [catalog, setCatalog] = useState<Catalog[]>([]);
  const [installedSkillIds, setInstalledSkillIds] = useState<Set<string>>(new Set());
  const [installedServiceIds, setInstalledServiceIds] = useState<Set<string>>(new Set());
  /** Every installed item id (035's shared scan). A plugin facet has no registry
   *  of its own, so this is the only thing that can answer "installed?" for it. */
  const [installedItemIds, setInstalledItemIds] = useState<Set<string>>(new Set());
  const [url, setUrl] = useState("");
  const [query, setQuery] = useState("");
  /** Master selection: null = "All" (no repo filter). */
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null);
  /** Repos the user has collapsed in the main view. Expanded is the default. */
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [consent, setConsent] = useState<ConsentAsk | null>(null);
  /** A method pack's module choice, before the install (075). */
  const [picking, setPicking] = useState<{ marketplaceId: string; item: Item; selected?: string[] } | null>(null);

  const refresh = useCallback(async () => {
    const [catalogRes, skillIds, serviceIds] = await Promise.all([
      fetch(API).then((r) => r.json() as Promise<{ marketplaces?: Catalog[]; installedItemIds?: string[] }>),
      fetchSkillIds(),
      fetchInstalledServiceIds(),
    ]);
    setCatalog(catalogRes.marketplaces ?? []);
    setInstalledItemIds(new Set(catalogRes.installedItemIds ?? []));
    setInstalledSkillIds(skillIds);
    setInstalledServiceIds(serviceIds);
  }, []);

  useEffect(() => {
    let alive = true;
    Promise.all([
      fetch(API).then((r) => r.json() as Promise<{ marketplaces?: Catalog[]; installedItemIds?: string[] }>),
      fetchSkillIds(),
      fetchInstalledServiceIds(),
    ])
      .then(([catalogRes, skillIds, serviceIds]) => {
        if (!alive) return;
        setCatalog(catalogRes.marketplaces ?? []);
        setInstalledItemIds(new Set(catalogRes.installedItemIds ?? []));
        setInstalledSkillIds(skillIds);
        setInstalledServiceIds(serviceIds);
      })
      .catch((err: unknown) => {
        if (alive) setError(`Could not load the marketplace: ${(err as Error).message}`);
      });
    return () => { alive = false; };
  }, []);

  const op = useCallback(
    async (body: Record<string, unknown>, onOk?: (d: Record<string, unknown>) => void) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        const r = await fetch(API, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const d = (await r.json()) as Record<string, unknown>;
        if (!r.ok) throw new Error((d.error as string) || "Request failed");
        await refresh();
        onOk?.(d);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [refresh],
  );

  const rawOp = useCallback(async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const r = await fetch(API, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const d = (await r.json()) as Record<string, unknown>;
    if (!r.ok) throw new OpError((d.error as string) || "Request failed", d);
    return d;
  }, []);

  const marketplaceName = useCallback((id: string) => catalog.find((m) => m.id === id)?.name ?? id, [catalog]);

  /** An item is one thing, even when it bundles several installable facets
   *  (e.g. the Terminal item ships both an app and a service) — one click
   *  installs everything the item offers. Adopting a spec stays a separate
   *  action (it forks a copy for editing, not a running install). */
  const installItem = useCallback(
    async (marketplaceId: string, item: Item, opts: { commit?: string; modules?: string[] } = {}) => {
      // Whether an item's server code may run is the SERVER's decision (057
      // FR-005a): an install that needs the user's consent answers 409
      // `plugin-consent-required`, the consent dialog asks, and "Trust and
      // install" sends back the commit the server described. The app holds no copy of the
      // policy. (It used to `window.confirm` for method packs alone, and nothing
      // recorded the answer.)
      //
      // 048 T012 / FR-006 — module selection, mirroring BMAD's own installer:
      // BMM is selected by default and needs config; BMB and CIS are not. Asked
      // BEFORE the consent, so a user who declines the modules never sees a
      // trust prompt for an install they were not going to do; a trusted repeat
      // reuses the answer.
      const modules = opts.modules;
      const declared = item.method?.modules ?? [];
      if (!opts.commit && declared.length > 0 && modules === undefined) {
        // 075: a dialog of checkbox cards (ModulePicker), pre-filled with the
        // stored selection on a reinstall. Its Install comes back here with
        // `modules` set.
        let selected: string[] | undefined;
        if (item.method) {
          const r = await fetch(`/api/methods/modules?pack=${encodeURIComponent(item.method.id)}`);
          if (r.ok) selected = ((await r.json()) as { selected?: string[] }).selected;
        }
        setPicking({ marketplaceId, item, selected });
        return;
      }

      setBusy(true);
      setError(null);
      setNotice(null);
      const installedKinds: string[] = [];
      try {
        // ONE op covers every non-skill facet — installMarketplaceItem installs the
        // app, the service and the plugin, in that dependency order.
        // `item.method` must be in this condition too, or no install op is
        // ever issued for a method-only pack even once the button renders.
        if (item.app || item.services || item.method || hasPluginFacet(item)) {
          const d = await rawOp({
            op: "install-item",
            id: marketplaceId,
            itemId: item.id,
            ...(modules ? { modules } : {}),
            ...(opts.commit ? { trust: true, commit: opts.commit } : {}),
          });
          const installed = d.installed as { app?: AppManifest; serviceId?: string; pluginId?: string } | undefined;
          if (installed?.app) registerApp(installed.app);
          if (item.app) installedKinds.push("app");
          if (item.services) installedKinds.push("service");
          if (installed?.pluginId) installedKinds.push("plugin");
          if (item.method) installedKinds.push("method");
        }
        if (item.skill) {
          await rawOp({ op: "install-skill", id: marketplaceId, itemId: item.id });
          installedKinds.push("skill");
        }
        await refresh();
        // Point at where the thing ACTUALLY is. A method pack has no desktop
        // icon and is neither a plugin nor a service, so the generic sentence
        // sent the user to two screens that could never show it — which reads
        // as a failed install rather than a wrong message.
        const onlyMethod = installedKinds.length === 1 && installedKinds[0] === "method";
        setNotice(
          `Installed "${item.name}"${installedKinds.length > 1 ? ` (${installedKinds.join(" + ")})` : ""} — ` +
            (onlyMethod
              ? "pick it from the Method dropdown on a store or project in Build Studio."
              : "find it on your desktop, or manage it in Settings → Services."),
        );
      } catch (e) {
        if (e instanceof OpError && e.body.code === CONSENT_REQUIRED && typeof e.body.commit === "string") {
          const ships = Array.isArray(e.body.ships) ? (e.body.ships as string[]) : [];
          const uses = usesIn(e.body.uses);
          const capabilities = capabilitiesIn(e.body.capabilities);
          setConsent({ kind: "install", marketplaceId, marketplaceName: marketplaceName(marketplaceId), commit: e.body.commit, item, modules, ships, uses, capabilities });
          return;
        }
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [rawOp, refresh, registerApp, marketplaceName],
  );

  /** Sync a marketplace. A sync that would change the code of an item the user
   *  consented to answers 409 and asks first (057 Q-10); "Trust and update"
   *  repeats it with the commit described by the question. */
  const syncMarketplace = useCallback(
    async (marketplaceId: string, commit?: string) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      const name = marketplaceName(marketplaceId);
      try {
        const d = await rawOp({ op: "sync", id: marketplaceId, ...(commit ? { trust: true, commit } : {}) });
        await refresh();
        // What the item update did (src/system/items/update.ts): new code
        // that failed to load, and (068 A-1) agents the user edited, which
        // wait for their decision in Settings → Agents — in the one wording a
        // Pull of one of the user's marketplaces uses too.
        const attention = describeItemUpdate({
          reloaded: Array.isArray(d.reloaded) ? (d.reloaded as string[]) : [],
          reloadFailures: Array.isArray(d.reloadFailures) ? (d.reloadFailures as ItemUpdateResult["reloadFailures"]) : [],
          assets: Array.isArray(d.assets) ? (d.assets as ItemUpdateResult["assets"]) : [],
        });
        setNotice(attention ? `Synced ${name}. ${attention}` : `Synced ${name}`);
      } catch (e) {
        if (e instanceof OpError && e.body.code === CONSENT_REQUIRED && typeof e.body.commit === "string") {
          const items = Array.isArray(e.body.items)
            ? (e.body.items as { itemId: string; itemName: string; addsUses?: unknown }[]).map((i) => ({ ...i, addsUses: usesIn(i.addsUses) }))
            : [];
          setConsent({ kind: "sync", marketplaceId, marketplaceName: name, commit: e.body.commit, items });
          return;
        }
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [rawOp, refresh, marketplaceName],
  );

  const confirmConsent = useCallback(() => {
    const ask = consent;
    setConsent(null);
    if (!ask) return;
    if (ask.kind === "install") void installItem(ask.marketplaceId, ask.item, { commit: ask.commit, modules: ask.modules });
    else void syncMarketplace(ask.marketplaceId, ask.commit);
  }, [consent, installItem, syncMarketplace]);

  /** The item whose uninstall is being confirmed (UninstallItemDialog — the
   *  one op, which dispatches on the INSTALLED facets rather than on what a
   *  manifest currently claims). */
  const [uninstalling, setUninstalling] = useState<Item | null>(null);
  /** "Move to…" (071): an item of the user's, and the marketplace it is in. */
  const [moving, setMoving] = useState<{ item: Item; from: string } | null>(null);
  /** Moving only means something with more than one marketplace of one's own. */
  const ownMarketplaces = catalog.filter((c) => c.writable && !c.error);

  /** The uninstall happened: refresh, and say what it reported. */
  const uninstalled = useCallback(
    async (item: Item, outcome: UninstallOutcome) => {
      setUninstalling(null);
      setError(null);
      unregisterApp(item.id);
      await refresh();
      const kept = outcome.keptAgents.length ? ` Kept the agents you edited: ${outcome.keptAgents.map((a) => a.name).join(", ")}.` : "";
      setNotice(`Uninstalled "${item.name}".${kept}`);
      // The uninstall completed, but something did not shut down cleanly
      // (e.g. the plugin's deactivate() threw) — say so rather than hide it.
      if (outcome.warnings.length) setError(`Uninstalled "${item.name}", but: ${outcome.warnings.join("; ")}`);
    },
    [refresh, unregisterApp],
  );

  const toggleCollapsed = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  /** Selecting a repo in the sidebar also expands it — selecting something only
   *  to find it collapsed would be a dead end. */
  const selectRepo = useCallback((id: string | null) => {
    setSelectedRepo(id);
    if (id) setCollapsed((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  // Text query and repo selection are independent filters. Compute the query
  // result once per repo so the sidebar's counts and the main view can never
  // disagree about how many items match.
  const q = query.trim().toLowerCase();
  const byRepo = catalog.map((mk) => ({
    mk,
    items: q
      ? mk.items.filter(
          (item) =>
            item.name.toLowerCase().includes(q) ||
            item.description.toLowerCase().includes(q) ||
            item.tags?.some((t) => t.toLowerCase().includes(q)),
        )
      : mk.items,
  }));
  const shown = byRepo.filter(({ mk }) => selectedRepo === null || mk.id === selectedRepo);
  const totalMatches = byRepo.reduce((n, r) => n + r.items.length, 0);

  return (
    <div className="flex h-full bg-neutral-950 text-neutral-100">
      {/* ── Master: repo list ──────────────────────────────────────────────── */}
      <aside className="flex w-56 shrink-0 flex-col border-r border-white/10">
        <div className="px-3 py-2 text-[10px] font-semibold uppercase tracking-wide text-white/40">Sources</div>
        <nav className="flex-1 overflow-auto px-1.5 pb-2">
          <SidebarEntry
            label="All"
            count={totalMatches}
            active={selectedRepo === null}
            onClick={() => selectRepo(null)}
          />
          <div className="my-1.5 border-t border-white/5" />
          {byRepo.map(({ mk, items }) => (
            <SidebarEntry
              key={mk.id}
              label={mk.name}
              count={items.length}
              active={selectedRepo === mk.id}
              hasError={!!mk.error}
              local={!!mk.writable}
              onClick={() => selectRepo(mk.id)}
            />
          ))}
          {catalog.length === 0 && <div className="px-2 py-1.5 text-xs text-white/30">No sources</div>}
        </nav>
      </aside>

      {/* ── Detail: items ─────────────────────────────────────────────────── */}
      <div className="flex min-w-0 flex-1 flex-col">
      {/* Add a marketplace */}
      <div className="flex items-center gap-2 border-b border-white/10 p-3">
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="Add marketplace by git URL (https://… )"
          className="flex-1 rounded-md bg-white/5 px-3 py-1.5 text-sm outline-none placeholder:text-white/30 focus:bg-white/10"
          onKeyDown={(e) => {
            if (e.key === "Enter" && url.trim()) void op({ op: "add", url: url.trim() }, () => setUrl(""));
          }}
        />
        <button
          disabled={busy || !url.trim()}
          onClick={() => void op({ op: "add", url: url.trim() }, () => setUrl(""))}
          className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium disabled:opacity-40"
        >
          Add
        </button>
      </div>

      {/* Filter */}
      <div className="border-b border-white/10 px-3 py-2">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter items…"
          className="w-full rounded-md bg-white/5 px-3 py-1.5 text-sm outline-none placeholder:text-white/30 focus:bg-white/10"
        />
      </div>

      {error && <div className="border-b border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300">{error}</div>}
      {notice && <div className="border-b border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-300">{notice}</div>}

      <div className="flex-1 overflow-auto p-3">
        {catalog.length === 0 && (
          <div className="mt-10 text-center text-sm text-white/40">
            No marketplaces yet. Add one by its git URL above.
          </div>
        )}

        {shown.map(({ mk, items: visibleItems }) => {
          if (q && visibleItems.length === 0) return null;
          const isCollapsed = collapsed.has(mk.id);

          return (
          <section key={mk.id} className="mb-5 rounded-lg border border-white/10">
            <header className="flex items-center justify-between gap-2 px-3 py-2">
              {/* The header itself toggles collapse; the actions below stop
                  propagation so Sync/Remove never fold the section by accident. */}
              <button
                onClick={() => toggleCollapsed(mk.id)}
                aria-expanded={!isCollapsed}
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
              >
                <span className={`shrink-0 text-white/40 transition-transform ${isCollapsed ? "" : "rotate-90"}`}>▶</span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-semibold">{mk.name}</span>
                  <span className="block truncate text-xs text-white/40">{mk.url}</span>
                </span>
                <span className="ml-1 shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-white/50">
                  {visibleItems.length}
                </span>
              </button>
              <div className="flex shrink-0 gap-2" onClick={(e) => e.stopPropagation()}>
                <button
                  disabled={busy}
                  onClick={() => void syncMarketplace(mk.id)}
                  className="rounded bg-white/10 px-2 py-1 text-xs hover:bg-white/20 disabled:opacity-40"
                >
                  {mk.writable ? "Rescan" : "Sync"}
                </button>
                {!mk.writable && (
                  <button
                    disabled={busy}
                    onClick={() => void op({ op: "remove", id: mk.id })}
                    className="rounded bg-white/10 px-2 py-1 text-xs hover:bg-red-500/30 disabled:opacity-40"
                  >
                    Remove
                  </button>
                )}
              </div>
            </header>

            {mk.error && <div className="px-3 pb-2 text-xs text-red-300">Manifest error: {mk.error}</div>}

            {!isCollapsed && (
            <div className="grid grid-cols-1 gap-2 p-3 sm:grid-cols-2">
              {visibleItems.map((item) => {
                const isSkillInstalled = !!item.skill && installedSkillIds.has(item.id);
                const isPluginInstalled = hasPluginFacet(item) && installedItemIds.has(item.id);
                // App ids ARE item ids (one item = one <marketplace>/items/<id>/ folder).
                const isAppInstalled = !!item.app && installedApps.some((a) => a.id === item.id);
                const isServiceInstalled = !!item.services && installedServiceIds.has(item.id);
                // 045 FR-012a: without `item.method` here NO Install button
                // renders at all for a method-only pack — the item appears in
                // the catalog and simply cannot be installed, with nothing
                // explaining why.
                const hasInstallableFacet = !!(item.app || item.skill || item.services || item.method) || hasPluginFacet(item);
                const allFacetsInstalled =
                  (!item.app || isAppInstalled) && (!item.skill || isSkillInstalled) && (!item.services || isServiceInstalled) &&
                  (!hasPluginFacet(item) || isPluginInstalled) && (!item.method || installedItemIds.has(item.id));
                const installed = hasInstallableFacet && allFacetsInstalled;

                return (
                  <div
                    key={item.id}
                    data-testid={`marketplace-item-${item.id}`}
                    className={`rounded-md border p-3 ${installed ? "border-emerald-500/30 bg-emerald-950/20" : "border-white/10 bg-white/5"}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-sm font-medium leading-snug">{item.name}</div>
                      <div className="flex shrink-0 flex-wrap justify-end gap-1">
                        {installed && (
                          <span className="rounded bg-emerald-500/25 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                            ✓ installed
                          </span>
                        )}
                        {item.spec && <span className="rounded bg-purple-500/20 px-1.5 py-0.5 text-[10px] text-purple-300">spec</span>}
                        {item.app && <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] text-sky-300">app</span>}
                        {item.skill && <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-300">skill</span>}
                        {item.services && <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-300">service</span>}
                        {item.voiceEngine && <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] text-rose-300">voice engine</span>}
                        {item.integration && <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] text-rose-300">integration</span>}
                        {item.serverPlugin && <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] text-rose-300">plugin</span>}
                      </div>
                    </div>
                    <div className="mt-1 line-clamp-2 text-xs text-white/50">{item.description}</div>
                    <div className="mt-3 flex gap-2">
                      {item.spec && (
                        <button
                          disabled={busy}
                          // Adopting forks the spec into a new item of the user's
                          // own (in one of their marketplaces), written on a feature branch — so it
                          // hands off to Build Studio (028), which owns the branch
                          // prompt. The nonce makes a repeat click a new request.
                          onClick={() =>
                            launch("build-studio", {
                              adopt: { marketplaceId: mk.id, itemId: item.id, name: item.name, nonce: Date.now() },
                            })
                          }
                          className="rounded bg-purple-600 px-2 py-1 text-xs font-medium hover:bg-purple-500 disabled:opacity-40"
                        >
                          Adopt spec
                        </button>
                      )}
                      {hasInstallableFacet && (
                        <button
                          disabled={busy}
                          onClick={() => void installItem(mk.id, item)}
                          className="rounded bg-sky-600 px-2 py-1 text-xs font-medium hover:bg-sky-500 disabled:opacity-40"
                        >
                          {allFacetsInstalled ? "Reinstall" : "Install"}
                        </button>
                      )}
                      {installed && (
                        <button
                          disabled={busy}
                          onClick={() => setUninstalling(item)}
                          className="rounded bg-white/10 px-2 py-1 text-xs font-medium hover:bg-red-500/30 disabled:opacity-40"
                        >
                          Uninstall
                        </button>
                      )}
                      {mk.writable && ownMarketplaces.length > 1 && (
                        <button
                          disabled={busy}
                          onClick={() => setMoving({ item, from: mk.id })}
                          data-testid={`marketplace-move-${item.id}`}
                          className="rounded bg-white/10 px-2 py-1 text-xs font-medium hover:bg-white/20 disabled:opacity-40"
                        >
                          Move to…
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
              {visibleItems.length === 0 && !mk.error && <div className="text-xs text-white/40">No items.</div>}
            </div>
            )}
          </section>
          );
        })}
      </div>
      </div>
      {picking && (
        <ModulePicker
          itemName={picking.item.name}
          modules={picking.item.method?.modules ?? []}
          selected={picking.selected}
          onCancel={() => setPicking(null)}
          onConfirm={(ids) => {
            const { marketplaceId, item } = picking;
            setPicking(null);
            void installItem(marketplaceId, item, { modules: ids });
          }}
        />
      )}
      {consent?.kind === "install" && (
        <PluginConsentDialog
          title={consent.ships.length > 0 ? `${consent.item.name} runs code inside BOS` : `${consent.item.name} asks for access to BOS`}
          confirmLabel="Trust and install"
          busy={busy}
          onConfirm={confirmConsent}
          onCancel={() => setConsent(null)}
          note={
            <>
              Install it only if you trust its source. BOS records your answer for {consent.item.name}. Uninstalling it forgets the
              answer, so a reinstall asks again.
            </>
          }
        >
          {consent.ships.length > 0 ? (
            <>
              It ships <b className="text-white/80">{shipsText(consent.ships)}</b> — server-side code that runs inside your BOS process
              with the same access BOS has: your files, your settings, your model provider. It comes from the marketplace{" "}
              <b className="text-white/80">{consent.marketplaceName}</b>, not from your own apps.
              {consent.ships.includes("tools") && (
                <span className="mt-2 block" data-testid="consent-tools">
                  Its method puts <b className="text-white/80">programs on the PATH</b> of every command an agent runs for work that
                  method governs.
                </span>
              )}
            </>
          ) : (
            <>
              It comes from the marketplace <b className="text-white/80">{consent.marketplaceName}</b>, not from your own apps.
            </>
          )}
          {consent.uses.map((use) => (
            <span key={use} className="mt-2 block">
              It also <UseConsent use={use} />
            </span>
          ))}
          {consent.capabilities.length > 0 && (
            <span className="mt-2 block" data-testid="consent-capabilities">
              Its app asks to:
              {consent.capabilities.map((cap) => (
                <span key={cap} className="mt-1 block pl-3">
                  <b className="text-white/80">{CAPABILITY_LABELS[cap].label}</b> — {CAPABILITY_LABELS[cap].description}
                </span>
              ))}
              <span className="mt-1 block">
                Trust and install grants these. You can revoke any of them later in Settings → Apps.
              </span>
            </span>
          )}
        </PluginConsentDialog>
      )}
      {consent?.kind === "sync" && (
        <PluginConsentDialog
          title={`${consent.marketplaceName} updates code that runs inside BOS`}
          confirmLabel="Trust and update"
          busy={busy}
          onConfirm={confirmConsent}
          onCancel={() => setConsent(null)}
          note={<>Update only if you trust the new version&apos;s source. Cancel keeps the version you have.</>}
        >
          This sync changes the server code of{" "}
          {consent.items.map((i, n) => (
            <span key={i.itemId}>
              {n > 0 && ", "}
              <b className="text-white/80">{i.itemName}</b>
            </span>
          ))}
          . That code runs inside your BOS process with the same access BOS has, and the new version starts at once.
          {consent.items.flatMap((i) =>
            i.addsUses.map((use) => (
              <span key={`${i.itemId}:${use}`} className="mt-2 block">
                <b className="text-white/80">{i.itemName}</b> now also <UseConsent use={use} />
              </span>
            )),
          )}
        </PluginConsentDialog>
      )}
      {moving && (
        <MoveItemDialog
          itemId={moving.item.id}
          name={moving.item.name}
          targets={ownMarketplaces.filter((m) => m.id !== moving.from).map((m) => ({ id: m.id, label: m.name }))}
          onClose={() => setMoving(null)}
          onMoved={(outcome) => {
            setMoving(null);
            if (outcome.ok) {
              setError(null);
              setNotice(outcome.message);
            } else {
              setNotice(null);
              setError(outcome.message);
            }
            void refresh();
          }}
        />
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

/** One row in the master list. `local` marks the user's own marketplace slot. */
function SidebarEntry({
  label, count, active, onClick, hasError, local,
}: {
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
  hasError?: boolean;
  local?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      aria-current={active ? "true" : undefined}
      title={label}
      className={`mb-0.5 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs ${
        active ? "bg-white/15 text-white" : "text-white/60 hover:bg-white/5 hover:text-white/90"
      }`}
    >
      <span className="min-w-0 flex-1 truncate">
        {label}
        {local && <span className="ml-1 text-[10px] text-white/30">(yours)</span>}
      </span>
      {hasError && <span className="shrink-0 text-[10px] text-red-400">!</span>}
      <span className="shrink-0 text-[10px] text-white/35">{count}</span>
    </button>
  );
}
