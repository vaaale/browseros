// An app facet that APPEARS on an existing item is never catalogued — so the
// app vanishes from the desktop and its icon reverts to a generic one.
//
// REPRODUCTION (production, 2026-10-10): the OKF Knowledge Base was a
// services-only item. Its redesign added an `app/` facet — built, bundled,
// `app/dist/index.html` and `app/app.json` present on disk. The user noticed a
// generic icon, reinstalled to refresh it, and the app disappeared from the
// desktop and the dock. Settings still reported it installed.
//
// Its marketplace.json entry:
//
//   { id, name, description, services: { entrypoint, version } }     ← no `app`
//
// while every comparable item carries
//
//   app: { entrypoint, runtime, version, icon: "TrendingUp" }
//
// One cause, both symptoms: the icon is resolved from `items[].app.icon`
// (src/lib/apps/store.ts), and the install path offers only what the catalog
// declares. `reconcileLocalManifest` is where that entry should have gained its
// app facet, but:
//
//   const known = new Set(kept.map((i) => i.id));
//   const added = scanned.filter((i) => !known.has(i.id));
//
// An item already in the manifest is never re-examined against the scan. The
// reconcile DROPS a declared facet whose files are gone — "a facet whose files
// are gone is a false advertisement" — and the inverse is equally false
// advertising: a facet that exists and is installable, which the catalog says
// nothing about. Pruning without adding is the asymmetry.
//
// 034 FR-004 (merge only, never regenerate) is preserved: a declared facet is
// never overwritten, only an ABSENT one is filled in.
//
//   npm run test:unit -- tests/services/manifest-facet-appears.test.ts
import "./_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync, readFileSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "./_test-env";

function git(cwd: string, args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
}

/** One of the user's own marketplaces (071: `user-marketplaces/<id>/`). */
const ownRoot = (dataDir: string) => join(dataDir, "user-marketplaces", "own");

/** A services-only item already catalogued, which has since grown an app/. */
function layOut(dataDir: string): void {
  const apps = ownRoot(dataDir);
  const item = join(apps, "items", "okf-knowledge-base");
  mkdirSync(join(item, "services"), { recursive: true });
  writeFileSync(join(item, "services", "service.json"), JSON.stringify({ id: "okf-knowledge-base", name: "OKF Knowledge Base", version: "1.0.0" }));
  // The facet that appeared: built app, with an icon declared in app.json.
  mkdirSync(join(item, "app", "dist"), { recursive: true });
  writeFileSync(join(item, "app", "app.json"), JSON.stringify({ id: "okf-knowledge-base", name: "OKF Knowledge Base", icon: "Library", entry: "src/main.tsx" }));
  writeFileSync(join(item, "app", "dist", "index.html"), "<html></html>");

  writeFileSync(
    join(apps, "marketplace.json"),
    JSON.stringify(
      {
        id: "own", name: "My Apps", version: "1.0.0", description: "mine",
        items: [{
          id: "okf-knowledge-base",
          name: "OKF Knowledge Base",
          description: "curated description the user wrote",
          services: { entrypoint: "items/okf-knowledge-base", version: "1.0.0" },
        }],
      },
      null, 2,
    ) + "\n",
  );
  git(apps, ["init", "-q", "-b", "main"]);
  git(apps, ["add", "-A"]);
  git(apps, ["commit", "-q", "-m", "catalogued while services-only"]);
}

function manifestOf(dataDir: string): { items: Record<string, unknown>[] } {
  return JSON.parse(readFileSync(join(ownRoot(dataDir), "marketplace.json"), "utf8")) as { items: Record<string, unknown>[] };
}

test("a facet that appeared on disk is added to the existing entry", async () => {
  const { dir, cleanup } = useTestDataDir("manifest-facet-appears");
  try {
    layOut(dir);
    // Drive the product path: listCatalog() is what the Marketplace app calls,
    // and it reconciles the local manifest on the way through.
    const { listCatalog } = await import("../../src/lib/marketplace/client");
    await listCatalog();

    const entry = manifestOf(dir).items.find((i) => i.id === "okf-knowledge-base")!;
    expect(entry.app, "the app exists on disk and is installable — the catalog must say so").toBeTruthy();
    const app = entry.app as Record<string, unknown>;
    expect(app.entrypoint).toBe("items/okf-knowledge-base/app");
    // Both symptoms are this one field: the installed app's icon is resolved
    // from items[].app.icon.
    expect(app.icon, "no icon here is exactly why the app showed a generic one").toBe("Library");
  } finally {
    await cleanup();
  }
});

test("curated fields and already-declared facets are never overwritten", async () => {
  const { dir, cleanup } = useTestDataDir("manifest-facet-curation");
  try {
    layOut(dir);
    // Drive the product path: listCatalog() is what the Marketplace app calls,
    // and it reconciles the local manifest on the way through.
    const { listCatalog } = await import("../../src/lib/marketplace/client");
    await listCatalog();

    const entry = manifestOf(dir).items.find((i) => i.id === "okf-knowledge-base")!;
    // 034 FR-004: merge only. Filling an ABSENT facet is not licence to
    // regenerate the entry — the user's own description and the services facet
    // they curated must survive untouched.
    expect(entry.description).toBe("curated description the user wrote");
    expect((entry.services as Record<string, unknown>).version).toBe("1.0.0");
  } finally {
    await cleanup();
  }
});
