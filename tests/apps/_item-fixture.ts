// Real item folders, installed through the real install code (spec 057 design
// §8). A fixture here writes an item's FILES — `plugin/bos-plugin.json`,
// `plugin/index.js`, `lib/*.js`, `agents/<id>/AGENT.md`, `app/…` — and nothing
// BOS writes: never `system/<id>`, `plugins.json`, an opt-in or `data/agents`.
// Those are the steps under test, and a fixture that stands in for a step
// cannot detect that the step is missing (AGENTS.md §1.1).
//
//   installOwnItem(spec)            → installItem (the app_build path)
//   writeMarketplace(dataDir, mid, [...]) → a clone under marketplace/<mid>/;
//                                          install it with installMarketplaceItem
//   linkAsBefore057(itemDir, id)         → the pre-057 install: the link alone.
//                                          ONLY for the grandfathering test, whose
//                                          subject is exactly that state.

import { existsSync, mkdirSync, writeFileSync } from "fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "crypto";
import { dirname, join } from "path";
import { installItem } from "../../src/lib/apps/store";
import { installItemLink } from "../../src/system/marketplace/install/symlinkManager";
import { listWritableMarketplaces } from "../../src/lib/marketplace/writable";
import { dataDir } from "../../src/os/data-dir";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { registerClone } from "../fixtures/registered-marketplace";
import { installMarketplaceItem } from "../../src/lib/marketplace/client";
import { ItemOriginRefusedError } from "../../src/system/items/origin-opt-in";

export { registerClone };

export interface ItemFixtureSpec {
  id: string;
  name?: string;
  /** The plugin factory's body. `sdk` and `id` (the item id) are in scope; it
   *  must `return` the module, e.g. `return { activate: async () => {} };`. */
  plugin?: string;
  /** `bos-plugin.json`'s `id`. Default: the item id. */
  pluginManifestId?: string;
  pluginVersion?: string;
  /** `bos-plugin.json`'s `uses` (065), written as given — so a test can write
   *  an invalid one. Absent: the field is left out. */
  pluginUses?: unknown;
  /** Any other files, item-root-relative. */
  files?: Record<string, string>;
}

