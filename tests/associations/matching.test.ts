// 086 ADR-3: which apps can handle a file (Open with), which one Open uses, and
// which apps a key may be set to — the pure functions both sides share.
//
//   npm run test:unit -- tests/associations/matching.test.ts

import { test, expect } from "@playwright/test";
import {
  capableApps,
  chooseOpen,
  coversKey,
  declMatches,
  extensionsOf,
  lookupKeys,
  normalizeFileKey,
  type FileFacts,
} from "../../src/os/associations";
import type { AppFileHandlerDeclaration, AppManifest } from "../../src/os/types";

const file = (name: string, mime: string, ancestors: string[]): FileFacts => ({ name, mime, ancestors });
const MD = file("notes.md", "text/markdown", ["text/plain", "application/octet-stream"]);
const PY = file("build.py", "text/x-python3", ["text/x-python", "text/plain", "application/octet-stream"]);
const MP4 = file("clip.mp4", "video/mp4", ["application/octet-stream"]);
const TGZ = file("x.tar.gz", "application/x-compressed-tar", ["application/gzip", "application/octet-stream"]);

const decl = (type: string, caps: AppFileHandlerDeclaration["capabilities"] = ["render"], label?: string): AppFileHandlerDeclaration => ({ type, capabilities: caps, ...(label ? { label } : {}) });
const app = (id: string, fileHandlers: AppFileHandlerDeclaration[], extra: Partial<AppManifest> = {}): AppManifest => ({
  id,
  name: id.toUpperCase(),
  icon: "Puzzle",
  defaultWidth: 1,
  defaultHeight: 1,
  fileHandlers,
  ...extra,
});

test("extensions: every dotted suffix, longest first; none for a dotfile or no dot", () => {
  expect(extensionsOf("a.tar.gz")).toEqual([".tar.gz", ".gz"]);
  expect(extensionsOf("A.MD")).toEqual([".md"]);
  expect(extensionsOf(".bashrc")).toEqual([]);
  expect(extensionsOf("README")).toEqual([]);
  expect(extensionsOf("trailing.")).toEqual([]);
  expect(extensionsOf("/a/b.c/notes")).toEqual([]);
});

test("Open looks a file up by extension, then exact type, then family — never its ancestors", () => {
  expect(lookupKeys(TGZ)).toEqual([".tar.gz", ".gz", "application/x-compressed-tar", "application/*"]);
  expect(lookupKeys(MD)).toEqual([".md", "text/markdown", "text/*"]);
  expect(lookupKeys(file("Makefile", "text/x-makefile", ["text/plain"]))).toEqual(["text/x-makefile", "text/*"]);
});

test("a declaration matches through the file's own type or any type it is a kind of", () => {
  expect(declMatches(decl("text/markdown"), MD)).toBe(true);
  expect(declMatches(decl("text/plain"), MD)).toBe(true); // an ancestor
  expect(declMatches(decl("text/plain"), PY)).toBe(true);
  expect(declMatches(decl("text/html"), MD)).toBe(false);
  expect(declMatches(decl("application/octet-stream"), MP4)).toBe(true); // everything is one
});

test("a family declaration matches the family of the type or of any ancestor", () => {
  expect(declMatches(decl("video/*"), MP4)).toBe(true);
  expect(declMatches(decl("text/*"), PY)).toBe(true);
  expect(declMatches(decl("video/*"), MD)).toBe(false);
  expect(declMatches(decl("application/*"), TGZ)).toBe(true);
});

test("an extension declaration matches by name, case-insensitively, including multi-part", () => {
  expect(declMatches(decl(".md"), file("NOTES.MD", "text/markdown", []))).toBe(true);
  expect(declMatches(decl(".tar.gz"), TGZ)).toBe(true);
  expect(declMatches(decl(".tar.gz"), file("x.gz", "application/gzip", []))).toBe(false);
  expect(declMatches(decl(".gz"), TGZ)).toBe(true);
});

test("Open with: every app with a matching declaration, hidden and edit-only included, in app order", () => {
  const apps = [
    app("viewer", [decl("text/html"), decl("text/markdown", ["render"], "Viewer")], { hidden: true }),
    app("editor", [decl("text/plain", ["render", "edit"], "Editor")]),
    app("video", [decl("video/*")]),
    app("editonly", [decl("text/markdown", ["edit"])]),
  ];
  const got = capableApps(MD, apps);
  expect(got.map((c) => [c.appId, c.via, c.label])).toEqual([
    ["viewer", "text/markdown", "Viewer"],
    ["editor", "text/plain", "Editor"],
    ["editonly", "text/markdown", "EDITONLY"],
  ]);
  expect(got[2].capabilities).toEqual(["edit"]);
});

