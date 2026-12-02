// Run tests/process/_parent-fixture.ts as a real process (see its header).

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bundleForChildProcess } from "../scheduler/_bundle";

let bundled: Promise<string> | undefined;

export function bundledParent(): Promise<string> {
  bundled ??= bundleForChildProcess(path.join(__dirname, "_parent-fixture.ts"), mkdtempSync(path.join(tmpdir(), "bos-058-fixture-")));
  return bundled;
}

export interface Parent {
  child: ChildProcess;
  report: Record<string, unknown> & { parent: number; helper: number | null };
}

/** Start the fixture as its own process-group leader (as the Supervisor starts
 *  BOS) and wait for its READY line. */
export async function startParent(mode: string, dir: string): Promise<Parent> {
  const file = await bundledParent();
  const child = spawn(process.execPath, [file, mode, dir], { cwd: process.cwd(), detached: true, stdio: ["ignore", "pipe", "inherit"] });
  child.stdout!.setEncoding("utf8");
  let buffered = "";
  const report = await new Promise<Parent["report"]>((resolve, reject) => {
    child.stdout!.on("data", (d: string) => {
      buffered += d;
      const line = buffered.split("\n").find((l) => l.startsWith("READY "));
      if (line) resolve(JSON.parse(line.slice(6)));
    });
    child.on("exit", (code) => reject(new Error(`the fixture exited (${code}) before READY: ${buffered}`)));
  });
  return { child, report };
}

/** Is a process alive — and not a zombie waiting to be reaped? */
export function alive(pid: number): boolean {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
}

/** The pids whose parent is `pid`. */
export function childrenOf(pid: number): number[] {
  const out: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ESRCH") continue; // exited meanwhile
      throw err;
    }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[1]) === pid) out.push(Number(entry));
  }
  return out;
}

export async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function tempDir(label: string): string {
  return mkdtempSync(path.join(tmpdir(), `bos-058-${label}-`));
}
