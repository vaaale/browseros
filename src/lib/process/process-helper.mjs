// @ts-check
// The process helper (spec 058): a small Node process that starts BOS's
// child processes so BOS's server never forks itself. A fork copies the
// forking process's page tables — ~250-300 ms for the multi-GB Next server,
// blocking its event loop; ~1 ms for this one.
//
// Started by src/lib/process/connection.ts over a `fork` IPC channel with
// advanced serialization. It runs Node's OWN execFile and spawn, so every
// result and failure is Node's (design §3.4); it ships an Error's own
// properties explicitly, because the serializer drops them. It keeps no
// environment of its own for calls: each call brings one.
//
// Its lifetime is its parent's. When the IPC channel closes — the server
// exited, crashed or was SIGKILLed — it SIGTERMs its children, runs the exit
// commands registered with it, SIGKILLs the children still alive after the
// grace period, and exits (FR-006, design §3.5).
//
// The wire shapes are src/lib/process/protocol.ts's; tsc never checks this
// file, so tests/process/* (run against the real helper) keep the two in step.

import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";

/** Must equal PROTOCOL_VERSION in protocol.ts — a mismatch is refused. */
const PROTOCOL_VERSION = 1;
const KILL_GRACE_MS = 5000;
const EXIT_COMMAND_TIMEOUT_MS = 10_000;
const CTORS = new Set(["Error", "RangeError", "TypeError"]);

/** @type {Map<number, import("node:child_process").ChildProcess>} */
const running = new Map();
/** @type {Map<string, { file: string, args: string[], options: Record<string, unknown> }>} */
const exitCommands = new Map();

/** @param {Record<string, unknown>} message */
function send(message) {
  if (process.connected) process.send?.(message);
}

/**
 * An Error as it crosses the channel: its class, message and own properties.
 * @param {unknown} err
 */
function toRecord(err) {
  const e = /** @type {Error & Record<string, unknown>} */ (err instanceof Error ? err : new Error(String(err)));
  /** @type {Record<string, unknown>} */
  const props = {};
  for (const key of Object.keys(e)) if (key !== "stack") props[key] = e[key];
  return { ctor: CTORS.has(e.constructor.name) ? e.constructor.name : "Error", message: e.message, props };
}

/**
 * A process's start time (field 22 of /proc/<pid>/stat), so the server can
 * tell this child from a later process that reused its pid. null off Linux,
 * and for a child that already exited (its /proc entry is gone).
 * @param {number} pid
 */
function startTime(pid) {
  if (process.platform !== "linux") return null;
  let stat;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return null;
    throw err;
  }
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
}

/** @param {number} id @param {import("node:child_process").ChildProcess} child */
function announcePid(id, child) {
  if (child.pid !== undefined) send({ op: "pid", id, pid: child.pid, startTime: startTime(child.pid) });
}

/** @param {any} msg */
function exec(msg) {
  let child;
  try {
    child = execFile(msg.file, msg.args, msg.options, (err, stdout, stderr) => {
      running.delete(msg.id);
      send({ op: "exec-done", id: msg.id, error: err ? toRecord(err) : null, stdout, stderr });
    });
  } catch (err) {
    send({ op: "fault", id: msg.id, error: toRecord(err) });
    return;
  }
  running.set(msg.id, child);
  announcePid(msg.id, child);
}

/**
 * Forward a stream's chunks in order, one at a time: the stream is paused
 * until its chunk is on the channel, so a child that outruns the server is held
 * back by its own pipe, as it would be without the helper.
 * @param {number} id @param {1 | 2} fd @param {import("node:stream").Readable} stream
 */
function forward(id, fd, stream) {
  stream.on("data", (chunk) => {
    stream.pause();
    if (!process.connected) return; // the disconnect sequence ends this child
    process.send?.({ op: "data", id, fd, chunk }, () => stream.resume());
  });
}

