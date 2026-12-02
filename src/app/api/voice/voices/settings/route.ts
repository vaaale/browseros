import { NextResponse } from "next/server";
import { settingsVoice } from "@/lib/voice/voices";

export const dynamic = "force-dynamic";

// What Settings → Voice speaks with (067 FR-006, ADR-7) — a thin delegate over
// src/lib/voice/voices.ts. Its own route so an app asking only this need not
// list every engine (each list may take up to 5 s).
//
// GET → { settings: SettingsVoice }   (an engine that is gone, or whose list
//       fails, is the answer's `error`; a voice config that cannot be read is
//       a 500 naming it)

export async function GET() {
  try {
    return NextResponse.json({ settings: await settingsVoice() });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
