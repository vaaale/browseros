"use client";
import { useEffect, useRef } from "react";
import { markWindowLoaded, subscribeOpens, type OpenParams } from "@/os/open-queue";

/** A built-in app's side of "hand an open to a running app" (086 FR-017): `cb` is
 *  called with each file or event handed to THIS window — `{ path, action, … }` or
 *  `{ event, handler }`, the launch contract — in order and once, starting with any
 *  that waited before the component mounted. An iframe app uses `__bos.onOpen`.
 *
 *  Only an app whose manifest sets `opensInRunningWindow` is handed opens; one that
 *  sets it and never calls this is reported. (A built-in's window counts as loaded
 *  once it mounts, so the report's clock runs.) */
export function useOnOpen(windowId: string, cb: (params: OpenParams) => void): void {
  // The latest callback, without resubscribing (a subscribe delivers the backlog).
  const latest = useRef(cb);
  useEffect(() => {
    latest.current = cb;
  });
  useEffect(() => {
    markWindowLoaded(windowId);
    return subscribeOpens(windowId, (params) => latest.current(params));
  }, [windowId]);
}
