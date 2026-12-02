// The catalog's `submit` action (Workflows US24, FR-105; design §34.6).
//
//   npm run test:unit -- tests/apps/a2ui-surface-actions.test.ts
//
// A2UI actions only ever changed a surface locally (`setData`, `openUrl`), so
// a surface could ask the user for input and never hand it to anyone: a click
// on a "Send" button was an unhandled action, logged and dropped. `submit` hands
// the action's context to the surface's host, which reads the data model.

import { test, expect } from "@playwright/test";
import { applySurfaceAction } from "../../src/lib/a2ui/surface-actions";

const submitAction = { userAction: { name: "submit", surfaceId: "beats", context: { from: "send" } } };

test("submit reaches the host with the action's context, and changes nothing on the surface", () => {
  const pushed: unknown[] = [];
  const submitted: unknown[] = [];
  const handled = applySurfaceAction(submitAction, { pushOps: (ops) => pushed.push(ops), submit: (context) => submitted.push(context) });
  expect(handled).toBe("submit");
  expect(submitted).toEqual([{ from: "send" }]);
  expect(pushed).toEqual([]);
});

test("submit with no context hands the host an empty one", () => {
  const submitted: unknown[] = [];
  applySurfaceAction({ userAction: { name: "submit" } }, { pushOps: () => {}, submit: (context) => submitted.push(context) });
  expect(submitted).toEqual([{}]);
});

test("a host with nothing to submit to (the design surface) handles submit and changes nothing", () => {
  const pushed: unknown[] = [];
  expect(applySurfaceAction(submitAction, { pushOps: (ops) => pushed.push(ops) })).toBe("submit");
  expect(pushed).toEqual([]);
});

test("setData and openUrl are unchanged", () => {
  const pushed: unknown[] = [];
  expect(applySurfaceAction({ userAction: { name: "setData", context: { target: "/plan", value: "pro" } } }, { pushOps: (ops) => pushed.push(ops) })).toBe("setData");
  expect(pushed).toEqual([[{ version: "v0.9", updateDataModel: { surfaceId: "dynamic-surface", path: "/plan", value: "pro" } }]]);
});

// ── openUrl opens a web page, nothing else ──────────────────────────────────
//
// The reproduction. A surface's components come from a model, or from an app
// (`__bos.surface.open`, Workflows US24) — and a button's action carried any
// string to `window.open(url)`, which BOS's own page ran:
//
//   { "name": "openUrl", "context": { "url": "javascript:fetch('/api/fs',{method:'POST',…})" } }
//
// A `javascript:` URL opened from BOS's page runs as BOS (the new browsing
// context inherits the opener's origin), so one click on a surface an app
// showed was script at BOS's origin. Only http and https are opened; anything
// else is refused by name and reported to the host.

function openUrlAction(url: unknown) {
  const opened: string[] = [];
  const refused: string[] = [];
  const handled = applySurfaceAction(
    { userAction: { name: "openUrl", context: { url } } },
    { pushOps: () => {}, openUrl: (u) => opened.push(u), refuse: (reason) => refused.push(reason) },
  );
  return { handled, opened, refused };
}

for (const url of ["javascript:alert(document.cookie)", " JavaScript:alert(1)", "data:text/html,<script>alert(1)</script>", "file:///etc/passwd", "blob:http://bos.test/x", "/api/fs?op=read&path=/"]) {
  test(`openUrl refuses ${JSON.stringify(url)} by name, and opens nothing`, () => {
    const { handled, opened, refused } = openUrlAction(url);
    expect(handled).toBe("openUrl");
    expect(opened).toEqual([]);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain(JSON.stringify(url));
    expect(refused[0]).toMatch(/http or https/);
  });
}

test("openUrl opens an http or https page as given", () => {
  expect(openUrlAction("https://example.com/a?b=c").opened).toEqual(["https://example.com/a?b=c"]);
  expect(openUrlAction("http://intranet.test/").opened).toEqual(["http://intranet.test/"]);
});
