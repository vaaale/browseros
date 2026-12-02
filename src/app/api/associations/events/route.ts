import { NextResponse } from "next/server";
import { answerForEventTypes } from "@/lib/associations/events";
import { statusFor } from "@/lib/http/vfs-status";

export const dynamic = "force-dynamic";

// 086: every event type BOS knows, with the apps that can handle it and the
// association set for it — Settings → Associations → Events. A thin delegate.
export async function GET() {
  try {
    return NextResponse.json(await answerForEventTypes());
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: statusFor(err) });
  }
}
