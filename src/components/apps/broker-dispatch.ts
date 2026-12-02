// The broker's STATELESS calls — request in, one answer out — performed in the
// trusted parent frame on behalf of an app's iframe (IframeApp.tsx). Moved out
// of IframeApp (057) so the calls are testable without a browser: `fetch` and
// the page location are passed in.
//
// The stateful methods (assistant runs, service sockets, an app's own plugin)
// live in their brokers beside this one.

import { serviceHttpBase, type ServiceEndpointConfig, type PageLocation } from "./service-endpoint";
import { confineUrl } from "./confine-url";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { responseError } from "@/lib/http/response-error";
import { ownServiceId } from "./own-service";

export interface BrokerDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  location: PageLocation;
}

/** The parsed JSON of a call the server accepted; a refused one rejects with
 *  the server's reason (057 FR-022) — never resolves as if it had worked. */
async function okJson(method: string, res: Response): Promise<Record<string, unknown>> {
  if (!res.ok) throw new Error(`${method} failed (HTTP ${res.status}): ${await responseError(res)}`);
  return (await res.json()) as Record<string, unknown>;
}

export async function dispatch(
  method: string,
  params: Record<string, unknown>,
  appId: string,
  deps: BrokerDeps,
): Promise<unknown> {
  const { fetch } = deps;
  const call = async (url: string, init?: RequestInit) => okJson(method, await fetch(url, init));
  switch (method) {
    case "fs:list":
      return (await call(`/api/fs?op=list&path=${encodeURIComponent(String(params.path ?? "/"))}`)).entries;
    case "fs:read":
      return (await call(`/api/fs?op=read&path=${encodeURIComponent(String(params.path ?? "/"))}`)).content;
    case "fs:write":
      return call("/api/fs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "write", path: params.path, content: params.content }),
      });
    case "fs:delete":
      return call("/api/fs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "delete", path: params.path }),
      });
    case "settings:get":
      return (await call("/api/settings")).settings;
    case "services:config":
      // Read-only: config values + runtime state (e.g. bound port) of the
      // app's OWN item's service (`ownServiceId` — another item's is refused
      // by name: its config files are its own, secrets included). This is the
      // ONLY channel an opaque-origin app has to reach /api/services/* (see
      // docs/dev/apps/services.md) — that route has no CORS headers on purpose,
      // so a direct fetch() from the sandboxed iframe fails with a network
      // error; this call runs here, in the trusted parent frame, and relays
      // the result back over postMessage.
      return call(`/api/services/${encodeURIComponent(ownServiceId(method, params, appId))}/config`);
    case "services:status":
      // Read-only: `{ service: { state, boundPort, ... } }` of the app's own
      // service — the status-check counterpart to services:config (a
      // service's own bundled app polling "is it up?").
      return call(`/api/services/${encodeURIComponent(ownServiceId(method, params, appId))}`);
    case "services:call": {
      // The ONLY channel an opaque-origin app has to actually INVOKE a
      // service's own REST bridge (list/create/run/... — not just read its
      // config): resolve the same wsPath/httpPath-if-present-else-direct-port
      // base services:config exposes, then perform the real request HERE, in
      // the trusted same-origin parent frame, and relay the parsed JSON body
      // back over postMessage (docs/dev/apps/services.md §11/§14).
      const id = ownServiceId("services:call", params, appId);
      const subpath = String(params.path ?? "");
      const config = (await call(`/api/services/${encodeURIComponent(id)}/config`)) as unknown as ServiceEndpointConfig;
      const base = serviceHttpBase(id, config, deps.location);
      const url = confineUrl(base, subpath).toString();
      const method = params.method ? String(params.method) : "GET";
      const hasBody = params.body !== undefined;
      const res = await fetch(url, {
        method,
        headers: hasBody ? { "Content-Type": "application/json" } : undefined,
        body: hasBody ? JSON.stringify(params.body) : undefined,
      });
      // A body that is not JSON answers as null (a service's own API may reply
      // with an empty body); its error, when there is one, is the service's.
      const body = parseJsonOrUndefined(await res.text()) ?? null;
      if (!res.ok) throw new Error((body && (body as { error?: string }).error) || `${method} ${subpath}: HTTP ${res.status}`);
      return body;
    }
    case "notify":
      // Lightweight: post a notification message back to the iframe for display.
      // A full notification system would hook into OS-level toasts.
      return { ok: true, message: params.message };
    case "storage:get":
    case "storage:set":
    case "storage:remove":
    case "storage:keys":
      // Per-app persistent KV (028). The app id comes from the PARENT (trusted
      // BOS code), never the iframe, so an app can't reach another's namespace.
      return (
        await call("/api/app-storage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            app: appId,
            op: method.slice("storage:".length),
            key: params.key,
            value: params.value,
          }),
        })
      ).result;
    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

