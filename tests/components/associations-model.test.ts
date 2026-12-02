// Settings → Associations (086, mockup screens 1–2): what each row says, what the
// Add form offers, what "Check a file" explains — `src/components/apps/settings/
// associations/model.ts`, the framework-free half of the tab (the unit suite cannot
// load a component that imports lucide-react; the DOM is proven in e2e).
//
//   npm run test:unit -- tests/components/associations-model.test.ts

import { test, expect } from "@playwright/test";
import { addFormModel, checkFileModel, describeKey, keyOrder, rowModel } from "../../src/components/apps/settings/associations/model";
import type { CapableApp, FileAnswer, KeyCandidates } from "../../src/os/associations";

const app = (appId: string, label = appId, via = "text/plain"): CapableApp => ({ appId, name: label, icon: "Puzzle", label, capabilities: ["render"], via, decl: { type: via, capabilities: ["render"] } });
const cand = (key: string, kind: KeyCandidates["kind"], types: KeyCandidates["types"], apps: CapableApp[]): KeyCandidates => ({ key, kind, types, apps });

test("a key's kind and what it covers are said in words", () => {
  expect(describeKey(cand(".log", "extension", [{ mime: "text/x-log", ancestors: ["text/plain", "application/octet-stream"] }], []))).toBe("An extension — files named *.log are text/x-log, a kind of text/plain");
  expect(describeKey(cand(".zzz", "extension", [], []))).toBe("An extension — no file type is known for *.zzz");
  expect(describeKey(cand("text/markdown", "type", [{ mime: "text/markdown", ancestors: ["text/plain", "application/octet-stream"] }], []))).toBe("A MIME type — a kind of text/plain");
  expect(describeKey(cand("image/png", "type", [{ mime: "image/png", ancestors: ["application/octet-stream"] }], []))).toBe("A MIME type");
  expect(describeKey(cand("video/*", "family", [], []))).toBe("A MIME family — every video type");
});

test("a row: the chosen app among those that declared the key — nothing wrong", () => {
  const r = rowModel(".md", "editor", cand(".md", "extension", [], [app("editor", "Editor"), app("viewer", "Web View")]));
  expect(r).toMatchObject({ key: ".md", kind: "extension", appId: "editor", problem: null, appsText: "2 apps can handle it" });
  expect(r.options.map((o) => o.appId)).toEqual(["editor", "viewer"]);
});

test("a row whose app can no longer be chosen says it is skipped, and what Open does instead", () => {
  const r = rowModel("image/*", "pixel", cand("image/*", "family", [], [app("viewer", "Web View")]));
  expect(r.problem).toBe("pixel is not installed, or no longer declares this, so this association is skipped — files open in the Files app until you pick another app or remove it.");
  // The select still shows it, marked, so the row does not silently pick another app.
  expect(r.options[0]).toEqual({ appId: "pixel", label: "pixel (cannot open this)", unavailable: true });
  expect(r.options.map((o) => o.appId)).toEqual(["pixel", "viewer"]);
});

test("one app is 'one app can handle it'", () => {
  expect(rowModel(".md", "editor", cand(".md", "extension", [], [app("editor")])).appsText).toBe("1 app can handle it");
});

test("rows are ordered as Open looks them up: extensions, then types, then families — alphabetical within", () => {
  expect(keyOrder(["video/*", "text/markdown", ".md", "image/*", ".html", "audio/mpeg"])).toEqual([".html", ".md", "audio/mpeg", "text/markdown", "image/*", "video/*"]);
});

test("the Add form: nothing typed, a bad key, a key nothing declared, a key with apps", () => {
  expect(addFormModel("", null, null)).toMatchObject({ hint: null, options: [], canAdd: false });
  expect(addFormModel("video/", null, new Error('"video/" is not a file type: …'))).toMatchObject({ hint: '"video/" is not a file type: …', canAdd: false });
  const none = addFormModel("application/zip", cand("application/zip", "type", [{ mime: "application/zip", ancestors: [] }], []), null);
  expect(none).toMatchObject({ canAdd: false, noApps: true });
  const ok = addFormModel(".LOG", cand(".log", "extension", [{ mime: "text/x-log", ancestors: ["text/plain"] }], [app("editor", "Editor", "text/plain")]), null);
  expect(ok).toMatchObject({ canAdd: true, key: ".log", noApps: false });
  expect(ok.options).toEqual([{ appId: "editor", label: "Editor — via text/plain" }]);
});

const answer = (over: Partial<FileAnswer>): FileAnswer => ({
  path: "/p/build.py",
  mime: "text/x-python3",
  ancestors: ["text/x-python", "text/plain", "application/octet-stream"],
  source: "name",
  open: null,
  skipped: [],
  capable: [],
  configError: null,
  ...over,
});

test("Check a file: nothing set — Open uses Files; the keys it could be associated by are offered", () => {
  const m = checkFileModel(answer({ capable: [app("editor", "Agentic Text Editor", "text/plain")] }));
  expect(m.openUses).toBe("Files — its text editor, as nothing is set for .py, text/x-python3 or text/*");
  expect(m.chips).toEqual([
    { k: "type", v: "text/x-python3" },
    { k: "parents", v: "text/x-python → text/plain" },
    { k: "from", v: "extension" },
  ]);
  expect(m.canOpen).toEqual([{ appId: "editor", label: "Agentic Text Editor", via: "text/plain" }]);
  expect(m.associateKeys).toEqual([".py", "text/x-python3", "text/*"]);
});

test("Check a file: an association decides — Open names the app and the key", () => {
  const editor = { ...app("editor", "Agentic Text Editor", "text/plain"), key: ".py" };
  expect(checkFileModel(answer({ open: editor, capable: [editor] })).openUses).toBe("Agentic Text Editor — from your .py association");
});

test("Check a file: an image falls back to Files' preview; skipped associations and a damaged file are said", () => {
  const png = answer({ path: "/p/a.png", mime: "image/png", ancestors: ["application/octet-stream"], source: "name" });
  expect(checkFileModel(png).openUses).toBe("Files — its image preview, as nothing is set for .png, image/png or image/*");
  const skipped = checkFileModel(answer({ skipped: [{ key: ".py", appId: "gone", why: "not-installed", message: "gone is not installed" }] }));
  expect(skipped.notes).toEqual([".py → gone is not installed"]);
  expect(checkFileModel(answer({ configError: "settings file app-associations.json is damaged" })).notes).toEqual(["Your associations could not be read: settings file app-associations.json is damaged"]);
});

test("Check a file: a type known only from the file's content says so", () => {
  expect(checkFileModel(answer({ path: "/p/notes", mime: "text/plain", ancestors: ["application/octet-stream"], source: "content" })).chips.at(-1)).toEqual({ k: "from", v: "its content" });
});
