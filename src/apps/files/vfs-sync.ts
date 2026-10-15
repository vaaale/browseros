"use client";
import { useEffect, useRef } from "react";

// The same-document refresh channel for cross-instance VFS changes (008).
//
// Every Files instance renders inline in the same document (Window.tsx), so a
// same-`window` CustomEvent dispatched by the operating (destination) instance
// is received by every other instance — no os-store change, no server event bus.
// This is the FR-016 / SC-006 "both views update without a manual refresh"
// mechanism, and per PD-4 / N-4 it is the SINGLE refresh trigger for all
// instances, including the one that made the change (which must not also
// self-refresh separately, or it would double-fetch).

export const VFS_CHANGED_EVENT = "bos:files:changed";

export interface VfsChangedDetail {
  /** The VFS paths created by the change (the NEW / MOVED rows). */
  affected: Set<string>;
  /** The destination folder the change landed in. */
  destCwd: string;
}

/** Broadcast a VFS change to every inline Files instance in this document. */
export function emitVfsChanged(detail: VfsChangedDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<VfsChangedDetail>(VFS_CHANGED_EVENT, { detail }));
}

/** Subscribe `handler` to VFS-change broadcasts for the component's lifetime.
 *  `handler` should re-fetch this instance's own folder and prune its selection.
 *  It is kept in a ref so the listener subscribes once and always calls the
 *  latest handler without re-binding on every render. */
export function useVfsChanged(handler: () => void): void {
  const handlerRef = useRef(handler);
  useEffect(() => {
    handlerRef.current = handler;
  }, [handler]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onEvent = () => handlerRef.current();
    window.addEventListener(VFS_CHANGED_EVENT, onEvent);
    return () => window.removeEventListener(VFS_CHANGED_EVENT, onEvent);
  }, []);
}
