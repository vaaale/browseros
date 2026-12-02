import { NextRequest, NextResponse } from "next/server";
import { behindBastion } from "@/lib/system/bastion";

export const dynamic = "force-dynamic";

// Returns whether BOS is running in multi-user mode (launched by a bastion) and,
// if so, the current user's username (injected by the bastion proxy as
// x-bos-username). behindBastion() is the one server-side multi-user signal.
export async function GET(req: NextRequest) {
  const multiUser = behindBastion();
  const username = multiUser ? (req.headers.get("x-bos-username") ?? null) : null;
  return NextResponse.json({ multiUser, username });
}
