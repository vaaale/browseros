import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";
import { POST } from "../../src/app/api/voice/presence/route";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";
import { installOwnItem } from "../apps/_item-fixture";
import { useTestDataDir } from "../services/_test-env";

const engineId = "fixture-presence";

function start(url: string, onSessionStart: () => void) {
  registerVoiceEngine({
    id: engineId,
    displayName: "Fixture face",
    speak: async () => ({ durationMs: 0 }),
    interrupt: async () => {},
    onSessionStart,
    surface: { url },
  });
  return POST(new NextRequest("http://bos.test/api/voice/presence", {
    method: "POST",
    body: JSON.stringify({
      engineId,
      state: "open",
      url: "https://unrelated.example/ignored",
    }),
  }));
}

test.afterEach(() => unregisterVoiceEngine(engineId));

test("opening an avatar requires a registered engine pointing at an installed app page", async () => {
  const env = useTestDataDir("presence-app");
  let opened = 0;
  const didOpen = () => { opened++; };
  try {
    await installOwnItem({ id: "fixture-avatar", files: { "app/index.html": "<p>Fixture</p>" } });
    for (const url of [
      "https://elsewhere.example/apps/fixture-avatar/",
      "//elsewhere.example/apps/fixture-avatar/",
      "/api/plugin/fixture-avatar/surface",
      "/apps/fixture-avatar/../other/",
      "/apps/not-installed/",
    ]) {
      expect((await start(url, didOpen)).status, url).toBe(403);
    }
    expect(opened).toBe(0);

    const response = await start("/apps/fixture-avatar/", didOpen);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      sessionId: expect.any(String),
      app: { id: "fixture-avatar", url: "/apps/fixture-avatar/", origin: "local" },
    });
    expect(opened).toBe(1);
  } finally {
    await env.cleanup();
  }
});
