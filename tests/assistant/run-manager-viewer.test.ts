// A viewer that throws is reported, and never stops the run or its other
// viewers (spec 067 A-5).
//
//   npm run test:unit -- tests/assistant/run-manager-viewer.test.ts
//
// The reproduction: RunManager.emit delivered each event inside
//   try { l(event); } catch { /* a broken viewer never affects the run */ }
// — containment, rightly, but unseen: a viewer that threw on every event (a
// broken stream writer, a projection bug) left no trace anywhere. The file sat
// in eslint's BASELINE for it.

import { test, expect } from "@playwright/test";
import { RunManager } from "../../src/lib/assistant/run-manager";
import { captureLogs } from "../_capture-logs";

test("a viewer that throws is logged under assistant.run with its cause; the run and the other viewers go on", async () => {
  const manager = new RunManager();
  const run = manager.create("c-viewer", "a1");
  const seen: string[] = [];
  const broken = new Error("the stream writer is closed");
  manager.subscribe(run, 0, () => {
    throw broken;
  });
  manager.subscribe(run, 0, (e) => seen.push(e.type));

  const { records } = await captureLogs(async () => {
    manager.emit(run, { type: "step_started", step: 0 });
    manager.finish(run, "completed");
  });

  expect(seen).toEqual(["step_started", "run_finished"]);
  expect(run.status).toBe("completed");
  const reports = records.filter((r) => r.component === "assistant.run" && r.level === "error");
  expect(reports).toHaveLength(2);
  expect(reports[0].msg).toContain("a viewer of run");
  expect(reports[0].msg).toContain("step_started");
  expect(JSON.stringify(reports[0])).toContain("the stream writer is closed");
});
