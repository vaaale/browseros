// The integrations invoke route's contract, and the ONE lookup behind it.
//
//   npm run test:unit -- tests/integrations/invoke-route.test.ts
//
// POST /api/integrations/[id]/services/[serviceId]/invoke is a live API: the
// knowledge-base marketplace item's service calls it over HTTP
// (items/knowledge-base/services/lib/http-bridge.js). Its first BOS caller —
// the CopilotKit browser actions — is gone; the assistant's integration tools
// call the adapter in-process through `invokeAdapterMethodDirect`
// (src/lib/integrations/actions/invoke-server.ts).
//
// The route and invokeAdapterMethodDirect each carried their own copy of the
// service → adapter → method lookup, and only the route's answered with a
// code: a miss through the in-process path was a bare Error. One lookup now
// serves both, and a miss is an IntegrationError with the route's codes
// (unknown_service / no_adapter / unknown_method) on either path.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { POST } from "../../src/app/api/integrations/[id]/services/[serviceId]/invoke/route";
import { invokeAdapterMethodDirect } from "../../src/lib/integrations/actions/invoke-server";
import { registerIntegration, unregisterIntegration } from "../../src/lib/integrations/registry";
import { registerAdapter, unregisterAdapter } from "../../src/lib/integrations/actions/adapter-registry";
import { IntegrationError, IntegrationScopeError } from "../../src/lib/integrations/errors";
import type { ServiceAdapter } from "../../src/lib/integrations/adapters/base";
import type { IntegrationManifest } from "../../src/lib/integrations/types";

const INTEGRATION = "test-invoke";
const SERVICE = "svc";
const NO_ADAPTER = "bare";

const MANIFEST: IntegrationManifest = {
  id: INTEGRATION,
  name: "Test invoke",
  version: "0.0.0",
  description: "fixture",
  icon: "Plug",
  oauthConfig: { authorizationUrl: "https://example.invalid/auth", tokenUrl: "https://example.invalid/token", supportedScopes: [] },
  services: [
    { id: SERVICE, name: "Svc", description: "fixture", scopes: [], configSchema: {} },
    { id: NO_ADAPTER, name: "Bare", description: "registered without an adapter", scopes: [], configSchema: {} },
  ],
};

test.beforeEach(() => {
  registerIntegration(MANIFEST);
  registerAdapter(INTEGRATION, SERVICE, {
    createAdapter: () => ({}) as unknown as ServiceAdapter,
    methods: [
      { method: "echo", scope: "read", description: "", parameters: [], invoke: async (_a, args) => ({ echoed: args }) },
      {
        method: "guarded",
        scope: "write",
        description: "",
        parameters: [],
        invoke: async () => {
          throw new IntegrationScopeError("write", undefined, { integrationId: INTEGRATION });
        },
      },
    ],
  });
});

test.afterEach(() => {
  unregisterAdapter(INTEGRATION, SERVICE);
  unregisterIntegration(INTEGRATION);
});

async function invoke(service: string, body: unknown) {
  const req = new NextRequest(`http://bos.test/api/integrations/${INTEGRATION}/services/${service}/invoke`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
  const res = await POST(req, { params: Promise.resolve({ id: INTEGRATION, serviceId: service }) });
  return { status: res.status, body: (await res.json()) as { result?: unknown; error?: { code?: string; scope?: string } } };
}

test("a known method answers 200 with the adapter's result", async () => {
  expect(await invoke(SERVICE, { method: "echo", args: { q: 1 } })).toEqual({ status: 200, body: { result: { echoed: { q: 1 } } } });
});

test("a lookup miss answers 404 with a code naming what is missing", async () => {
  expect((await invoke("nope", { method: "echo" })).body.error?.code).toBe("unknown_service");
  expect((await invoke(NO_ADAPTER, { method: "echo" })).body.error?.code).toBe("no_adapter");
  const unknown = await invoke(SERVICE, { method: "nope" });
  expect(unknown.status).toBe(404);
  expect(unknown.body.error?.code).toBe("unknown_method");
});

test("a request without a method is a 400", async () => {
  const res = await invoke(SERVICE, { args: {} });
  expect(res.status).toBe(400);
  expect(res.body.error?.code).toBe("bad_request");
});

test("a scope error answers 403 naming the scope", async () => {
  const res = await invoke(SERVICE, { method: "guarded" });
  expect(res.status).toBe(403);
  expect(res.body.error).toMatchObject({ code: "scope_disabled", scope: "write" });
});

test("the in-process invoke reports a lookup miss with the same codes as the route", async () => {
  const miss = (serviceId: string, method: string) =>
    invokeAdapterMethodDirect({ integrationId: INTEGRATION, serviceId, method, args: {} }).then(
      () => undefined,
      (err: unknown) => err,
    );
  for (const [serviceId, method, code] of [
    ["nope", "echo", "unknown_service"],
    [NO_ADAPTER, "echo", "no_adapter"],
    [SERVICE, "nope", "unknown_method"],
  ] as const) {
    const err = await miss(serviceId, method);
    expect(err).toBeInstanceOf(IntegrationError);
    expect((err as IntegrationError).code).toBe(code);
  }
});
