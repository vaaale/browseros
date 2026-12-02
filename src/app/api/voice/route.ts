import { NextRequest, NextResponse } from "next/server";
import { loadVoiceConfig, saveVoiceConfig, maskVoiceConfig, VoiceConfigValueError } from "@/lib/voice/config";
import { readJsonBody } from "@/lib/http/json-body";
import type { VoiceConfig } from "@/lib/voice/types";
import { listVoiceEngines } from "@/lib/voice/engine-registry";
import { engineSettingsNamespace } from "@/lib/voice/engine-settings";
import "@/lib/voice/tts"; // side-effect: ensures built-in engines are registered

export const dynamic = "force-dynamic";

export async function GET() {
  let cfg;
  try {
    cfg = await loadVoiceConfig();
  } catch (err) {
    // A damaged settings file is reported, so Settings → Voice can say so —
    // never replaced by defaults the next save would write back.
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
  const engines = listVoiceEngines().map((e) => {
    const settingsNamespace = engineSettingsNamespace(e.id);
    return {
      id: e.id,
      displayName: e.displayName,
      surface: e.surface,
      // The browser's segmenter needs each cue's kind (054 FR-008).
      ...(e.cues ? { cues: e.cues } : {}),
      // Settings → Voice draws the item's panel beside its engine.
      ...(settingsNamespace ? { settingsNamespace } : {}),
    };
  });
  // The OpenAI key answered blank, `secretsSet` saying one is stored.
  return NextResponse.json({ ...maskVoiceConfig(cfg), engines });
}

export async function PATCH(req: NextRequest) {
  const bodyResult = await readJsonBody<{ patch?: Partial<VoiceConfig> } | null>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
  const body = bodyResult.body;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "the body must be an object" }, { status: 400 });
  const patch = body.patch ?? (body as Partial<VoiceConfig>);
  try {
    const cfg = await saveVoiceConfig(patch);
    return NextResponse.json(maskVoiceConfig(cfg));
  } catch (err) {
    // A refused value is the caller's (400); a file that cannot be read or
    // written is BOS's, answered with its cause (500).
    const status = err instanceof VoiceConfigValueError ? 400 : 500;
    return NextResponse.json({ error: (err as Error).message }, { status });
  }
}
