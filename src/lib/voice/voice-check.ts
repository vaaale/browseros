// The checks on a voice (066 FR-001, FR-002a; design ADR-1) — framework-free,
// so the server (the setter, the TTS route, registration) and the popover's
// sliders read ONE policy. Every refusal names what it refuses.

import type { ConversationVoice, VoiceParamSpec } from "./types";

const VOICE_KEYS = new Set(["engine", "id", "params", "label", "engineLabel"]);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A refusal naming the field, or null when `v` is a voice's shape. The
 *  stored snapshots (`label`, `engineLabel`) are allowed, as strings. */
export function checkVoiceShape(v: unknown): string | null {
  if (!isObject(v)) return "voice must be an object { engine, id, params? }";
  for (const key of Object.keys(v)) {
    if (!VOICE_KEYS.has(key)) return `voice.${key} is not part of a voice — a voice is { engine, id, params? }`;
  }
  if (typeof v.engine !== "string" || !v.engine.trim()) return "voice.engine must be the id of a voice engine";
  if (typeof v.id !== "string" || !v.id.trim()) return "voice.id must be the engine's id of the voice";
  for (const key of ["label", "engineLabel"] as const) {
    if (v[key] !== undefined && typeof v[key] !== "string") return `voice.${key} must be a string`;
  }
  if (v.params === undefined) return null;
  if (!isObject(v.params)) return "voice.params must be an object of parameter values";
  for (const [name, value] of Object.entries(v.params)) {
    if (!["number", "boolean", "string"].includes(typeof value)) return `voice.params.${name} must be a number, true/false or a string`;
  }
  return null;
}

/** A refusal naming the parameter, or null when every parameter is one the
 *  engine declared, within its range. */
export function checkVoiceParams(voice: { engine: string; params?: Record<string, unknown> }, specs: readonly VoiceParamSpec[]): string | null {
  for (const [name, value] of Object.entries(voice.params ?? {})) {
    const spec = specs.find((s) => s.name === name);
    if (!spec) {
      return specs.length
        ? `the voice parameter "${name}" is not one ${voice.engine} declares (${specs.map((s) => s.name).join(", ")})`
        : `the voice parameter "${name}" is refused: ${voice.engine} declares no voice parameters`;
    }
    const why = valueRefusal(spec, value);
    if (why && earlierValue(spec, value) === undefined) {
      return spec.type === "choice" && spec.earlier
        ? `the voice parameter "${name}" must be one of ${spec.values.join(", ")} — or, in its earlier form, a number between ${spec.earlier.min} and ${spec.earlier.max} — not ${JSON.stringify(value)}`
        : `the voice parameter "${name}" ${why}`;
    }
  }
  return null;
}

/** Today's value for `value`, when `spec` accepts it only in its earlier form
 *  (070 FR-018); else undefined. */
function earlierValue(spec: VoiceParamSpec, value: unknown): string | undefined {
  if (spec.type !== "choice" || !spec.earlier) return undefined;
  const { min, max, map } = spec.earlier;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) return undefined;
  for (const entry of map) {
    if ("below" in entry ? value < entry.below : "upTo" in entry ? value <= entry.upTo : true) return entry.value;
  }
  return undefined;
}

function valueRefusal(spec: VoiceParamSpec, value: unknown): string | null {
  switch (spec.type) {
    case "number":
    case "integer":
      if (typeof value !== "number" || !Number.isFinite(value)) return `must be a number, not ${JSON.stringify(value)}`;
      if (spec.type === "integer" && !Number.isInteger(value)) return `must be an integer, not ${value}`;
      if (value < spec.min || value > spec.max) return `must be between ${spec.min} and ${spec.max}, not ${value}`;
      return null;
    case "boolean":
      return typeof value === "boolean" ? null : `must be true or false, not ${JSON.stringify(value)}`;
    case "choice":
      return typeof value === "string" && spec.values.includes(value) ? null : `must be one of ${spec.values.join(", ")}, not ${JSON.stringify(value)}`;
  }
}

/** A refusal naming the spec, or null when `spec` is a well-formed
 *  parameter declaration. */
