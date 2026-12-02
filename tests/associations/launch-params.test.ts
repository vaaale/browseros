// 086 FR-016: the open-file launch contract — what the OS hands an app when it
// opens a file with it. Unchanged from 036 except that a handler may now ask for
// the file's resolved type (`paramShape.mime`): data in the manifest, no per-app
// code in the Files app.
//
//   npm run test:unit -- tests/associations/launch-params.test.ts

import { test, expect } from "@playwright/test";
import { buildLaunchParams, rawUrlFor } from "../../src/os/associations";

test("path and action are always there; nothing else unless the app asked", () => {
  expect(buildLaunchParams(undefined, "/Documents/a.md", "open")).toEqual({ path: "/Documents/a.md", action: "open" });
  expect(buildLaunchParams({ type: "text/markdown", capabilities: ["render"] }, "/Documents/a.md", "edit", "text/markdown")).toEqual({ path: "/Documents/a.md", action: "edit" });
});

test("url, title and mime are given only to a handler whose paramShape names them", () => {
  const decl = { type: "video/*", capabilities: ["render" as const], paramShape: { url: "raw" as const, title: "basename" as const, mime: true as const } };
  expect(buildLaunchParams(decl, "/Videos/clip one.mp4", "open", "video/mp4")).toEqual({
    path: "/Videos/clip one.mp4",
    action: "open",
    url: "/api/fs/raw/Videos/clip%20one.mp4",
    title: "clip one.mp4",
    mime: "video/mp4",
  });
});

test("mime is not invented: asked for and unknown, it is left out", () => {
  const decl = { type: "video/*", capabilities: ["render" as const], paramShape: { mime: true as const } };
  expect(buildLaunchParams(decl, "/a.mp4", "open")).toEqual({ path: "/a.mp4", action: "open" });
});

test("the raw URL keeps the file's directory, and encodes each segment", () => {
  expect(rawUrlFor("/Documents/site/index.html")).toBe("/api/fs/raw/Documents/site/index.html");
  expect(rawUrlFor("/a b/c#d/e?f.html")).toBe("/api/fs/raw/a%20b/c%23d/e%3Ff.html");
});
