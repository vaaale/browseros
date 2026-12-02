"use client";

import { useEffect, useRef, type RefObject } from "react";
import { useOSStore, useOSStoreApi } from "@/store/os-provider";
import { missingCapability } from "./capability-gate";
import type { AppCapability } from "@/os/types";
import { getBroker, isAssistantBrokerMethod, releaseBroker, retainBroker } from "./assistant-broker";
import { isServiceSocketMethod, serviceSocketBroker } from "./service-socket-broker";
import { getPluginBroker, isPluginBrokerMethod } from "./plugin-broker";
import { getVoiceBroker, isVoiceBrokerMethod } from "./voice-broker";
import type { AppProps } from "./types";
import { dispatch } from "./broker-dispatch";
import { openSettingsLink } from "./settings-link-broker";
import { handleWindowMethod, WINDOW_BROKER_METHODS, windowParamsMessage } from "./window-open-broker";
import { encodeWindowName, type WindowLaunch } from "@/os/window-open";
import { brokerReply } from "./broker-reply";
import { createOpenChannel, OPEN_BROKER_METHODS } from "./open-broker";
import { markWindowLoaded } from "@/os/open-queue";
import { storeSurfaceDeps, surfaceBroker } from "./surface-broker";
import { parseUrlOrNull } from "@/lib/safe-parse";
import { TRUSTED_APP_SANDBOX, UNTRUSTED_APP_SANDBOX } from "@/os/app-sandbox";

// Renders a runtime-installed app in a sandboxed iframe. If the app's manifest
// includes capability grants, a postMessage broker proxies allowed BOS API calls
// from the iframe to the real server APIs. Disallowed calls are rejected.

type BosMessage = {
  __bos_call: true;
  seq: number;
  method: string;
  params: Record<string, unknown>;
};

function isBosMessage(d: unknown): d is BosMessage {
  return (
    typeof d === "object" && d !== null &&
    (d as Record<string, unknown>).__bos_call === true &&
    typeof (d as Record<string, unknown>).seq === "number"
  );
}


/** 034-event-notification-system (R4/T041): deliver a UI-handler launch's
 *  event reference `{id, type, seq}` to an installed (iframe) app via URL
 *  query params — the one delivery mechanism that works uniformly for both
 *  same-origin and opaque-origin (marketplace) apps with no new broker
 *  protocol. The iframe reads `bosEvent`/`bosEventType`/`bosEventSeq`/
 *  `bosHandler` off `window.location.search` and fetches the full event via
 *  `GET /api/events/:id` (public read) if it needs more than the id/type.
 *  `bos*`-prefixed names avoid colliding with the app's own query params. */
function withEventParams(base: string, params: Record<string, unknown> | undefined): string {
  const event = params?.event as { id?: unknown; type?: unknown; seq?: unknown } | undefined;
  if (!event?.id || typeof window === "undefined") return base;
  // A base that is not a URL (it cannot carry params) is served as it is.
  const u = parseUrlOrNull(base, window.location.origin);
  if (!u) return base;
  u.searchParams.set("bosEvent", String(event.id));
  if (event.type != null) u.searchParams.set("bosEventType", String(event.type));
  if (event.seq != null) u.searchParams.set("bosEventSeq", String(event.seq));
  if (params?.handler != null) u.searchParams.set("bosHandler", String(params.handler));
  return `${u.pathname}${u.search}${u.hash}`;
}

/** 036-file-type-handlers: the file-opening counterpart to `withEventParams`.
 *  When an installed (iframe) app is launched as a file handler, the OS hands
 *  it the file through the URL — the only channel an iframe has, opaque-origin
 *  or not. Only `path`/`action` (plus `title` when the handler asked for it)
 *  travel: an iframe's `src` is always its own `manifest.url`, so the OS never
 *  supplies it a `url` (design.md ADR-3). The `bos*` prefix keeps these from
 *  ever shadowing query params the app defines itself. */
