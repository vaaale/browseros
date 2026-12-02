// WHERE a conversation's bytes live is decided in ONE place:
// src/lib/assistant/conversation-location.ts (059 §3.1, design §8 row 1).
//
//   npm run test:unit -- tests/assistant/conversation-location-single-source.test.ts
//
// 057 added `ownerOf` — an id of the form `app.<item>.<uuid>` names an item as
// its owner — and deliberately stopped there, refusing such an id outright
// because nothing could store one (`src/os/chats-dir.ts`: "Until 059 records
// who owns a conversation…"). The store reaches the filesystem through
// `conversationPath` alone, so an app-owned conversation resolved to
// `/Documents/Chats/app.<item>.<uuid>.json` — inside the user's own chat
// folder, which is exactly where a private conversation must not be.
//
// This is the sibling of tests/os/chats-dir-single-source.test.ts: that one
// keeps the VFS path single-sourced, this one keeps the OWNER-dependent
// location single-sourced.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "../apps/_item-fixture";
import { conversationLocation, ItemNotInstalledError } from "../../src/lib/assistant/conversation-location";
import { itemDataDir } from "../../src/lib/bos-plugins/item-data";

const ROOT = join(__dirname, "../..");
const UUID = "2f1c9a84-5b6e-4d7f-8a90-1c2d3e4f5a6b";

test("a BOS conversation still resolves to the VFS, unchanged", async () => {
  const { cleanup } = useTestDataDir("conv-loc-bos");
  try {
    const loc = await conversationLocation("c-abc123");
    expect(loc.kind).toBe("vfs");
    expect(loc.path).toBe("/Documents/Chats/c-abc123.json");
  } finally {
    await cleanup();
  }
});

test("an app-owned conversation resolves into its item's own data directory, not the VFS", async () => {
  const { cleanup } = useTestDataDir("conv-loc-item");
  try {
    const owner = await installConversationOwner("roleplay");
    const loc = await conversationLocation(owner.conversationId(UUID));

    expect(loc.kind, "an app-owned conversation must not be stored in the VFS").toBe("item");
    if (loc.kind !== "item") return;
    expect(loc.item).toBe("roleplay");
    // Under the item's canonical data dir — the same one 057's sdk.data uses,
    // so there is one notion of "this item's data".
    expect(loc.dir).toBe(join(itemDataDir("roleplay"), "conversations"));
    expect(loc.path).toBe(join(itemDataDir("roleplay"), "conversations", `${UUID}.json`));
    expect(loc.attachmentsDir).toBe(join(itemDataDir("roleplay"), "conversations", "attachments"));
    // The decisive assertion: nothing about it points at the user's chat folder.
    expect(loc.path).not.toContain("Documents/Chats");
  } finally {
    await cleanup();
  }
});

test("an id naming an item that is not installed is refused, not resolved", async () => {
  const { cleanup } = useTestDataDir("conv-loc-absent");
  try {
    // FR-010. The files outlive an ordinary uninstall (FR-003), so answering
    // "no such conversation" would make a reinstallable item look like data
    // loss — the refusal has to say which item.
    await expect(conversationLocation(`app.gone.${UUID}`)).rejects.toThrow(ItemNotInstalledError);
    await expect(conversationLocation(`app.gone.${UUID}`)).rejects.toThrow(/not installed/);
  } finally {
    await cleanup();
  }
});

test("a malformed app id is BOS-owned, and resolves as an ordinary BOS conversation", async () => {
  const { cleanup } = useTestDataDir("conv-loc-malformed");
  try {
    // Clarify: `ownerOf` already reads these as BOS-owned. No second
    // classification of ids — such a conversation simply does not exist, and
    // 404s like any other unknown BOS id.
    for (const id of [`app..${UUID}`, "app.roleplay.not-a-uuid", `app.../escape.${UUID}`]) {
      const loc = await conversationLocation(id);
      expect(loc.kind, id).toBe("vfs");
    }
  } finally {
    await cleanup();
  }
});

/** The file with comments removed, so documentation can keep naming the path. */
function codeOnly(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "__tests__" || name === "node_modules" ? [] : sourceFiles(full);
    return /\.(ts|tsx|mjs)$/.test(name) ? [full] : [];
  });
}

test("no module outside conversation-location.ts builds an app-owned conversation's path", () => {
  // The subdirectory an item's conversations live in is ONE string
  // (`ITEM_CONVERSATIONS_DIR`): declared where `sdk.data` refuses it, used
  // where the store resolves it. A third mention — or any other module joining
  // a path under `itemDataDir` with its own `"conversations"` literal — is a
  // second answer to "where does this live", which is the twelve-copies
  // failure tests/os/chats-dir-single-source.test.ts exists for.
  const files = sourceFiles(join(ROOT, "src")).map((f) => relative(ROOT, f));
  const code = new Map(files.map((rel) => [rel, codeOnly(readFileSync(join(ROOT, rel), "utf8"))]));

  const referencesConstant = files.filter((rel) => /ITEM_CONVERSATIONS_DIR/.test(code.get(rel)!));
  expect(referencesConstant.sort()).toEqual([
    "src/lib/assistant/conversation-location.ts",
    "src/lib/bos-plugins/item-data.ts",
  ]);

  // Spelling the segment instead of importing it, in a module that also builds
  // item-data paths, is the way around the constant.
  const spellsItOut = files
    .filter((rel) => rel !== "src/lib/bos-plugins/item-data.ts")
    .filter((rel) => /itemDataDir/.test(code.get(rel)!) && /["'`]conversations["'`]/.test(code.get(rel)!));
  expect(spellsItOut, "these build an item-data path with their own 'conversations' literal").toEqual([]);
});
