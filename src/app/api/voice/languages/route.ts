import { NextResponse } from "next/server";
import { loadVoiceConfig } from "@/lib/voice/config";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { logger } from "@/lib/logging";

export const dynamic = "force-dynamic";

// Omnivoice's supported speech languages (parallel id/name arrays). Proxied
// so the browser needn't reach the Omnivoice host directly. Best-effort: an
// empty list if it cannot be asked, so the UI falls back to a text input — but
// the reason travels with it (`error`) and is logged, rather than an empty list
// being indistinguishable from "no languages".
export async function GET() {
  const cfg = await loadVoiceConfig();
  const fallback = (error: string) => {
    logger().warn("voice.api", "could not list OmniVoice languages", { error });
    return NextResponse.json({ languages: [], error });
  };
  let res: Response;
  try {
    res = await fetch(`${cfg.omnivoice.url}/tts/languages`, { signal: AbortSignal.timeout(6000) });
  } catch (err) {
    return fallback(`OmniVoice is not reachable at ${cfg.omnivoice.url}: ${(err as Error).message}`);
  }
  if (!res.ok) return fallback(`OmniVoice answered HTTP ${res.status}`);
  const data = parseJsonOrUndefined(await res.text()) as { language_ids?: string[]; language_names?: string[] } | null | undefined;
  if (!data) return fallback("OmniVoice answered with something that is not JSON");
  const ids = Array.isArray(data.language_ids) ? data.language_ids : [];
  const names = Array.isArray(data.language_names) ? data.language_names : [];
  const languages = ids.map((id, i) => ({ id, name: names[i] ?? id }));
  return NextResponse.json({ languages });
}
