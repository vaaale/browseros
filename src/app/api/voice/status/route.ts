import { NextResponse } from "next/server";
import { loadVoiceConfig } from "@/lib/voice/config";
import { activeEngineStatus } from "@/lib/voice/engine-status";

export const dynamic = "force-dynamic";

// GET — is the active voice engine ready? (Settings → Voice "Check".)
export async function GET() {
  return NextResponse.json(await activeEngineStatus(await loadVoiceConfig()));
}
