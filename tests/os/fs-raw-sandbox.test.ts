// REPRODUCTION — an HTML or SVG file in the VFS ran as BOS when opened directly
// (filesystems/001-vfs raw serving; apps/003-web-view FR-011):
//   npm run test:unit -- tests/os/fs-raw-sandbox.test.ts
//
// Web View frames a previewed document with `sandbox="allow-scripts"` — an
// opaque origin. But the raw routes it loads from (src/lib/files/serve.ts,
// behind /api/fs/raw?path= and /api/fs/raw/<path>) answered with only a
// Content-Type:
//
//     const headers = { "Content-Type": type, "Content-Length": …, "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
//
// so the SAME URL opened by navigation — a link in a chat, a new tab, a typed
// address — had no frame and ran AT BOS'S ORIGIN: every /api route, the user's
// session, BOS's storage. Any HTML landing in the VFS (a download, an upload,
// an attachment, an agent's file) was a stored attack waiting for one click.
//
// The fix answers every raw response with `Content-Security-Policy: sandbox
// allow-scripts` — Web View's own frame tokens, one constant — and nosniff, so
// the document is sandboxed however it is opened. An <img>, <video> or
// wallpaper ignores a subresource's CSP, so media is unaffected.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { GET as rawByQuery } from "../../src/app/api/fs/raw/route";
import { GET as rawByPath } from "../../src/app/api/fs/raw/[...path]/route";
import * as appSandbox from "../../src/os/app-sandbox";

let env: ReturnType<typeof useTestDataDir>;
const FILES: Record<string, string> = {
  "page.html": "<!doctype html><script>parent.fetch('/api/fs')</script>",
  "drawing.svg": "<svg xmlns='http://www.w3.org/2000/svg'><script>fetch('/api/fs')</script></svg>",
  "notes.txt": "<script>fetch('/api/fs')</script>",
  "photo.png": "\x89PNG\r\n\x1a\n0000",
  "clip.mp4": "0123456789",
};

test.beforeEach(() => {
  env = useTestDataDir("fs-raw-sandbox");
  mkdirSync(join(env.dir, "vfs", "Downloads"), { recursive: true });
  for (const [name, body] of Object.entries(FILES)) writeFileSync(join(env.dir, "vfs", "Downloads", name), body);
});
test.afterEach(() => env.cleanup());

const byQuery = (path: string, headers: Record<string, string> = {}) =>
  rawByQuery(new NextRequest(`http://bos/api/fs/raw?path=${encodeURIComponent(path)}`, { headers }));
const byPath = (path: string, headers: Record<string, string> = {}) =>
  rawByPath(new NextRequest(`http://bos/api/fs/raw${path}`, { headers }), { params: Promise.resolve({ path: path.slice(1).split("/") }) });

function expectSandboxed(res: Response) {
  expect(res.headers.get("content-security-policy")).toBe(`sandbox ${appSandbox.FILE_DOCUMENT_SANDBOX}`);
  expect(res.headers.get("content-security-policy")).not.toContain("allow-same-origin");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
}

for (const [shape, get] of [["query", byQuery], ["path", byPath]] as const) {
  for (const name of Object.keys(FILES)) {
    test(`${shape} shape: /Downloads/${name} is a sandboxed document however it is opened`, async () => {
      const res = await get(`/Downloads/${name}`);
      expect(res.status).toBe(200);
      expectSandboxed(res);
      expect(await res.text()).toBe(FILES[name]);
    });
  }

  test(`${shape} shape: a range, an unsatisfiable range and a miss are sandboxed too`, async () => {
    const part = await get("/Downloads/clip.mp4", { range: "bytes=2-5" });
    expect(part.status).toBe(206);
    expectSandboxed(part);
    const beyond = await get("/Downloads/clip.mp4", { range: "bytes=50-60" });
    expect(beyond.status).toBe(416);
    expectSandboxed(beyond);
    const missing = await get("/Downloads/nope.html");
    expect(missing.status).toBe(404);
    expectSandboxed(missing);
  });
}

test("Web View frames a previewed document with the tokens the raw route sends", () => {
  // No DOM in the unit suite: the frame's attribute is read from the component —
  // a literal, or the name of a constant of src/os/app-sandbox.ts.
  const source = readFileSync(join(__dirname, "../../src/apps/html-viewer/index.tsx"), "utf8");
  const frames = [...source.matchAll(/<iframe\b[\s\S]*?\/>/g)].map((m) => m[0]);
  expect(frames).toHaveLength(1);
  const attr = /\bsandbox=(?:"([^"]*)"|\{\s*(\w+)\s*\})/.exec(frames[0]);
  expect(attr, "Web View's frame has a sandbox attribute").not.toBeNull();
  const tokens = attr![1] ?? (appSandbox as Record<string, unknown>)[attr![2]];
  expect(tokens).toBe(appSandbox.FILE_DOCUMENT_SANDBOX);
});
