// `services:read` reaches the app's OWN item's service — not every service.
//
//   npm run test:unit -- tests/apps/services-own-item.test.ts
//
// The reproduction. An app granted `services:read` (so that it can reach its
// own service — Terminal's shell, Workflows' engine) could name ANY service:
//
//   await window.__bos.services.getConfig("some-other-service")  // every config file, unredacted
//   await window.__bos.services.call("some-other-service", "/admin", { method: "POST" })
//   window.__bos.services.connect("terminal")                    // another item's shell
//
// broker-dispatch.ts passed `params.id` straight into
// `/api/services/<id>/config` and the service's own URL, and the socket broker
// opened a socket to whatever id it was given — from the trusted parent frame,
// same-origin, so nothing further refused it. The `plugin` capability already
// follows the rule this one lacked: an app reaches only its own item
// (plugin-broker.ts, `assertOwnItem`). An item's service id is its item id, as
// an app's id is.
//
// Driven through the broker entry points IframeApp calls for these methods:
// `dispatch` and the service socket broker's `handle`.

import { test, expect } from "@playwright/test";
import { dispatch } from "../../src/components/apps/broker-dispatch";
import { ServiceSocketBroker, type ServiceSocketLike } from "../../src/components/apps/service-socket-broker";
import type { ServiceEndpointConfig } from "../../src/components/apps/service-endpoint";

const LOCATION = { protocol: "http:", host: "bos.test", hostname: "bos.test", origin: "http://bos.test" };
const CONFIG: ServiceEndpointConfig = { runtime: { port: 41000, host: "127.0.0.1" }, wsPath: "/__supervisor/services/x/ws", httpPath: "/__supervisor/services/x/" };

/** A fetch that records every URL and answers like a running service. */
function recordingFetch() {
  const urls: string[] = [];
  const fetch = async (input: string) => {
    urls.push(input);
    return Response.json(input.includes("/api/services/") ? { ...CONFIG, configFiles: [], service: { state: "running" } } : { ok: true });
  };
  return { urls, deps: { fetch, location: LOCATION } };
}

const CALLS: [string, Record<string, unknown>][] = [
  ["services:config", { id: "other-item" }],
  ["services:status", { id: "other-item" }],
  ["services:call", { id: "other-item", path: "admin", method: "POST", body: {} }],
];

for (const [method, params] of CALLS) {
  test(`${method} naming another item's service is refused by name, and nothing is fetched`, async () => {
    const { urls, deps } = recordingFetch();
    await expect(dispatch(method, params, "my-app", deps)).rejects.toThrow(/"my-app" may reach only its own service, not "other-item"/);
    expect(urls).toEqual([]);
  });
}

test("the app's own service is reached as before", async () => {
  const { urls, deps } = recordingFetch();
  await dispatch("services:config", { id: "my-app" }, "my-app", deps);
  await dispatch("services:status", { id: "my-app" }, "my-app", deps);
  await dispatch("services:call", { id: "my-app", path: "runs" }, "my-app", deps);
  expect(urls).toEqual([
    "/api/services/my-app/config",
    "/api/services/my-app",
    "/api/services/my-app/config",
    "http://bos.test/__supervisor/services/x/runs",
  ]);
});

function socketBroker() {
  const configRequests: string[] = [];
  const sockets: string[] = [];
  const broker = new ServiceSocketBroker({
    location: () => LOCATION,
    fetchConfig: async (id) => {
      configRequests.push(id);
      return CONFIG;
    },
    createSocket: (url) => {
      sockets.push(url);
      return { binaryType: "blob", readyState: 0, send() {}, close() {}, addEventListener() {} } as unknown as ServiceSocketLike;
    },
  });
  return { broker, configRequests, sockets };
}

test("services.connect to another item's service is refused by name, and no socket is opened", async () => {
  const { broker, configRequests, sockets } = socketBroker();
  const target = { appId: "my-app", windowId: "w1", push: () => {} };
  await expect(broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, target)).rejects.toThrow(
    /"my-app" may reach only its own service, not "terminal"/,
  );
  expect(configRequests).toEqual([]);
  expect(sockets).toEqual([]);
});

test("services.connect to the app's own service opens it", async () => {
  const { broker, sockets } = socketBroker();
  await broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, { appId: "terminal", windowId: "w1", push: () => {} });
  expect(sockets).toEqual(["ws://bos.test/__supervisor/services/x/ws"]);
});
