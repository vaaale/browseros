import { parseUrlOrNull } from "@/lib/safe-parse";
// Framework-free media classification for the `web_view` tool (no React, no
// server-only): the v2 handler (components/agent/v2/FrontendToolsV2.tsx) shares it
// with the viewer's labels, so their notion of "this target is an image / a
// video / audio" cannot drift.
//
// It keeps NO list of extensions (086): a file NAME is typed by the one MIME
// resolver (src/lib/mime, asked through GET /api/mime), and a type is media by its
// family — image/, video/, audio/. The lookup is injected, so this module stays
// importable by the server and by a test.

export type MediaType = "image" | "video" | "audio";

/** `image/png` → "image", `video/mp4` → "video", `audio/mpeg` → "audio", anything else → null. */
export function mediaTypeFromMime(mime: string): MediaType | null {
  const value = mime.trim().toLowerCase();
  if (value.startsWith("image/")) return "image";
  if (value.startsWith("video/")) return "video";
  if (value.startsWith("audio/")) return "audio";
  return null;
}

/** What the browser asks to type some file names: the type of each, null for a
 *  name no rule knows (GET /api/mime). */
export type MimeLookup = (names: string[]) => Promise<(string | null)[]>;

/**
 * Classify a resolved `web_view` target as image, video, audio or non-media
 * (null → render as a document in the existing iframe). Handles the shapes a
 * target can take by the time the handler has resolved it: `/api/fs/raw?path=…`
 * (classify the VFS path, not the route), a `data:` URI (its own MIME prefix — no
 * lookup), any other URL or path (its pathname's file name), and a virtual media
 * endpoint whose pathname says nothing (a file name hiding in the query string).
 * The names are asked in one batch, the pathname's first.
 */
export async function classifyMediaTarget(src: string, lookup: MimeLookup): Promise<MediaType | null> {
  const value = typeof src === "string" ? src.trim() : "";
  if (!value) return null;
  if (value.toLowerCase().startsWith("data:")) return mediaTypeFromMime(value.slice(5).split(/[;,]/)[0] ?? "");
  const names = nameCandidates(value);
  if (names.length === 0) return null;
  const mimes = await lookup(names);
  for (const mime of mimes) {
    const type = mime ? mediaTypeFromMime(mime) : null;
    if (type) return type;
  }
  return null;
}

/**
 * A short human label for a target, used for the default window title and the
 * in-window "Could not load" card: the file's basename when it has one, else the
 * URL itself (a `data:` URI collapses to its MIME prefix — the payload is
 * megabytes of base64 and useless in an error message). A virtual endpoint is
 * titled by the file name in its query (`clip.mp4`, not `view`).
 */
export function mediaTargetLabel(src: string): string {
  const value = typeof src === "string" ? src.trim() : "";
  if (!value) return "";
  if (value.toLowerCase().startsWith("data:")) {
    const mime = value.slice(5).split(/[;,]/)[0] ?? "";
    return mime ? `data:${mime}` : "data URI";
  }
  const pathBase = baseOf(pathnameOf(value));
  if (looksLikeFileName(pathBase)) return pathBase;
  const url = parseUrl(value);
  for (const key of FILENAME_PARAMS) {
    const param = url?.searchParams.get(key);
    if (param && looksLikeFileName(baseOf(param))) return baseOf(param);
  }
  return pathBase || value;
}

// Query params that carry the real filename on a "virtual" media endpoint — a
// route like ComfyUI's `/view?filename=clip.mp4&subfolder=video&type=output`,
// where the pathname says nothing about the media type. Checked in this order,
// most explicit first.
const FILENAME_PARAMS = ["filename", "file", "path", "name"];

const baseOf = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
/** A name with an extension (`clip.mp4`) — not a dotfile, not a bare word. */
const looksLikeFileName = (base: string): boolean => base.lastIndexOf(".") >= 1;

/** The file names a target might be: its pathname's, then the well-known filename
 *  params, then every other param as a last resort (a virtual endpoint may spell
 *  it anything: `?f=clip.mp4`). Only names that have an extension are worth asking
 *  about, and a stray `?redirect=/home` has none. */
function nameCandidates(value: string): string[] {
  const out: string[] = [];
  const add = (p: string | null | undefined) => {
    const base = p ? baseOf(p) : "";
    if (looksLikeFileName(base) && !out.includes(base)) out.push(base);
  };
  add(pathnameOf(value));
  const url = parseUrl(value);
  if (url) {
    for (const key of FILENAME_PARAMS) add(url.searchParams.get(key));
    for (const param of url.searchParams.values()) add(param);
  }
  return out;
}

// The path portion a target's name should be read from: the `path` query
// param for the raw-file route (whose own pathname has no extension), the
// pathname for everything else.
function pathnameOf(value: string): string {
  const url = parseUrl(value);
  if (!url) return value.split(/[?#]/)[0] ?? value;
  if (url.pathname.startsWith("/api/fs/raw")) return url.searchParams.get("path") ?? url.pathname;
  return url.pathname;
}

function parseUrl(value: string): URL | null {
  // A relative target (/Pictures/chart.png) needs a base; it is never used.
  return parseUrlOrNull(value, "http://browseros.invalid");
}

// The same-origin route that re-serves external media
// (src/app/api/media-proxy/route.ts).
const MEDIA_PROXY_ROUTE = "/api/media-proxy";

/**
 * True when a resolved media target has to be re-served through BOS's media
 * proxy: an absolute `http(s)://` URL whose origin is not the page's own. A
 * relative/same-origin target (`/api/fs/raw?path=…`) and a `data:` URI are
 * already same-origin or inline, so they are left alone (A-8).
 *
 * The reason external media cannot be pointed at directly: when BOS itself is
 * served over HTTPS the browser blocks an `http://` media element as mixed
 * content, and it does so before the element ever fires a request — so the
 * viewer shows an error card for a URL that is perfectly alive (SC-006).
 */
export function needsProxy(url: string): boolean {
  const value = typeof url === "string" ? url.trim() : "";
  if (!/^https?:\/\//i.test(value)) return false;
  // Client-only comparison; on the server there is no page origin to compare
  // against, and this module is imported by framework-free callers.
  if (typeof window === "undefined") return false;
  const parsed = parseUrlOrNull(value);
  return parsed !== null && parsed.origin !== window.location.origin;
}

/**
 * A media URL the viewer can safely put in an `<img>`/`<video>`: external URLs
 * routed through the proxy, everything else unchanged. Both `web_view` handlers
 * (v2 FrontendToolsV2.tsx, v1 OSActions.tsx) call this so the proxy route path
 * lives in exactly one place. Classify and label the ORIGINAL target before
 * calling it — the proxied URL is about transport, not about what the target is.
 */
export function proxiedMediaUrl(url: string): string {
  return needsProxy(url) ? `${MEDIA_PROXY_ROUTE}?src=${encodeURIComponent(url)}` : url;
}
