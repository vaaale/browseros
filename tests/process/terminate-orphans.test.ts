// A lost helper's orphans are signalled — and one that exits first is not an
// error (found by the full unit suite under load: helper-lifecycle.test.ts).
//
//   npm run test:unit -- tests/process/terminate-orphans.test.ts
//
// terminateOrphans checks each orphan's start time (so a reused pid is never
// signalled) and THEN kills it. An orphan that exits in between makes
// `process.kill` throw ESRCH — inside the lost helper's exit handler, as an
// uncaught exception:
//
//   for (const o of orphans.filter(same)) process.kill(o.pid, sig);
//
// ESRCH is the goal already reached. Any other failure is a real one: it is
// logged with its cause, and the remaining orphans are still signalled.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { _terminateOrphansForTests as terminateOrphans } from "../../src/lib/process/connection";

const errno = (code: string) => Object.assign(new Error(`kill ${code}`), { code });
const orphans = [{ pid: 101, startTime: "a" }, { pid: 102, startTime: "b" }];

test("an orphan gone between the check and the kill is not an error, and the next is still signalled", () => {
  const killed: number[] = [];
  expect(() =>
    terminateOrphans(orphans, {
      startTimeOf: (pid) => (pid === 101 ? "a" : "b"),
      kill: (pid) => {
        if (pid === 101) throw errno("ESRCH");
        killed.push(pid);
      },
    }),
  ).not.toThrow();
  expect(killed).toEqual([102]);
});

test("a kill that is refused is not thrown into the exit handler; the rest are still signalled", () => {
  const killed: number[] = [];
  expect(() =>
    terminateOrphans(orphans, {
      startTimeOf: (pid) => (pid === 101 ? "a" : "b"),
      kill: (pid) => {
        if (pid === 101) throw errno("EPERM");
        killed.push(pid);
      },
    }),
  ).not.toThrow();
  expect(killed).toEqual([102]);
});
