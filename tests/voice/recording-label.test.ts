// While BOS records for an app, the desktop says so — naming the app, with the
// time so far (spec 067 FR-007a; mockup screen 1).
//
//   npm run test:unit -- tests/voice/recording-label.test.ts

import { test, expect } from "@playwright/test";
import { recordingLabel } from "../../src/lib/voice/client/app-recording";

test("names the app and the time so far, m:ss", () => {
  const startedAt = 1_000_000;
  expect(recordingLabel({ appName: "Role Play", startedAt }, startedAt + 7_400)).toBe("Recording for Role Play · 0:07");
  expect(recordingLabel({ appName: "Role Play", startedAt }, startedAt)).toBe("Recording for Role Play · 0:00");
});

test("minutes roll over", () => {
  expect(recordingLabel({ appName: "E2E Record", startedAt: 0 }, 60_000)).toBe("Recording for E2E Record · 1:00");
  expect(recordingLabel({ appName: "E2E Record", startedAt: 0 }, 75_900)).toBe("Recording for E2E Record · 1:15");
});
