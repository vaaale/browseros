import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import * as vfs from "@/os/vfs";
import { getMimeDatabase } from "@/lib/mime/database";
import { statusFor } from "@/lib/http/vfs-status";
import { mimeForName } from "@/lib/mime/resolve";
import type { VfsEntry } from "@/os/types";
import { withFeatureScope, scopeFromHeaders } from "@/lib/specs/feature-context";

export const dynamic = "force-dynamic";

/** Each file with the type its NAME gives (086) — no file is opened to list a
 *  folder. A folder, or a name no rule knows, carries none. */
async function withMime(entries: VfsEntry[]): Promise<VfsEntry[]> {
  const db = await getMimeDatabase();
  return entries.map((e) => {
    const mime = e.type === "file" ? mimeForName(db, e.name) : null;
    return mime ? { ...e, mime } : e;
  });
}

// Every VFS request runs inside the caller's feature scope (027-vfs-specfs): a
// write under a branch-coupled mount (/Specs, /Docs) resolves the
// conversation (`x-bos-conversation`) from the request headers, and that
// conversation's active branch on the server, so it lands on the right
// feature branch. Unmounted paths ignore the scope entirely.
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const op = searchParams.get("op") ?? "list";
  const p = searchParams.get("path") ?? "/";
  return withFeatureScope(scopeFromHeaders(req.headers), async () => {
    try {
      if (op === "list") return NextResponse.json({ entries: await withMime(await vfs.list(p)) });
      if (op === "read") return NextResponse.json({ content: await vfs.readText(p) });
      if (op === "stat") return NextResponse.json({ entry: await vfs.stat(p) });
      return NextResponse.json({ error: `Unknown op: ${op}` }, { status: 400 });
    } catch (err) {
      return NextResponse.json({ error: (err as Error).message }, { status: statusFor(err) });
    }
  });
}

export async function POST(req: NextRequest) {
  const bodyResult = await readJsonBody<Record<string, unknown>>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
  const body: Record<string, unknown> = bodyResult.body;
  const op = String(body.op ?? "");
  return withFeatureScope(scopeFromHeaders(req.headers), async () => {
    try {
      switch (op) {
        case "write":
          await vfs.writeText(String(body.path), String(body.content ?? ""));
          return NextResponse.json({ ok: true });
        case "mkdir":
          await vfs.mkdir(String(body.path));
          return NextResponse.json({ ok: true });
        case "delete":
          await vfs.remove(String(body.path));
          return NextResponse.json({ ok: true });
        case "rename":
          await vfs.rename(String(body.path), String(body.to));
          return NextResponse.json({ ok: true });
        case "copy":
          // `to` is the destination folder; the server resolves a
          // collision-safe sibling name and returns the created path.
          return NextResponse.json({ ok: true, to: await vfs.copy(String(body.from), String(body.to)) });
        case "move":
          return NextResponse.json({ ok: true, to: await vfs.move(String(body.from), String(body.to)) });
        default:
          return NextResponse.json({ error: `Unknown op: ${op}` }, { status: 400 });
      }
    } catch (err) {
      return NextResponse.json({ error: (err as Error).message }, { status: statusFor(err) });
    }
  });
}
