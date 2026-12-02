// A plugin reaches the user's files through `sdk.vfs` — and never the
// conversation store's directory, nor a mount that needs a feature branch it
// does not have (spec 057 FR-015, SC-004; design §3.8, M4, S11, §8 row 22).
//
//   npm run test:unit -- tests/apps/item-vfs.test.ts
//
// Before 057 a plugin had `fs` and the data dir's path, and nothing else: no
// way to save a character card into the user's Pictures that the Files app and
// the agent would see. `sdk.vfs` is the VFS module's own functions with two
// refusals. `/Documents/Chats` is written by the conversation store only. A
// branch-scoped mount — `/Specs/<store>`, `/Projects/<id>`, `/Docs` — answers
// per feature branch, which a plugin call does not have; branch-scoped is a
// property the mount is REGISTERED with, so a new one is refused without a
// list here to keep up to date. And a remove or rename of a directory that
// CONTAINS one of those would reach it: `remove("/Documents")` is an
// `fs.rm(…, { recursive: true })` of the canonical Documents, Chats included.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "./_item-fixture";
import * as vfs from "../../src/os/vfs";
import type { ItemVfs } from "../../src/lib/bos-plugins/item-vfs";
import type { FSBackend } from "../../src/os/fs-types";

let env: Awaited<ReturnType<typeof useTestDataDir>> extends infer T ? T : never;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("item-vfs");
});
test.afterEach(async () => {
  await resetItemPlugins();
  delete (globalThis as Record<string, unknown>).__itemVfsProbe;
  await env.cleanup();
});

/** An item whose plugin hands the test its `sdk.vfs`. */
async function pluginVfs(): Promise<{ id: string; vfs: ItemVfs }> {
  const id = `vfs-item-${process.pid}-${++seq}`;
  await installOwnItem({ id, plugin: `  globalThis.__itemVfsProbe = sdk.vfs;\n  return { activate: async () => {} };` });
  return { id, vfs: (globalThis as Record<string, unknown>).__itemVfsProbe as ItemVfs };
}

test("bytes written to the user's Pictures read back identical, and the Files app's VFS sees them", async () => {
  const { vfs: own } = await pluginVfs();
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);
  await own.writeBuffer("/Pictures/card.png", png);
  expect([...(await own.readBuffer("/Pictures/card.png"))]).toEqual([...png]);
  expect([...(await vfs.readBuffer("/Pictures/card.png"))]).toEqual([...png]);
});

test("list, stat, mkdir, rename and remove work", async () => {
  const { vfs: own } = await pluginVfs();
  await own.mkdir("/Documents/Cards");
  await own.writeText("/Documents/Cards/ada.json", '{"name":"Ada"}');
  expect((await own.list("/Documents/Cards")).map((e) => e.name)).toEqual(["ada.json"]);
  expect(await own.stat("/Documents/Cards/ada.json")).toMatchObject({ type: "file", size: 14 });
  await own.rename("/Documents/Cards/ada.json", "/Documents/Cards/ada-lovelace.json");
  expect(await own.readText("/Documents/Cards/ada-lovelace.json")).toBe('{"name":"Ada"}');
  await own.remove("/Documents/Cards");
  expect((await own.list("/Documents")).map((e) => e.name)).not.toContain("Cards");
});

test("the conversation store's directory is refused, by name and with the reason", async () => {
  const { id, vfs: own } = await pluginVfs();
  await expect(own.writeText("/Documents/Chats/c-1.json", "{}")).rejects.toThrow(
    `plugin "${id}" may not write /Documents/Chats/c-1.json: /Documents/Chats is written by the conversation store only`,
  );
  await own.writeText("/Documents/note.txt", "x");
  await expect(own.rename("/Documents/note.txt", "/Documents/Chats/note.txt")).rejects.toThrow(/may not rename .* to \/Documents\/Chats\/note\.txt/);
  await expect(own.readText("/Documents/Chats/c-1.json")).rejects.toThrow(/may not read \/Documents\/Chats\/c-1\.json/);
});

for (const target of ["/Specs/user-specs/x.md", "/Specs/x.md", "/Docs/x.md", "/Projects/x.md"]) {
  test(`a write under a branch-scoped namespace is refused: ${target}`, async () => {
    const { vfs: own } = await pluginVfs();
    await expect(own.writeText(target, "x")).rejects.toThrow(new RegExp(`may not write ${target.replace(/[.]/g, "\\.")}: .*branch`));
  });
}

test("a remove or rename of a directory that contains a refused one is refused naming it, and Chats is intact", async () => {
  const { vfs: own } = await pluginVfs();
  await vfs.writeText("/Documents/Chats/c-keep.json", "{}");
  await expect(own.remove("/Documents")).rejects.toThrow(/may not remove \/Documents: it contains \/Documents\/Chats/);
  await expect(own.rename("/Documents", "/D2")).rejects.toThrow(/may not rename \/Documents: it contains \/Documents\/Chats/);
  await expect(own.remove("/Specs")).rejects.toThrow(/may not remove \/Specs/);
  await expect(own.remove("/")).rejects.toThrow(/may not remove \/: it contains/);
  expect(await vfs.readText("/Documents/Chats/c-keep.json")).toBe("{}");
  expect(existsSync(join(env.dir, "vfs", "Documents", "Chats", "c-keep.json"))).toBe(true);
});

test("a mount registered as branch-scoped is refused without anything here naming it", async () => {
  const { vfs: own } = await pluginVfs();
  const backend: FSBackend = {
    list: async () => [],
    stat: async () => ({ name: "x", path: "/x", type: "file", size: 0, modified: 0 }),
    readText: async () => "",
    readBuffer: async () => Buffer.alloc(0),
    writeText: async () => undefined,
    writeBuffer: async () => undefined,
    mkdir: async () => undefined,
    remove: async () => undefined,
    rename: async () => undefined,
    exists: async () => false,
  };
  vfs.registerMount("/Branchy/area", backend, { branchScoped: true });
  try {
    await expect(own.writeText("/Branchy/area/x.txt", "x")).rejects.toThrow(/may not write \/Branchy\/area\/x\.txt: .*branch/);
  } finally {
    vfs.unregisterMount("/Branchy/area");
  }
});