/** @param {any} msg */
function start(msg) {
  let child;
  try {
    child = spawn(msg.file, msg.args, {
      cwd: msg.options.cwd,
      env: msg.options.env,
      timeout: msg.options.timeout,
      killSignal: msg.options.killSignal,
      stdio: [msg.options.stdin, "pipe", msg.options.stderr],
    });
  } catch (err) {
    send({ op: "fault", id: msg.id, error: toRecord(err) });
    return;
  }
  running.set(msg.id, child);
  announcePid(msg.id, child);
  child.on("spawn", () => send({ op: "spawn", id: msg.id }));
  child.on("error", (err) => send({ op: "error", id: msg.id, error: toRecord(err) }));
  if (child.stdout) forward(msg.id, 1, child.stdout);
  if (child.stderr) forward(msg.id, 2, child.stderr);
  // A failed write is reported by its own callback (the stdin-ack below); the
  // stream's 'error' event repeats it, and with no listener it would crash
  // the helper and every other call with it.
  child.stdin?.on("error", (err) => process.stderr.write(`[process-helper] stdin of call ${msg.id}: ${err.message}\n`));
  child.on("exit", (code, signal) => send({ op: "exit", id: msg.id, code, signal }));
  child.on("close", (code, signal) => {
    running.delete(msg.id);
    send({ op: "close", id: msg.id, code, signal });
  });
}

/** @param {any} msg */
function stdin(msg) {
  const child = running.get(msg.id);
  if (!child?.stdin) {
    send({ op: "stdin-ack", id: msg.id, seq: msg.seq, error: toRecord(new Error("the child has no open stdin")) });
    return;
  }
  child.stdin.write(msg.chunk, (err) => send({ op: "stdin-ack", id: msg.id, seq: msg.seq, error: err ? toRecord(err) : null }));
}

process.on("message", (/** @type {any} */ msg) => {
  switch (msg?.op) {
    case "exec":
      return exec(msg);
    case "start":
      return start(msg);
    case "stdin":
      return stdin(msg);
    case "stdin-end":
      return void running.get(msg.id)?.stdin?.end();
    case "kill":
      return void running.get(msg.id)?.kill(msg.signal);
    case "on-exit":
      return void exitCommands.set(msg.key, { file: msg.file, args: msg.args, options: msg.options });
    case "on-exit-cancel":
      return void exitCommands.delete(msg.key);
    default:
      // A protocol bug, made visible in the server's log stream.
      process.stderr.write(`[process-helper] unknown message: ${JSON.stringify(msg?.op)}\n`);
  }
});

// The server and the helper share a process group, so a group stop or a
// Ctrl-C signals both. Exiting here would leave the server's children and exit
// commands to nobody: the helper ends when its parent's channel closes.
process.on("SIGTERM", () => process.stderr.write("[process-helper] SIGTERM ignored: this helper ends with its parent\n"));
process.on("SIGINT", () => process.stderr.write("[process-helper] SIGINT ignored: this helper ends with its parent\n"));

process.on("disconnect", () => {
  const children = [...running.values()];
  for (const child of children) child.kill("SIGTERM");
  const commands = [...exitCommands.values()].map(
    ({ file, args, options }) =>
      new Promise((resolve) => {
        execFile(file, args, { timeout: EXIT_COMMAND_TIMEOUT_MS, ...options }, (err, _stdout, stderr) => {
          // Nobody is left to report to but the server's log stream.
          process.stderr.write(
            err
              ? `[process-helper] exit command failed: ${file} ${args.join(" ")}: ${err.message}${stderr ? `\n${stderr}` : ""}\n`
              : `[process-helper] exit command ran: ${file} ${args.join(" ")}\n`,
          );
          resolve(undefined);
        });
      }),
  );
  const exited = children.map((child) => (child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((resolve) => child.once("exit", resolve))));
  const grace = setTimeout(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, KILL_GRACE_MS);
  void Promise.all([...commands, ...exited]).then(() => {
    clearTimeout(grace);
    process.exit(0);
  });
});

send({ op: "ready", protocol: PROTOCOL_VERSION, pid: process.pid });
