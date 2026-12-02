// The VFS jail follows the REAL location of a path, not its text.
//
// Reproduction: the jail (`resolveSafe` in src/os/vfs.ts, `jailResolve` in
// src/os/path-jail.ts) only compared path TEXT with the root:
//
//   const abs = path.resolve(root, clean);
//   if (abs !== root && !abs.startsWith(root + path.sep)) throw …
//
// and then handed `abs` to fs calls that follow symbolic links. run_command
// bind-mounts VFS folders into its sandbox (run-command.ts, `-v <hostPath>:…`),
// so any command there can run `ln -s /home/<user> /workspace/escape`; after
// that `/api/fs?op=read&path=/workspace/escape/.ssh/id_ed25519` and
// `file_read`/`file_write` read and wrote host files through the link. A
// mounted `LocalFS` (`/Projects/<id>`, `/Specs/<store>`) had the same hole.
//
// The contract: a path whose real location — symlinks of its existing prefix
// resolved, for a new file those of its parent — lies outside the root it
// belongs to is refused, by the one jail every backend uses. A link that stays
// inside keeps working, and a planted link can still be seen and deleted (that
// acts on the link, never through it).
//
//   npm run test:unit -- tests/os/vfs-symlink-escape.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import * as vfs from "../../src/os/vfs";
import { LocalFS } from "../../src/os/fs/local-fs";
import { GET, POST } from "../../src/app/api/fs/route";
import { GET as RAW_GET } from "../../src/app/api/fs/raw/route";
import type { AssistantTool, ToolContext } from "../../src/lib/assistant/tools";

const SECRET = "host secret — never served through the VFS";

let env: ReturnType<typeof useTestDataDir>;
let outside: string;

test.beforeEach(() => {
  env = useTestDataDir("vfs-symlink-escape");
  outside = env.sibling("outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.txt"), SECRET);
  const ws = join(env.dir, "vfs", "workspace");
  mkdirSync(ws, { recursive: true });
  mkdirSync(join(env.dir, "vfs", "Documents"), { recursive: true });
  writeFileSync(join(env.dir, "vfs", "Documents", "mine.txt"), "mine");
  // What a command in the run_command sandbox can plant in /workspace:
  symlinkSync(outside, join(ws, "escape")); // a directory link out of the VFS
  symlinkSync(join(outside, "secret.txt"), join(ws, "secret.txt")); // a file link out
  symlinkSync(join(outside, "not-yet"), join(ws, "dangling")); // a link to nothing (yet)
  symlinkSync(join(env.dir, "vfs", "Documents"), join(ws, "docs")); // a link that stays inside
});
test.afterEach(() => env.cleanup());

const get = (op: string, path: string) =>
  GET(new NextRequest(`http://bos/api/fs?op=${op}&path=${encodeURIComponent(path)}`));
const post = (body: unknown) =>
  POST(new NextRequest("http://bos/api/fs", { method: "POST", body: JSON.stringify(body) }));

async function refusedWithoutLeak(res: Response): Promise<void> {
  const body = await res.text();
  expect(res.status, body).toBe(400);
  expect(body).toContain("escapes");
  expect(body).not.toContain(SECRET);
}

test("/api/fs refuses to read a host file through a link — a file link or a directory link", async () => {
  await refusedWithoutLeak(await get("read", "/workspace/secret.txt"));
  await refusedWithoutLeak(await get("read", "/workspace/escape/secret.txt"));
  await refusedWithoutLeak(await get("list", "/workspace/escape"));
});

test("/api/fs/raw refuses to stream a host file through a link", async () => {
  // The raw route answers every unreadable path 404 (src/lib/files/serve.ts).
  const res = await RAW_GET(new NextRequest(`http://bos/api/fs/raw?path=${encodeURIComponent("/workspace/escape/secret.txt")}`));
  const body = await res.text();
  expect(res.status, body).toBe(404);
  expect(body).toContain("escapes");
  expect(body).not.toContain(SECRET);
});

test("/api/fs refuses every write that would land outside the VFS through a link", async () => {
  await refusedWithoutLeak(await post({ op: "write", path: "/workspace/escape/planted.txt", content: "x" }));
  expect(existsSync(join(outside, "planted.txt"))).toBe(false);

  await refusedWithoutLeak(await post({ op: "write", path: "/workspace/secret.txt", content: "overwritten" }));
  expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe(SECRET);

  await refusedWithoutLeak(await post({ op: "mkdir", path: "/workspace/escape/made" }));
  expect(existsSync(join(outside, "made"))).toBe(false);

  // A link to nothing yet: writing "through" it would create the host file.
  await refusedWithoutLeak(await post({ op: "write", path: "/workspace/dangling/x.txt", content: "x" }));
  expect(existsSync(join(outside, "not-yet"))).toBe(false);

  await refusedWithoutLeak(await post({ op: "rename", path: "/workspace/escape/secret.txt", to: "/Documents/stolen.txt" }));
  await refusedWithoutLeak(await post({ op: "move", from: "/Documents/mine.txt", to: "/workspace/escape" }));
  await refusedWithoutLeak(await post({ op: "copy", from: "/workspace/escape", to: "/Documents" }));
  expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe(SECRET);
  expect(existsSync(join(outside, "mine.txt"))).toBe(false);
});

