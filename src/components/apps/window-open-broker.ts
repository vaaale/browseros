// `__bos.window.open(req)` in the parent frame (069 FR-001, design ADR-7): an
// app opens — or brings forward — a window of ITSELF. Framework-free, deps
// injected (like settings-link-broker), so it is tested without a browser.
// The request is judged by the one judge (`parseWindowOpen`), the window
// opened by the OS store's `launchKeyed`; the app is the parent's, never one
// the request names.

import { parseWindowOpen, WindowOpenRefusedError, type WindowLaunch, type WindowOpenRequest } from "@/os/window-open";

export interface WindowOpenDeps {
  /** The OS store's `launchKeyed`, bound to the app the frame was rendered
   *  for and the frame's own window as the opener. */
  launchKeyed: (req: WindowOpenRequest) => { windowId: string; reused: boolean };
}

export function openOwnWindow(raw: unknown, deps: WindowOpenDeps): { reused: boolean } {
  const req = parseWindowOpen(raw);
  return { reused: deps.launchKeyed(req).reused };
}

/** The push that tells a reused window's frame its new params (FR-005). */
export function windowParamsMessage(launch: WindowLaunch): { __bos_window_params: true; key: string; seq: number; params: Record<string, unknown> } {
  return { __bos_window_params: true, key: launch.key, seq: launch.seq, params: launch.params };
}

/** The answer to a frame's `window:state` — its own window's launch state. */
export function windowStateReply(launch: WindowLaunch | undefined): { key: string | null; seq: number; params: Record<string, unknown> | null } {
  return launch ? { key: launch.key, seq: launch.seq, params: launch.params } : { key: null, seq: 0, params: null };
}

/** The broker methods of an app's own windows that need the OS store
 *  (`window:title` is handled beside them, unchanged). */
export const WINDOW_BROKER_METHODS: ReadonlySet<string> = new Set(["window:open", "window:state"]);

export interface WindowCallDeps extends WindowOpenDeps {
  /** The asking frame's own window's launch state, as rendered now. */
  launch: () => WindowLaunch | undefined;
}

/** One of `WINDOW_BROKER_METHODS`, answered — `IframeApp` sends it here after
 *  the gate. Throws a refusal by name. */
export function handleWindowMethod(method: string, params: unknown, deps: WindowCallDeps): unknown {
  if (method === "window:open") return openOwnWindow(params, deps);
  if (method === "window:state") return windowStateReply(deps.launch());
  throw new WindowOpenRefusedError(`${method} is not a window method`);
}
