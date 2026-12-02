// A2UI media from the user's files (Workflows US24, FR-106): the catalog's
// Image, Video and AudioPlayer take a VFS path (`/Videos/shot-01.mp4`) as their
// url and load it through BOS's raw-file route; anything else — a web URL, a
// data/blob URL, a BOS route — is used as given.

/** BOS's own URL space: a path under one of these is not a VFS path. */
const BOS_ROUTES = ["/api/", "/_next/", "/apps/"];

export function mediaSrc(url: string | undefined): string | undefined {
  if (!url || !url.startsWith("/") || url.startsWith("//")) return url;
  if (BOS_ROUTES.some((route) => url.startsWith(route))) return url;
  return `/api/fs/raw?path=${encodeURIComponent(url)}`;
}
