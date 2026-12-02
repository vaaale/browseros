// A sandboxed app frame running the iframe SDK, for the SDK's own tests.
//
// The SDK is taken from its product route (GET /api/iframe-sdk — the same
// esbuild bundle apps receive) and run in node:vm against a fake window with a
// fake parent frame: an opaque-origin app, where localStorage throws.

import { runInNewContext } from "node:vm";
import { GET as sdkRoute } from "../../src/app/api/iframe-sdk/route";

export type FrameMsg = { __bos_call?: true; seq: number; method: string; params: Record<string, unknown> };

/** The SDK bundle apps receive. */
export async function sdkSource(): Promise<string> {
  return (await sdkRoute()).text();
}

/** `name`: the frame's `window.name` — what `IframeApp` sets a keyed window's
 *  iframe `name` to (069), and what survives a reload of the frame. */
export function appFrame<Bos>(source: string, opts: { name?: string } = {}) {
  const listeners = new Map<string, Array<(e: { data?: unknown }) => void>>();
  const posted: FrameMsg[] = [];
  const consoleErrors: unknown[][] = [];
  const consoleWarnings: unknown[][] = [];
  const win: Record<string, unknown> = {
    name: opts.name ?? "",
    parent: { postMessage: (msg: FrameMsg) => void posted.push(msg) },
    addEventListener: (type: string, fn: (e: { data?: unknown }) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    dispatchEvent: () => true,
  };
  // An opaque-origin frame: touching localStorage throws a SecurityError.
  Object.defineProperty(win, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("The document is sandboxed", "SecurityError");
    },
  });
  runInNewContext(source, {
    window: win,
    console: {
      error: (...args: unknown[]) => void consoleErrors.push(args),
      warn: (...args: unknown[]) => void consoleWarnings.push(args),
      log: () => {},
    },
    Event: class {
      constructor(public type: string) {}
    },
    DOMException,
    // A browser global the SDK uses (069: a request's size as UTF-8).
    TextEncoder,
  });
  /** A message from the parent frame. */
  const deliver = (data: unknown) => {
    for (const fn of listeners.get("message") ?? []) fn({ data });
  };
  /** The page is going away (a reload of the frame). */
  const fire = (type: string) => {
    for (const fn of listeners.get(type) ?? []) fn({});
  };
  /** Answer the latest call of `method`. */
  const reply = (method: string, answer: { result?: unknown; error?: string; errorName?: string }) => {
    const call = [...posted].reverse().find((m) => m.method === method);
    if (!call) throw new Error(`no ${method} call was posted`);
    deliver({ __bos_response: true, seq: call.seq, ...answer });
  };
  return { win, bos: win.__bos as Bos, posted, consoleErrors, consoleWarnings, deliver, fire, reply };
}

export const settle = () => new Promise((resolve) => setImmediate(resolve));
