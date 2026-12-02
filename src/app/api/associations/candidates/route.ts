import { NextRequest, NextResponse } from "next/server";
import { candidatesFor, KeyError } from "@/lib/associations/registry";
import { statusFor } from "@/lib/http/vfs-status";

export const dynamic = "force-dynamic";

// 086: what a key is, and which apps may be chosen for it — Settings →
// Associations' picker. A thin delegate to the registry.
export async function GET(req: NextRequest) {
  const key = new URL(req.url).searchParams.get("key");
  if (!key) return NextResponse.json({ error: "key is required" }, { status: 400 });
  try {
    return NextResponse.json(await candidatesFor(key));
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof KeyError ? 400 : statusFor(err) });
  }
}
