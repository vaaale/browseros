import { NextRequest, NextResponse } from "next/server";
import { callerFromRequest } from "@/lib/assistant/conversation-access";
import { readJsonBody } from "@/lib/http/json-body";
import { withFeatureScope, scopeFromHeaders } from "@/lib/specs/feature-context";
import { cloneVoice, listVoices, settingsVoice, VoiceLibraryError, type CloneRequest } from "@/lib/voice/voices";

export const dynamic = "force-dynamic";

// The voice library (066 ADR-8) — a thin delegate over src/lib/voice/voices.ts.
//
// GET  ?engine=<id>&usage=1 → { engines: EngineVoices[], settings: SettingsVoice }
//      (usage: Settings only; settings: what Settings → Voice speaks with, 067)
// POST { engine, label, transcript, audio: { path } | { path, bytes, mimeType? } }
//      → { voice: { engine, id, label } }

function refusal(err: unknown): NextResponse {
  if (err instanceof VoiceLibraryError) return NextResponse.json({ error: err.message }, { status: err.status });
  return NextResponse.json({ error: (err as Error).message }, { status: 500 });
}

export async function GET(req: NextRequest) {
  const params = new URL(req.url).searchParams;
  try {
    const [engines, settings] = await Promise.all([
      listVoices({
        ...(params.get("engine") ? { engine: params.get("engine")! } : {}),
        usage: params.get("usage") === "1",
        caller: callerFromRequest(req),
      }),
      settingsVoice(),
    ]);
    return NextResponse.json({ engines, settings });
  } catch (err) {
    return refusal(err);
  }
}

export async function POST(req: NextRequest) {
  const bodyResult = await readJsonBody<CloneRequest | null>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
  if (!bodyResult.body || typeof bodyResult.body !== "object") return NextResponse.json({ error: "the body must be an object" }, { status: 400 });
  const body = bodyResult.body;
  // The reference is a VFS path, read (and with bytes, written) inside the
  // caller's feature scope, exactly as /api/fs does.
  return withFeatureScope(scopeFromHeaders(req.headers), async () => {
    try {
      return NextResponse.json({ voice: await cloneVoice(body, callerFromRequest(req)) });
    } catch (err) {
      return refusal(err);
    }
  });
}
