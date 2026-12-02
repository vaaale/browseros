// What the `surface` window shows around the surface (Workflows US24, FR-104;
// design §34.5).
//
//   npm run test:unit -- tests/apps/surface-app-model.test.ts
//
// Two dead ends it must not have: a generated surface that asks for input but
// has no button that sends it, and a Send that silently goes nowhere because
// the app window that asked has since closed.

import { test, expect } from "@playwright/test";
import { surfaceChrome, surfaceMessages } from "../../src/apps/surface/model";

const CREATE = { version: "v0.9", createSurface: { surfaceId: "beats", catalogId: "basic" } };
const components = (withSubmit: boolean) => ({
  version: "v0.9",
  updateComponents: {
    surfaceId: "beats",
    components: [
      { id: "root", component: "Column", children: ["c", "send"] },
      { id: "c", component: "TextField", label: "Comment", value: { path: "/comment" } },
      { id: "send", component: "Button", child: "c", action: { event: { name: withSubmit ? "submit" : "setData", context: {} } } },
    ],
  },
});
const view = (withSubmit: boolean, openerPresent: boolean) => ({
  appId: "workflows", appName: "Workflow Manager", key: "beats", operations: [CREATE, components(withSubmit)], openerPresent, version: 1,
});

test("a surface with its own submit button gets no second one", () => {
  expect(surfaceChrome(view(true, true))).toEqual({ askedBy: "Asked by Workflow Manager", surfaceId: "beats", footerSubmit: false, canSubmit: true, notice: null });
});

test("a surface without one gets a Send in the footer, so it is never a dead end", () => {
  expect(surfaceChrome(view(false, true))).toMatchObject({ footerSubmit: true, canSubmit: true });
});

test("when the app that asked has closed, sending is refused and the window says why", () => {
  expect(surfaceChrome(view(true, false))).toMatchObject({
    canSubmit: false,
    notice: "Workflow Manager was closed — open this again from Workflow Manager to send it",
  });
});

// Found by e2e/workflows-ui-surface.spec.ts: the A2UI processor adopts an
// `updateDataModel` value as its LIVE data and mutates it as the user types.
// Handed the broker's own operations, typing rewrote them — so the app asking
// again for the very same surface looked like new content (version 2), and a
// minimised window's draft was thrown away.
test("the renderer gets its own copy of the operations, and the draft after them", () => {
  const v = { ...view(true, true), operations: [...view(true, true).operations, { version: "v0.9", updateDataModel: { surfaceId: "beats", path: "/", value: { comments: {} } } }], draft: { comments: { b1: "keep me" } } };
  const before = JSON.stringify(v);
  const messages = surfaceMessages(v);
  expect(messages.slice(0, 3)).toEqual(v.operations);
  expect(messages[3]).toEqual({ version: "v0.9", updateDataModel: { surfaceId: "beats", path: "/", value: { comments: { b1: "keep me" } } } });
  // What the processor does to its data model must not reach the broker's view.
  ((messages[2] as { updateDataModel: { value: { comments: Record<string, string> } } }).updateDataModel.value.comments).b1 = "typed";
  ((messages[3] as { updateDataModel: { value: { comments: Record<string, string> } } }).updateDataModel.value.comments).b1 = "typed";
  expect(JSON.stringify(v)).toBe(before);
});

test("without a draft, just the copied operations", () => {
  const v = view(false, true);
  expect(surfaceMessages(v)).toEqual(v.operations);
  expect(surfaceMessages(v)[0]).not.toBe(v.operations[0]);
});
