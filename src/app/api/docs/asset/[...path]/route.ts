import { NextResponse } from "next/server";
import { createReadStream } from "fs";
import { Readable } from "stream";
import { getDocAsset } from "@/lib/docs/store";

// Serves the images a documentation page embeds.
//
// /api/docs serves markdown TEXT as JSON; this is its sibling for the bytes a
// page points at, because the two have genuinely different contracts (a JSON
// document vs. a typed binary stream) and folding them together would mean a
// response shape that depends on the extension.
//
// PATH-SHAPED for the same reason /api/fs/raw/[...path] is: the path is the
// docs-root-relative location of the file (`assets/foo.png`), so the URL reads
// like the thing it serves and a browser caches it as one. The client builds
// these URLs with src/lib/docs/asset-url.ts, which is also what decides here
// whether a given path is an asset at all.
export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  // Next.js has already percent-decoded each segment, so joining them yields
  // the path verbatim — including the spaces in names like "BOS Desktop.png".
  const { path: segments } = await ctx.params;
  const asset = await getDocAsset((segments ?? []).join("/"));
  if (!asset) return NextResponse.json({ error: "asset not found" }, { status: 404 });

  // Streamed, not buffered — the same shape src/lib/files/serve.ts uses, so a
  // large screenshot never sits in memory in full.
  const body = Readable.toWeb(createReadStream(asset.absPath)) as ReadableStream;
  return new NextResponse(body, {
    headers: {
      "Content-Type": asset.contentType,
      "Content-Length": String(asset.size),
      // An installed item ships its own docs, so some of what this serves is
      // third-party content on BOS's own origin. `default-src 'none'` is what
      // stops an SVG navigated to directly from running script there; nosniff
      // stops the content type being second-guessed.
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      // Not cached: the docs root follows the active feature branch and each
      // preview worktree, so the same URL legitimately means different bytes
      // per version — and a stale screenshot is the exact failure this route
      // exists to fix.
      "Cache-Control": "no-store",
    },
  });
}