test("a listing shows a planted link without reporting its host target, and deleting it removes only the link", async () => {
  const listed = await (await get("list", "/workspace")).json();
  const link = (listed.entries as { name: string; size: number; type: string }[]).find((e) => e.name === "secret.txt");
  expect(link, JSON.stringify(listed)).toBeDefined();
  // The host file's size must not show through the listing.
  expect(link!.size).not.toBe(Buffer.byteLength(SECRET));

  expect((await post({ op: "delete", path: "/workspace/escape" })).status).toBe(200);
  expect(existsSync(join(env.dir, "vfs", "workspace", "escape"))).toBe(false);
  expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe(SECRET);
});

test("a link that stays inside the VFS keeps working", async () => {
  const res = await get("read", "/workspace/docs/mine.txt");
  expect(res.status).toBe(200);
  expect((await res.json()).content).toBe("mine");
  expect((await post({ op: "write", path: "/workspace/docs/new.txt", content: "n" })).status).toBe(200);
  expect(readFileSync(join(env.dir, "vfs", "Documents", "new.txt"), "utf8")).toBe("n");
});

test("file_read and file_write refuse a path that leaves the VFS through a link", async () => {
  const { fileTools } = await import("../../src/lib/assistant/tools/server/files");
  const tools = fileTools();
  const ctx: ToolContext = {
    signal: new AbortController().signal,
    conversationId: "vfs-symlink-escape",
    agentId: "vfs-symlink-escape",
    runId: "vfs-symlink-escape",
    onEvent: () => undefined,
    elicit: async () => "",
    delegationDepth: 0,
  };
  const call = async (tool: AssistantTool | undefined, input: Record<string, unknown>) => {
    const out = await tool!.execute!(input, ctx);
    return typeof out === "string" ? out : out.text;
  };
  const read = await call(tools.file_read, { path: "/workspace/escape/secret.txt" });
  expect(read).toMatch(/^Error: file_read: .*escapes/);
  expect(read).not.toContain(SECRET);
  const write = await call(tools.file_write, { path: "/workspace/escape/planted.txt", content: "x" });
  expect(write).toMatch(/^Error: file_write: .*escapes/);
  expect(existsSync(join(outside, "planted.txt"))).toBe(false);
});

test("hostPath() refuses a path whose real location leaves the VFS", async () => {
  await expect(async () => vfs.hostPath("/workspace/escape")).rejects.toThrow(/escapes the VFS root/);
});

test("a mounted LocalFS refuses a link out of ITS root — the same jail", async () => {
  const root = env.sibling("mount-root");
  mkdirSync(root, { recursive: true });
  symlinkSync(outside, join(root, "escape"));
  vfs.registerMount("/VfsSymlinkEscapeMount", new LocalFS(root));
  try {
    await refusedWithoutLeak(await get("read", "/VfsSymlinkEscapeMount/escape/secret.txt"));
    await refusedWithoutLeak(await post({ op: "write", path: "/VfsSymlinkEscapeMount/escape/planted.txt", content: "x" }));
    expect(existsSync(join(outside, "planted.txt"))).toBe(false);
    expect(lstatSync(join(root, "escape")).isSymbolicLink()).toBe(true);
  } finally {
    vfs.unregisterMount("/VfsSymlinkEscapeMount");
  }
});

test("Build Studio's spec-fs — the mirror of the /Specs mount — refuses the same link, in a read and in search", async () => {
  // src/lib/dev/spec-fs.ts and src/os/fs/spec-fs.ts must stay in sync
  // (AGENTS.md §1.3 L): one of them jailing by real location and the other by
  // text is the security hole that rule names.
  const specfs = await import("../../src/lib/dev/spec-fs");
  const { specTree } = await import("../../src/lib/specs/pipeline");
  const { specsRoot } = await import("../../src/os/specs-dir");
  await specTree(); // seeds the stores
  const proj = join(specsRoot(), "user-specs", "vfs-symlink-escape");
  mkdirSync(proj, { recursive: true });
  symlinkSync(outside, join(proj, "escape"));
  symlinkSync(join(outside, "secret.txt"), join(proj, "leak.md"));
  await expect(specfs.readFile("user-specs/vfs-symlink-escape/escape/secret.txt")).rejects.toThrow(/escapes the store root/);
  await expect(specfs.readFile("user-specs/vfs-symlink-escape/leak.md")).rejects.toThrow(/escapes the store root/);
  const hits = await specfs.search("never served", { dir: "user-specs/vfs-symlink-escape" });
  expect(hits).toEqual([]);
});
