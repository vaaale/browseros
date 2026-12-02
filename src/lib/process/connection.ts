import "server-only";
import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { logger } from "@/lib/logging/server-logger";
import { pathExists } from "@/os/path-exists";
import { ChildHandleImpl } from "./child-handle";
import { fromRecord, ProcessHelperError } from "./errors";
import { KILL_GRACE_MS, PROTOCOL_VERSION, type ExecWireOptions, type FromHelper, type Id, type StartWireOptions, type ToHelper } from "./protocol";

// The server's one connection to its process helper (spec 058, design §3.2,
// §3.5): started on first use, shared by every module instance through
// globalThis, replaced when the helper dies. A call the lost helper was
// running fails with the cause and is never re-sent (Q-6); there is no
// fallback to spawning from the server (FR-005).

const COMPONENT = "process";

// Turbopack analyses a literal `fork(<path>, …)` and, at `next build`, tries to
// RESOLVE a run-time path as a module ("server relative imports are not
// implemented yet"); `/* turbopackIgnore */` does not stop it. Built from a
// string, the call is invisible to it — the remedy ServiceManager.ts uses for
// `new Worker` (design ADR-1; design-heuristics, the Turbopack section).
const forkHelper = new Function("fork", "helperPath", "args", "options", "return fork(helperPath, args, options);") as (
  f: typeof fork,
  helperPath: string,
  args: string[],
  options: ForkOptions,
) => ChildProcess;

interface ExecCall {
  kind: "exec";
  cmd: string;
  resolve: (value: { stdout: string | Buffer; stderr: string | Buffer }) => void;
  reject: (err: Error) => void;
  pid?: { pid: number; startTime: string | null };
}

interface StartCall {
  kind: "start";
  cmd: string;
  handle: ChildHandleImpl;
  acks: Map<number, (err: Error | null) => void>;
  pid?: { pid: number; startTime: string | null };
}

type Call = ExecCall | StartCall;

interface Shared {
  connection?: HelperConnection;
  exitCommands: Map<string, Extract<ToHelper, { op: "on-exit" }>>;
  nextId: number;
  helperPathOverride: string | null;
}

const shared: Shared = ((globalThis as { __bosProcessHelper?: Shared }).__bosProcessHelper ??= {
  exitCommands: new Map(),
  nextId: 1,
  helperPathOverride: null,
});

function helperPath(): string {
  // This version's own helper: process.cwd() is this checkout in every way BOS
  // runs (design §3.1). Resolved at start, never at module load.
  return shared.helperPathOverride ?? path.join(process.cwd(), "src", "lib", "process", "process-helper.mjs");
}

/** The helper's own environment: the server's, minus NODE_OPTIONS — the unit
 *  suite's relative --require preloads and any meter belong to the server,
 *  not to the helper. Calls bring their own environment (FR-004). */
function helperEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  return env;
}

/** A process's start time, to tell it from a later process that reused its
 *  pid; null when it is gone or off Linux. */
function startTimeOf(pid: number): string | null {
  if (process.platform !== "linux") return null;
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
}

class HelperConnection {
  private state: "starting" | "ready" | "dead" = "starting";
  private child?: ChildProcess;
  private readonly queue: ToHelper[] = [];
  private readonly calls = new Map<Id, Call>();
  readonly protocol = PROTOCOL_VERSION;

  constructor() {
    void this.launch();
  }

  get pid(): number | null {
    return this.state === "ready" ? (this.child?.pid ?? null) : null;
  }

  inFlightPids(): number[] {
    return [...this.calls.values()].flatMap((c) => (c.pid ? [c.pid.pid] : []));
  }

  private async launch(): Promise<void> {
    const file = helperPath();
    if (!(await pathExists(file))) return this.failStart(new Error(`process helper not found at ${file}`));
    let child: ChildProcess;
    try {
      child = forkHelper(fork, file, [String(PROTOCOL_VERSION)], {
        execArgv: [], // not the server's: --inspect would collide on the inspector port
        env: helperEnv(),
        serialization: "advanced",
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      });
    } catch (err) {
      return this.failStart(err as Error);
    }
    this.child = child;
    child.on("message", (msg: FromHelper) => this.receive(msg, file));
    child.once("error", (err) => {
      if (this.state === "starting") this.failStart(err);
      else logger().error(COMPONENT, "process helper channel error", err, { pid: child.pid });
    });
    child.once("exit", (code, signal) => {
      if (this.state === "starting") this.failStart(new Error(`process helper exited before it was ready (${signal ? `signal ${signal}` : `code ${code}`})`));
      else if (this.state === "ready") this.lost(code, signal);
    });
  }

