import { NextRequest, NextResponse } from "next/server";
import { withFeatureScope, scopeFromHeaders } from "@/lib/specs/feature-context";
import { statusFor } from "@/lib/http/vfs-status";
import { answerForFile } from "@/lib/associations/open";

export const dynamic = "force-dynamic";

// 086: the one answer about a file — what Open uses, what Open with lists. A thin
// delegate: the lookup lives in src/lib/associations. Runs in the caller's
// feature scope, like every VFS read, so a branch-coupled mount resolves right.
export async function GET(req: NextRequest) {
  const path = new URL(req.url).searchParams.get("path");
  if (!path) return NextResponse.json({ error: "path is required" }, { status: 400 });
  return withFeatureScope(scopeFromHeaders(req.headers), async () => {
    try {
      return NextResponse.json(await answerForFile(path));
    } catch (err) {
      return NextResponse.json({ error: (err as Error).message }, { status: statusFor(err) });
    }
  });
}
