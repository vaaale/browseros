// The one judge of `__bos.window.open(req)` (069 FR-002, FR-006, FR-008;
// design ADR-1; tasks T005), and the window's launch state as its frame's
// `window.name` carries it (ADR-5).
//
//   npm run test:unit -- tests/apps/window-open-request.test.ts
//
// Before 069 nothing could judge such a request: an app could not open a
// window at all (the SDK's window namespace was `setTitle` only, and the gate
// refused `window:open` as an unknown method). The frame and the parent both
// call `parseWindowOpen`, so what is refused, and how it is named, is decided
// here once.

import { test, expect } from "@playwright/test";
import {
  MAX_WINDOW_PARAMS_BYTES,
  WindowOpenRefusedError,
  decodeWindowName,
  encodeWindowName,
  parseWindowOpen,
} from "../../src/os/window-open";

/** The refusal `parseWindowOpen` throws for `raw`. */
function refusal(raw: unknown): WindowOpenRefusedError {
  try {
    parseWindowOpen(raw);
  } catch (err) {
    expect(err).toBeInstanceOf(WindowOpenRefusedError);
    expect((err as Error).name).toBe("WindowOpenRefusedError");
    return err as WindowOpenRefusedError;
  }
  throw new Error(`parseWindowOpen accepted ${JSON.stringify(raw)}`);
}

const KEY_RULE = '1–32 characters of a-z, 0-9 and "-", starting with a letter or digit';

test("a valid request is normalised: params default to {}, size and title kept", () => {
  expect(parseWindowOpen({ key: "viewer" })).toEqual({ key: "viewer", params: {} });
  expect(parseWindowOpen({ key: "v", params: { subject: "character:mara", picture: "sheet", n: [1, 2.5, null, true, { a: "b" }] }, title: "Mara — reference sheet", size: { width: 640, height: 470 } })).toEqual({
    key: "v",
    params: { subject: "character:mara", picture: "sheet", n: [1, 2.5, null, true, { a: "b" }] },
    title: "Mara — reference sheet",
    size: { width: 640, height: 470 },
  });
  // A prototype-less object is plain JSON too.
  const bare = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
  expect(parseWindowOpen({ key: "x", params: bare }).params).toEqual({ a: 1 });
});

test("the key: 1–32 of a-z 0-9 -, starting with a letter or digit (FR-002)", () => {
  expect(parseWindowOpen({ key: "a" }).key).toBe("a");
  expect(parseWindowOpen({ key: "9-lives" }).key).toBe("9-lives");
  expect(parseWindowOpen({ key: "x".repeat(32) }).key).toBe("x".repeat(32));
  expect(refusal({}).message).toBe(`window.open: key is required — ${KEY_RULE}`);
  expect(refusal({ key: 3 }).message).toBe(`window.open: key is required — ${KEY_RULE}`);
  for (const bad of ["", "-viewer", "Viewer", "view er", "viewer!", "x".repeat(33), "vïewer"]) {
    expect(refusal({ key: bad }).message).toBe(`window.open: key ${JSON.stringify(bad)} is not a window key — ${KEY_RULE}`);
  }
});

test("a request that is not an object, or names an option it has not, is refused by name — an app id above all (FR-001, US3 AS-1)", () => {
  for (const raw of [null, "viewer", 3, ["viewer"]]) {
    expect(refusal(raw).message).toBe("window.open: the request must be an object { key, params?, title?, size? }");
  }
  expect(refusal({ key: "v", colour: "red" }).message).toBe('window.open: unknown option "colour" (key, params, title, size)');
  for (const app of ["app", "appId", "appID"]) {
    expect(refusal({ key: "v", [app]: "other-app" }).message).toBe(`window.open: unknown option "${app}" (key, params, title, size) — an app opens only windows of itself`);
  }
});

test("params must be a JSON object (FR-006)", () => {
  expect(refusal({ key: "v", params: [1] }).message).toBe("window.open: params must be a JSON object, not an array");
  expect(refusal({ key: "v", params: "sheet" }).message).toBe("window.open: params must be a JSON object, not a string");
  expect(refusal({ key: "v", params: null }).message).toBe("window.open: params must be a JSON object, not null");
});

