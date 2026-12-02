import { subscribeOpens, type OpenParams } from "@/os/open-queue";

// 086 ADR-6, the iframe side of "hand an open to a running app". A frame that
// registers `__bos.onOpen` says `open:ready`; from then the parent pushes it every open
// queued for its window (the backlog first, in order) as a `__bos_open` message — the
// same kind of push as `__bos_window_params` (069). A reloading frame says
// `open:release`, and opens queue again until the next page is ready. No capability:
// handing an app a path grants nothing — it still needs `fs:read` to read it.
// Framework-free; IframeApp wires it.

export const OPEN_BROKER_METHODS: ReadonlySet<string> = new Set(["open:ready", "open:release"]);

export interface OpenMessage {
  __bos_open: true;
  params: OpenParams;
}

export function createOpenChannel(windowId: string, post: (message: OpenMessage) => void) {
  let off: (() => void) | null = null;
  const release = () => {
    off?.();
    off = null;
  };
  return {
    /** The frame can take opens: deliver the backlog, then each as it comes. Idempotent. */
    ready() {
      if (off) return;
      off = subscribeOpens(windowId, (params) => post({ __bos_open: true, params }));
    },
    /** The frame is going away (a reload): opens wait for the next page. */
    release,
    /** The window closed. */
    dispose: release,
  };
}
