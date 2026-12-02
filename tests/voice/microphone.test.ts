// The microphone is opened in ONE place, and every way that fails is named
// (spec 067 FR-007 US5 AS-2, FR-009; design ADR-9, A-9).
//
//   npm run test:unit -- tests/voice/microphone.test.ts
//
// The reproduction: the parent opened the mic in five places with a bare
// `navigator.mediaDevices.getUserMedia(…)`. On a BOS served over plain HTTP
// from another host, `navigator.mediaDevices` is undefined, and the user read
// "Microphone error: Cannot read properties of undefined (reading
// 'getUserMedia')". A refusal and a missing device read alike.
//
// A fake `navigator` per test (Node has one; it is replaced and restored).

import { test, expect } from "@playwright/test";
import { openMicrophone, MicrophoneRefusedError, MicrophoneUnavailableError } from "../../src/lib/voice/client/microphone";

const g = globalThis as Record<string, unknown>;
const saved = { navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"), isSecureContext: g.isSecureContext, location: g.location };

function fake(nav: unknown, opts: { secure?: boolean; origin?: string } = {}) {
  Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true, writable: true });
  g.isSecureContext = opts.secure ?? true;
  g.location = { origin: opts.origin ?? "http://localhost:3000" };
}

test.afterEach(() => {
  if (saved.navigator) Object.defineProperty(globalThis, "navigator", saved.navigator);
  else delete g.navigator;
  if (saved.isSecureContext === undefined) delete g.isSecureContext;
  else g.isSecureContext = saved.isSecureContext;
  if (saved.location === undefined) delete g.location;
  else g.location = saved.location;
});

const refusing = (name: string, message = "denied") => ({
  mediaDevices: { getUserMedia: async () => { throw Object.assign(new Error(message), { name }); } },
});

test("no mediaDevices on a plain-HTTP page: MicrophoneUnavailableError naming the insecure origin and the cure", async () => {
  fake({}, { secure: false, origin: "http://192.168.1.91:8090" });
  const err = await openMicrophone().then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(MicrophoneUnavailableError);
  expect((err as Error).name).toBe("MicrophoneUnavailableError");
  expect((err as Error).message).toContain("not a secure context");
  expect((err as Error).message).toContain("http://192.168.1.91:8090");
  expect((err as Error).message).toContain("HTTPS or localhost");
});

for (const name of ["NotAllowedError", "SecurityError"]) {
  test(`${name}: MicrophoneRefusedError`, async () => {
    fake(refusing(name, "Permission denied"));
    const err = await openMicrophone().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(MicrophoneRefusedError);
    expect((err as Error).name).toBe("MicrophoneRefusedError");
    expect((err as Error).message).toContain("refused");
    expect((err as Error).message).toContain("Permission denied");
  });
}

const UNAVAILABLE: [string, RegExp][] = [
  ["NotFoundError", /no microphone was found/],
  ["OverconstrainedError", /cannot record as asked/],
  ["NotReadableError", /could not be opened/],
];
for (const [name, why] of UNAVAILABLE) {
  test(`${name}: MicrophoneUnavailableError saying which`, async () => {
    fake(refusing(name));
    const err = await openMicrophone().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(MicrophoneUnavailableError);
    expect((err as Error).message).toMatch(why);
  });
}

test("an opened microphone is the stream, with the constraints asked", async () => {
  const stream = { id: "s" };
  let asked: unknown;
  fake({ mediaDevices: { getUserMedia: async (c: unknown) => ((asked = c), stream) } });
  expect(await openMicrophone({ audio: { echoCancellation: false } })).toBe(stream);
  expect(asked).toEqual({ audio: { echoCancellation: false } });
});
