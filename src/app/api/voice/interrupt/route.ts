import { NextRequest, NextResponse } from "next/server";
import { loadVoiceConfig } from "@/lib/voice/config";
import { getVoiceEngine, findActiveAudioSink } from "@/lib/voice/engine-registry";
import { currentPresenceSession } from "@/lib/voice/presence";
import { readJsonBody } from "@/lib/http/json-body";
import "@/lib/voice/tts"; // side-effect: ensures built-in engines are registered

export const dynamic = "force-dynamic";

// POST { engine?, sessionId? } — stop the engine that was SPEAKING: a
// conversation's voice's engine (066 ADR-5), else the configured one.
export async function POST(req: NextRequest) {
  const bodyResult = await readJsonBody<{ engine?: unknown; sessionId?: unknown } | null>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
  const body = bodyResult.body ?? {};
  if (body.engine !== undefined && (typeof body.engine !== "string" || !body.engine)) {
    return NextResponse.json({ error: "engine must be a voice engine's id" }, { status: 400 });
  }
  // The engine session belongs to the presence window now, so the browser no
  // longer tracks an id — the server knows which session is live.
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : currentPresenceSession()?.sessionId ?? "";
  const engineId = (body.engine as string | undefined) ?? (await loadVoiceConfig()).ttsProvider;
  const engine = getVoiceEngine(engineId);
  if (!engine && body.engine !== undefined) {
    return NextResponse.json({ error: `the voice engine "${engineId}" is not installed — nothing to interrupt` }, { status: 404 });
  }
  await engine?.interrupt(sessionId);
  // A sink that took over playback buffers its own audio, so it must stop too.
  const sink = await findActiveAudioSink(engineId);
  await sink?.interrupt(sessionId);
  return NextResponse.json({ ok: true });
}