test("Open with: an app is listed once, by its first matching declaration", () => {
  const got = capableApps(MD, [app("a", [decl("text/*", ["render"], "Broad"), decl("text/markdown", ["render"], "Exact")])]);
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe("Broad");
});

test("a key may be set only to an app that declared it", () => {
  const types = (...mimes: [string, string[]][]) => mimes.map(([mime, ancestors]) => ({ mime, ancestors }));
  const key = (k: string) => normalizeFileKey(k)!;
  // the same key
  expect(coversKey(decl(".md"), key(".md"), [])).toBe(true);
  expect(coversKey(decl("text/markdown"), key("text/markdown"), [])).toBe(true);
  expect(coversKey(decl("video/*"), key("video/*"), [])).toBe(true);
  // a broader type covers a narrower key (text/plain handles text/markdown)
  expect(coversKey(decl("text/plain"), key("text/markdown"), types(["text/markdown", ["text/plain"]]))).toBe(true);
  expect(coversKey(decl("text/*"), key("text/markdown"), types(["text/markdown", ["text/plain"]]))).toBe(true);
  // an extension key resolves to types: any of them being covered is enough
  expect(coversKey(decl("text/plain"), key(".log"), types(["text/x-log", ["text/plain"]]))).toBe(true);
  expect(coversKey(decl("video/*"), key(".log"), types(["text/x-log", ["text/plain"]]))).toBe(false);
  // a family key is covered by the family, and by narrower types inside it
  expect(coversKey(decl("video/mp4"), key("video/*"), [])).toBe(true);
  expect(coversKey(decl("audio/mpeg"), key("video/*"), [])).toBe(false);
  // a narrower declaration does not cover a broader key
  expect(coversKey(decl("text/markdown"), key("text/plain"), types(["text/plain", []]))).toBe(false);
  // an extension declaration covers only that extension
  expect(coversKey(decl(".md"), key("text/markdown"), types(["text/markdown", ["text/plain"]]))).toBe(false);
  // an edit-only app is never offered
  expect(coversKey(decl("text/plain", ["edit"]), key("text/plain"), [])).toBe(false);
});

const apps = [app("editor", [decl("text/plain", ["render", "edit"])]), app("viewer", [decl("text/html"), decl("text/markdown"), decl("video/*")]), app("editonly", [decl("text/markdown", ["edit"])])];

test("Open: the first key with an association wins — extension, then type, then family", () => {
  expect(chooseOpen(MD, apps, { ".md": "viewer", "text/markdown": "editor", "text/*": "editor" }).open?.appId).toBe("viewer");
  expect(chooseOpen(MD, apps, { "text/markdown": "viewer", "text/*": "editor" }).open?.appId).toBe("viewer");
  expect(chooseOpen(MD, apps, { "text/*": "editor" }).open?.appId).toBe("editor");
  expect(chooseOpen(MP4, apps, { "video/*": "viewer" }).open).toMatchObject({ appId: "viewer", key: "video/*" });
});

test("Open does not consult ancestors: a text/plain association does not open Python", () => {
  expect(chooseOpen(PY, apps, { "text/plain": "editor" })).toEqual({ open: null, skipped: [] });
  expect(chooseOpen(MD, apps, { "text/plain": "editor" })).toEqual({ open: null, skipped: [] });
});

test("Open with nothing configured is no app: the caller falls back to the Files app", () => {
  expect(chooseOpen(MD, apps, {})).toEqual({ open: null, skipped: [] });
});

test("an association that cannot be honoured is skipped, with the reason, and the lookup goes on", () => {
  const r = chooseOpen(MD, apps, { ".md": "gone", "text/markdown": "editonly", "text/*": "viewer" });
  expect(r.open).toMatchObject({ appId: "viewer", key: "text/*" });
  expect(r.skipped.map((s) => [s.key, s.appId, s.why])).toEqual([
    [".md", "gone", "not-installed"],
    ["text/markdown", "editonly", "cannot-render"],
  ]);
  const noMatch = chooseOpen(MP4, apps, { ".mp4": "editor" });
  expect(noMatch.open).toBeNull();
  expect(noMatch.skipped.map((s) => s.why)).toEqual(["does-not-handle"]);
});
