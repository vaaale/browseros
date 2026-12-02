// The server half of the broken-image bug (see docs-asset-url.test.ts for the
// reproduction): nothing served docs/assets/** at all, so every reference the
// Docs app rewrites needed a route to land on.
//
// Driven through the route handler, not through a resolver helper, because the
// product reaches this only as an <img src> — a helper-level test would have
// passed while the catch-all segment decoding, the 404 shape and the content
// type all stayed wrong.
//   npm run test:unit -- tests/apps/docs-asset-route.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, statSync, symlinkSync, writeFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { GET } from "../../src/app/api/docs/asset/[...path]/route";

// Real pages in this repo reference these; they are the fixture on purpose —
// a synthetic docs root would not have caught that the route resolves against
// process.cwd()/docs the same way getDoc() does.
const REAL_ASSET = "assets/setup-wizard-01-ai-provider.png";
const REAL_ASSET_WITH_SPACE = "assets/BOS Desktop.png";

/** Call the handler the way Next will: one already-percent-decoded segment per
 *  path component. */
function serve(relPath: string) {
  const segments = relPath.split("/");
  return GET(new Request(`http://t/api/docs/asset/${segments.map(encodeURIComponent).join("/")}`), {
    params: Promise.resolve({ path: segments }),
  });
}

/** Install an item the only way installs are recorded: one `system/<id>`
 *  symlink to the item directory (035-install-by-symlink). */
function installItemWithFiles(dataDir: string, id: string, files: Record<string, Buffer | string>): void {
  const itemPath = join(dataDir, "user-apps", "items", id);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(itemPath, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  mkdirSync(join(dataDir, "system"), { recursive: true });
  symlinkSync(itemPath, join(dataDir, "system", id));
}

// Smallest valid PNG — enough to assert bytes travel intact.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("a docs asset is served as its own bytes, with the right content type", async () => {
  const { cleanup } = useTestDataDir("docs-asset-serve");
  try {
    const res = await serve(REAL_ASSET);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.length).toBe(statSync(join(process.cwd(), "docs", REAL_ASSET)).size);
    // Not merely non-empty — actually a PNG.
    expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  } finally {
    await cleanup();
  }
});

test("a name with a space survives the catch-all's decoded segments", async () => {
  const { cleanup } = useTestDataDir("docs-asset-space");
  try {
    const res = await serve(REAL_ASSET_WITH_SPACE);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
  } finally {
    await cleanup();
  }
});

test("an installed item's own assets are served — the same overlay the tree uses", async () => {
  const { dir, cleanup } = useTestDataDir("docs-asset-item");
  try {
    installItemWithFiles(dir, "widgets", {
      "docs/usage/Widgets/getting-started.md": "# Using Widgets\n\n![w](../../assets/widget.png)\n",
      "docs/assets/widget.png": PNG,
    });

    const res = await serve("assets/widget.png");
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
  } finally {
    await cleanup();
  }
});

test("BOS's own assets win a collision — an item extends the tree, never shadows it", async () => {
  const { dir, cleanup } = useTestDataDir("docs-asset-collision");
  try {
    installItemWithFiles(dir, "widgets", { [`docs/${REAL_ASSET}`]: PNG });

    const res = await serve(REAL_ASSET);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG), "the item's file must not be served").toBe(false);
  } finally {
    await cleanup();
  }
});

test("markdown is NOT servable here — /api/docs owns pages", async () => {
  const { cleanup } = useTestDataDir("docs-asset-md");
  try {
    expect((await serve("usage/introduction.md")).status).toBe(404);
  } finally {
    await cleanup();
  }
});

test("traversal out of the docs root is refused, however it is spelled", async () => {
  const { cleanup } = useTestDataDir("docs-asset-traversal");
  try {
    for (const p of ["../package.json", "../../etc/passwd", "assets/../../package.json", "assets/../../README.md"]) {
      expect((await serve(p)).status, p).toBe(404);
    }
  } finally {
    await cleanup();
  }
});

test("a missing asset is a 404, not a 500", async () => {
  const { cleanup } = useTestDataDir("docs-asset-missing");
  try {
    expect((await serve("assets/nope.png")).status).toBe(404);
    expect((await serve("assets")).status, "a directory is not an asset").toBe(404);
  } finally {
    await cleanup();
  }
});

test("a served asset cannot execute — an item's docs are third-party content", async () => {
  const { dir, cleanup } = useTestDataDir("docs-asset-csp");
  try {
    installItemWithFiles(dir, "widgets", {
      "docs/assets/evil.svg": '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    });

    const res = await serve("assets/evil.svg");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  } finally {
    await cleanup();
  }
});
