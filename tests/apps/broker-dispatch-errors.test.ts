// An app's broker call that the server refuses rejects with the server's
// reason — it never resolves as if it had worked (spec 057 FR-022; design
// §3.10, §8 row 32).
//
//   npm run test:unit -- tests/apps/broker-dispatch-errors.test.ts
//
// The broker's fs, settings, storage and services calls fetched, parsed and
// answered — with no look at the status. A failed `fs:read` resolved
// `undefined` (the app read "no content"), a failed `fs:write` or
// `storage:set` resolved `{ error }` (the app believed the write happened), and
// a failed `services:status` resolved an error object the app read as a status.

import { test, expect } from "@playwright/test";
import { dispatch } from "../../src/components/apps/broker-dispatch";

const LOCATION = { protocol: "http:", host: "bos.test", hostname: "bos.test", origin: "http://bos.test" };

/** Every request is refused with this status and error. */
const refusing = (status: number, error: string) => ({
  fetch: async () => Response.json({ error }, { status }),
  location: LOCATION,
});

const CALLS: [string, Record<string, unknown>][] = [
  ["fs:list", { path: "/Documents" }],
  ["fs:read", { path: "/Documents/a.txt" }],
  ["fs:write", { path: "/Documents/a.txt", content: "x" }],
  ["fs:delete", { path: "/Documents/a.txt" }],
  ["settings:get", {}],
  ["storage:get", { key: "k" }],
  ["storage:set", { key: "k", value: "v" }],
  ["storage:remove", { key: "k" }],
  ["storage:keys", {}],
  ["services:config", { id: "an-app" }],
  ["services:status", { id: "an-app" }],
];

for (const [method, params] of CALLS) {
  test(`${method} rejects with the server's error when it is refused`, async () => {
    await expect(dispatch(method, params, "an-app", refusing(500, "the disk is full"))).rejects.toThrow("the disk is full");
  });
}

test("a refusal with no JSON body still rejects, naming the call and the status", async () => {
  const deps = { fetch: async () => new Response("<html>bad gateway</html>", { status: 502 }), location: LOCATION };
  await expect(dispatch("fs:read", { path: "/x" }, "an-app", deps)).rejects.toThrow(/502/);
});

test("a call that works still answers as before", async () => {
  const deps = { fetch: async () => Response.json({ content: "hello" }), location: LOCATION };
  expect(await dispatch("fs:read", { path: "/x" }, "an-app", deps)).toBe("hello");
});