test("a value JSON cannot keep is refused, named with its path — bytes never cross (FR-006, S-4)", () => {
  const tail = "params must be plain JSON (strings, numbers, booleans, null, arrays and objects): a window is told what to show, and fetches it itself";
  const cases: [unknown, string][] = [
    [{ picture: new Blob(["x"]) }, "params.picture is a Blob"],
    [{ bytes: new ArrayBuffer(4) }, "params.bytes is an ArrayBuffer"],
    [{ a: [1, new Uint8Array(2)] }, "params.a[1] is a Uint8Array"],
    [{ at: new Date(0) }, "params.at is a Date"],
    [{ m: new Map() }, "params.m is a Map"],
    [{ f: () => 1 }, "params.f is a function"],
    [{ deep: { x: undefined } }, "params.deep.x is undefined"],
    [{ n: Number.NaN }, "params.n is NaN"],
    [{ n: Number.POSITIVE_INFINITY }, "params.n is Infinity"],
    [{ big: BigInt(1) }, "params.big is a bigint"],
    [{ s: Symbol("s") }, "params.s is a symbol"],
  ];
  for (const [params, what] of cases) {
    expect(refusal({ key: "v", params }).message).toBe(`window.open: ${what} — ${tail}`);
  }
});

test("a cycle is refused by name", () => {
  const a: Record<string, unknown> = { name: "a" };
  const b: Record<string, unknown> = { a };
  a.b = b;
  expect(refusal({ key: "v", params: { a } }).message).toBe(
    "window.open: params.a.b.a refers back to params.a — params must be plain JSON (strings, numbers, booleans, null, arrays and objects): a window is told what to show, and fetches it itself",
  );
  // The same object twice, not inside itself, is no cycle.
  const shared = { x: 1 };
  expect(parseWindowOpen({ key: "v", params: { one: shared, two: shared } }).params).toEqual({ one: { x: 1 }, two: { x: 1 } });
});

test("params of at most 16 KB as UTF-8 JSON (FR-006)", () => {
  // {"s":"…"} is 8 bytes around the string.
  const fits = { s: "x".repeat(MAX_WINDOW_PARAMS_BYTES - 8) };
  expect(new TextEncoder().encode(JSON.stringify(fits)).length).toBe(MAX_WINDOW_PARAMS_BYTES);
  expect(parseWindowOpen({ key: "v", params: fits }).params).toBe(fits);
  expect(refusal({ key: "v", params: { s: "x".repeat(MAX_WINDOW_PARAMS_BYTES - 7) } }).message).toBe("window.open: params are 16,385 bytes as JSON — at most 16,384");
  // Characters are counted as UTF-8 bytes: "é" is two.
  expect(refusal({ key: "v", params: { s: "é".repeat(MAX_WINDOW_PARAMS_BYTES / 2) } }).message).toBe("window.open: params are 16,392 bytes as JSON — at most 16,384");
});

test("the title and the size are checked (FR-007, FR-011)", () => {
  expect(refusal({ key: "v", title: 3 }).message).toBe("window.open: title must be a string");
  expect(parseWindowOpen({ key: "v", title: "t".repeat(200) }).title).toBe("t".repeat(200));
  expect(refusal({ key: "v", title: "t".repeat(240) }).message).toBe("window.open: title is 240 characters — at most 200");
  for (const size of [{ width: 0, height: 10 }, { width: 10 }, { width: "640", height: 470 }, [640, 470], { width: Number.NaN, height: 1 }, { width: 1, height: Number.POSITIVE_INFINITY }]) {
    expect(refusal({ key: "v", size }).message).toBe("window.open: size must be { width, height }, two positive numbers");
  }
});

test("window.name carries a keyed window's launch state; anything else is not BOS's (ADR-5)", () => {
  const launch = { key: "viewer", seq: 3, params: { subject: "character:mara", picture: "portrait" } };
  const name = encodeWindowName(launch);
  expect(name.startsWith("__bos_window:")).toBe(true);
  expect(decodeWindowName(name)).toEqual(launch);
  for (const foreign of ["", "viewer", '{"key":"viewer","seq":1,"params":{}}', undefined, null, 3]) {
    expect(decodeWindowName(foreign)).toBeNull();
  }
});

test("a damaged launch state in window.name is an error naming it, never 'no key'", () => {
  for (const damaged of ["__bos_window:{", '__bos_window:{"key":"Viewer","seq":1,"params":{}}', '__bos_window:{"key":"viewer","seq":0,"params":{}}', '__bos_window:{"key":"viewer","seq":1,"params":[]}']) {
    expect(() => decodeWindowName(damaged)).toThrow(/^window\.name holds a damaged launch state/);
  }
});
