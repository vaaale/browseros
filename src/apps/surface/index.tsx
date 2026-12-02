"use client";

// The window an A2UI surface is shown in for an installed app (Workflows
// US24, FR-102 – FR-104; design §34.5). The app asked through
// `__bos.surface.open`; the surface broker holds the request, and this window
// renders it with BOS's own catalog and hands back what the user submits.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { A2UIProvider, A2UIRenderer, useA2UI } from "@copilotkit/a2ui-renderer";
import type { AppProps } from "@/components/apps/types";
import { useOSStoreApi } from "@/store/os-provider";
import { bosA2UICatalog } from "@/components/a2ui/catalog";
import { applySurfaceAction, type A2UIActionMessage } from "@/lib/a2ui/surface-actions";
import { surfaceBroker, type SurfaceView } from "@/components/apps/surface-broker";
import { surfaceChrome, surfaceMessages } from "./model";

type PushOps = (operations: Record<string, unknown>[]) => void;
type Submit = (context: Record<string, unknown>) => void;

/** The broker's view of `entryId`, kept current. */
function useSurfaceView(entryId: string): SurfaceView | undefined {
  const subscribe = useCallback((onChange: () => void) => surfaceBroker().subscribe(entryId, onChange), [entryId]);
  const snapshot = useCallback(() => surfaceBroker().get(entryId), [entryId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

function SurfaceBody({
  entryId,
  view,
  pushOpsRef,
  submitRef,
  valuesRef,
}: {
  entryId: string;
  view: SurfaceView;
  pushOpsRef: React.MutableRefObject<PushOps | null>;
  submitRef: React.MutableRefObject<Submit | null>;
  valuesRef: React.MutableRefObject<(() => unknown) | null>;
}) {
  const { processMessages, getSurface, clearSurfaces } = useA2UI();
  const chrome = surfaceChrome(view);
  const [error, setError] = useState<string | null>(null);

  // A new version is a new surface: the user's input on the old one goes.
  // The same version (the app asked again for the same thing) keeps it — and
  // a window shown again after being minimised gets back its draft.
  //
  // The input is followed as the user enters it, not read at unmount: by then
  // the provider has torn the surface down, and a minimised window's draft
  // came back empty (found by e2e/workflows-ui-surface.spec.ts).
  useEffect(() => {
    clearSurfaces();
    processMessages(surfaceMessages(view));
    const model = getSurface(chrome.surfaceId)?.dataModel;
    let latest: unknown = model?.get("/");
    valuesRef.current = () => latest;
    const sub = model?.subscribe("/", () => {
      latest = model.get("/");
    });
    return () => sub?.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.version]);

  const submit = useCallback(
    (context: Record<string, unknown>) => {
      const values = getSurface(chrome.surfaceId)?.dataModel.get("/") ?? {};
      try {
        surfaceBroker().submit(entryId, { values, context });
      } catch (err) {
        // Refused by name — the app that asked has closed, or the surface is
        // gone: say so here, where the user pressed Send.
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [entryId, getSurface, chrome.surfaceId],
  );
  useEffect(() => {
    pushOpsRef.current = processMessages;
    submitRef.current = submit;
  }, [processMessages, submit, pushOpsRef, submitRef]);

  const notice = chrome.notice ?? error;
  return (
    <div className="flex h-full flex-col text-sm" data-theme="dark">
      <header className="shrink-0 border-b border-white/10 px-4 py-2 text-xs text-white/45">{chrome.askedBy}</header>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <A2UIRenderer surfaceId={chrome.surfaceId} className="min-h-full" fallback={<p className="text-xs text-white/40">Loading…</p>} />
      </div>
      {(chrome.footerSubmit || notice) && (
        <footer className="flex shrink-0 items-center gap-3 border-t border-white/10 px-4 py-2">
          {notice && <p className="flex-1 text-xs text-amber-300/90">{notice}</p>}
          {chrome.footerSubmit && (
            <button
              type="button"
              disabled={!chrome.canSubmit}
              onClick={() => submit({})}
              className="ml-auto rounded-md bg-sky-500/80 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Send
            </button>
          )}
        </footer>
      )}
    </div>
  );
}

export default function SurfaceApp({ windowId, params }: AppProps) {
  const entryId = typeof params?.entryId === "string" ? params.entryId : "";
  const view = useSurfaceView(entryId);
  const pushOpsRef = useRef<PushOps | null>(null);
  const submitRef = useRef<Submit | null>(null);

  const valuesRef = useRef<(() => unknown) | null>(null);
  const storeApi = useOSStoreApi();

  // Unmounted: either this window CLOSED — the user's "no", so the app's call
  // rejects SurfaceClosedError (after a submit the entry is already gone) — or
  // it was MINIMISED, which BOS also unmounts: then the surface waits, and the
  // user's input is kept for when it is shown again.
  useEffect(
    () => () => {
      const broker = surfaceBroker();
      const stillOpen = storeApi.getState().windows.some((w) => w.id === windowId);
      if (!stillOpen) return broker.windowClosed(windowId);
      if (!broker.get(entryId)) return;
      broker.keepDraft(entryId, valuesRef.current?.());
    },
    [windowId, entryId, storeApi],
  );

  const onAction = useCallback((message: A2UIActionMessage) => {
    const handled = applySurfaceAction(message, {
      pushOps: (ops) => pushOpsRef.current?.(ops),
      openUrl: (url) => window.open(url, "_blank", "noopener,noreferrer"),
      refuse: (reason) => {
        void import("@/lib/logging/client/browser-logger").then(({ clog }) => clog("warn", "surface.action", reason));
      },
      submit: (context) => submitRef.current?.(context),
    });
    if (!handled && message?.userAction?.name) {
      void import("@/lib/logging/client/browser-logger").then(({ clog }) =>
        clog("debug", "surface.action", "unhandled surface action", { name: message.userAction?.name }),
      );
    }
  }, []);

  if (!view) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-white/45">
        This surface is no longer waiting for an answer — open it again from the app that showed it.
      </div>
    );
  }
  return (
    <A2UIProvider catalog={bosA2UICatalog} onAction={onAction}>
      <SurfaceBody entryId={entryId} view={view} pushOpsRef={pushOpsRef} submitRef={submitRef} valuesRef={valuesRef} />
    </A2UIProvider>
  );
}