  private failStart(cause: Error): void {
    if (this.state === "dead") return;
    this.state = "dead";
    logger().error(COMPONENT, "process helper could not start", cause, { path: helperPath() });
    this.retire();
    for (const [id, call] of this.calls) this.fail(id, call, new ProcessHelperError(`process helper could not start: ${cause.message}`, call.cmd, cause));
    this.queue.length = 0;
    this.child?.kill("SIGKILL");
  }

  private lost(code: number | null, signal: NodeJS.Signals | null): void {
    this.state = "dead";
    const pid = this.child?.pid;
    const why = signal ? `signal ${signal}` : `code ${code}`;
    logger().error(COMPONENT, "process helper exited", undefined, { pid, code, signal, inFlight: this.calls.size });
    this.retire();
    const orphans: { pid: number; startTime: string | null }[] = [];
    for (const [id, call] of this.calls) {
      if (call.pid) orphans.push(call.pid);
      this.fail(id, call, new ProcessHelperError(`process helper exited (${why}) while running: ${call.cmd}`, call.cmd, { exitCode: code, signal }));
    }
    terminateOrphans(orphans);
    // Exit commands must always have a helper to run them: re-home them now.
    // This replays registrations; it re-sends no call.
    if (shared.exitCommands.size > 0) connection();
  }

  /** Stop being the shared connection. */
  private retire(): void {
    if (shared.connection === this) shared.connection = undefined;
  }

  private fail(id: Id, call: Call, err: Error): void {
    this.calls.delete(id);
    if (call.kind === "exec") return call.reject(err);
    for (const ack of call.acks.values()) ack(err);
    call.acks.clear();
    call.handle.lost(err);
  }

  private receive(msg: FromHelper, file: string): void {
    if (msg.op === "ready") {
      if (msg.protocol !== PROTOCOL_VERSION) {
        return this.failStart(new Error(`process helper protocol ${msg.protocol}, module expects ${PROTOCOL_VERSION} (${file})`));
      }
      this.state = "ready";
      logger().info(COMPONENT, "process helper started", { pid: msg.pid, path: file });
      for (const command of shared.exitCommands.values()) this.post(command);
      for (const queued of this.queue.splice(0)) this.post(queued);
      this.updateRef();
      return;
    }
    const call = this.calls.get(msg.id);
    if (!call) return; // a call already failed by a loss; its late messages have no one to go to
    switch (msg.op) {
      case "pid":
        call.pid = { pid: msg.pid, startTime: msg.startTime };
        return;
      case "exec-done": {
        if (call.kind !== "exec") return;
        this.calls.delete(msg.id);
        this.updateRef();
        if (!msg.error) return call.resolve({ stdout: msg.stdout, stderr: msg.stderr });
        // promisify(execFile)'s own shape: the error carries both outputs.
        return call.reject(Object.assign(fromRecord(msg.error), { stdout: msg.stdout, stderr: msg.stderr }));
      }
      case "fault":
        this.calls.delete(msg.id);
        this.updateRef();
        if (call.kind === "exec") return call.reject(fromRecord(msg.error));
        call.handle.emit("error", fromRecord(msg.error));
        return call.handle.close(null, null);
      case "spawn":
        if (call.kind === "start") call.handle.emit("spawn");
        return;
      case "data":
        if (call.kind === "start") call.handle.data(msg.fd, msg.chunk);
        return;
      case "stdin-ack":
        if (call.kind === "start") {
          const ack = call.acks.get(msg.seq);
          call.acks.delete(msg.seq);
          ack?.(msg.error ? fromRecord(msg.error) : null);
        }
        return;
      case "error":
        if (call.kind === "start") call.handle.emit("error", fromRecord(msg.error));
        return;
      case "exit":
        if (call.kind === "start") call.handle.exited(msg.code, msg.signal);
        return;
      case "close":
        this.calls.delete(msg.id);
        this.updateRef();
        if (call.kind === "start") call.handle.close(msg.code, msg.signal);
        return;
    }
  }

  private post(msg: ToHelper): void {
    if (this.state === "starting") return void this.queue.push(msg);
    if (this.state === "dead") return; // its calls were failed when it died
    this.child!.send(msg);
  }

