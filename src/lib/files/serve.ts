import "server-only";
import { NextResponse } from "next/server";
import { Readable } from "stream";
import * as vfs from "@/os/vfs";
import { resolveFileMime } from "@/lib/mime/resolve";
import { withCharset } from "@/lib/mime/content-type";
import { MimeDatabaseMissing } from "@/lib/mime/database";
import { FILE_DOCUMENT_SANDBOX, sandboxedDocumentHeaders } from "@/os/app-sandbox";

// Every answer is a sandboxed document (filesystems/001-vfs; 003-web-view FR-011):
// a file's bytes are served AT BOS'S ORIGIN, and an HTML or SVG file opened by
// navigation — a link, a new tab, a typed address — has no frame around it. Web
// View's frame and this header are the one list of tokens; an <img>, <video> or
// wallpaper ignores a subresource's CSP. nosniff: a file is what the MIME
// resolver says it is, never what a browser guesses from its bytes.
const SANDBOX = sandboxedDocumentHeaders(FILE_DOCUMENT_SANDBOX);

// Streaming a VFS file's bytes to the browser — the shared body of BOTH shapes
// of the raw-file route (`/api/fs/raw?path=…` and `/api/fs/raw/<path>`). One
// implementation so the two URL shapes can never disagree about a file's
// Content-Type or its 404 behavior; the routes differ only in how the path
// reaches them.

// Content-Type for STREAMED bytes comes from the one MIME resolver
// (src/lib/mime, 086 FR-006) — the same answer the Files app's menus and the
// associations routes act on, so what the browser is told and what the OS opens
// can never disagree. A type that is a kind of text/plain is sent as UTF-8.
//
// An unknown name is typed by its content: text is shown, binary stays
// application/octet-stream, which the browser downloads rather than renders.
async function contentTypeOf(vfsPath: string): Promise<string> {
  const { mime, ancestors } = await resolveFileMime(vfsPath);
  return withCharset(mime, ancestors);
}

/** What a `Range` header asks of a file of `size` bytes (RFC 9110 §14):
 *  one satisfiable range, an unsatisfiable one (416), or nothing this server
 *  honours — several ranges, another unit, a malformed header — which RFC 9110
 *  lets it answer with the whole file. */
export function parseRange(header: string | null, size: number): vfs.ByteRange | "unsatisfiable" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Number(m[2]);
  if (end < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end: Math.min(end, size - 1) };
}

/**
 * Stream one VFS file, without buffering it in memory (vfs.ts's `readStream`) —
 * the primitive a large-file consumer (e.g. a marketplace-item service mounting
 * the VFS over WebDAV) needs. Call it INSIDE `withFeatureScope` so a
 * branch-coupled mount (/Specs, /Docs) resolves against the right worktree.
 *
 * `rangeHeader`: the request's `Range`. One byte range is answered 206 with that
 * slice, so a <video> can seek (Workflows US24, FR-107); every answer
 * advertises `Accept-Ranges: bytes`.
 *
 * Anything unreadable — missing file, a directory, a path escaping the VFS root
 * (vfs.ts rejects it) — answers 404 with the error message rather than throwing,
 * because every caller is an HTTP route.
 */
export async function serveVfsFile(vfsPath: string, rangeHeader: string | null = null): Promise<NextResponse> {
  try {
    const info = await vfs.stat(vfsPath);
    // A directory has no bytes. Answered here rather than left to readStream,
    // which fails only AFTER the headers (with the directory's size as
    // Content-Length) have gone out — the browser sees a broken connection
    // instead of a miss. Relative links inside a previewed document ("docs/")
    // make directory URLs genuinely reachable, so this is a real case.
    if (info.type === "dir") return NextResponse.json({ error: `Not a file: ${vfsPath}` }, { status: 404, headers: SANDBOX });
    const type = await contentTypeOf(vfsPath);
    const range = parseRange(rangeHeader, info.size);
    if (range === "unsatisfiable") {
      return new NextResponse(null, { status: 416, headers: { "Content-Range": `bytes */${info.size}`, "Accept-Ranges": "bytes", ...SANDBOX } });
    }
    const nodeStream = await vfs.readStream(vfsPath, range ?? undefined);
    const webStream = Readable.toWeb(nodeStream as Readable) as ReadableStream;
    const headers: Record<string, string> = {
      "Content-Type": type,
      "Content-Length": String(range ? range.end - range.start + 1 : info.size),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      ...SANDBOX,
    };
    if (!range) return new NextResponse(webStream, { headers });
    return new NextResponse(webStream, {
      status: 206,
      headers: { ...headers, "Content-Range": `bytes ${range.start}-${range.end}/${info.size}` },
    });
  } catch (err) {
    // A host without the MIME database is not a missing file (the boot step
    // refuses it; this is the backstop).
    if (err instanceof MimeDatabaseMissing) throw err;
    return NextResponse.json({ error: (err as Error).message }, { status: 404, headers: SANDBOX });
  }
}
