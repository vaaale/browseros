import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";

// THE recording voice-engine fixture of the voice e2e specs (066, 070): one
// item whose plugin registers recording engines and whose app speaks. Each
// spec installs it under its own ids, so two specs never share an item.
//
//   A  takes a voice (speed), lists v1/v2 and its clones, clones, deletes —
//      and STREAMS (070) when the test switches `stream` on: sine-wave PCM at
//      24 kHz, chunks held until the test releases them, a break after n
//      chunks, every abort recorded. `capabilities` reports the switch.
//   B  takes no voice; the global engine in 066.
//   C  an audio sink (070 FR-008), active only when the test says — unless
//      the spec asks for none (`sink: false`): an item with no sink has no
//      Settings tab of its own, its panel is drawn only in Settings → Voice
//      (066 FR-020), and one with a sink keeps its tab.
//
// A settings panel (070 FR-020): `api` resets `voice`, whose options follow
// the stored `api`. The plugin also observes `onSpeechSettled` for the item's
// own conversations.

export interface VoiceFixture {
  source: string;
  market: string;
  item: string;
  a: string;
  b: string;
  c: string;
  segmentMs: number;
  /** Register C, the audio sink (default true). */
  sink: boolean;
}

export function voiceFixture(prefix: string, rigRoot: string, segmentMs = 200, opts: { sink?: boolean } = {}): VoiceFixture {
  return {
    source: path.join(rigRoot, `${prefix}-voices-market`),
    market: `${prefix}-voices-market`,
    item: `${prefix}-voices`,
    a: `${prefix}-a`,
    b: `${prefix}-b`,
    c: `${prefix}-c`,
    segmentMs,
    sink: opts.sink ?? true,
  };
}

/** C, the audio sink — registered unless the spec asks for none. */
function sinkEngine(f: VoiceFixture): string {
  return `sdk.registerVoiceEngine({
    id: ${JSON.stringify(f.c)}, displayName: "E2E C (sink)",
    speak: async () => ({ durationMs: ${f.segmentMs} }),
    interrupt: async () => {},
    isSinkActive: () => !!g.flags.sink,
    playAudio: async (clip) => { g.sinkPlays.push({ wav: clip.dataUrl.startsWith("data:audio/wav;base64,"), durationMs: clip.durationMs }); },
  });`;
}

