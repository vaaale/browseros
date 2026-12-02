import { NextRequest, NextResponse } from "next/server";
import { getMimeDatabase } from "@/lib/mime/database";
import { mimeForName } from "@/lib/mime/resolve";
import { statusFor } from "@/lib/http/vfs-status";

export const dynamic = "force-dynamic";

// 086: what the one MIME resolver says file NAMES are — how the browser types a
// name without keeping an extension list of its own (the `web_view` tool). By name
// only: nothing is opened. A thin delegate to src/lib/mime.
export async function GET(req: NextRequest) {
  const names = new URL(req.url).searchParams.getAll("name");
  if (names.length === 0) return NextResponse.json({ error: "name is required" }, { status: 400 });
  try {
    const db = await getMimeDatabase();
    return NextResponse.json({ mimes: names.map((n) => mimeForName(db, n)) });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: statusFor(err) });
  }
}
