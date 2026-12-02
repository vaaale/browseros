// A broker call built from an app's input reaches its own target and nothing
// else — judged on the URL the browser will actually fetch (spec 057 FR-019;
// design fact 12, §3.10 "One URL-confinement rule", ADR-11, M1, §8 rows 28 and
// 42).
//
//   npm run test:unit -- tests/apps/services-call-confinement.test.ts
//
// The broker runs in the trusted PARENT frame, on BOS's own origin, so any URL
// an app can steer it to is BOS calling itself: the same-origin guard passes it.
// `services:call` built its URL as `new URL(subpath, base)` with no check
// (IframeApp.tsx). Under the Supervisor the base is
// `/__supervisor/services/<id>/`, and `../../../api/marketplace` resolves to
// `/api/marketplace` — so an opaque-origin app could have installed a
// marketplace item with `trust: true` and skipped the consent. A check on the
// raw text would not do: WHATWG URL parsing treats `%2e%2e`, `.%2e` and `%2E.`
// as `..`.

import { test, expect } from "@playwright/test";
import { dispatch } from "../../src/components/apps/broker-dispatch";
import { confineUrl } from "../../src/components/apps/confine-url";

const ORIGIN = "http://bos.test";
const LOCATION = { protocol: "http:", host: "bos.test", hostname: "bos.test", origin: ORIGIN };

/** A fake parent-frame fetch: answers the service's config, records the rest. */
function fakeFetch(config: { runtime: { port: number; host: string } | null; wsPath: string | null; httpPath: string | null }) {
  const calls: string[] = [];
  const fetch = async (input: string): Promise<Response> => {
    const url = new URL(input, ORIGIN).toString();
    if (url.endsWith("/config")) return Response.json(config);
    calls.push(url);
    return Response.json({ ok: true });
  };
  return { fetch, calls };
}

const SUPERVISED = { runtime: { port: 4000, host: "localhost" }, wsPath: "/__supervisor/services/term/ws", httpPath: "/__supervisor/services/term/" };
const DIRECT = { runtime: { port: 4000, host: "localhost" }, wsPath: null, httpPath: null };

const call = (deps: ReturnType<typeof fakeFetch>, path: string) =>
  dispatch("services:call", { id: "term", path }, "term", { fetch: deps.fetch, location: LOCATION });

test.describe("services:call stays inside the app's service", () => {
  for (const escape of ["../../../api/marketplace", "%2e%2e/%2e%2e/%2e%2e/api/apps", "/.%2e/.%2e/.%2e/api/apps", "..\\..\\..\\api\\apps"]) {
    test(`under the Supervisor, ${JSON.stringify(escape)} is refused`, async () => {
      const deps = fakeFetch(SUPERVISED);
      await expect(call(deps, escape)).rejects.toThrow(/outside/);
      expect(deps.calls).toEqual([]);
    });
  }

  test("without a Supervisor, an absolute same-origin URL is refused", async () => {
    const deps = fakeFetch(DIRECT);
    await expect(call(deps, `${ORIGIN}/api/apps`)).rejects.toThrow(/outside|absolute/);
    expect(deps.calls).toEqual([]);
  });

  test("a path inside it is fetched at the service's base", async () => {
    const supervised = fakeFetch(SUPERVISED);
    await call(supervised, "api/list");
    expect(supervised.calls).toEqual([`${ORIGIN}/__supervisor/services/term/api/list`]);

    const direct = fakeFetch(DIRECT);
    await call(direct, "/api/list");
    expect(direct.calls).toEqual(["http://bos.test:4000/api/list"]);
  });
});

test.describe("confineUrl — the one rule", () => {
  const BASE = `${ORIGIN}/api/plugin/roleplay/`;

  test("an ordinary path resolves under the base, its segments encoded, its query appended", () => {
    expect(confineUrl(BASE, "/cards/a b.png", { tag: "x&y" }).toString()).toBe(`${ORIGIN}/api/plugin/roleplay/cards/a%20b.png?tag=x%26y`);
    expect(confineUrl(BASE, "state").toString()).toBe(`${ORIGIN}/api/plugin/roleplay/state`);
  });

  for (const bad of ["/%2e%2e/%2e%2e/apps", "/.%2e/x", "/%2E./x", "/a\\..\\..\\apps", "/%2f/x", "//evil.test/x", "../y", "/x?q=1", "/x#f", `${ORIGIN}/api/apps`, "http://evil.test/x", "/x%00y", "/%zz"]) {
    test(`${JSON.stringify(bad)} is refused, naming the path`, () => {
      expect(() => confineUrl(BASE, bad)).toThrow(bad.length > 40 ? /./ : new RegExp(bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    });
  }
});
