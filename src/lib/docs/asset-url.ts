// Image (and other media) references inside a documentation page.
//
// ISOMORPHIC ON PURPOSE — no `server-only`, no `fs`, no `path`. The Docs app is
// a client component and needs the same notion of "what is an asset reference
// and where does it point" that the server route uses to serve one. Splitting
// that knowledge across the boundary is how you get a URL the client builds and
// the server refuses.
//
// Paths here are always DOCS-ROOT-relative: the docs root is the directory
// holding `usage/`, `dev/` and the shared `assets/`, which is why an asset
// reference cannot be expressed against a section root and /api/docs (whose
// paths ARE section-relative) could never have served one.

/** The media a docs page may embed, and what to serve each as. Markdown pages
 *  are served by /api/docs and are deliberately NOT in here: a `](./other.md)`
 *  is a link between pages, not an asset, and must be left alone. */
export const DOC_ASSET_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  mp4: "video/mp4",
  webm: "video/webm",
};

/** Content type for a docs-root-relative asset path, or null if the extension
 *  is not one this surface serves. */
export function docAssetType(relPath: string): string | null {
  const base = relPath.slice(relPath.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null; // no extension, or a dotfile with none
  return DOC_ASSET_TYPES[base.slice(dot + 1).toLowerCase()] ?? null;
}

/** Collapse "." and ".." against a segment list. Returns null when the path
 *  climbs above the root it started from — refused here rather than clamped,
 *  so `../../../package.json` can never resolve to `package.json`. */
function normalize(segments: string[]): string[] | null {
  const out: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment !== "..") {
      out.push(segment);
      continue;
    }
    if (out.length === 0) return null;
    out.pop();
  }
  return out;
}

/** Resolve an image `src` exactly as written in a docs page to a path relative
 *  to the DOCS ROOT.
 *
 *  `section`/`pagePath` are the page's own coordinates as /api/docs reports
 *  them (e.g. "usage" + "getting-started/setup-guide.md"), because a relative
 *  reference means nothing without the file it was written in. It is resolved
 *  against the page's DIRECTORY, like every other relative reference on the
 *  web — a bare `assets/x.png` is a sibling directory, not a shorthand for the
 *  shared tree, and guessing otherwise would make two different references
 *  mean the same file.
 *
 *  Returns null for anything that is not a same-tree relative asset reference:
 *  an absolute URL, a root-absolute path, a link to another page, or a path
 *  that climbs out of the docs root. */
export function docAssetPath(section: string, pagePath: string, src: string): string | null {
  const trimmed = src.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) return null; // root-absolute, or protocol-relative "//host"
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null; // http:, data:, mailto:, …

  // A query or fragment is meaningless for a file on disk; drop it and resolve
  // what is left. `#anchor` alone is a same-page link, not an asset.
  const bare = trimmed.split(/[?#]/, 1)[0];
  if (!bare) return null;

  const pageDir = pagePath.split("/").slice(0, -1);
  const resolved = normalize([section, ...pageDir, ...bare.split("/")]);
  if (!resolved || resolved.length === 0) return null;

  const relPath = resolved.join("/");
  return docAssetType(relPath) === null ? null : relPath;
}

/** The URL that serves `src` for a page at (section, pagePath), or null when
 *  the reference is not ours to rewrite — in which case it must be rendered
 *  verbatim. */
export function docAssetUrl(section: string, pagePath: string, src: string): string | null {
  const relPath = docAssetPath(section, pagePath, src);
  if (relPath === null) return null;
  return `/api/docs/asset/${relPath.split("/").map(encodeURIComponent).join("/")}`;
}

/** What to render for a URL this module does NOT rewrite.
 *
 *  Supplying `urlTransform` to react-markdown REPLACES its built-in one, which
 *  is what normally drops `javascript:`-style URLs — so the passthrough case
 *  has to keep doing that job instead of handing the url back verbatim. Mirrors
 *  the upstream policy: relative and same-page references pass, a known-safe
 *  protocol passes, everything else (including `data:`) is dropped. */
const SAFE_PROTOCOLS = /^(https?|ircs?|mailto|tel|xmpp):/i;
export function safeDocUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return trimmed;
  // Relative, root-absolute, same-page, query-only — no protocol to vet.
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  return SAFE_PROTOCOLS.test(trimmed) ? trimmed : "";
}