function plugin(f: VoiceFixture): string {
  return `module.exports = function (sdk) {
  const key = ${JSON.stringify(`__${f.item.replace(/\W/g, "_")}`)};
  const g = globalThis[key] ??= { segments: [], settled: [], clones: [], streams: [], sinkPlays: [] };
  g.voices ??= [{ id: "v1", label: "A one" }, { id: "v2", label: "A two" }];
  g.flags ??= { stream: false, hold: false, chunks: 3, chunkMs: 200, breakAfter: null, sink: false, clipAudio: false };
  g.waiting ??= [];
  g.credits ??= 0;
  const RATE = 24000;
  /** ms of a 220 Hz sine, 16-bit mono — real audio a real context plays. */
  const sine = (ms, from) => {
    const frames = Math.round(RATE * ms / 1000);
    const b = Buffer.alloc(frames * 2);
    for (let i = 0; i < frames; i++) b.writeInt16LE(Math.round(4000 * Math.sin(2 * Math.PI * 220 * (from + i) / RATE)), i * 2);
    return new Uint8Array(b.buffer, b.byteOffset, b.length);
  };
  /** A WAV data URL of ms of silence — a whole clip a sink can take. */
  const wav = (ms) => {
    const data = Math.round(RATE * ms / 1000) * 2;
    const b = Buffer.alloc(44 + data);
    b.write("RIFF", 0); b.writeUInt32LE(36 + data, 4); b.write("WAVE", 8); b.write("fmt ", 12);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(RATE, 24);
    b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(data, 40);
    return "data:audio/wav;base64," + b.toString("base64");
  };
  /** The next chunk may go: a credit, or wait for the test's release. */
  const released = () => {
    if (!g.flags.hold) return Promise.resolve();
    if (g.credits > 0) { g.credits--; return Promise.resolve(); }
    return new Promise((r) => g.waiting.push(r));
  };
  const engineA = {
    id: ${JSON.stringify(f.a)}, displayName: "E2E A",
    voiceParams: [{ name: "speed", label: "Speed", type: "number", min: 0.5, max: 2, step: 0.05 }],
    voices: async () => g.voices.map((v, i) => ({ ...v, ...(i === 0 ? { default: true } : {}) })),
    createVoice: async ({ audio, mimeType, transcript, label }) => {
      const id = label.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      g.clones.push({ id, bytes: audio.length, mimeType, transcript });
      g.voices.push({ id, label: id, cloned: true });
      return { id, label };
    },
    deleteVoice: async (id) => { g.voices = g.voices.filter((v) => v.id !== id); },
    capabilities: () => ({ stream: !!g.flags.stream }),
    speak: async (text, _cfg, _session, _cues, voice) => {
      if (voice && !g.voices.some((v) => v.id === voice.id)) throw new Error("E2E A has no voice \\"" + voice.id + "\\"");
      g.segments.push({ engine: "a", text, voice: voice ?? null });
      return g.flags.clipAudio ? { durationMs: ${f.segmentMs}, audioUrl: wav(${f.segmentMs}) } : { durationMs: ${f.segmentMs} };
    },
    stream: async ({ text, voice, signal }) => {
      if (voice && !g.voices.some((v) => v.id === voice.id)) throw new Error("E2E A has no voice \\"" + voice.id + "\\"");
      g.segments.push({ engine: "a", text, voice: voice ?? null, streamed: true });
      const rec = { text, sent: 0, aborted: false, done: false };
      g.streams.push(rec);
      signal.addEventListener("abort", () => { rec.aborted = true; });
      const { chunks, chunkMs, breakAfter } = g.flags;
      async function* audio() {
        for (let i = 0; i < chunks; i++) {
          await released();
          if (signal.aborted) return;
          if (breakAfter !== null && i === breakAfter) throw new Error("E2E A's stream broke off after " + i + " chunks");
          rec.sent++;
          yield sine(chunkMs, i * RATE * chunkMs / 1000);
        }
        rec.done = true;
      }
      return { format: { sampleRate: RATE, channels: 1, encoding: "pcm16" }, audio: audio() };
    },
    interrupt: async () => {},
  };
  sdk.registerVoiceEngine(engineA);
  sdk.registerVoiceEngine({
    id: ${JSON.stringify(f.b)}, displayName: "E2E B",
    speak: async (text, _cfg, _session, _cues, voice) => {
      g.segments.push({ engine: "b", text, voice: voice ?? null });
      return { durationMs: ${f.segmentMs} };
    },
    interrupt: async () => {},
  });
  ${f.sink ? sinkEngine(f) : "// No sink: this item's panel is drawn only in Settings → Voice."}
  const id = ${JSON.stringify(f.item)};
  sdk.registerSettingsPanel({
    pluginId: id, label: "E2E Voices", icon: "AudioLines", order: 90, secretFields: [],
    configSchema: { type: "object", properties: {
      api: { type: "string", title: "Server API", enum: ["sglang-omni", "wrapper"], default: "sglang-omni", resets: ["voice"] },
      voice: { type: "string", title: "Voice", optionsEndpoint: "/api/plugin/" + id + "/voices-for-api" },
    } },
  });
  sdk.registerRoute(id, "GET", "/voices-for-api", async () => {
    const cfg = await sdk.readConfig(id);
    return Response.json({ options: (cfg.api || "sglang-omni") === "wrapper" ? ["wrapper-voice"] : ["sglang-voice"] });
  });
  sdk.registerRoute(id, "GET", "/recorded", async () => Response.json({ segments: g.segments, settled: g.settled, clones: g.clones, streams: g.streams, sinkPlays: g.sinkPlays, waiting: g.waiting.length }));
  sdk.registerRoute(id, "POST", "/reset", async () => {
    g.segments = []; g.settled = []; g.streams = []; g.sinkPlays = [];
    for (const r of g.waiting.splice(0)) r();
    g.credits = 0;
    g.flags = { stream: false, hold: false, chunks: 3, chunkMs: 200, breakAfter: null, sink: false, clipAudio: false };
    return Response.json({ ok: true });
  });
  sdk.registerRoute(id, "POST", "/flags", async (req) => { Object.assign(g.flags, await req.json()); return Response.json(g.flags); });
  sdk.registerRoute(id, "POST", "/release", async () => {
    const r = g.waiting.shift();
    if (r) r(); else g.credits++;
    return Response.json({ ok: true });
  });
  sdk.registerRoute(id, "POST", "/create", async () => Response.json({ id: await sdk.conversations.create() }));
  sdk.registerRoute(id, "POST", "/unregister-a", async () => { sdk.unregisterVoiceEngine(${JSON.stringify(f.a)}); return Response.json({ ok: true }); });
  return { activate: async () => {
    sdk.registerHooks({ id: "speech", scope: { owners: ["self"] }, hooks: {
      onSpeechSettled: async (s, ctx) => { g.settled.push({ ...s, conversationId: ctx.conversationId }); },
    } });
  } };
};
`;
}

const APP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Voices</title></head><body>
<b data-testid="ready">ready</b>
<script>
  window.states = [];
  window.__bos.voice.onState((s) => window.states.push(s));
  window.speakReply = (conversationId, message) =>
    window.__bos.assistant.startRun({ conversationId, agentId: "assistant", message, speak: true });
  window.setVoice = (conversationId, voice) => window.__bos.voice.setConversationVoice(conversationId, voice);
  window.listVoices = (engine) => window.__bos.voice.listVoices(engine);
  window.createVoice = (opts) => window.__bos.voice.createVoice(opts);
  window.preview = (voice, text) => window.__bos.voice.preview(voice, text).then(() => ({ ok: true }), (e) => ({ error: e.message }));
  window.bytes = (n) => new Uint8Array(n).fill(7).buffer;
  window.openSettings = (link) => window.__bos.settings.open(link).then(() => ({ ok: true }), (e) => ({ error: e.message, name: e.name }));
</script></body></html>`;

/** Write the fixture's marketplace (a git repo) under `f.source`. */
export function writeVoiceMarket(f: VoiceFixture): void {
  rmSync(f.source, { recursive: true, force: true });
  const write = (rel: string, content: string) => {
    const file = path.join(f.source, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  write(`items/${f.item}/app/index.html`, APP_HTML);
  write(`items/${f.item}/app/app.json`, JSON.stringify({ id: f.item, name: "E2E Voices", capabilities: ["assistant", "voice", "fs:read", "fs:write"] }));
  write(`items/${f.item}/plugin/bos-plugin.json`, JSON.stringify({ id: f.item, name: f.item, version: "1.0.0", entry: "index.js" }));
  write(`items/${f.item}/plugin/index.js`, plugin(f));
  write(
    "marketplace.json",
    JSON.stringify({
      id: f.market,
      name: "E2E Voices Market",
      version: "1",
      items: [{
        id: f.item,
        name: "E2E Voices",
        description: "recording voice engines and an app that speaks",
        app: { entrypoint: `items/${f.item}/app`, runtime: "iframe" },
        serverPlugin: { entrypoint: `items/${f.item}/plugin`, version: "1.0.0" },
      }],
    }),
  );
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", ...args], { cwd: f.source, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "v1");
}
