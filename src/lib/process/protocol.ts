// The process helper's wire protocol (spec 058, design §3.3). The helper
// (process-helper.mjs) mirrors these shapes in JSDoc — tsc never checks the
// .mjs, so the tests that run the real helper (tests/process/*) are what keep
// the two in step.

export const PROTOCOL_VERSION = 1;

/** How long a child gets between SIGTERM and SIGKILL when the server or the
 *  helper goes away (FR-006). */
export const KILL_GRACE_MS = 5000;

export type Id = number;

/** An Error as it crosses the IPC channel: advanced serialization keeps an
 *  Error's class and message but drops every own property (code, killed,
 *  signal, cmd, …), so they travel explicitly. */
export interface ErrorRecord {
  ctor: "Error" | "RangeError" | "TypeError";
  message: string;
  props: Record<string, unknown>;
}

export interface ExecWireOptions {
  cwd?: string;
  env: Record<string, string>;
  timeout?: number;
  killSignal?: NodeJS.Signals;
  maxBuffer?: number;
  encoding: "utf8" | "buffer";
}

export interface StartWireOptions {
  cwd?: string;
  env: Record<string, string>;
  timeout?: number;
  killSignal?: NodeJS.Signals;
  stdin: "pipe" | "ignore";
  stderr: "pipe" | "inherit";
}

export type ToHelper =
  | { op: "exec"; id: Id; file: string; args: string[]; options: ExecWireOptions }
  | { op: "start"; id: Id; file: string; args: string[]; options: StartWireOptions }
  | { op: "stdin"; id: Id; seq: number; chunk: Buffer }
  | { op: "stdin-end"; id: Id }
  | { op: "kill"; id: Id; signal: NodeJS.Signals }
  | { op: "on-exit"; key: string; file: string; args: string[]; options: ExecWireOptions }
  | { op: "on-exit-cancel"; key: string };

export type FromHelper =
  | { op: "ready"; protocol: number; pid: number }
  | { op: "pid"; id: Id; pid: number; startTime: string | null }
  | { op: "exec-done"; id: Id; error: ErrorRecord | null; stdout: string | Buffer; stderr: string | Buffer }
  | { op: "spawn"; id: Id }
  | { op: "data"; id: Id; fd: 1 | 2; chunk: Buffer }
  | { op: "stdin-ack"; id: Id; seq: number; error: ErrorRecord | null }
  | { op: "error"; id: Id; error: ErrorRecord }
  | { op: "exit"; id: Id; code: number | null; signal: NodeJS.Signals | null }
  | { op: "close"; id: Id; code: number | null; signal: NodeJS.Signals | null }
  | { op: "fault"; id: Id; error: ErrorRecord };