function withFileParams(base: string, params: Record<string, unknown> | undefined): string {
  const filePath = params?.path;
  const action = params?.action;
  // Both fields, not just `path`: `action` is set only by buildLaunchParams, so
  // requiring it distinguishes a real handler launch from an app that happens
  // to take a `path` param of its own.
  if (typeof filePath !== "string" || !filePath) return base;
  if (action !== "open" && action !== "edit") return base;
  if (typeof window === "undefined") return base;
  const u = parseUrlOrNull(base, window.location.origin);
  if (!u) return base;
  u.searchParams.set("bosFilePath", filePath);
  u.searchParams.set("bosFileAction", action);
  if (typeof params?.title === "string" && params.title) u.searchParams.set("bosFileTitle", params.title);
  return `${u.pathname}${u.search}${u.hash}`;
}

/** `launch`: the window's launch state when an app opened it of itself (069)
 *  — kept apart from `params`, which are BOS's own (FR-004). */
export function IframeApp({ windowId, appId, params, launch, frameRef, allow }: AppProps & {
  launch?: WindowLaunch;
  frameRef?: RefObject<HTMLIFrameElement | null>;
  allow?: string;
}) {
  const url = withFileParams(
    withEventParams(typeof params?.url === "string" ? params.url : "about:blank", params),
    params,
  );
  const capabilities = params?.capabilities as AppCapability[] | undefined;
  const capSet = new Set<AppCapability>(capabilities ?? []);
  const ownFrameRef = useRef<HTMLIFrameElement>(null);
  const iframeRef = frameRef ?? ownFrameRef;
  const setTitle = useOSStore((s) => s.setTitle);
  const launchApp = useOSStore((s) => s.launch);
  const launchKeyed = useOSStore((s) => s.launchKeyed);
  const storeApi = useOSStoreApi();
  const appName = useOSStore((s) => s.apps.find((a) => a.id === appId)?.name);
  // Read at call time by the message handler, whose effect does not re-run
  // when the name arrives.
  const appNameRef = useRef(appName);
  useEffect(() => {
    appNameRef.current = appName;
  }, [appName]);

  // 069: this window's launch state, read at call time by `window:state` …
  const launchRef = useRef(launch);
  useEffect(() => {
    launchRef.current = launch;
  }, [launch]);
  // … and, when a reuse gives it newer params, pushed into the frame — its
  // `src` never changes with them, so nothing reloads (FR-005). The target is
  // resolved now, not captured: a reload of the frame has a new contentWindow.
  const launchSeq = launch?.seq;
  useEffect(() => {
    const current = launchRef.current;
    if (!current) return;
    iframeRef.current?.contentWindow?.postMessage(windowParamsMessage(current), "*");
  }, [launchSeq, iframeRef]);

  // Untrusted marketplace apps run in an OPAQUE-ORIGIN sandbox (028): dropping
  // allow-same-origin gives the frame a unique throwaway origin, so it cannot
  // reach BOS's origin — the postMessage broker (below) is its only channel, and
  // the SDK's localStorage shim (which activates precisely because native
  // storage is unavailable in an opaque origin) backs storage via that broker.
  // Trusted local/first-party apps keep the same-origin path.
  const untrusted = params?.origin === "marketplace";
  // The tokens are the ones the server sends with the page itself
  // (`itemPageHeaders`), so the frame and the page cannot disagree.
  const sandbox = untrusted ? UNTRUSTED_APP_SANDBOX : TRUSTED_APP_SANDBOX;

  // Assistant broker refcount (040). Deliberately its OWN effect keyed only on
  // [appId, windowId]: the message-listener effect below re-runs whenever the
  // capability set changes, and doing the refcount there would tear the app's
  // last-window broker down — killing an in-flight run's tail — the moment the
  // user toggled a permission. Keeping them separate is what makes the spec's
  // "capability revoked mid-run" case behave: in-flight deliveries continue
  // (the run is server-owned) while new calls reject at the gate.
  useEffect(() => {
    retainBroker(appId);
    return () => releaseBroker(appId, windowId);
  }, [appId, windowId]);

  // Opens handed to this window while it runs (086 FR-017): the frame says
  // `open:ready` when its page registers `__bos.onOpen`, and everything queued for the
  // window is pushed to it. The push target is resolved at call time — a reload keeps
  // the element but gets a new contentWindow.
  const openChannel = useRef<ReturnType<typeof createOpenChannel> | null>(null);
  useEffect(() => {
    const channel = createOpenChannel(windowId, (message) => iframeRef.current?.contentWindow?.postMessage(message, "*"));
    openChannel.current = channel;
    return () => {
      channel.dispose();
      openChannel.current = null;
    };
  }, [windowId, iframeRef]);

  // A window's service sockets live exactly as long as the window — keyed on
  // the same [windowId] as the refcount above, for the same reason: a
  // capability toggle re-runs the listener effect and must not drop them.
  useEffect(() => () => serviceSocketBroker().closeWindow(windowId), [windowId]);

  // Its plugin-event subscription too (057): the app's tail stops with its last
  // subscribed window.
  useEffect(() => () => getPluginBroker(appId).detachWindow(windowId), [appId, windowId]);

  // And its speech-state subscription (061). The speech itself goes on: it
  // belongs to the desktop, not to this window.
  useEffect(() => () => getVoiceBroker(appId).detachWindow(windowId), [appId, windowId]);

  // And the surfaces it asked for (Workflows US24): they stay open with the
  // user's input, waiting for a window of this app to ask for them again.
  useEffect(() => () => surfaceBroker().windowClosed(windowId), [windowId]);

  useEffect(() => {
    // Always register the listener, even with zero grants — an app that
    // calls window.__bos before checking what's granted (Terminal does, to
    // read its own service's port) needs an immediate "not granted"
    // rejection. Skipping registration when capSet is empty used to leave
    // such a call with no responder at all, hanging its promise forever
    // instead of rejecting (indistinguishable in the UI from "still loading").
    function handleMessage(e: MessageEvent) {
      const iframe = iframeRef.current;
      if (!iframe || e.source !== iframe.contentWindow) return;
      if (!isBosMessage(e.data)) return;

      const { seq, method, params: msgParams } = e.data;
      // Every broker's answer in the one shape (broker-reply.ts): a rejection
      // keeps its error's NAME, so an app can tell why (067 ADR-10).
      const respond = (result: unknown) => iframe.contentWindow?.postMessage(brokerReply(seq, { result }), "*");
      const fail = (error: Error | string) => iframe.contentWindow?.postMessage(brokerReply(seq, { error }), "*");

      const missing = missingCapability(method, msgParams as Record<string, unknown> | undefined, capSet);
      if (missing) {
        fail(`Capability "${missing}" not granted`);
        return;
      }

      if (OPEN_BROKER_METHODS.has(method)) {
        if (method === "open:ready") openChannel.current?.ready();
        else openChannel.current?.release();
        respond({ ok: true });
        return;
      }

      if (method === "window:title" && windowId) {
        setTitle(windowId, String(msgParams.title ?? ""));
        respond({ ok: true });
        return;
      }

      // 069: an app opens — or brings forward — a window of ITSELF, and a
      // keyed window's frame asks its own launch state. Both need the store;
      // the app is the one this frame was rendered for, the opener this window.
      if (WINDOW_BROKER_METHODS.has(method)) {
        try {
          respond(
            handleWindowMethod(method, msgParams, {
              launchKeyed: (req) => launchKeyed(appId, req, windowId),
              launch: () => launchRef.current,
            }),
          );
        } catch (err) {
          fail(err instanceof Error ? err : String(err));
        }
        return;
      }

      // 068: open Settings at a page — judged by the server first, so a page
      // that does not exist is refused by name and nothing opens. It needs the
      // OS store's `launch` (Settings is a singleton: an open one comes forward).
      if (method === "settings:open") {
        openSettingsLink(msgParams, { fetch: (input, init) => fetch(input, init), launch: (id, p) => launchApp(id, p) })
          .then((result) => respond(result))
          .catch((err: Error) => fail(err));
        return;
      }

      // Workflows US24: an A2UI surface shown by BOS in a window of its own,
      // named for this app (the app's name from the OS, never the frame's).
      // The answer comes when the user submits — or closes it — so it may be
      // days away.
      // A reload of the frame: its page's calls are gone, so its surfaces
      // wait for the reloaded page to ask again.
      if (method === "surface:release") {
        surfaceBroker().openerGone(windowId);
        respond({ ok: true });
        return;
      }
      if (method === "surface:open") {
        surfaceBroker()
          .open(appId, appNameRef.current ?? appId, msgParams, windowId, storeSurfaceDeps(storeApi.getState))
          .then((result) => respond(result))
          .catch((err: Error) => fail(err));
        return;
      }

      // 040-assistant-broker-capability: assistant methods are stateful (a live
      // per-run NDJSON tail + an event buffer that survives an iframe reload),
      // so they go to the app's module-level broker instead of dispatch(). The
      // push target is resolved LAZILY from the ref: an iframe reload keeps the
      // same element but gets a brand-new contentWindow, and a captured stale
      // one would silently swallow every event afterwards.
      if (isAssistantBrokerMethod(method)) {
        getBroker(appId)
          .handle(method, msgParams, {
            windowId,
            push: (message) => iframeRef.current?.contentWindow?.postMessage(message, "*"),
          })
          .then((result) => respond(result))
          .catch((err: Error) => fail(err));
        return;
      }

      // Service sockets are stateful too (a live connection per socket), and
      // their events are pushed unsolicited, so they get the same lazy push.
      if (isServiceSocketMethod(method)) {
        serviceSocketBroker()
          .handle(method, msgParams, {
            appId,
            windowId,
            push: (message) => iframeRef.current?.contentWindow?.postMessage(message, "*"),
          })
          .then((result) => respond(result))
          .catch((err: Error) => fail(err));
        return;
      }

      // 057: the app's own plugin. The app id is the PARENT's, never the frame's.
      // Its events are pushed unsolicited, so they get the same lazy push.
      if (isPluginBrokerMethod(method)) {
        getPluginBroker(appId)
          .handle(method, msgParams, {
            windowId,
            push: (message) => iframeRef.current?.contentWindow?.postMessage(message, "*"),
          })
          .then((result) => respond(result))
          .catch((err: Error) => fail(err));
        return;
      }

      // 061: the app's own speech, and the one voice output setting. Its state
      // is pushed unsolicited, so it gets the same lazy push.
      if (isVoiceBrokerMethod(method)) {
        getVoiceBroker(appId)
          .handle(method, msgParams, {
            windowId,
            // The installed app's name, from the OS — what the recording pill
            // names (067). Never one the frame supplies.
            appName: appNameRef.current,
            push: (message) => iframeRef.current?.contentWindow?.postMessage(message, "*"),
          })
          .then((result) => respond(result))
          .catch((err: Error) => fail(err));
        return;
      }

      dispatch(method, msgParams, appId, { fetch: (input, init) => fetch(input, init), location: window.location })
        .then((result) => respond(result))
        .catch((err: Error) => fail(err));
    }

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appId, windowId, iframeRef, capabilities?.join(",")]);

  return (
    <iframe
      ref={iframeRef}
      src={url}
      className="h-full w-full border-0 bg-black"
      sandbox={sandbox}
      allow={allow}
      // 069 (design ADR-5): a keyed window's launch state, readable by the
      // frame before it draws and kept by it across its reloads.
      name={launch ? encodeWindowName(launch) : undefined}
      title={`App: ${appId}`}
      // 086: once the page has loaded, an open it does not take is the app's fault —
      // the open queue starts its clock (and a reload starts it again).
      onLoad={() => markWindowLoaded(windowId)}
    />
  );
}
