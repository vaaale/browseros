import { spawn, type ChildProcess } from "child_process";
import { existsSync, readFileSync } from "fs";
import path from "path";
import { bundleForChildProcess } from "../scheduler/_bundle";

// Running N real BOS processes against one data dir (063 §8).
//
// The whole of 063 is about what two PROCESSES do to one file. Two promises in
// one process is the case the in-process queue already handles, so a test
// written that way passes against the broken code and proves nothing — which
// is exactly the trap AGENTS.md §1.1 names ("a fixture that stands in for a
// missing step cannot detect that the step is missing").
//
// Bundling and spawning are tests/scheduler/_bundle.ts's, reused rather than
// rewritten: 042 needed real processes for the same reason and solved it once.

export interface Child {
  proc: ChildProcess;
  /** stdout + stderr, for a failure message that says what the child said. */
  output: string;
  exited: Promise<number | null>;
}

export interface TwoProcessRun {
  /** The marker file every child writes its IN/OUT lines to. */
  marker: string;
  children: Child[];
  /** Wait for every child, failing with their output if any exited non-zero. */
  settle(): Promise<void>;
  kill(): void;
}

/** The marker's lines, in the order they were written. */
export function markerLines(marker: string): string[] {
  if (!existsSync(marker)) return [];
  return readFileSync(marker, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Did two children hold the critical section at once?
 *
 *  `IN a, IN b, OUT a, OUT b` is an overlap; `IN a, OUT a, IN b, OUT b` is
 *  not. Stated as a property over the log rather than as a count, because the
 *  count is the same either way — it is the ORDER that says whether anything
 *  excluded anything. */
export function overlapped(lines: string[]): boolean {
  let inside = 0;
  for (const line of lines) {
    if (line.startsWith("IN ")) inside++;
    else if (line.startsWith("OUT ")) inside--;
    if (inside > 1) return true;
  }
  return false;
}

export interface SpawnOptions {
  /** Where the children's data dir is. Also the canonical one: the lock is
   *  rooted there, and in a test the two are the same place. */
  dataDir: string;
  mode: string;
  count: number;
  /** Extra env per child, by index — how a child learns which repo or
   *  conversation it is for. */
  env?: (index: number) => Record<string, string>;
  /** How long after spawn every child should start together. Spawn + module
   *  load is what would otherwise stagger them into passing by accident. */
  barrierMs?: number;
  holdMs?: number;
}

/** Spawn `count` real processes, all starting at one instant. */
export async function runTwoProcesses(opts: SpawnOptions): Promise<TwoProcessRun> {
  const bundle = await bundleForChildProcess(path.join(__dirname, "_lock-child.ts"), path.join(opts.dataDir, "build"));
  const marker = path.join(opts.dataDir, "marker.log");
  const barrier = Date.now() + (opts.barrierMs ?? 1500);

  const children: Child[] = [];
  for (let i = 0; i < opts.count; i++) {
    const proc = spawn(process.execPath, [bundle, opts.mode], {
      env: {
        ...process.env,
        BOS_DATA_DIR: opts.dataDir,
        BOS_CANONICAL_DATA: opts.dataDir,
        CHILD_MARKER: marker,
        CHILD_BARRIER: String(barrier),
        CHILD_HOLD_MS: String(opts.holdMs ?? 500),
        ...(opts.env?.(i) ?? {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const child: Child = { proc, output: "", exited: new Promise((r) => proc.on("exit", (code) => r(code))) };
    const collect = (chunk: Buffer) => (child.output += chunk.toString());
    proc.stdout?.on("data", collect);
    proc.stderr?.on("data", collect);
    children.push(child);
  }

  return {
    marker,
    children,
    settle: async () => {
      const codes = await Promise.all(children.map((c) => c.exited));
      const bad = codes.findIndex((c) => c !== 0);
      if (bad !== -1) throw new Error(`child ${bad} exited ${codes[bad]}:\n${children[bad].output}`);
    },
    kill: () => {
      for (const c of children) c.proc.kill("SIGKILL");
    },
  };
}
