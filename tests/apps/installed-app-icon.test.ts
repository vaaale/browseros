// Reproduction for "an installed marketplace item's icon reverts to the default
// after every BOS restart" (reported for `follow-the-money` and `workflows`).
//
// The install path takes the icon from the item's CATALOG entry —
//   src/lib/marketplace/client.ts: installItemApp(item.id, { icon: item.app.icon, ... })
// — and installItemApp() deliberately persists nothing (035 FR-001/FR-009).
// The read path the desktop boots from never looks at that entry at all:
//   src/lib/apps/store.ts, readApp(): icon: typeof m.icon === "string" ? m.icon : pickIcon(name)
// where `m` is the item's own app/app.json. For both reported items that file
// carries the guessed `"icon": "Puzzle"` that installItem() wrote at build time
// (`input.icon || pickIcon(input.name)`), while the catalog entry declares the
// real icon ("TrendingUp" / "Workflow"). So the correct icon lived only in the
// install response, and the next boot read the guess back out of app.json.
//
//   npm run test:unit -- tests/apps/installed-app-icon.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, symlinkSync, writeFileSync, readFileSync, existsSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { installItem, installItemApp, listInstalledManifests, readApp } from "../../src/lib/apps/store";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";

/** The user's own marketplace (071: `user-marketplaces/<id>/`, a git repo). */
const ownMarketplace = (dir: string) => (existsSync(join(dir, "user-marketplaces", "own", ".git")) ? join(dir, "user-marketplaces", "own") : makeMarketplace(dir, "own"));

/** An item installed the way 035 installs one: content wherever its marketplace
 *  put it, plus ONE symlink at system/<id>. `catalogIcon`/`manifestIcon` are the
 *  two records that disagreed in the bug. */
function installFixture(
  dir: string,
  opts: { id: string; name: string; marketplaceId?: string; catalogIcon?: string; manifestIcon?: string },
): void {
  const local = !opts.marketplaceId;
  const cloneDir = local ? ownMarketplace(dir) : join(dir, "marketplace", opts.marketplaceId!);
  const itemDir = join(cloneDir, "items", opts.id);
  mkdirSync(join(itemDir, "app"), { recursive: true });
  writeFileSync(join(itemDir, "app", "index.html"), "<!doctype html><title>x</title>");
  writeFileSync(
    join(itemDir, "app", "app.json"),
    JSON.stringify({ id: opts.id, name: opts.name, ...(opts.manifestIcon ? { icon: opts.manifestIcon } : {}) }, null, 2),
  );
  writeFileSync(
    join(cloneDir, "marketplace.json"),
    JSON.stringify(
      {
        id: opts.marketplaceId ?? "own",
        name: opts.marketplaceId ?? "my-marketplace",
        version: "1.0.0",
        items: [
          {
            id: opts.id,
            name: opts.name,
            description: "",
            app: {
              entrypoint: `items/${opts.id}/app`,
              runtime: "iframe",
              version: "1.0.0",
              ...(opts.catalogIcon ? { icon: opts.catalogIcon } : {}),
            },
          },
        ],
      },
      null,
      2,
    ) + "\n",
  );
  mkdirSync(join(dir, "system"), { recursive: true });
  symlinkSync(itemDir, join(dir, "system", opts.id));
}

test("a restart rehydrates the catalog icon, not the guess baked into app.json", async () => {
  const { dir, cleanup } = useTestDataDir("app-icon-restart-local");
  try {
    // Exactly the on-disk state of the reported `follow-the-money`.
    installFixture(dir, { id: "follow-the-money", name: "Follow the Money", catalogIcon: "TrendingUp", manifestIcon: "Puzzle" });

    // The desktop's boot read — a fresh process, nothing but disk.
    const manifests = await listInstalledManifests();
    const app = manifests.find((m) => m.id === "follow-the-money");
    expect(app).toBeTruthy();
    expect(app!.icon).toBe("TrendingUp");
  } finally {
    await cleanup();
  }
});

test("install and the next boot agree on the icon for a remote marketplace item", async () => {
  const { dir, cleanup } = useTestDataDir("app-icon-restart-remote");
  try {
    installFixture(dir, { id: "workflows", name: "Workflow Manager", marketplaceId: "acme", catalogIcon: "Workflow", manifestIcon: "Puzzle" });

    // What the Marketplace install applies (src/lib/marketplace/client.ts).
    const installed = await installItemApp("workflows", { name: "Workflow Manager", icon: "Workflow", origin: "marketplace", marketplaceId: "acme" });
    expect(installed.icon).toBe("Workflow");

    // What the next boot resolves. These must not disagree.
    expect((await readApp("workflows"))!.icon).toBe("Workflow");
  } finally {
    await cleanup();
  }
});

test("an item whose catalog entry declares no icon still falls back to its own app.json", async () => {
  const { dir, cleanup } = useTestDataDir("app-icon-no-catalog-icon");
  try {
    installFixture(dir, { id: "gadget", name: "Gadget", marketplaceId: "acme", manifestIcon: "Wrench" });
    expect((await readApp("gadget"))!.icon).toBe("Wrench");
  } finally {
    await cleanup();
  }
});

test("installItem persists a DECLARED icon and never a guessed one", async () => {
  const { dir, cleanup } = useTestDataDir("app-icon-install-item");
  const own = ownMarketplace(dir);
  try {
    await installItem({ name: "Guessy", id: "guessy", files: { "app/index.html": "<p>hi</p>" } });
    const guessed = JSON.parse(readFileSync(join(own, "items", "guessy", "app", "app.json"), "utf8")) as Record<string, unknown>;
    // A guess is a render-time fallback, not a durable declaration: persisting it
    // is what shadowed the catalog icon for both reported items.
    expect(guessed.icon).toBeUndefined();
    // Still shown, resolved at read time.
    expect((await readApp("guessy"))!.icon).toBe("Puzzle");

    await installItem({ name: "Declared", id: "declared", icon: "Rocket", files: { "app/index.html": "<p>hi</p>" } });
    const declared = JSON.parse(readFileSync(join(own, "items", "declared", "app", "app.json"), "utf8")) as Record<string, unknown>;
    expect(declared.icon).toBe("Rocket");
    expect((await readApp("declared"))!.icon).toBe("Rocket");
  } finally {
    await cleanup();
  }
});

test("rebuilding an installed item with a new icon updates its catalog entry", async () => {
  const { dir, cleanup } = useTestDataDir("app-icon-rebuild");
  const own = ownMarketplace(dir);
  try {
    installFixture(dir, { id: "money", name: "Money", catalogIcon: "Puzzle", manifestIcon: "Puzzle" });
    // app_build for an already-installed item, declaring a different icon. The
    // catalog is the record the desktop resolves from, so it has to follow.
    await installItem({ name: "Money", id: "money", icon: "TrendingUp", files: { "app/index.html": "<p>v2</p>" } });

    const catalog = JSON.parse(readFileSync(join(own, "marketplace.json"), "utf8")) as {
      items: { id: string; app?: { icon?: string } }[];
    };
    expect(catalog.items.find((i) => i.id === "money")?.app?.icon).toBe("TrendingUp");
    expect((await readApp("money"))!.icon).toBe("TrendingUp");
    expect(existsSync(join(own, "items", "money", "app", "index.html"))).toBe(true);
  } finally {
    await cleanup();
  }
});
