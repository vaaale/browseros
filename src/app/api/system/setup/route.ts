import { NextResponse } from "next/server";
import { patchNamespace } from "@/lib/config/store";
import { isFirstRun } from "@/lib/system/first-run";

export const dynamic = "force-dynamic";

// First run = setup not completed AND no usable AI credentials configured yet.
export async function GET() {
  return NextResponse.json({ firstRun: await isFirstRun() });
}

export async function POST() {
  await patchNamespace("system", { setupComplete: true });
  return NextResponse.json({ ok: true });
}
