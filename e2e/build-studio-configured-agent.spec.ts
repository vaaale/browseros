import { test, expect } from "./fixtures";

// Build Studio's chat runs the agent chosen in Settings → Build Studio (found
// by 057 T059). The app read its setting from
//
//   const r = await fetch("/api/config/build-studio");   // never existed
//   ...
//   .catch(() => {});
//
// a route that has not existed since v1.0, so every mount got Next's 404 page,
// the swallow hid it, and the chat always ran "build-studio" whatever the user
// chose.
//
//   npm run test:e2e -- e2e/build-studio-configured-agent.spec.ts
//
// The setting is stubbed into GET /api/config's answer and the run request is
// answered by the test: nothing is written and no model is called.

const CONFIGURED = "assistant";

test("Build Studio's chat runs the agent chosen in Settings → Build Studio", async ({ page }) => {
  await page.route("**/api/config", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    // Slow on purpose. The chat used to take a message before this answer
    // landed and ran it as "build-studio" — the default — which a full e2e
    // run hit under load (and a fast user would too). It now opens only once
    // it knows which agent it runs.
    await new Promise((r) => setTimeout(r, 2_000));
    const response = await route.fetch();
    const body = (await response.json()) as { schemas: { namespace: string; values: Record<string, unknown> }[] };
    for (const s of body.schemas) if (s.namespace === "build-studio") s.values = { ...s.values, agent: CONFIGURED };
    return route.fulfill({ response, json: body });
  });
  let started: { agentId?: string } | undefined;
  await page.route("**/api/assistant/runs", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    started = route.request().postDataJSON() as { agentId?: string };
    return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "answered by the test" }) });
  });

  // Reload with the stubs in place: BOS reopens the windows it had, so a
  // Build Studio left open by another spec has already read its setting.
  await page.reload();
  const win = page.getByTestId("window-build-studio");
  if (!(await win.isVisible())) await page.getByTestId("dock-build-studio").click();
  await expect(win).toBeVisible();
  const input = win.getByTestId("chat-textarea");
  await expect(input).toBeVisible({ timeout: 20000 });
  await input.fill("which agent are you?");
  await win.getByTestId("chat-send-button").click();

  await expect.poll(() => started?.agentId, { timeout: 20000 }).toBe(CONFIGURED);
});
