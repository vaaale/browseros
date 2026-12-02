// The process module's start(): a streaming child, shaped like the
// ChildProcess its callers used (spec 058 FR-003; design §8 rows 3–5).
//
//   npm run test:unit -- tests/process/start.test.ts
//
// run_command, the Claude/OpenCode CLI runners and MCP stdio servers read output
// as it is written, write to stdin, and kill. Through the helper every one of
// those crosses an IPC channel; the order Node guarantees — 'spawn', output,
// stdout 'end', 'exit', 'close' — has to survive the trip.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { once } from "node:events";
import { start } from "../../src/lib/process";

test("output arrives before the child exits, and input reaches it", async () => {
  const child = start("sh", ["-c", "echo ready; read line; echo \"got $line\"; exit 0"]);
  child.stdout.setEncoding("utf8");
  const events: string[] = [];
  child.on("spawn", () => events.push("spawn"));
  child.stdout.on("end", () => events.push("stdout-end"));
  child.on("exit", (code) => events.push(`exit ${code}`));
  let out = "";
  child.stdout.on("data", (d: string) => (out += d));
  while (!out.includes("ready")) await once(child.stdout, "data");
  expect(events).not.toContain("exit 0"); // still running, waiting for input
  child.stdin!.end("hello\n");
  const [code] = (await once(child, "close")) as [number | null];
  events.push(`close ${code}`);
  expect(out).toBe("ready\ngot hello\n");
  // Node's guarantees: 'spawn' first, 'close' last, the streams ended before
  // 'close'. 'exit' may come before or after stdout's 'end'.
  expect(events[0]).toBe("spawn");
  expect(events).toContain("exit 0");
  expect(events.at(-1)).toBe("close 0");
  expect(events.indexOf("stdout-end")).toBeLessThan(events.indexOf("close 0"));
});

test("a binary that does not exist: 'error', then 'close' with -2", async () => {
  const child = start("bos-no-such-binary-058", []);
  const [err] = (await once(child, "error")) as [NodeJS.ErrnoException];
  expect(err.code).toBe("ENOENT");
  const [code] = (await once(child, "close")) as [number | null];
  expect(code).toBe(-2);
});

test("kill delivers its signal; a kill after exit is a no-op; an unknown signal throws", async () => {
  const child = start("sh", ["-c", "trap 'echo TERM; exit 7' TERM; echo up; while true; do sleep 0.05; done"], { stdin: "ignore" });
  child.stdout.setEncoding("utf8");
  let out = "";
  child.stdout.on("data", (d: string) => (out += d));
  while (!out.includes("up")) await once(child.stdout, "data");
  expect(child.kill("SIGTERM")).toBe(true);
  const [code] = (await once(child, "close")) as [number | null];
  expect(code).toBe(7);
  expect(out).toContain("TERM");
  expect(child.kill("SIGTERM")).toBe(false);
  expect(() => child.kill("SIGNOPE" as NodeJS.Signals)).toThrow(expect.objectContaining({ code: "ERR_UNKNOWN_SIGNAL" }));
});

test("stdin has backpressure: a large write to a slow reader drains", async () => {
  const child = start("sh", ["-c", "sleep 0.3; cat > /dev/null"], { stderr: "pipe" });
  const chunk = Buffer.alloc(8 * 1024 * 1024, 97);
  const accepted = child.stdin!.write(chunk);
  expect(accepted).toBe(false);
  await once(child.stdin!, "drain");
  child.stdin!.end();
  const [code] = (await once(child, "close")) as [number | null];
  expect(code).toBe(0);
});
