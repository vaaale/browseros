// 086: GET /api/associations/file — the ONE answer about a file that both paths
// act on: what Open uses (the user's association, or nothing → the Files app) and
// what Open with lists (every app that declared it). Driven through the route
// handler, with apps installed through installItem — the path the Files app uses.
//
//   npm run test:unit -- tests/associations/file-route.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { GET } from "../../src/app/api/associations/file/route";
import { removeAppSymlink } from "../../src/system/marketplace/install/symlinkManager";
import type { FileAnswer } from "../../src/os/associations";
import { useTestDataDir } from "../services/_test-env";
import { setUpAssociationsEnv, type Env } from "./_fixture";

let env: Env;
test.beforeEach(() => {
  env = setUpAssociationsEnv(useTestDataDir("assoc-file-route"));
});
test.afterEach(() => env.cleanup());

const ask = (path: string) => GET(new NextRequest(`http://bos/api/associations/file?path=${encodeURIComponent(path)}`));
const answer = async (path: string): Promise<FileAnswer> => {
  const res = await ask(path);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as FileAnswer;
};
const R = ["render"] as const;
const RE = ["render", "edit"] as const;

test("Open with lists every app that declared the file — through the types it is a kind of; the built-in viewer included", async () => {
  await env.install("editor", "Editor", [{ type: "text/plain", capabilities: [...RE], label: "Text Editor" }]);
  env.file("/Samples/index.html", "<p>hi</p>");
  const a = await answer("/Samples/index.html");
  expect(a.mime).toBe("text/html");
  expect(a.ancestors).toContain("text/plain");
  expect(a.capable.map((c) => c.appId).sort()).toEqual(["editor", "html-viewer"]);
  expect(a.capable.find((c) => c.appId === "editor")).toMatchObject({ label: "Text Editor", via: "text/plain" });
});

test("nothing configured: Open has no app (the Files app's own behaviour), and says nothing is wrong", async () => {
  await env.install("editor", "Editor", [{ type: "text/plain", capabilities: [...RE] }]);
  env.file("/Samples/notes.md");
  expect(await answer("/Samples/notes.md")).toMatchObject({ open: null, skipped: [], configError: null });
});

test("Open follows the user's association: extension, then exact type, then family", async () => {
  await env.install("editor", "Editor", [{ type: "text/plain", capabilities: [...RE] }]);
  await env.install("other", "Other", [{ type: "text/markdown", capabilities: [...R] }]);
  env.file("/Samples/notes.md");
  await env.associate({ "text/*": "editor" });
  expect((await answer("/Samples/notes.md")).open).toMatchObject({ appId: "editor", key: "text/*" });
  await env.associate({ "text/*": "editor", "text/markdown": "other" });
  expect((await answer("/Samples/notes.md")).open).toMatchObject({ appId: "other", key: "text/markdown" });
  await env.associate({ "text/*": "editor", "text/markdown": "other", ".md": "editor" });
  expect((await answer("/Samples/notes.md")).open).toMatchObject({ appId: "editor", key: ".md" });
});

test("Open does not consult ancestors: a text/plain association opens .txt, not Python — which Open with still lists", async () => {
  await env.install("editor", "Editor", [{ type: "text/plain", capabilities: [...RE] }]);
  env.file("/Samples/build.py");
  env.file("/Samples/a.txt");
  await env.associate({ "text/plain": "editor" });
  const py = await answer("/Samples/build.py");
  expect(py.open).toBeNull();
  expect(py.capable.map((c) => c.appId)).toEqual(["editor"]);
  expect((await answer("/Samples/a.txt")).open).toMatchObject({ appId: "editor", key: "text/plain" });
});

test("an association that cannot be honoured is skipped with its reason and the lookup goes on", async () => {
  await env.install("editor", "Editor", [{ type: "text/plain", capabilities: [...RE] }]);
  env.file("/Samples/notes.md");
  await env.associate({ ".md": "vanished", "text/*": "editor" });
  const a = await answer("/Samples/notes.md");
  expect(a.open).toMatchObject({ appId: "editor", key: "text/*" });
  expect(a.skipped).toEqual([expect.objectContaining({ key: ".md", appId: "vanished", why: "not-installed" })]);
});

test("a damaged associations file is reported; Open falls back and Open with still lists", async () => {
  await env.install("editor", "Editor", [{ type: "text/plain", capabilities: [...RE] }]);
  env.file("/Samples/notes.md");
  mkdirSync(join(env.dir, "config"), { recursive: true });
  writeFileSync(join(env.dir, "config", "app-associations.json"), "{ not json");
  const a = await answer("/Samples/notes.md");
  expect(a.open).toBeNull();
  expect(a.configError).toMatch(/app-associations\.json/);
  expect(a.capable.map((c) => c.appId)).toEqual(["editor"]);
});

test("install and uninstall change the answer with no restart — the same process, nothing re-registered", async () => {
  env.file("/Samples/notes.md");
  expect((await answer("/Samples/notes.md")).capable).toEqual([]);
  await env.install("editor", "Editor", [{ type: "text/plain", capabilities: [...RE] }]);
  expect((await answer("/Samples/notes.md")).capable.map((c) => c.appId)).toEqual(["editor"]);
  await removeAppSymlink("editor");
  expect((await answer("/Samples/notes.md")).capable).toEqual([]);
});

test("a file with no rule for its name is typed by its content", async () => {
  await env.install("editor", "Editor", [{ type: "text/plain", capabilities: [...RE] }]);
  env.file("/Samples/mystery", "just words\n");
  const a = await answer("/Samples/mystery");
  expect(a).toMatchObject({ mime: "text/plain", source: "content" });
  expect(a.capable.map((c) => c.appId)).toEqual(["editor"]);
});

test("a missing file is a 404, a folder is refused, no path is a 400", async () => {
  expect((await ask("/Samples/nope.md")).status).toBe(404);
  env.file("/Samples/sub/a.txt");
  const dir = await ask("/Samples/sub");
  expect(dir.status).toBe(400);
  expect(((await dir.json()) as { error: string }).error).toMatch(/not a file/i);
  expect((await GET(new NextRequest("http://bos/api/associations/file"))).status).toBe(400);
});

// 086 FR-003. The 036 registry answered "no handlers" when it could not tell which
// apps are installed (`listInstalledManifests().catch(() => [])`), so a failed scan
// looked like a machine with nothing installed and "Open with" lost every app, in
// silence. The failure reaches the caller — here, as the answer's error.
test("a failed scan of the installed apps is an error, not 'no apps'", async () => {
  env.file("/Samples/notes.md");
  // data/system can be looked INTO but not LISTED: the scan fails with EACCES
  // while a read of a file inside it still works, so the failure is the scan's alone.
  const system = join(env.dir, "system");
  mkdirSync(system, { recursive: true });
  chmodSync(system, 0o111);
  try {
    const res = await ask("/Samples/notes.md");
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toMatch(/EACCES|permission denied/i);
  } finally {
    chmodSync(system, 0o755);
  }
});
