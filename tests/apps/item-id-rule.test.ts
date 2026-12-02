// One item-id rule, and it never admits an id that is not a single, ordinary
// path segment (spec 057 FR-023; design fact 14, §3.3, §8 row 48).
//
//   npm run test:unit -- tests/apps/item-id-rule.test.ts
//
// An item id becomes a path segment everywhere: `system/<id>` (the install
// link), `user-apps/items/<id>`, `app-data/<id>`, `app-storage/<id>.json`, the
// `/apps/<id>/` route. The rule was written four times and the copies
// disagreed:
//   - the marketplace schema's ID_RE (`/^[a-zA-Z0-9._-]+$/`) accepted `.` and
//     `..` as marketplace and item ids — `itemLinkPath("..")` is `dataDir()`
//     itself;
//   - none refused a LEADING dot, so an item id such as
//     `.method-pack-opt-ins.json` made `system/<id>` BOS's own opt-in file,
//     which an install then `rm`s to replace with its link.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { isSafeItemId } from "../../src/os/item-id";
import { validateManifest } from "../../src/lib/marketplace/schema";

const SRC = join(__dirname, "..", "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

const manifest = (id: string, itemId: string) => ({
  id,
  name: "Acme",
  version: "1",
  items: [{ id: itemId, name: "Thing", app: { entrypoint: "items/thing/app", runtime: "iframe" } }],
});

test("an id is one ordinary path segment: never empty, '.', '..', dotted at the start, or holding a separator", () => {
  for (const ok of ["roleplay", "knowledge-base", "higgs_tts", "my.item", "a", "A1"]) expect(isSafeItemId(ok), ok).toBe(true);
  for (const bad of ["", ".", "..", ".hidden", ".method-pack-opt-ins.json", "a/b", "a\\b", "a b", "a:b", "é"]) {
    expect(isSafeItemId(bad), JSON.stringify(bad)).toBe(false);
  }
});

test("a marketplace manifest whose own id or an item's id is not a safe id is refused", () => {
  for (const bad of ["..", ".", ".hidden"]) {
    expect(() => validateManifest(manifest(bad, "thing")), `marketplace ${bad}`).toThrow(/invalid `id`/);
    expect(() => validateManifest(manifest("acme", bad)), `item ${bad}`).toThrow(/invalid `id`/);
  }
  expect(validateManifest(manifest("acme", "thing")).items[0].id).toBe("thing");
});

test("the item-id pattern lives in src/os/item-id.ts only", () => {
  // Same-looking patterns for OTHER kinds of id are not this rule: a service's
  // config file name, an agent id, a memory episode's topic, a tool's name (the
  // providers' rule, 062), a method release's version (074), a git remote's name.
  const OTHER_IDS = new Set(["app/api/services/[id]/config/route.ts", "lib/agent/memory/paths.ts", "lib/agent/memory/episodes.ts", "lib/agent/tool-bridge.ts", "lib/specs/method/releases.ts", "lib/gitops/remote-url.ts"]);
  const copies = sourceFiles(SRC)
    .map((file) => relative(SRC, file).split("\\").join("/"))
    .filter((rel) => !OTHER_IDS.has(rel))
    .filter((rel) => /\^\[(?:a-zA-Z|A-Za-z)0-9[._-]*\]/.test(readFileSync(join(SRC, rel), "utf8")));
  expect(copies).toEqual(["os/item-id.ts"]);
});
