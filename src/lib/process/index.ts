import "server-only";
import type { Readable, Writable } from "node:stream";
import { cancelExitCommand, connection, registerExitCommand } from "./connection";
import type { ExecWireOptions } from "./protocol";

// THE way code running in BOS's server starts a process (spec 058). BOS's
// server is a multi-GB Next process, and Node starts a child by forking the
// calling process: ~250-300 ms of page-table copying, during which the
// server's event loop serves nothing. Every call here is run instead by a small
// helper process the server started once (process-helper.mjs), which forks in
// ~1 ms. Lint refuses `child_process` anywhere else in src/ (eslint.config.mjs,
// bos-lint/no-direct-child-process).
//
// execFile is Node's execFile — the helper runs the real one — so its result
// and every property of its failure are what Node gives (design §3.4). One
// more failure is possible: the helper itself failed (ProcessHelperError,
// code "ERR_PROCESS_HELPER").

/** An environment for a child: variable name → value (undefined = unset). */
export type ChildEnv = Readonly<Record<string, string | undefined>>;

export interface ExecFileOptions {
  cwd?: string;
  /** The child's whole environment (not merged over the server's), as with
   *  Node. A plain map: an explicit environment need not carry NODE_ENV. */
  env?: ChildEnv;
  timeout?: number;
  killSignal?: NodeJS.Signals;
  maxBuffer?: number;
  encoding?: "utf8" | "buffer";
}

/** What a failed execFile carries — Node's own properties. */
export interface ExecFileError extends Error {
  code?: number | string | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  cmd?: string;
  errno?: number;
  syscall?: string;
  path?: string;
  spawnargs?: string[];
  stdout: string | Buffer;
  stderr: string | Buffer;
}

/** The caller's environment at the time of the call (FR-004): given, or the
 *  server's current one — never the one the helper started with. */
function envOf(env: ChildEnv | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? process.env)) if (value !== undefined) out[key] = value;
  return out;
}

function execWireOptions(options: ExecFileOptions): ExecWireOptions {
  return {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env: envOf(options.env),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.killSignal !== undefined ? { killSignal: options.killSignal } : {}),
    ...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
    encoding: options.encoding ?? "utf8",
  };
}

export function execFile(file: string, args: readonly string[], options: ExecFileOptions & { encoding: "buffer" }): Promise<{ stdout: Buffer; stderr: Buffer }>;
export function execFile(file: string, args: readonly string[], options?: ExecFileOptions): Promise<{ stdout: string; stderr: string }>;
export function execFile(file: string, args: readonly string[], options: ExecFileOptions = {}): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  return connection().exec(file, [...args], execWireOptions(options));
}

export interface StartOptions {
  cwd?: string;
  /** As ExecFileOptions.env. */
  env?: ChildEnv;
  timeout?: number;
  killSignal?: NodeJS.Signals;
  /** default "pipe", as spawn */
  stdin?: "pipe" | "ignore";
  /** default "pipe"; "inherit" writes to the server's own stderr (its log) */
  stderr?: "pipe" | "inherit";
}

/** A started child — the part of ChildProcess its callers use. */
export interface ChildHandle {
  readonly stdout: Readable;
  readonly stderr: Readable | null;
  readonly stdin: Writable | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly killed: boolean;
  /** false once the child has exited; throws for an unknown signal name. */
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "spawn", listener: () => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "spawn", listener: () => void): this;
  once(event: "error", listener: (err: Error) => void): this;
  once(event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

/** Start a child whose output is read as it is written (design §3.6). */
export function start(file: string, args: readonly string[], options: StartOptions = {}): ChildHandle {
  return connection().start(file, [...args], {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env: envOf(options.env),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.killSignal !== undefined ? { killSignal: options.killSignal } : {}),
    stdin: options.stdin ?? "pipe",
    stderr: options.stderr ?? "pipe",
  }) as unknown as ChildHandle;
}

/** Run `file args` when BOS's server goes away, however it goes — a crash and
 *  a SIGKILL of the server included (design §3.5). Re-registering a key
 *  replaces it. */
export function runOnServerExit(key: string, file: string, args: readonly string[], options: ExecFileOptions = {}): void {
  registerExitCommand({ op: "on-exit", key, file, args: [...args], options: execWireOptions(options) });
}

export function cancelRunOnServerExit(key: string): void {
  cancelExitCommand(key);
}

export { ProcessHelperError } from "./errors";
export { _exitCommandKeysForTests, _helperPidForTests, _inFlightPidsForTests, _setHelperPathForTests } from "./connection";
