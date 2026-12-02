// `__bos.surface.open(req)` in the parent frame (Workflows US24, FR-102 –
// FR-104; design §34.4): an installed app asks BOS to show the user an A2UI
// surface in a BOS window, and is answered with what the user submits.
// Framework-free, deps injected (like window-open-broker), so it is tested
// against the real OS store without a browser.
//
// One entry per app and key. The call that opened it is its OPENER; a later
// call for the same key takes the surface over (the earlier call is rejected
// SurfaceReplacedError). The entry outlives its opener's window — a surface may
// wait days for the user — and is settled only by a submit or by its own
// window closing.

import {
  SurfaceClosedError,
  SurfaceOpenRefusedError,
  SurfaceOpenerGoneError,
  SurfaceReplacedError,
  openerGoneMessage,
  parseSurfaceOpen,
  type SurfaceSubmission,
} from "@/os/surface-open";
import type { OSState } from "@/store/os-store";

export interface SurfaceDeps {
  /** Open the `surface` app's window for `entryId`, titled, beside the opener. */
  openWindow: (entryId: string, title: string, openerWindowId: string) => string | null;
  focus: (windowId: string) => void;
  closeWindow: (windowId: string) => void;
}

/** What the `surface` app renders. `version` changes when the operations do. */
export interface SurfaceView {
  appId: string;
  appName: string;
  key: string;
  title?: string;
  operations: Record<string, unknown>[];
  openerPresent: boolean;
  version: number;
  /** The user's unsent input, kept while the window was minimised (BOS
   *  unmounts a minimised window) — restored when it is shown again. */
  draft?: unknown;
}

interface Opener {
  windowId: string;
  resolve: (s: SurfaceSubmission) => void;
  reject: (err: Error) => void;
}

interface Entry {
  view: Omit<SurfaceView, "openerPresent">;
  /** What `get` returns: the same object until something changes, so React
   *  reads it with useSyncExternalStore. */
  snapshot: SurfaceView;
  windowId: string | null;
  opener: Opener | null;
  closeWindow: (windowId: string) => void;
  listeners: Set<() => void>;
}

export interface SurfaceBroker {
  open(appId: string, appName: string, raw: unknown, openerWindowId: string, deps: SurfaceDeps): Promise<SurfaceSubmission>;
  /** Throws `SurfaceOpenerGoneError` when nothing would receive it. */
  submit(entryId: string, submission: SurfaceSubmission): void;
  /** A BOS window closed: a surface window settles its entry; an opener's
   *  leaves its entries waiting for a new opener. */
  windowClosed(windowId: string): void;
  /** The page in an app window went away (a reload): its calls died with it,
   *  so its surfaces wait for a new opener. */
  openerGone(windowId: string): void;
  /** Keep the user's unsent input for `entryId` (its window is minimised). */
  keepDraft(entryId: string, values: unknown): void;
  get(entryId: string): SurfaceView | undefined;
  subscribe(entryId: string, listener: () => void): () => void;
}

const sameOperations = (a: unknown[], b: unknown[]) => JSON.stringify(a) === JSON.stringify(b);

export function createSurfaceBroker(): SurfaceBroker {
  const entries = new Map<string, Entry>();

  /** The entry changed: a new snapshot, and every listener told. */
  const notify = (entry: Entry) => {
    entry.snapshot = { ...entry.view, openerPresent: entry.opener !== null };
    entry.listeners.forEach((l) => l());
  };

  function openerGone(windowId: string): void {
    for (const entry of entries.values()) {
      if (entry.opener?.windowId !== windowId) continue;
      // Nothing can receive the answer now; the call died with its page.
      entry.opener = null;
      notify(entry);
    }
  }

  return {
    open(appId, appName, raw, openerWindowId, deps) {
      return new Promise<SurfaceSubmission>((resolve, reject) => {
        const req = parseSurfaceOpen(raw);
        const entryId = `${appId}:${req.key}`;
        const opener: Opener = { windowId: openerWindowId, resolve, reject };
        const existing = entries.get(entryId);
        if (existing) {
          existing.opener?.reject(new SurfaceReplacedError(`surface.open: ${appName} opened the surface "${req.key}" again`));
          existing.opener = opener;
          existing.closeWindow = deps.closeWindow;
          if (!sameOperations(existing.view.operations, req.operations)) {
            // A new surface: the input on the old one goes with it.
            const { appId: id, appName: name, key, title } = existing.view;
            existing.view = { appId: id, appName: name, key, ...(title !== undefined ? { title } : {}), operations: req.operations, version: existing.view.version + 1 };
          }
          if (req.title !== undefined) existing.view = { ...existing.view, title: req.title };
          if (existing.windowId) deps.focus(existing.windowId);
          notify(existing);
          return;
        }
        const view = { appId, appName, key: req.key, ...(req.title !== undefined ? { title: req.title } : {}), operations: req.operations, version: 1 };
        const entry: Entry = {
          view,
          snapshot: { ...view, openerPresent: true },
          windowId: null,
          opener,
          closeWindow: deps.closeWindow,
          listeners: new Set(),
        };
        entries.set(entryId, entry);
        const windowId = deps.openWindow(entryId, req.title ? `${appName} — ${req.title}` : appName, openerWindowId);
        if (!windowId) {
          entries.delete(entryId);
          throw new SurfaceOpenRefusedError("surface.open: BOS has no surface app to show it in");
        }
        entry.windowId = windowId;
      });
    },

    submit(entryId, submission) {
      const entry = entries.get(entryId);
      if (!entry) throw new SurfaceOpenRefusedError(`surface.submit: no surface ${entryId} is open`);
      if (!entry.opener) {
        throw new SurfaceOpenerGoneError(openerGoneMessage(entry.view.appName));
      }
      entry.opener.resolve(submission);
      entries.delete(entryId);
      if (entry.windowId) entry.closeWindow(entry.windowId);
    },

    windowClosed(windowId) {
      for (const [entryId, entry] of entries) {
        if (entry.windowId !== windowId) continue;
        entry.opener?.reject(new SurfaceClosedError(`surface.open: the user closed the surface "${entry.view.key}" without sending it`));
        entries.delete(entryId);
      }
      openerGone(windowId);
    },

    openerGone,

    keepDraft(entryId, values) {
      const entry = entries.get(entryId);
      if (!entry) throw new SurfaceOpenRefusedError(`surface.keepDraft: no surface ${entryId} is open`);
      entry.view = { ...entry.view, draft: values };
      notify(entry);
    },

    get(entryId) {
      return entries.get(entryId)?.snapshot;
    },

    subscribe(entryId, listener) {
      const entry = entries.get(entryId);
      if (!entry) return () => {};
      entry.listeners.add(listener);
      return () => entry.listeners.delete(listener);
    },
  };
}

let instance: SurfaceBroker | null = null;

/** The parent's one surface broker. */
export function surfaceBroker(): SurfaceBroker {
  instance ??= createSurfaceBroker();
  return instance;
}

/** The deps over the OS store, as IframeApp gives them: a surface opens as a
 *  window of the hidden built-in `surface` app, beside the window that asked. */
export function storeSurfaceDeps(getState: () => Pick<OSState, "launch" | "focus" | "close">): SurfaceDeps {
  return {
    openWindow: (entryId, title, openerWindowId) => getState().launch("surface", { entryId }, undefined, { title, besideId: openerWindowId }),
    focus: (windowId) => getState().focus(windowId),
    closeWindow: (windowId) => getState().close(windowId),
  };
}
