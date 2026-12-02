// /api/fs tells "not there" from "broken" from "bad request".
//
//   npm run test:unit -- tests/os/fs-route-status.test.ts
//
// Every failure of the VFS route answered 400 Bad Request — a missing file, a
// permission error and a path that escapes the VFS alike — so a client could
// only tell an absence from a failure by parsing the error text. Found by the
// 025-surface-agents e2e, whose wait helper had to ask "has this conversation
// been written yet?" and got the same 400 as for a broken disk.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { GET, POST } from "../../src/app/api/fs/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => { env = useTestDataDir("fs-route-status"); });
test.afterEach(() => env.cleanup());

const get = (op: string, path: string) =>
  GET(new NextRequest(`http://bos/api/fs?op=${op}&path=${encodeURIComponent(path)}`));
const post = (body: unknown) =>
  POST(new NextRequest("http://bos/api/fs", { method: "POST", body: JSON.stringify(body) }));

test("a path that does not exist is 404", async () => {
  expect((await get("read", "/Documents/nope.txt")).status).toBe(404);
  expect((await get("list", "/Documents/no-such-dir")).status).toBe(404);
  expect((await post({ op: "rename", path: "/Documents/nope.txt", to: "/Documents/other.txt" })).status).toBe(404);
});

test("a file that exists but cannot be read is a server failure, 500", async () => {
  test.skip(process.getuid?.() === 0, "root reads every file");
  const dir = join(env.dir, "vfs", "Documents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "locked.txt"), "secret");
  chmodSync(join(dir, "locked.txt"), 0o000);
  try {
    expect((await get("read", "/Documents/locked.txt")).status).toBe(500);
  } finally {
    chmodSync(join(dir, "locked.txt"), 0o600);
  }
});

test("a request that cannot be served as asked is still 400", async () => {
  // (`..` cannot escape: the VFS clamps it at its root, so "/../x" is just a
  // missing "/x" — 404. Reading a directory as a file is a bad request.)
  mkdirSync(join(env.dir, "vfs", "Documents", "folder"), { recursive: true });
  expect((await get("read", "/Documents/folder")).status).toBe(400);
  expect((await get("read", "/../../etc/passwd")).status).toBe(404);
  expect((await get("bogus", "/")).status).toBe(400);
  expect((await post({ op: "bogus" })).status).toBe(400);
});
