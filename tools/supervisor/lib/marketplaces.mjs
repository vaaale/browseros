import { promises as fs } from "node:fs";
import path from "node:path";

// The user's own marketplaces — the Supervisor's copy of the discovery rule
// (071, design §1). BOS's is src/lib/marketplace/writable.ts; the Supervisor
// cannot import BOS source, so the rule is written twice and held to ONE
// fixture (tests/fixtures/user-marketplaces.mjs) by two contract tests
// (tests/supervisor/marketplaces.test.mjs, tests/apps/writable-contract.test.ts).
// Change one, and the other's test is where you find out.
//
// The rule: every directory under `<dataDir>/user-marketplaces/` whose name is
// one safe path segment is a writable marketplace, and the directory IS the
// registration. Only one holding `.git` can hold items.

export const WRITABLE_DIR = "user-marketplaces";

/** os/item-id.ts's rule, restated: letters, digits, `.`, `_`, `-`, never
 *  leading with a dot. */
const SAFE_ID = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/;

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
    throw err;
  }
}

/** `{ id, root, isRepo }` for every marketplace directory, sorted by id. */
export async function listWritableMarketplaces(dataDir) {
  const base = path.join(dataDir, WRITABLE_DIR);
  let entries;
  try {
    entries = await fs.readdir(base, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  // A LINK counts, as in BOS's listing (src/lib/marketplace/writable.ts): a
  // marketplace can be a checkout of the user's own, linked in. One that leads
  // nowhere is listed and is not a repository.
  const ids = entries.filter((e) => (e.isDirectory() || e.isSymbolicLink()) && SAFE_ID.test(e.name)).map((e) => e.name).sort();
  const out = [];
  for (const id of ids) {
    const root = path.join(base, id);
    let st = null;
    try {
      st = await fs.stat(root);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (st && !st.isDirectory()) continue;
    out.push({ id, root, isRepo: st ? await exists(path.join(root, ".git")) : false });
  }
  return out;
}

/** The repository marketplace holding `items/<itemId>`, or null — unique,
 *  because item ids are unique across writable marketplaces (071 FR-011). */
export async function marketplaceOfItem(dataDir, itemId) {
  if (!SAFE_ID.test(itemId)) return null;
  for (const mk of await listWritableMarketplaces(dataDir)) {
    if (mk.isRepo && (await exists(path.join(mk.root, "items", itemId)))) return mk;
  }
  return null;
}
