import { NextResponse } from "next/server";
import { promises as fs } from "fs";
import { dataDir } from "@/os/data-dir";

export const dynamic = "force-dynamic";

// Cheap readiness probe used by the self-modification Supervisor's build/health
// gate (specs/005-self-modification/spec.md §4) and for version liveness.
// 200 + { ok: true } means the process is up and can read its data root.
export async function GET() {
  // Readability IS the question here, so any failure answers "no" — with the
  // reason alongside, so an unreadable data root says why.
  let dataReadable = false;
  let dataError: string | undefined;
  try {
    await fs.access(dataDir());
    dataReadable = true;
  } catch (err) {
    dataError = (err as Error).message;
  }
  return NextResponse.json({
    ok: true,
    dataDir: dataDir(),
    dataReadable,
    ...(dataError ? { dataError } : {}),
    // Set per version by the Supervisor (active/next/previous) when launched.
    version: process.env.BOS_VERSION_LABEL ?? null,
    uptimeSeconds: Math.round(process.uptime()),
  });
}
