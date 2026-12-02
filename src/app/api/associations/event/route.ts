import { NextRequest, NextResponse } from "next/server";
import { answerForEvent } from "@/lib/associations/events";
import { EventApiError } from "@/lib/events/types";
import { statusFor } from "@/lib/http/vfs-status";

export const dynamic = "force-dynamic";

// 086: the one answer about an event — what Open uses, what Open with lists, and the
// file it refers to. A thin delegate to src/lib/associations.
export async function GET(req: NextRequest) {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 });
  try {
    return NextResponse.json(await answerForEvent(id));
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof EventApiError ? err.status : statusFor(err) });
  }
}
