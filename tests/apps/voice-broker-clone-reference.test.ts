// A cloned voice's source is the user's file — Settings and the app that
// cloned it see it; no other app does (security, 2026-11-29).
//
//   npm run test:unit -- tests/apps/voice-broker-clone-reference.test.ts
//
// The reproduction: a voice is cloned from `/Documents/private/me.wav`. An app
// granted only `voice` — no `fs:read` — calls `__bos.voice.listVoices()`; the
// broker relays it as the app to `GET /api/voice/voices`, and `listVoices`
// (src/lib/voice/voices.ts) answered every caller the clone record's path:
//
//     ...(clone ? { reference: clone.reference } : {}),
//
// so the entry read `{ id: "me", label: "Me", cloned: true, reference:
// "/Documents/private/me.wav" }` — the user's folder and file names, for every
// clone, whoever made it. `voice` alone never makes the VFS readable (066 C-8),
// and an app reaches no clone or file it does not own (voice/004).
//
// The voices themselves stay shared: the library is one picker (voice/001
// FR-021 — every engine's voices, for Settings and apps alike), so another
// app sees the clone as a voice it can pick — id, label, `cloned` — without
// where it came from. A refused delete of another app's clone does not name
// who cloned it either.
//
// Driven the way the product goes: the frame's call through the capability
// gate and the app's voice broker (as the PARENT's app id), the broker's
// same-origin fetch answered by the real route handlers; Settings through the
// same client (voice-library.ts) with no app header. A stub engine stands in
// for the server; the recordings are synthetic.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { GET, POST } from "../../src/app/api/voice/voices/route";
import { DELETE } from "../../src/app/api/voice/voices/[engine]/[id]/route";
import * as vfs from "../../src/os/vfs";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";
import { getVoiceBroker } from "../../src/components/apps/voice-broker";
import { missingCapability } from "../../src/components/apps/capability-gate";
import { cloneVoiceRequest, fetchVoiceLibrary } from "../../src/lib/voice/client/voice-library";
import type { AppCapability } from "../../src/os/types";

const E = `ref-e-${process.pid}`;
const MAKER = "sv-maker";
const OTHER = "sv-other";
const MINE = "/Documents/private/me.wav";
const SETTINGS_REF = "/Documents/private/settings-voice.wav";

let env: ReturnType<typeof useTestDataDir>;
let made: { id: string; label: string }[];
const originalFetch = globalThis.fetch;

test.beforeEach(async () => {
  env = useTestDataDir("voice-clone-reference");
  made = [{ id: "stock", label: "Stock" }];
  registerVoiceEngine({
    id: E,
    displayName: "Engine E",
    voiceParams: [],
    voices: async () => made,
    async createVoice(ref) {
      const id = ref.label.toLowerCase().replace(/\W+/g, "-");
      made.push({ id, label: id });
      return { id, label: ref.label };
    },
    async deleteVoice(id) {
      made = made.filter((v) => v.id !== id);
    },
    speak: async () => ({ durationMs: 0 }),
    interrupt: async () => {},
  });
  // The parent frame's same-origin fetch, answered by the real routes.
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const req = new NextRequest(url, { method, headers: init?.headers as Record<string, string> | undefined, body: init?.body as string | undefined });
    if (url.pathname === "/api/voice/voices") return method === "POST" ? POST(req) : GET(req);
    const one = url.pathname.match(/^\/api\/voice\/voices\/([^/]+)\/([^/]+)$/);
    if (one && method === "DELETE") return DELETE(req, { params: Promise.resolve({ engine: decodeURIComponent(one[1]!), id: decodeURIComponent(one[2]!) }) });
    throw new Error(`this test serves no ${method} ${url.pathname}`);
  }) as typeof fetch;

  const wav = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(60, 7)]);
  await vfs.writeBuffer(MINE, wav);
  await vfs.writeBuffer(SETTINGS_REF, wav);
  // One clone by the maker app (it holds fs:read — cloning needs it), one by Settings.
  await asApp(MAKER, ["voice", "fs:read"], "voice:create-voice", { engine: E, label: "Me", transcript: "Hello there.", audio: { path: MINE } });
  await cloneVoiceRequest({ engine: E, label: "Narrator", transcript: "Once upon a time.", audio: { path: SETTINGS_REF } });
});

test.afterEach(async () => {
  globalThis.fetch = originalFetch;
  unregisterVoiceEngine(E);
  await env.cleanup();
});

const target = { windowId: "w1", push: () => undefined };

/** A frame's call as IframeApp makes it: the gate on the app's grants, then its broker. */
async function asApp(app: string, grants: AppCapability[], method: string, params: Record<string, unknown>): Promise<unknown> {
  expect(missingCapability(method, params, new Set(grants)), `${app} may call ${method}`).toBeNull();
  return getVoiceBroker(app).handle(method, params, target);
}

const voicesOf = (engines: unknown) => ((engines as { engine: string; voices?: Record<string, unknown>[] }[]).find((e) => e.engine === E)?.voices ?? []);
const byId = (voices: Record<string, unknown>[], id: string) => voices.find((v) => v.id === id);

test("an app granted only `voice` sees another's clone as a voice to pick — never the file it was made from", async () => {
  const { engines } = (await asApp(OTHER, ["voice"], "voice:list-voices", {})) as { engines: unknown };
  const voices = voicesOf(engines);
  expect(byId(voices, "me")).toEqual({ id: "me", label: "Me", cloned: true });
  expect(byId(voices, "narrator")).toEqual({ id: "narrator", label: "Narrator", cloned: true });
  const said = JSON.stringify(engines);
  expect(said, "no field of the answer carries a path, a file name or the cloner").not.toMatch(/Documents|private|me\.wav|settings-voice|sv-maker/);
});

test("the app that cloned a voice sees its own clone's source, and no other's", async () => {
  const { engines } = (await asApp(MAKER, ["voice"], "voice:list-voices", {})) as { engines: unknown };
  const voices = voicesOf(engines);
  expect(byId(voices, "me")).toEqual({ id: "me", label: "Me", cloned: true, reference: MINE });
  expect(byId(voices, "narrator")).toEqual({ id: "narrator", label: "Narrator", cloned: true });
});

test("Settings sees every clone's source", async () => {
  const voices = voicesOf((await fetchVoiceLibrary()).engines);
  expect(byId(voices, "me")).toMatchObject({ cloned: true, reference: MINE });
  expect(byId(voices, "narrator")).toMatchObject({ cloned: true, reference: SETTINGS_REF });
});

test("an app refused another's clone is not told who cloned it", async () => {
  const refused = asApp(OTHER, ["voice"], "voice:delete-voice", { engine: E, id: "me" });
  await expect(refused).rejects.toThrow(/an app may delete only a voice it cloned/);
  await expect(refused).rejects.not.toThrow(/sv-maker|Documents/);
  expect(made.some((v) => v.id === "me"), "the clone is still there").toBe(true);
});
