"use client";

// "This conversation" — the Voice options popover's first section (066 US5,
// C-1, C-2; mockup screen 1). Every listed voice of every engine that lists
// voices, grouped by engine (the voice picks the engine); the first entry
// clears it, back to Settings → Voice. The voice's engine's parameters are
// drawn from what it declares, bounded by the one check (voice-check.ts).
// Engines with no list are not offered here (O-5); an app may still set an id.

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchVoiceLibrary, getConversationVoiceRequest, setConversationVoiceRequest } from "@/lib/voice/client/voice-library";
import { checkVoiceParams } from "@/lib/voice/voice-check";
import type { ConversationVoice, EngineVoices, SettingsVoice, VoiceConfig, VoiceParams, VoiceParamSpec } from "@/lib/voice/types";
import { settingsVoiceText } from "./settings-voice-text";

const HEAD = "mb-2 text-[10px] font-semibold uppercase tracking-wide text-white/40";
const FIELD = "mb-1 block text-[10px] text-white/50";
const INPUT = "w-full rounded border border-white/10 bg-white/[0.05] px-2 py-1 text-xs text-white/90 outline-none focus:border-white/20";
const SAVE_DELAY_MS = 400;

const keyOf = (engine: string, id: string) => JSON.stringify([engine, id]);

/** Where an unset number parameter's control rests: 1 when the range has it
 *  (speeds), else the bottom. The engine's own default applies until moved. */
const resting = (spec: { min: number; max: number }) => (spec.min <= 1 && spec.max >= 1 ? 1 : spec.min);

export function ConversationVoicePicker({
  conversationId,
  ensureConversation,
  config,
}: {
  conversationId: string;
  ensureConversation?: () => Promise<string>;
  config: VoiceConfig;
}) {
  const [engines, setEngines] = useState<EngineVoices[] | null>(null);
  const [settings, setSettings] = useState<SettingsVoice | null>(null);
  const [voice, setVoice] = useState<ConversationVoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const [listed, current] = await Promise.all([
          fetchVoiceLibrary(),
          conversationId ? getConversationVoiceRequest(conversationId) : Promise.resolve(null),
        ]);
        if (!live) return;
        setEngines(listed.engines);
        setSettings(listed.settings);
        setVoice(current);
      } catch (err) {
        if (live) setError((err as Error).message);
      }
    })();
    return () => {
      live = false;
    };
    // Asked again when Settings → Voice's engine changes: the first option
    // names what it speaks with, as the server says (067 A-7).
  }, [conversationId, config.ttsProvider]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  /** Write through the one route; a chat not yet saved is created first. */
  const save = useCallback(async (next: { engine: string; id: string; params?: VoiceParams } | null) => {
    setError(null);
    try {
      const id = conversationId || (ensureConversation ? await ensureConversation() : "");
      if (!id) throw new Error("there is no conversation to give a voice yet");
      setVoice(await setConversationVoiceRequest(id, next));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [conversationId, ensureConversation]);

  const choose = (value: string) => {
    if (!value) return void save(null);
    const [engine, id] = JSON.parse(value) as [string, string];
    void save({ engine, id });
  };

  const engineOf = voice ? engines?.find((e) => e.engine === voice.engine) : undefined;

  const setParam = (spec: VoiceParamSpec, value: number | boolean | string) => {
    if (!voice) return;
    const params = { ...(voice.params ?? {}), [spec.name]: value };
    const why = engineOf ? checkVoiceParams({ engine: voice.engine, params }, engineOf.params) : null;
    if (why) return setError(why);
    // Drawn at once; written when the control rests.
    setVoice({ ...voice, params });
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void save({ engine: voice.engine, id: voice.id, params }), SAVE_DELAY_MS);
  };

  const listed = (engines ?? []).filter((e) => e.canList && e.voices?.length);
  const selected = voice ? keyOf(voice.engine, voice.id) : "";
  const isListed = !voice || listed.some((e) => e.engine === voice.engine && e.voices!.some((v) => v.id === voice.id));

  return (
    <div data-testid="conversation-voice">
      <p className={HEAD}>This conversation</p>
      <label className={FIELD} htmlFor="conversation-voice-select">Voice</label>
      <select
        id="conversation-voice-select"
        data-testid="conversation-voice-select"
        className={INPUT}
        value={selected}
        disabled={!engines}
        onChange={(e) => choose(e.target.value)}
      >
        <option value="">{settings ? settingsVoiceText(settings) : "Settings → Voice"}</option>
        {!isListed && voice && (
          <option value={selected}>
            {voice.label ?? voice.id} ({voice.engineLabel ?? voice.engine} — not available)
          </option>
        )}
        {listed.map((e) => (
          <optgroup key={e.engine} label={e.displayName}>
            {e.voices!.map((v) => (
              <option key={v.id} value={keyOf(e.engine, v.id)}>
                {v.label}{v.cloned ? " (cloned)" : ""}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {voice && engineOf?.params.map((spec) => <ParamControl key={spec.name} spec={spec} value={voice.params?.[spec.name]} onChange={(v) => setParam(spec, v)} />)}
      {voice && (
        <p className="mt-1 text-[10px] text-white/30">
          Spoken by {voice.engineLabel ?? voice.engine} in this chat only — even when Settings → Voice uses another engine.
        </p>
      )}
      {error && <p data-testid="conversation-voice-error" className="mt-1 text-[10px] text-rose-300">{error}</p>}
    </div>
  );
}

function ParamControl({ spec, value, onChange }: { spec: VoiceParamSpec; value: number | boolean | string | undefined; onChange: (v: number | boolean | string) => void }) {
  const label = spec.label ?? spec.name;
  if (spec.type === "number") {
    const shown = typeof value === "number" ? value : resting(spec);
    return (
      <div className="mt-2">
        <label className={FIELD}>
          {label} <span className="text-white/30">{typeof value === "number" ? value.toFixed(2) : "engine default"}</span>
        </label>
        <input
          type="range"
          data-testid={`conversation-voice-param-${spec.name}`}
          min={spec.min}
          max={spec.max}
          step={spec.step ?? (spec.max - spec.min) / 100}
          value={shown}
          onChange={(e) => onChange(parseFloat(e.target.value))}
          className="w-full accent-[#5b8cff]"
        />
      </div>
    );
  }
  if (spec.type === "integer") {
    return (
      <div className="mt-2">
        <label className={FIELD}>{label}</label>
        <input
          type="number"
          data-testid={`conversation-voice-param-${spec.name}`}
          min={spec.min}
          max={spec.max}
          step={1}
          value={typeof value === "number" ? value : ""}
          placeholder="engine default"
          onChange={(e) => e.target.value !== "" && onChange(parseInt(e.target.value, 10))}
          className={INPUT}
        />
      </div>
    );
  }
  if (spec.type === "boolean") {
    return (
      <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-white/80">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} className="accent-[#5b8cff]" />
        {label}
      </label>
    );
  }
  return (
    <div className="mt-2">
      <label className={FIELD}>{label}</label>
      <select className={INPUT} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value)}>
        <option value="" disabled>engine default</option>
        {spec.values.map((v) => (
          <option key={v} value={v}>{v}</option>
        ))}
      </select>
    </div>
  );
}
