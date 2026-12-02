// /api/plugins says what is wrong with a request, as a 400 (spec 057 G-3;
// design §3.6 "The route", §8 row 18).
//
//   npm run test:unit -- tests/assistant/plugins-route-bodies.test.ts
//
// `await req.json()` inside the route's catch-all: a body that was not JSON came
// back as a 500 with the parser's message, and nothing checked a field's type —
// `{active: "yes"}` switched a set on, `{order: "first"}` reached the splice.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { PATCH, PUT } from "../../src/app/api/plugins/route";
import { registerPlugin, unregisterPlugin, readPluginsConfig } from "../../src/lib/plugins/registry";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("plugins-route-bodies");
  registerPlugin({ manifest: { id: "bodies-probe", name: "p", version: "0.0.0", type: "server-plugin", provides: [] }, hooks: {} });
});
test.afterEach(async () => {
  await unregisterPlugin("bodies-probe");
  await env.cleanup();
});

const raw = (method: string, body: string) => new NextRequest("http://bos.test/api/plugins", { method, body, headers: { "content-type": "application/json" } });

for (const [method, handler] of [["PATCH", PATCH], ["PUT", PUT]] as const) {
  test(`${method} with a body that is not JSON is a 400 that says so`, async () => {
    const res = await handler(raw(method, "{not json"));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/invalid JSON body/);
  });
}

const WRONG: Array<[string, unknown, RegExp]> = [
  ["PATCH", { pluginId: 7 }, /pluginId/],
  ["PATCH", { pluginId: "bodies-probe", active: "yes" }, /active/],
  ["PATCH", { pluginId: "bodies-probe", order: "first" }, /order/],
  ["PATCH", { pluginId: "bodies-probe", order: -1 }, /order/],
  ["PATCH", { pluginId: "bodies-probe", order: 1.5 }, /order/],
  ["PATCH", { pluginId: "bodies-probe", config: [1, 2] }, /config/],
  ["PUT", { orderedIds: "a,b" }, /orderedIds/],
  ["PUT", { orderedIds: ["a", 2] }, /orderedIds/],
];

for (const [method, body, field] of WRONG) {
  test(`${method} ${JSON.stringify(body)} is a 400 naming the field, and changes nothing`, async () => {
    const before = await readPluginsConfig();
    const res = await (method === "PATCH" ? PATCH : PUT)(raw(method, JSON.stringify(body)));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(field);
    expect(await readPluginsConfig()).toEqual(before);
  });
}
