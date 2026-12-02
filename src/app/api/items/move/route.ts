import { NextRequest, NextResponse } from "next/server";
import { moveItem, describeMove } from "@/system/items/move";

export const dynamic = "force-dynamic";

/** Move an item between the user's own marketplaces (071, FR-100) — what the
 *  Marketplace app's "Move to…" and the agent's app_move call. A refusal (the
 *  `check` step) is 400 and changed nothing; a later failure is 500 with every
 *  step's outcome and where the item is now. */
export async function POST(req: NextRequest) {
  const body = (await req.json()) as { itemId?: unknown; to?: unknown };
  const itemId = typeof body.itemId === "string" ? body.itemId.trim() : "";
  const to = typeof body.to === "string" ? body.to.trim() : "";
  if (!itemId || !to) return NextResponse.json({ ok: false, error: "itemId and to are required" }, { status: 400 });
  const result = await moveItem(itemId, to);
  const status = result.ok ? 200 : result.failedAt === "check" ? 400 : 500;
  const failed = result.steps.find((s) => !s.ok);
  return NextResponse.json({ ...result, ...(failed ? { error: failed.detail } : {}) }, { status });
}

/** What the move WOULD do (`?itemId=&to=`): both marketplaces and whether a
 *  push follows, or why it would be refused. Changes nothing. */
export async function GET(req: NextRequest) {
  const q = new URL(req.url).searchParams;
  const itemId = q.get("itemId")?.trim() ?? "";
  const to = q.get("to")?.trim() ?? "";
  if (!itemId || !to) return NextResponse.json({ error: "itemId and to are required" }, { status: 400 });
  return NextResponse.json(await describeMove(itemId, to));
}
