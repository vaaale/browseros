// The one judge of `__bos.surface.open(req)` (Workflows US24, FR-102/FR-103;
// design §34.3) — called by the SDK before it posts and by the parent's
// surface broker again, so what is refused, and how it is named, is decided
// here once.
//
//   npm run test:unit -- tests/apps/surface-open-request.test.ts
//
// Before this, an installed app had no way to show the user an A2UI surface
// rendered with BOS's catalog: the catalog is BOS-styled and BOS-source, and
// an item app can bundle neither. A Workflows UI node needs one to show its
// work and take the user's comments.

import { test, expect } from "@playwright/test";
import {
  MAX_SURFACE_OPERATIONS_BYTES,
  SurfaceOpenRefusedError,
  hasSubmitAction,
  parseSurfaceOpen,
  surfaceIdOf,
} from "../../src/os/surface-open";

const CREATE = { version: "v0.9", createSurface: { surfaceId: "beats", catalogId: "basic" } };
const COMPONENTS = {
  version: "v0.9",
  updateComponents: { surfaceId: "beats", components: [{ id: "root", component: "Text", text: "Beat 1" }] },
};

function refusal(raw: unknown): SurfaceOpenRefusedError {
  try {
    parseSurfaceOpen(raw);
  } catch (err) {
    expect(err).toBeInstanceOf(SurfaceOpenRefusedError);
    expect((err as Error).name).toBe("SurfaceOpenRefusedError");
    return err as SurfaceOpenRefusedError;
  }
  throw new Error(`parseSurfaceOpen accepted ${JSON.stringify(raw)}`);
}

test("a valid request is kept as given; the title is optional", () => {
  expect(parseSurfaceOpen({ key: "run-1-beats", operations: [CREATE, COMPONENTS] })).toEqual({
    key: "run-1-beats",
    operations: [CREATE, COMPONENTS],
  });
  expect(parseSurfaceOpen({ key: "b", title: "Review the beats", operations: [CREATE] })).toEqual({
    key: "b",
    title: "Review the beats",
    operations: [CREATE],
  });
});

test("the key follows the window-key rule", () => {
  expect(refusal({ operations: [CREATE] }).message).toMatch(/^surface\.open: key is required — 1–32 characters/);
  expect(refusal({ key: "Beats", operations: [CREATE] }).message).toMatch(/^surface\.open: key "Beats" is not a window key — /);
});

test("a request that is not an object, or names an option it has not, is refused by name", () => {
  expect(refusal(null).message).toBe("surface.open: the request must be an object { key, operations, title? }");
  expect(refusal([]).message).toBe("surface.open: the request must be an object { key, operations, title? }");
  expect(refusal({ key: "b", operations: [CREATE], appId: "x" }).message).toBe(
    'surface.open: unknown option "appId" — the options are key, operations, title',
  );
});

test("the title is a string of at most 200 characters", () => {
  expect(refusal({ key: "b", operations: [CREATE], title: 4 }).message).toBe("surface.open: title must be a string");
  expect(refusal({ key: "b", operations: [CREATE], title: "x".repeat(201) }).message).toBe(
    "surface.open: title is 201 characters — at most 200",
  );
});

test("operations must be a non-empty array of plain-JSON objects with a createSurface", () => {
  expect(refusal({ key: "b" }).message).toBe("surface.open: operations must be a non-empty array of A2UI operations");
  expect(refusal({ key: "b", operations: [] }).message).toBe("surface.open: operations must be a non-empty array of A2UI operations");
  expect(refusal({ key: "b", operations: [CREATE, "x"] }).message).toBe("surface.open: operations[1] must be an object");
  expect(refusal({ key: "b", operations: [CREATE, { a: new Date(0) }] }).message).toBe(
    "surface.open: operations[1].a is a Date — operations must be plain JSON",
  );
  expect(refusal({ key: "b", operations: [COMPONENTS] }).message).toBe(
    "surface.open: operations have no createSurface — there is no surface to show",
  );
});

test("operations are at most 256 KB of JSON", () => {
  const big = { version: "v0.9", updateDataModel: { surfaceId: "beats", path: "/", value: "x".repeat(MAX_SURFACE_OPERATIONS_BYTES) } };
  expect(refusal({ key: "b", operations: [CREATE, big] }).message).toMatch(/^surface\.open: operations are \d+ bytes of JSON — at most 262144$/);
});

test("surfaceIdOf names the surface the createSurface makes", () => {
  expect(surfaceIdOf([COMPONENTS, CREATE])).toBe("beats");
});

test("hasSubmitAction finds a submit action anywhere in the components", () => {
  expect(hasSubmitAction([CREATE, COMPONENTS])).toBe(false);
  const withSubmit = {
    version: "v0.9",
    updateComponents: {
      surfaceId: "beats",
      components: [
        { id: "root", component: "Column", children: ["send"] },
        { id: "send", component: "Button", child: "l", action: { event: { name: "submit", context: { from: "footer" } } } },
      ],
    },
  };
  expect(hasSubmitAction([CREATE, withSubmit])).toBe(true);
  const setDataOnly = JSON.parse(JSON.stringify(withSubmit).replace('"submit"', '"setData"'));
  expect(hasSubmitAction([CREATE, setDataOnly])).toBe(false);
});

test("hasSubmitAction counts only a submit the user can see — one reachable from the root, not an orphan", () => {
  // Found by e2e/workflows-ui-surface.spec.ts: a surface whose Send button was
  // defined but never placed in the layout got no footer Send either — a dead end.
  const orphan = {
    version: "v0.9",
    updateComponents: {
      surfaceId: "beats",
      components: [
        { id: "root", component: "Column", children: ["c"] },
        { id: "c", component: "TextField", label: "Comment", value: { path: "/c" } },
        { id: "send", component: "Button", child: "l", action: { event: { name: "submit", context: {} } } },
        { id: "l", component: "Text", text: "Send" },
      ],
    },
  };
  expect(hasSubmitAction([CREATE, orphan])).toBe(false);
  // Reachable through a Card, a Tab and a Modal it counts.
  const nested = (holder: Record<string, unknown>) => ({
    version: "v0.9",
    updateComponents: {
      surfaceId: "beats",
      components: [
        { id: "root", component: "Column", children: ["h"] },
        { id: "h", ...holder },
        { id: "send", component: "Button", child: "l", action: { event: { name: "submit", context: {} } } },
        { id: "l", component: "Text", text: "Send" },
      ],
    },
  });
  expect(hasSubmitAction([CREATE, nested({ component: "Card", child: "send" })])).toBe(true);
  expect(hasSubmitAction([CREATE, nested({ component: "Tabs", tabs: [{ title: "One", child: "send" }] })])).toBe(true);
  expect(hasSubmitAction([CREATE, nested({ component: "Modal", trigger: "l", content: "send" })])).toBe(true);
  expect(hasSubmitAction([CREATE, nested({ component: "List", children: { componentId: "send", path: "/items" } })])).toBe(true);
});
