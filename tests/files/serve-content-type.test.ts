// 086 FR-006: the raw-file route's Content-Type, before and after it stopped
// keeping a table of its own and asked the one MIME resolver.
//
//   npm run test:unit -- tests/files/serve-content-type.test.ts
//
// The table below is what src/lib/files/serve.ts answered for every extension it
// knew, before 086 — copied here as the CONTRACT, so replacing the table cannot
// quietly change what a browser is told about a stylesheet, a module script or a
// video. (Written green against the old table first; kept green by the resolver.)
// Where two names are one type (JavaScript is text/javascript and
// application/javascript, an alias in the database), either is accepted.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { GET } from "../../src/app/api/fs/raw/route";

const OLD: Record<string, string[]> = {
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".gif": ["image/gif"],
  ".webp": ["image/webp"],
  ".svg": ["image/svg+xml", "image/svg+xml; charset=utf-8"],
  ".avif": ["image/avif"],
  ".txt": ["text/plain; charset=utf-8"],
  ".md": ["text/markdown; charset=utf-8"],
  ".json": ["application/json; charset=utf-8"],
  ".pdf": ["application/pdf"],
  ".html": ["text/html; charset=utf-8"],
  ".htm": ["text/html; charset=utf-8"],
  ".css": ["text/css; charset=utf-8"],
  ".js": ["text/javascript; charset=utf-8", "application/javascript; charset=utf-8"],
  ".mjs": ["text/javascript; charset=utf-8", "application/javascript; charset=utf-8"],
  ".mp3": ["audio/mpeg"],
  ".mp4": ["video/mp4"],
  ".ogg": ["audio/ogg"],
  ".ogv": ["video/ogg"],
  ".wav": ["audio/wav", "audio/x-wav", "audio/vnd.wave"],
  ".webm": ["video/webm"],
  ".m4a": ["audio/mp4", "audio/x-m4a"],
  ".mov": ["video/quicktime"],
  ".m4v": ["video/mp4", "video/x-m4v"],
  ".avi": ["video/x-msvideo", "video/vnd.avi"],
};

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("serve-content-type");
  mkdirSync(join(env.dir, "vfs", "Samples"), { recursive: true });
});
test.afterEach(() => env.cleanup());

const typeOf = async (name: string, body: string | Buffer = "x") => {
  writeFileSync(join(env.dir, "vfs", "Samples", name), body);
  const res = await GET(new NextRequest(`http://bos/api/fs/raw?path=${encodeURIComponent(`/Samples/${name}`)}`));
  expect(res.status).toBe(200);
  return res.headers.get("content-type");
};

for (const [ext, accepted] of Object.entries(OLD)) {
  test(`${ext} is still served as ${accepted[0]}`, async () => {
    expect(accepted).toContain(await typeOf(`file${ext}`));
  });
}

test("a name no rule knows is typed by its content: text is shown, binary is a download", async () => {
  expect(await typeOf("plainfile", "just words\n")).toMatch(/^text\/plain/);
  expect(await typeOf("blob.zzz", Buffer.from([0, 1, 2, 3]))).toBe("application/octet-stream");
});

test("source code is served as text, which the old table served as a download", async () => {
  expect(await typeOf("build.py", "print(1)\n")).toMatch(/^text\//);
});
