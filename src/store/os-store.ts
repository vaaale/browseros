import { createStore } from "zustand/vanilla";
import type { AppManifest, OSSettings, WindowBounds, WindowInstance, WindowPlacement } from "@/os/types";
import { MAX_KEYED_WINDOWS, WindowOpenRefusedError, type WindowOpenRequest } from "@/os/window-open";
import { MIN_WINDOW, TOPBAR_H, placeKeyed } from "@/os/window-place";
import { forgetWindow } from "@/os/open-queue";

export interface OSState {
  windows: WindowInstance[];
  focusedId: string | null;
  zCounter: number;
  settings: OSSettings;
  apps: AppManifest[];

  /** `opts.besideId`: open beside that window, as a keyed window opens beside
   *  its opener (069); `opts.title`: the window's title instead of the app's
   *  name — a surface window names the app that asked (Workflows US24). */
  launch: (appId: string, params?: Record<string, unknown>, placement?: WindowPlacement, opts?: LaunchOptions) => string | null;
  /** 069: `launch`'s keyed form — an app opens (or brings forward) its window
   *  `req.key`, beside `openerId`. Refuses with `WindowOpenRefusedError`. */
  launchKeyed: (appId: string, req: WindowOpenRequest, openerId?: string) => { windowId: string; reused: boolean };
  close: (id: string) => void;
  focus: (id: string) => void;
  move: (id: string, x: number, y: number) => void;
  /** `exact` skips the minimum a person could drag a window down to — for sizing
   *  driven by content (an aspect ratio), which may legitimately be tiny. */
  resize: (id: string, bounds: Partial<WindowBounds>, opts?: { exact?: boolean }) => void;
  toggleMaximize: (id: string) => void;
  minimize: (id: string) => void;
  togglePin: (id: string) => void;
  setTitle: (id: string, title: string) => void;

  applySettings: (patch: Partial<OSSettings>) => void;
  registerApp: (app: AppManifest) => void;
  unregisterApp: (id: string) => void;
}

export interface LaunchOptions {
  title?: string;
  besideId?: string;
}

export interface OSInit {
  settings: OSSettings;
  apps: AppManifest[];
}

const MARGIN = 24;

/** Returns the width/height a new window should open at.
 *  Uses 80% of the viewport, but never smaller than the manifest's default. */
function launchSize(defaultWidth: number, defaultHeight: number): { width: number; height: number } {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  return {
    width:  Math.max(defaultWidth,  Math.round(vw * 0.80)),
    height: Math.max(defaultHeight, Math.round((vh - TOPBAR_H) * 0.80)),
  };
}

function nextLaunchOrigin(count: number, width: number, height: number): { x: number; y: number } {
  const step = 28;
  const cascade = (count % 6) * step;
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  return {
    x: Math.max(0, Math.round((vw - width) / 2) + cascade),
    y: Math.max(TOPBAR_H, Math.round((vh - height) / 2) + cascade),
  };
}

/** The app's own window — one the user or BOS opened, never a keyed one an
 *  app opened of itself (069 FR-009): what the Dock brings forward. */
export function userWindowOf(windows: WindowInstance[], appId: string): WindowInstance | undefined {
  return windows.find((w) => w.appId === appId && !w.key);
}

function viewport(): { width: number; height: number } {
  return typeof window !== "undefined" ? { width: window.innerWidth, height: window.innerHeight } : { width: 1280, height: 800 };
}

