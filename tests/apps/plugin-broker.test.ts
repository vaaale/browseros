// An opaque-origin app calls its OWN item's plugin through the parent frame —
// JSON or bytes either way — and nothing else (spec 057 FR-019, AS7.1, AS7.3;
// design §3.10, M1, §8 row 28).
//
//   npm run test:unit -- tests/apps/plugin-broker.test.ts
//
// A marketplace app runs at an opaque origin: it cannot fetch BOS at all, so
// before 057 it could not reach its own plugin's routes (services:call is
// JSON-only and reaches a service, not a plugin). The parent frame performs the
// call. The app id comes from the parent (IframeApp's `appId`), never from the
// frame, and the URL is confined to `/api/plugin/<appId>/` on the RESOLVED URL —
// the parent's request is same-origin, so a path that escaped it would be BOS
// calling any of its own routes.

import { test, expect } from "@playwright/test";
import { PluginBroker } from "../../src/components/apps/plugin-broker";

const ORIGIN = "http://bos.test";

type Seen = { url: string; method: string; contentType: string | null; body: unknown };

/** A fake parent-frame fetch answering as a plugin route would. */
function plugin(answer: (url: URL) => Response = () => Response.json({ ok: true })) {
  const seen: Seen[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const body = init?.body instanceof Uint8Array || init?.body instanceof ArrayBuffer ? [...new Uint8Array(init.body as ArrayBuffer)] : init?.body;
    seen.push({ url: input, method: init?.method ?? "GET", contentType: headers.get("content-type"), body });
    return answer(new URL(input));
  };
  return { broker: new PluginBroker("role-play", { fetch, origin: ORIGIN }), seen };
}

const call = (broker: PluginBroker, params: Record<string, unknown>) => broker.handle("plugin:call", params);

test("a JSON call reaches the app's own plugin route, with its method and body, and answers its JSON", async () => {
  const { broker, seen } = plugin(() => Response.json({ saved: true }));
  const res = (await call(broker, { path: "/characters", method: "POST", body: { name: "Ada" } })) as { status: number; contentType: string; body: unknown };

  expect(seen).toEqual([{ url: `${ORIGIN}/api/plugin/role-play/characters`, method: "POST", contentType: "application/json", body: '{"name":"Ada"}' }]);
  expect(res).toEqual({ status: 200, contentType: "application/json", body: { saved: true } });
});

test("bytes go out as bytes and come back as bytes", async () => {
  const png = [137, 80, 78, 71];
  const { broker, seen } = plugin(() => new Response(new Uint8Array(png), { headers: { "content-type": "image/png" } }));
  const res = (await call(broker, { path: "cards/ada.png", method: "PUT", body: new Uint8Array(png), contentType: "image/png" })) as {
    contentType: string;
    body: ArrayBuffer;
  };

  expect(seen[0]).toMatchObject({ contentType: "image/png", body: png });
  expect(res.contentType).toBe("image/png");
  expect([...new Uint8Array(res.body)]).toEqual(png);
});

test("query values arrive encoded", async () => {
  const { broker, seen } = plugin();
  await call(broker, { path: "search", query: { q: "a&b c" } });
  expect(seen[0].url).toBe(`${ORIGIN}/api/plugin/role-play/search?q=a%26b+c`);
});

test("a refusal rejects with the plugin's own error", async () => {
  const { broker } = plugin(() => Response.json({ error: "no character named Bob" }, { status: 404 }));
  await expect(call(broker, { path: "characters/bob" })).rejects.toThrow("no character named Bob");
});

// Found by the user (2026-10-27): deleting a character in Role Play showed
// "Open the character: there is no character with id …" and "Open the
// studio: …" — its windows re-read the character on the library's change
// event, and the app could not tell "that is gone" (an expected answer once
// it is deleted) from a failure: the broker kept only the message. The
// SDK carries an error's NAME to the app (`errorName`); a 404 is named.
test("a 404 rejects named NotFoundError, so the app can tell \"it is gone\" from a failure; any other refusal is not", async () => {
  const gone = plugin(() => Response.json({ error: "there is no character with id \"c1\"" }, { status: 404 }));
  const err = (await call(gone.broker, { path: "character.get", query: { id: "c1" } }).then(() => null, (e: Error) => e)) as Error;
  expect(err.name).toBe("NotFoundError");
  expect(err.message).toBe('there is no character with id "c1"');
  const bad = plugin(() => Response.json({ error: "name is required" }, { status: 400 }));
  const other = (await call(bad.broker, { path: "character.save" }).then(() => null, (e: Error) => e)) as Error;
  expect(other.name).toBe("Error");
});

test("a call naming another item is refused, naming both", async () => {
  const { broker, seen } = plugin();
  await expect(call(broker, { path: "x", itemId: "knowledge-base" })).rejects.toThrow(/"role-play".*"knowledge-base"/);
  expect(seen).toEqual([]);
});

for (const escape of ["/%2e%2e/%2e%2e/apps", "/.%2e/x", "/%2E./x", "/a\\..\\..\\apps", "/%2f/x", "//evil.test/x", "../y", "?q", `${ORIGIN}/api/apps`]) {
  test(`${JSON.stringify(escape)} is refused before anything is fetched`, async () => {
    const { broker, seen } = plugin();
    await expect(call(broker, { path: escape })).rejects.toThrow(/outside its target/);
    expect(seen).toEqual([]);
  });
}
