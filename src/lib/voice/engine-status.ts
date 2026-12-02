import "server-only";
import { getVoiceEngine } from "./engine-registry";
import type { VoiceConfig } from "./types";
import { logger } from "@/lib/logging";
import "./tts"; // side-effect: the built-in engines are registered before one is looked up

export type EngineStatus =
  | { engine: string; supported: false }
  | { engine: string; supported: true; ok: boolean; detail: string };

/** Whether the active engine is ready, in its own words. A check that throws
 *  is reported with its cause as not-ok — an engine that cannot be asked is
 *  not "ready". An engine without `status()` says it cannot tell. */
export async function activeEngineStatus(cfg: VoiceConfig): Promise<EngineStatus> {
  const engine = getVoiceEngine(cfg.ttsProvider);
  if (!engine) return { engine: cfg.ttsProvider, supported: true, ok: false, detail: `Unknown TTS engine: ${cfg.ttsProvider}` };
  if (!engine.status) return { engine: engine.id, supported: false };
  try {
    const { ok, detail } = await engine.status(cfg as unknown as Record<string, unknown>);
    return { engine: engine.id, supported: true, ok, detail };
  } catch (err) {
    logger().warn("voice", `status check of the ${engine.id} engine failed`, { error: (err as Error).message });
    return { engine: engine.id, supported: true, ok: false, detail: (err as Error).message };
  }
}
