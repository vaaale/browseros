// Reproduction: every screenshot in every docs page rendered as a broken image.
//
// The Docs app renders a page's markdown verbatim inside an iframe served from
// `/apps/docs/...`, so `![x](../../assets/marketplace/01.png)` resolved against
// THAT url and 404'd. Nothing served docs/assets/** at all — /api/docs returns
// only markdown (store.ts's resolveDocPath refuses anything not ending .md) —
// so the shipped marketplace tutorial's ten screenshots had never once appeared,
// and neither did the setup guide's six.
//
// This covers the client half: turning a reference as WRITTEN in a page into
// the url that serves it. The server half is docs-asset-route.test.ts.
//   npm run test:unit -- tests/apps/docs-asset-url.test.ts
import { test, expect } from "@playwright/test";
import { docAssetPath, docAssetType, docAssetUrl, safeDocUrl } from "../../src/lib/docs/asset-url";

// The page the setup guide actually lives at, as /api/docs reports it.
const GUIDE = ["usage", "getting-started/setup-guide.md"] as const;

test("a `../../assets/` reference resolves to the shared docs/assets tree", () => {
  // The convention every shipped page uses: climb out of the section back to
  // the docs root, where `assets/` sits beside `usage/` and `dev/`.
  expect(docAssetPath(...GUIDE, "../../assets/setup-wizard-01-ai-provider.png")).toBe(
    "assets/setup-wizard-01-ai-provider.png",
  );
  expect(docAssetUrl(...GUIDE, "../../assets/setup-wizard-01-ai-provider.png")).toBe(
    "/api/docs/asset/assets/setup-wizard-01-ai-provider.png",
  );
});

test("a reference is resolved against the PAGE, not the section root", () => {
  // The bug that made a correct fix look wrong: a bare `assets/x.png` is a
  // sibling-directory reference, and must NOT be silently treated as
  // docs-root-relative just because that is what the author probably meant.
  expect(docAssetPath(...GUIDE, "assets/x.png")).toBe("usage/getting-started/assets/x.png");
  expect(docAssetPath("dev", "assistant/overview.md", "./diagrams/loop.png")).toBe("dev/assistant/diagrams/loop.png");
  expect(docAssetPath("usage", "introduction.md", "../assets/BOS Desktop.png")).toBe("assets/BOS Desktop.png");
});

test("a path segment is percent-encoded — docs/assets ships names with spaces", () => {
  expect(docAssetUrl("usage", "introduction.md", "../assets/BOS Desktop.png")).toBe(
    "/api/docs/asset/assets/BOS%20Desktop.png",
  );
});

test("references that are not ours are left alone, not rewritten", () => {
  for (const src of [
    "https://example.com/a.png",
    "http://example.com/a.png",
    "data:image/png;base64,AAAA",
    "//example.com/a.png",
    "/public/a.png",
    "",
  ]) {
    expect(docAssetUrl(...GUIDE, src), src).toBeNull();
  }
});

test("a link to another PAGE is not an asset", () => {
  // urlTransform sees href as well as src; a doc-to-doc link must survive.
  expect(docAssetUrl(...GUIDE, "./docker-keycloak.md")).toBeNull();
  expect(docAssetUrl(...GUIDE, "../../dev/architecture-overview.md")).toBeNull();
});

test("climbing out of the docs root is refused", () => {
  expect(docAssetPath(...GUIDE, "../../../package.json")).toBeNull();
  expect(docAssetPath(...GUIDE, "../../../../etc/passwd.png")).toBeNull();
  expect(docAssetUrl(...GUIDE, "../../../.env.png")).toBeNull();
});

test("the passthrough still sanitizes — overriding urlTransform replaces react-markdown's own", () => {
  // Without this, wiring the rewrite in would have QUIETLY removed the
  // protection that dropped `javascript:` hrefs.
  expect(safeDocUrl("javascript:alert(1)")).toBe("");
  expect(safeDocUrl("JaVaScRiPt:alert(1)")).toBe("");
  expect(safeDocUrl("vbscript:x")).toBe("");
  expect(safeDocUrl("data:text/html,<script>")).toBe("");
  // …while everything a docs page legitimately links to survives.
  expect(safeDocUrl("https://example.com")).toBe("https://example.com");
  expect(safeDocUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
  expect(safeDocUrl("./other.md")).toBe("./other.md");
  expect(safeDocUrl("#anchor")).toBe("#anchor");
  expect(safeDocUrl("/api/docs/asset/assets/x.png")).toBe("/api/docs/asset/assets/x.png");
});

test("the served content types are the allowlist, and nothing else is servable", () => {
  expect(docAssetType("assets/a.png")).toBe("image/png");
  expect(docAssetType("assets/a.JPG")).toBe("image/jpeg");
  expect(docAssetType("assets/a.svg")).toBe("image/svg+xml");
  expect(docAssetType("usage/introduction.md")).toBeNull();
  expect(docAssetType("assets/notes.txt")).toBeNull();
  expect(docAssetType("assets/noextension")).toBeNull();
});
