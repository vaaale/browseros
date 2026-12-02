// A REGISTERED marketplace, as `addMarketplace` leaves one: its clone under
// `<dataDir>/marketplace/<id>/` and its entry in `config/marketplaces.json`.
//
// A clone directory alone is not a registered marketplace: every op that names
// one by id refuses an id that is not registered
// (tests/apps/marketplace-id-traversal.test.ts). So a fixture that lays out a
// clone by hand — or `git clone`s one — registers it too, standing in for the
// whole of the add rather than half of it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";

/** Record `id` in `<dataDir>/config/marketplaces.json`, as `addMarketplace` does. */
export function registerClone(dataDir: string, id: string): void {
  const file = join(dataDir, "config", "marketplaces.json");
  const list = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Array<{ id: string }>) : [];
  if (list.some((m) => m.id === id)) return;
  mkdirSync(dirname(file), { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(file, JSON.stringify([...list, { id, url: `fixture:${id}`, name: id, addedAt: now, lastSynced: now }], null, 2));
}
