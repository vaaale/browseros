"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createSaveQueue, type SaveQueue } from "@/lib/save-queue";

export type AutoSaveStatus = "idle" | "saving" | "saved" | "error";

export interface UseAutoSaveOptions<P = unknown> {
  /** How long the "saved" state persists before reverting to "idle". Default 2000ms. */
  savedDelayMs?: number;
  /** Which thing a patch changes, when patches name one — see SaveQueueOptions. */
  keyOf?: (patch: P) => string;
}

export interface UseAutoSaveResult<P> {
  status: AutoSaveStatus;
  error: Error | null;
  /**
   * Queue a save. At most one request is in flight at a time; what is saved
   * meanwhile waits as one follow-up write — field patches (plain objects)
   * merged, any other value replacing the waiting one.
   */
  save: (patch: P) => void;
}

/**
 * Reusable auto-save hook for settings forms. Callers decide when to trigger:
 * `onBlur={() => save(value)}` for text inputs, `onChange={() => save(next)}`
 * for checkboxes. Exposes a status the AutoSaveStatus component can render.
 */
export function useAutoSave<P>(
  onSave: (patch: P) => Promise<unknown>,
  options: UseAutoSaveOptions<P> = {},
): UseAutoSaveResult<P> {
  const { savedDelayMs = 2000, keyOf } = options;

  const [status, setStatus] = useState<AutoSaveStatus>("idle");
  const [error, setError] = useState<Error | null>(null);

  // Latest onSave without retriggering effects.
  const onSaveRef = useRef(onSave);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    onSaveRef.current = onSave;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  // The queue (src/lib/save-queue.ts) keeps saving after an unmount — closing
  // the tab mid-save must not drop the edit — and only the report stops.
  // Made on the first save, so no ref is touched during render.
  const queueRef = useRef<SaveQueue<P> | null>(null);
  const save = useCallback(
    (patch: P) => {
      queueRef.current ??= createSaveQueue<P>(
        async (next) => {
          await onSaveRef.current(next);
        },
        ({ saving, error: failure }) => {
          if (!mountedRef.current) return;
          if (savedTimerRef.current) {
            clearTimeout(savedTimerRef.current);
            savedTimerRef.current = null;
          }
          if (saving) return setStatus("saving");
          if (failure) {
            setStatus("error");
            setError(failure);
            return;
          }
          setError(null);
          setStatus("saved");
          savedTimerRef.current = setTimeout(() => {
            if (mountedRef.current) setStatus("idle");
          }, savedDelayMs);
        },
        { keyOf },
      );
      queueRef.current.save(patch);
    },
    [savedDelayMs, keyOf],
  );

  return { status, error, save };
}