  /** An idle helper keeps nothing alive (design §3.2). */
  private updateRef(): void {
    const child = this.child;
    if (!child || this.state !== "ready") return;
    const channel = (child as ChildProcess & { channel?: { ref(): void; unref(): void } }).channel;
    if (this.calls.size === 0) {
      child.unref();
      channel?.unref();
    } else {
      child.ref();
      channel?.ref();
    }
  }

  exec(file: string, args: string[], options: ExecWireOptions): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
    const id = shared.nextId++;
    const cmd = [file, ...args].join(" ");
    return new Promise((resolve, reject) => {
      this.calls.set(id, { kind: "exec", cmd, resolve, reject });
      this.updateRef();
      this.post({ op: "exec", id, file, args, options });
    });
  }

  start(file: string, args: string[], options: StartWireOptions): ChildHandleImpl {
    const id = shared.nextId++;
    let seq = 0;
    const acks = new Map<number, (err: Error | null) => void>();
    const handle = new ChildHandleImpl(
      {
        write: (chunk, ack) => {
          const n = seq++;
          acks.set(n, ack);
          this.post({ op: "stdin", id, seq: n, chunk });
        },
        end: () => this.post({ op: "stdin-end", id }),
        kill: (signal) => this.post({ op: "kill", id, signal }),
      },
      options,
    );
    this.calls.set(id, { kind: "start", cmd: [file, ...args].join(" "), handle, acks });
    this.updateRef();
    this.post({ op: "start", id, file, args, options });
    return handle;
  }

  register(command: Extract<ToHelper, { op: "on-exit" }>): void {
    this.post(command);
  }

  cancel(key: string): void {
    this.post({ op: "on-exit-cancel", key });
  }
}

/** The direct children a dead helper left running: SIGTERM, then SIGKILL after
 *  the grace — each only while its start time still matches, so a pid reused
 *  by an unrelated process is never signalled (design §3.5, R-pid-reuse). */
function terminateOrphans(
  orphans: { pid: number; startTime: string | null }[],
  deps: { startTimeOf: (pid: number) => string | null; kill: (pid: number, sig: NodeJS.Signals) => void } = {
    startTimeOf,
    kill: (pid, sig) => void process.kill(pid, sig),
  },
): void {
  const same = (o: { pid: number; startTime: string | null }) => o.startTime !== null && deps.startTimeOf(o.pid) === o.startTime;
  const signal = (sig: NodeJS.Signals) => {
    for (const o of orphans.filter(same)) {
      try {
        deps.kill(o.pid, sig);
      } catch (err) {
        // Gone between the check and the kill: what this was for. Anything
        // else is a real failure — logged with its cause, never thrown into
        // the exit handler this runs in, and the other orphans still get
        // their signal.
        if ((err as NodeJS.ErrnoException).code === "ESRCH") continue;
        logger().error(COMPONENT, `an orphan of the lost process helper (pid ${o.pid}) could not be sent ${sig}`, err);
      }
    }
  };
  const unknown = orphans.filter((o) => o.startTime === null);
  if (unknown.length > 0) logger().warn(COMPONENT, "children of the lost process helper cannot be identified and were left running", { pids: unknown.map((o) => o.pid) });
  signal("SIGTERM");
  setTimeout(() => signal("SIGKILL"), KILL_GRACE_MS).unref();
}

/** The shared connection, started on first use. A module re-evaluated with a
 *  different protocol (HMR) gets a new helper; the same protocol reuses it. */
export function connection(): HelperConnection {
  const current = shared.connection;
  if (current && current.protocol === PROTOCOL_VERSION) return current;
  shared.connection = new HelperConnection();
  return shared.connection;
}

export function registerExitCommand(command: Extract<ToHelper, { op: "on-exit" }>): void {
  shared.exitCommands.set(command.key, command);
  connection().register(command);
}

export function cancelExitCommand(key: string): void {
  if (!shared.exitCommands.delete(key)) return;
  shared.connection?.cancel(key);
}

// --- test seams (the _…ForTests convention) --------------------------------

export { terminateOrphans as _terminateOrphansForTests };

export function _helperPidForTests(): number | null {
  return shared.connection?.pid ?? null;
}

export function _inFlightPidsForTests(): number[] {
  return shared.connection?.inFlightPids() ?? [];
}

/** The keys of the exit commands registered now. */
export function _exitCommandKeysForTests(): string[] {
  return [...shared.exitCommands.keys()];
}

/** Point the NEXT helper start at another file (null restores the default). */
export function _setHelperPathForTests(helperPathOverride: string | null): void {
  shared.helperPathOverride = helperPathOverride;
}
