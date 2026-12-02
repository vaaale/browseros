// A process that uses the process module the way BOS's server does, for the
// tests that must kill "the server" (spec 058 FR-006; design §8 rows 8–10).
// Bundled by tests/scheduler/_bundle.ts and run as its own process; it prints
// one `READY <json>` line once its children are up, then stays alive.
//
//   node child.cjs <mode> <dir>

import { once } from "node:events";
import path from "node:path";
import { start, execFile, runOnServerExit, cancelRunOnServerExit, _helperPidForTests, _inFlightPidsForTests } from "@/lib/process";

async function main(): Promise<void> {
  const [mode, dir] = process.argv.slice(2);
  await execFile("true", []);
  const report: Record<string, unknown> = { parent: process.pid, helper: _helperPidForTests() };

  if (mode === "children") {
    const handles = [
      start("sleep", ["300"], { stdin: "ignore" }),
      start("sh", ["-c", "trap '' TERM; while true; do sleep 0.1; done"], { stdin: "ignore" }),
      start("sh", ["-c", "sleep 301; echo x"], { stdin: "ignore" }),
    ];
    await Promise.all(handles.map((h) => once(h, "spawn")));
    report.children = _inFlightPidsForTests();
  } else if (mode === "exit-commands") {
    runOnServerExit("a", "touch", [path.join(dir, "A")]);
    runOnServerExit("b", "touch", [path.join(dir, "B")]);
    cancelRunOnServerExit("b");
    await execFile("true", []); // the registrations are sent before READY
  } else if (mode === "exit-replay") {
    runOnServerExit("a", "touch", [path.join(dir, "A")]);
    await execFile("true", []);
    const first = _helperPidForTests();
    process.kill(first!, "SIGKILL");
    while (_helperPidForTests() === first || _helperPidForTests() === null) await new Promise((r) => setTimeout(r, 50));
    await execFile("true", []);
    report.helper = _helperPidForTests();
    report.replacedHelper = first;
  } else if (mode === "one-call") {
    console.log(`READY ${JSON.stringify(report)}`);
    return; // nothing keeps this process alive but an idle helper — it must not
  }
  console.log(`READY ${JSON.stringify(report)}`);
  setInterval(() => {}, 1 << 30);
}

void main();
