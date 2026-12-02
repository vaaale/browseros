// Server startup: one failing step must not silently stop the rest.
//
//   npm run test:unit -- tests/boot/run-boot-steps.test.ts
//
// The bug: src/instrumentation.ts ran ALL of startup inside one
//
//     try { …migrations, plugins, services, scheduler, event kernel… }
//     catch (err) { console.error("[instrumentation] server-boot hook failed:", err); }
//
// Only some steps had their own `.catch`, so a throw from any of the others —
// e.g. reading a damaged plugins.json while initializing plugins — skipped every
// later step: no services, no scheduler, no event kernel, and one console line
// as the only trace.
//
// Startup is now an ordered list of steps run by `runBootSteps`: each step is
// contained and logged with its cause, independent later steps still run, and a
// step that needs a failed one is skipped with the reason.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { runBootSteps, type BootStep } from "../../src/lib/boot/run-steps";

function recorder() {
  const ran: string[] = [];
  const errors: { msg: string; error?: string }[] = [];
  const log = { error: (msg: string, error?: string) => { errors.push({ msg, error }); } };
  const step = (name: string, opts: { fails?: string; after?: string[] } = {}): BootStep => ({
    name,
    after: opts.after,
    run: async () => {
      ran.push(name);
      if (opts.fails) throw new Error(opts.fails);
    },
  });
  return { ran, errors, log, step };
}

test("a failing step does not stop the independent steps after it", async () => {
  const r = recorder();
  const report = await runBootSteps(
    [r.step("plugins", { fails: "settings file plugins.json is damaged" }), r.step("services"), r.step("scheduler")],
    r.log,
  );

  expect(r.ran).toEqual(["plugins", "services", "scheduler"]);
  expect(report.failed).toEqual([{ name: "plugins", error: "settings file plugins.json is damaged" }]);
  expect(r.errors.some((e) => e.msg.includes("plugins") && e.error?.includes("plugins.json is damaged"))).toBe(true);
});

test("a step that needs a failed step is skipped, and the skip says why", async () => {
  const r = recorder();
  const report = await runBootSteps(
    [
      r.step("event-kernel", { fails: "event store unreadable" }),
      r.step("ui-handlers", { after: ["event-kernel"] }),
      r.step("scheduler"),
    ],
    r.log,
  );

  expect(r.ran).toEqual(["event-kernel", "scheduler"]);
  expect(report.skipped).toEqual([{ name: "ui-handlers", because: ["event-kernel"] }]);
  expect(r.errors.some((e) => e.msg.includes("ui-handlers") && e.msg.includes("event-kernel"))).toBe(true);
});

test("a skip propagates: a step after a skipped step is skipped too", async () => {
  const r = recorder();
  const report = await runBootSteps(
    [r.step("a", { fails: "boom" }), r.step("b", { after: ["a"] }), r.step("c", { after: ["b"] })],
    r.log,
  );

  expect(r.ran).toEqual(["a"]);
  expect(report.skipped.map((s) => s.name)).toEqual(["b", "c"]);
});

test("a step naming a dependency that does not exist is a wiring bug and fails loudly", async () => {
  const r = recorder();
  await expect(runBootSteps([r.step("b", { after: ["no-such-step"] })], r.log)).rejects.toThrow(/no-such-step/);
  expect(r.ran).toEqual([]);
});

// 086. The REAL step list has to be well-formed, or BOS does not start at all
// (runBootSteps refuses it before running a step). Deleting the `ui-event-handlers`
// step left `conflict-session-recovery` depending on it — green unit suite, a server
// that would not boot — because every other test here runs the runner against its
// own small lists, not the one the server runs.
import { bootSteps } from "../../src/lib/boot/steps";

test("the server's own boot steps are well-formed: every dependency is an earlier step", async () => {
  const report = await runBootSteps(
    bootSteps().map((s) => ({ ...s, run: () => undefined })), // validation happens before any step runs; none should
    { error: () => undefined },
  );
  expect(report.failed).toEqual([]);
  expect(report.skipped).toEqual([]);
});