/** The item's files, item-root-relative — what an author would commit. */
export function itemFiles(spec: ItemFixtureSpec): Record<string, string> {
  const files: Record<string, string> = { ...(spec.files ?? {}) };
  if (spec.plugin !== undefined) {
    files["plugin/bos-plugin.json"] = JSON.stringify({
      id: spec.pluginManifestId ?? spec.id,
      name: spec.name ?? spec.id,
      version: spec.pluginVersion ?? "1.0.0",
      entry: "index.js",
      ...(spec.pluginUses !== undefined ? { uses: spec.pluginUses } : {}),
    });
    files["plugin/index.js"] = `module.exports = function (sdk) {\n  const id = ${JSON.stringify(spec.id)};\n${spec.plugin}\n};\n`;
  }
  return files;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

/** Install an item of the user's own work through installItem. An own item
 *  lives in one of the user's marketplaces (071), so a data dir that has none
 *  gets one, `own`, first — with exactly one there is nothing to choose. */
export async function installOwnItem(spec: ItemFixtureSpec) {
  if (!(await listWritableMarketplaces()).some((m) => m.isRepo)) makeMarketplace(dataDir(), "own");
  return installItem({ name: spec.name ?? spec.id, id: spec.id, files: itemFiles(spec) });
}

export interface MarketplaceFixtureItem extends ItemFixtureSpec {
  /** The catalog entry's facet keys. Default: `serverPlugin` when the item has a
   *  plugin. Paths are relative to the marketplace root (`items/<id>/…`). */
  catalog?: Record<string, unknown>;
}

/** A registered marketplace's clone at `<dataDir>/marketplace/<mid>/`:
 *  `marketplace.json` listing the items, each item's files under `items/<id>/`,
 *  and its registry entry (`registerClone`). Returns the clone's directory; an
 *  item's own directory is `<clone>/items/<id>`. */
export function writeMarketplace(dataDir: string, mid: string, items: MarketplaceFixtureItem[]): string {
  const clone = join(dataDir, "marketplace", mid);
  for (const item of items) writeTree(join(clone, "items", item.id), itemFiles(item));
  const catalog = items.map((item) => ({
    id: item.id,
    name: item.name ?? item.id,
    description: `fixture item ${item.id}`,
    ...(item.catalog ?? (item.plugin !== undefined ? { serverPlugin: { entrypoint: `items/${item.id}/plugin`, version: "1.0.0" } } : {})),
  }));
  mkdirSync(clone, { recursive: true });
  writeFileSync(join(clone, "marketplace.json"), JSON.stringify({ id: mid, name: mid, version: "1", items: catalog }, null, 2));
  if (!existsSync(join(clone, ".git"))) execFileSync("git", ["init", "-q", "-b", "main"], { cwd: clone });
  execFileSync("git", ["add", "--all"], { cwd: clone });
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@bos.test", "commit", "-qm", "fixture", "--allow-empty"], { cwd: clone });
  registerClone(dataDir, mid);
  return clone;
}

export async function installFixtureWithConsent(marketplaceId: string, itemId: string) {
  try {
    return await installMarketplaceItem(marketplaceId, itemId);
  } catch (err) {
    if (!(err instanceof ItemOriginRefusedError) || !err.commit) throw err;
    return installMarketplaceItem(marketplaceId, itemId, { trust: true, commit: err.commit });
  }
}

/** The pre-057 install of an item that is already on disk: its link alone,
 *  with no consent recorded (nothing could record one before 057). */
export function linkAsBefore057(itemDir: string, id: string) {
  return installItemLink(itemDir, id);
}

/** An installed item that OWNS CONVERSATIONS (059).
 *
 *  A real install through `installItem`, with an app facet — the subject here
 *  is the item's data, not its code, and a plugin facet would drag plugin
 *  loading into every test that just needs an owner.
 *
 *  It returns the owner's id and a way to spell a conversation id it owns. It
 *  deliberately does NOT create the conversation: that goes through the store
 *  (`saveConversationMessages`, later `create`), because a fixture that writes
 *  the file itself stands in for the step under test and so cannot detect that
 *  the step is missing (AGENTS.md §1.1). */
export async function installConversationOwner(id: string): Promise<{
  id: string;
  /** `app.<id>.<uuid>` — a fresh uuid per call unless one is given. */
  conversationId: (uuid?: string) => string;
}> {
  await installOwnItem({ id, files: { "app/index.html": "<!doctype html>" } });
  return { id, conversationId: (uuid = randomUUID()) => `app.${id}.${uuid}` };
}

// ── hook sets (060) ─────────────────────────────────────────────────────────
//
// An installed item whose plugin registers one hook of each CLASS — provider,
// contributor, observer — through the real `sdk.registerHooks`. 060's phases
// each need to ask "does this set apply to this run, and what did its failure
// do?", and asking it of a hand-built HookSet proves only that composeHooks
// works: it skips registration, scope normalisation, the plugin registry and
// `selectRunHooks`, which is where 057 put the answer.
//
// An item plugin is loaded from a FILE and runs in-process, so its hooks
// cannot close over a test's variables; they record on globalThis instead and
// the test reads them back through `hookSetCalls()`.

export interface HookSetCall {
  /** `<itemId>:<setId>` — the plugin id the registry gave the set. */
  set: string;
  hook: string;
  conversationId: string;
  runKind: string;
  /** What the PROVIDER was handed — the real blocks, from the real starter.
   *  Only on a `composeSystemPrompt` call. */
  blocks?: Record<string, string>;
}

interface HookGlobal {
  __bosHookSetCalls?: HookSetCall[];
}

/** Every hook call the fixture's sets have made, in order. */
export function hookSetCalls(): HookSetCall[] {
  return (globalThis as HookGlobal).__bosHookSetCalls ?? [];
}

/** Call in `beforeEach` AND `afterEach`: this outlives a test's data dir. */
export function resetHookSetCalls(): void {
  (globalThis as HookGlobal).__bosHookSetCalls = [];
}

export interface HookSetFixtureSpec {
  /** The set's id within the item. Default `"turn"`. */
  setId?: string;
  /** Left out, the set gets DEFAULT_HOOK_SCOPE — BOS-owned chat runs only. */
  scope?: { owners?: "any" | Array<"bos" | "self">; runKinds?: string[] };
  /** A JS EXPRESSION over `(ctx, blocks)` for the PROVIDER's return. Absent:
   *  the set registers no provider, which is the common case — most sets have
   *  no business replacing the prompt. */
  provides?: string;
  /** A JS expression over `(ctx)` for the CONTRIBUTOR's return. */
  contributes?: string;
  /** Register the observer (`afterToolCall`). Default true. */
  observes?: boolean;
}

/** The plugin source for such a set. Exposed on its own so a test can register
 *  two sets in one item, or combine this with other SDK calls. */
export function hookSetPlugin(spec: HookSetFixtureSpec = {}): string {
  const setId = spec.setId ?? "turn";
  // `record` is written into the plugin, so it must be source, not a closure.
  const record = (hook: string, extra = "") =>
    `((globalThis.__bosHookSetCalls ??= []).push({ set: id + ":" + ${JSON.stringify(setId)}, hook: ${JSON.stringify(hook)}, conversationId: ctx.conversationId, runKind: ctx.runKind${extra} }))`;
  const hooks: string[] = [];
  if (spec.provides !== undefined) {
    hooks.push(
      `composeSystemPrompt: async (ctx, blocks) => { ${record("composeSystemPrompt", ", blocks: { ...blocks }")}; return (${spec.provides}); }`,
    );
  }
  if (spec.contributes !== undefined) {
    hooks.push(`extendSystemPrompt: async (ctx) => { ${record("extendSystemPrompt")}; return (${spec.contributes}); }`);
  }
  if (spec.observes !== false) {
    hooks.push(`afterToolCall: async (call, result, ctx) => { ${record("afterToolCall")}; }`);
  }
  return `  return { activate: async () => {
    sdk.registerHooks({
      id: ${JSON.stringify(setId)},
      name: "060 fixture set",
      ${spec.scope ? `scope: ${JSON.stringify(spec.scope)},` : ""}
      hooks: { ${hooks.join(", ")} },
    });
  } };`;
}

/** Install such an item. The caller still boots it (`loadAllPlugins`) — that
 *  is a step under test in its own right, and a fixture that performs it
 *  cannot detect that it is missing. */
export async function installHookSetItem(id: string, spec: HookSetFixtureSpec = {}) {
  await installOwnItem({ id, plugin: hookSetPlugin(spec) });
  return {
    id,
    /** The registry's id for the set, which is what Settings and errors name. */
    pluginId: `${id}:${spec.setId ?? "turn"}`,
    conversationId: (uuid = randomUUID()) => `app.${id}.${uuid}`,
  };
}

/** Put the process-global item-plugin state back: unload every loaded item
 *  plugin (its ledger, hook sets included, is released) and forget every load
 *  failure. Both live on globalThis and outlive a test's data dir, so a file
 *  that leaves them behind fails an innocent file that runs next in the same
 *  worker (AGENTS.md §3, "reset everything it writes"). */
export async function resetItemPlugins(): Promise<void> {
  const { listLoadedPlugins, unloadItemPlugin, listItemPluginLoadFailures, clearItemPluginLoadFailure } = await import(
    "../../src/lib/bos-plugins/loader"
  );
  for (const m of listLoadedPlugins()) await unloadItemPlugin(m.id);
  for (const f of listItemPluginLoadFailures()) clearItemPluginLoadFailure(f.itemId);
}