export function createOSStore(init: OSInit) {
  return createStore<OSState>()((set, get) => {
    /** THE window creation — `launch` and `launchKeyed` both open through it:
     *  a new id, in front, focused, titled the app's name unless `extra` says. */
    function createWindow(app: AppManifest, bounds: WindowBounds, extra: Partial<Pick<WindowInstance, "params" | "title" | "key" | "appParams" | "appParamsSeq">>): string {
      const id = `${app.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const z = get().zCounter + 1;
      const win: WindowInstance = {
        id,
        appId: app.id,
        title: app.name,
        ...bounds,
        zIndex: z,
        minimized: false,
        maximized: false,
        ...extra,
      };
      set((s) => ({ windows: [...s.windows, win], focusedId: id, zCounter: z }));
      return id;
    }

    return {
      windows: [],
      focusedId: null,
      zCounter: 1,
      settings: init.settings,
      apps: init.apps,

      launch: (appId, params, placement, opts) => {
        const app = get().apps.find((a) => a.id === appId);
        if (!app) return null;

        if (app.singleton) {
          const existing = userWindowOf(get().windows, appId);
          if (existing) {
            get().focus(existing.id);
            if (params) {
              set((s) => ({
                windows: s.windows.map((w) =>
                  w.id === existing.id ? { ...w, minimized: false, params: { ...w.params, ...params } } : w,
                ),
              }));
            }
            return existing.id;
          }
        }

        const defaults = launchSize(app.defaultWidth, app.defaultHeight);
        const named = opts?.title !== undefined ? { title: opts.title } : {};
        const beside = opts?.besideId ? get().windows.find((w) => w.id === opts.besideId) : undefined;
        if (beside && !placement) {
          // The app's own size, not the 80%-of-desktop a centred launch
          // takes: a window opened beside another has to fit beside it.
          const bounds = placeKeyed({
            defaults: { width: app.defaultWidth, height: app.defaultHeight },
            opener: beside,
            viewport: viewport(),
            cascade: (width, height) => nextLaunchOrigin(get().windows.length, width, height),
          });
          return createWindow(app, bounds, { params, ...named });
        }
        const width = placement?.width ?? defaults.width;
        const height = placement?.height ?? defaults.height;
        const centred = nextLaunchOrigin(get().windows.length, width, height);
        return createWindow(app, { x: placement?.x ?? centred.x, y: placement?.y ?? centred.y, width, height }, { params, ...named });
      },

      // 069: `launch`'s keyed form. The same creation (createWindow); reuse is
      // per KEY rather than per app, and REPLACES the app's params (never
      // merged: nothing of the previous view may linger, C-4).
      launchKeyed: (appId, req, openerId) => {
        const app = get().apps.find((a) => a.id === appId);
        if (!app) throw new WindowOpenRefusedError(`window.open: ${appId} is not an installed app`);
        const mine = get().windows.filter((w) => w.appId === appId && w.key);

        const existing = mine.find((w) => w.key === req.key);
        if (existing) {
          // focus: in front and un-minimised; its size, place, maximised and
          // pinned state stay as the user made them (FR-002).
          get().focus(existing.id);
          set((s) => ({
            windows: s.windows.map((w) =>
              w.id === existing.id
                ? { ...w, appParams: req.params, appParamsSeq: (w.appParamsSeq ?? 1) + 1, ...(req.title !== undefined ? { title: req.title } : {}) }
                : w,
            ),
          }));
          return { windowId: existing.id, reused: true };
        }

        if (mine.length >= MAX_KEYED_WINDOWS) {
          throw new WindowOpenRefusedError(
            `window.open: ${app.name} has ${mine.length} windows open by key, the most an app may have (${mine.map((w) => w.key).join(", ")}) — close one first`,
          );
        }

        const bounds = placeKeyed({
          size: req.size,
          defaults: launchSize(app.defaultWidth, app.defaultHeight),
          opener: get().windows.find((w) => w.id === openerId),
          viewport: viewport(),
          cascade: (width, height) => nextLaunchOrigin(get().windows.length, width, height),
        });
        const windowId = createWindow(app, bounds, { key: req.key, appParams: req.params, appParamsSeq: 1, ...(req.title !== undefined ? { title: req.title } : {}) });
        return { windowId, reused: false };
      },

      close: (id) => {
        // Opens still waiting for this window (086) are reported, not lost with it.
        forgetWindow(id);
        set((s) => ({
          windows: s.windows.filter((w) => w.id !== id),
          focusedId: s.focusedId === id ? null : s.focusedId,
        }));
      },

      focus: (id) =>
        set((s) => {
          const z = s.zCounter + 1;
          return {
            zCounter: z,
            focusedId: id,
            windows: s.windows.map((w) =>
              w.id === id ? { ...w, zIndex: z, minimized: false } : w,
            ),
          };
        }),

      move: (id, x, y) =>
        set((s) => ({
          windows: s.windows.map((w) =>
            w.id === id ? { ...w, x: Math.max(0, x), y: Math.max(TOPBAR_H, y) } : w,
          ),
        })),

      resize: (id, bounds, opts) =>
        set((s) => ({
          windows: s.windows.map((w) =>
            w.id === id
              ? {
                  ...w,
                  ...bounds,
                  width: Math.max(opts?.exact ? 1 : MIN_WINDOW.width, bounds.width ?? w.width),
                  height: Math.max(opts?.exact ? 1 : MIN_WINDOW.height, bounds.height ?? w.height),
                }
              : w,
          ),
        })),

      toggleMaximize: (id) =>
        set((s) => ({
          windows: s.windows.map((w) => {
            if (w.id !== id) return w;
            if (w.maximized) {
              return { ...w, maximized: false, ...(w.prevBounds ?? {}) };
            }
            return {
              ...w,
              maximized: true,
              prevBounds: { x: w.x, y: w.y, width: w.width, height: w.height },
              x: MARGIN,
              y: TOPBAR_H + 8,
            };
          }),
        })),

      minimize: (id) =>
        set((s) => ({
          windows: s.windows.map((w) => (w.id === id ? { ...w, minimized: true } : w)),
          focusedId: s.focusedId === id ? null : s.focusedId,
        })),

      togglePin: (id) =>
        set((s) => ({
          windows: s.windows.map((w) => (w.id === id ? { ...w, alwaysOnTop: !w.alwaysOnTop } : w)),
        })),

      setTitle: (id, title) =>
        set((s) => ({
          windows: s.windows.map((w) => (w.id === id ? { ...w, title } : w)),
        })),

      applySettings: (patch) => set((s) => ({ settings: { ...s.settings, ...patch } })),

      registerApp: (app) =>
        set((s) =>
          s.apps.some((a) => a.id === app.id)
            ? { apps: s.apps.map((a) => (a.id === app.id ? app : a)) }
            : { apps: [...s.apps, app] },
        ),

      unregisterApp: (id) =>
        set((s) => ({
          apps: s.apps.filter((a) => a.id !== id),
          windows: s.windows.filter((w) => w.appId !== id),
        })),
    };
  });
}

export type OSStoreApi = ReturnType<typeof createOSStore>;