export function checkVoiceParamSpec(spec: unknown): string | null {
  if (!isObject(spec) || typeof spec.name !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(spec.name)) {
    return `a voice parameter needs a name (letters, digits, _): ${JSON.stringify(spec)}`;
  }
  const name = spec.name;
  if (spec.label !== undefined && typeof spec.label !== "string") return `voice parameter "${name}": label must be a string`;
  if (spec.earlier !== undefined && spec.type !== "choice") return `voice parameter "${name}": an earlier form is declared on a choice only`;
  switch (spec.type) {
    case "number":
    case "integer": {
      const { min, max } = spec;
      if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max) || min > max) {
        return `voice parameter "${name}": min and max must be numbers with min ≤ max`;
      }
      if (spec.type === "integer" && (!Number.isInteger(min) || !Number.isInteger(max))) return `voice parameter "${name}": an integer's min and max must be integers`;
      if (spec.step !== undefined && (spec.type !== "number" || typeof spec.step !== "number" || !(spec.step > 0))) {
        return `voice parameter "${name}": step must be a positive number`;
      }
      return null;
    }
    case "boolean":
      return null;
    case "choice": {
      if (!(Array.isArray(spec.values) && spec.values.length > 0 && spec.values.every((v) => typeof v === "string"))) {
        return `voice parameter "${name}": a choice needs values, a non-empty list of strings`;
      }
      return spec.earlier === undefined ? null : earlierFormRefusal(name, spec.values as string[], spec.earlier);
    }
    default:
      return `voice parameter "${name}": type must be number, integer, boolean or choice, not ${JSON.stringify(spec.type)}`;
  }
}

/** Why an earlier-form declaration (070 design D-10) cannot work, or null:
 *  a number range, then bounds that rise, each naming one of the choice's
 *  values, ending in an entry with no bound. */
function earlierFormRefusal(name: string, values: string[], earlier: unknown): string | null {
  const at = `voice parameter "${name}": its earlier form`;
  if (!isObject(earlier) || earlier.type !== "number") return `${at} must be { type: "number", min, max, map } — the one earlier form there is`;
  const { min, max, map } = earlier;
  if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max) || min > max) {
    return `${at}: min and max must be numbers with min ≤ max`;
  }
  if (!Array.isArray(map) || !map.length) return `${at} needs a map, a non-empty list of { below | upTo, value }`;
  let last = -Infinity;
  for (const [i, entry] of map.entries()) {
    if (!isObject(entry)) return `${at}: map entry ${i + 1} must be an object`;
    if (typeof entry.value !== "string" || !values.includes(entry.value)) {
      return `${at}: map entry ${i + 1}'s value ${JSON.stringify(entry.value)} is not one of ${values.join(", ")}`;
    }
    const bounds = (["below", "upTo"] as const).filter((k) => entry[k] !== undefined);
    if (bounds.length > 1) return `${at}: map entry ${i + 1} has one bound — below or upTo — not both`;
    const bound = bounds.length ? entry[bounds[0]!] : undefined;
    if (i === map.length - 1) {
      if (bound !== undefined) return `${at}: the last map entry takes every number left, so it has no bound`;
      continue;
    }
    if (typeof bound !== "number" || !Number.isFinite(bound)) return `${at}: map entry ${i + 1} needs one bound — below or upTo — a number`;
    if (bound < last) return `${at}: the map's bounds must rise (entry ${i + 1} is ${bound}, after ${last})`;
    last = bound;
  }
  return null;
}

/** Why a conversation's voice cannot be spoken — built once, so the TTS route
 *  and the desktop say the same thing (C-3). Uses the label snapshots, else
 *  the ids. `why` finishes the sentence about the engine: "is not installed". */
export function voiceUnavailableMessage(voice: ConversationVoice, why: string): string {
  const engine = voice.engineLabel ?? voice.engine;
  return `this conversation's voice “${voice.label ?? voice.id}” is a ${engine} voice, and ${engine} ${why}`;
}

/** `params` in TODAY's form (070 FR-018, design D-10): every value its spec
 *  accepts only in its earlier form is mapped to today's; anything else is
 *  left as it is. The one mapping the server, core's picker and an app's
 *  picker (`__bos.voice.currentParams`) all use. */
export function currentParams<P extends Record<string, unknown>>(params: P, specs: readonly VoiceParamSpec[]): P {
  const out: Record<string, unknown> = { ...params };
  for (const [name, value] of Object.entries(params)) {
    const spec = specs.find((s) => s.name === name);
    if (!spec || valueRefusal(spec, value) === null) continue;
    const today = earlierValue(spec, value);
    if (today !== undefined) out[name] = today;
  }
  return out as P;
}
