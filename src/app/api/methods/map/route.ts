import { NextRequest, NextResponse } from "next/server";
import { registeredMethod } from "@/lib/specs/method/install";
import { getMethodMap, MethodMapError } from "@/lib/specs/method/map";

export const dynamic = "force-dynamic";

// A method's Map (076 FR-002) — a thin delegate.
//   GET ?pack=<id> → { map } — null when the method's source draws none;
//                    502 when the pack's source answered a map BOS cannot draw.

export async function GET(req: NextRequest) {
  const pack = req.nextUrl.searchParams.get("pack")?.trim();
  if (!pack) return NextResponse.json({ error: "pack is required" }, { status: 400 });
  if (!(await registeredMethod(pack))) return NextResponse.json({ error: `No installed method "${pack}".` }, { status: 404 });
  try {
    return NextResponse.json({ map: await getMethodMap(pack) });
  } catch (err) {
    if (err instanceof MethodMapError) return NextResponse.json({ error: err.message }, { status: 502 });
    throw err;
  }
}
