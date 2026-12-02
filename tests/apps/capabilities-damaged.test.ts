// A damaged grants file is reported — never read as "never granted" and then
// overwritten with the manifest's grants.
//
//   npm run test:unit -- tests/apps/capabilities-damaged.test.ts
//
// REPRODUCTION. src/system/items/capabilities.ts was
//
//     export async function readCapabilities(id) {
//       try { return JSON.parse(await fs.readFile(…capabilities.json…)).capabilities; }
//       catch { return undefined; }
//     }
//
// so a grants file it could not read or parse came back as "this item was
// never granted anything". resolveCapabilities then fell through to the
// pre-035 migration and wrote the item's MANIFEST grants over it — the grants
// the user had changed in Settings → Apps, silently replaced. Only "no file"
// means never granted; anything else names the file.
//
// That "pre-035 migration" was itself the larger defect: it wrote whatever an
// app's own app.json declared into the grants file on the first read, so every
// installed app — from any marketplace — was granted what it asked for,
// declaration-gated capabilities included. It is gone: an install decides the
// grants (tests/apps/install-grants.test.ts), and a read never writes one. The
// last test here pins that "no file" stays "never granted".

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { readCapabilities } from "../../src/system/items/capabilities";
import { readAppGrants } from "../../src/lib/apps/store";
import { itemConfigDir } from "../../src/system/items/installed";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("capabilities-damaged");
});
test.afterEach(() => env.cleanup());

const fileOf = (id: string) => join(itemConfigDir(id), "capabilities.json");

test("a damaged grants file throws naming it, and the manifest's grants are not written over it", async () => {
  mkdirSync(itemConfigDir("dmg-item"), { recursive: true });
  const damaged = '{"capabilities": ["voice", "fs:re';
  writeFileSync(fileOf("dmg-item"), damaged);

  await expect(readCapabilities("dmg-item")).rejects.toThrow(/capabilities\.json.*damaged/);
  // The app page route's read — it must fail, never answer "no grants".
  await expect(readAppGrants("dmg-item")).rejects.toThrow(/capabilities\.json.*damaged/);
  expect(readFileSync(fileOf("dmg-item"), "utf8"), "the damaged file was overwritten").toBe(damaged);
});

test("a grants file that is JSON but not a grants record is damaged too", async () => {
  mkdirSync(itemConfigDir("shape-item"), { recursive: true });
  writeFileSync(fileOf("shape-item"), JSON.stringify({ grants: ["voice"] }));
  await expect(readCapabilities("shape-item")).rejects.toThrow(/capabilities\.json.*damaged/);
});

test("no grants file is 'never granted' — and reading the app does not grant what its app.json declares", async () => {
  // An installed app (one link to its item, 035) declaring a capability, with
  // no grants file: the state of an app whose install granted nothing.
  const item = join(env.dir, "marketplace", "acme", "items", "new-item");
  mkdirSync(join(item, "app"), { recursive: true });
  writeFileSync(join(item, "app", "app.json"), JSON.stringify({ id: "new-item", name: "New", capabilities: ["voice"] }));
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(item, join(env.dir, "system", "new-item"));

  expect(await readCapabilities("new-item")).toBeUndefined();
  expect(await readAppGrants("new-item")).toEqual([]);
  expect(existsSync(fileOf("new-item")), "a read wrote the manifest's declaration as a grant").toBe(false);
});
