import "server-only";
import { EventEmitter } from "node:events";
import { constants as osConstants } from "node:os";
import { PassThrough, Writable } from "node:stream";

// A child the helper started, as its callers see it: the subset of
// ChildProcess they use (spec 058 FR-003, design §3.6). Events and output
// arrive over the helper's channel in the order they happened there.

export interface HandleWire {
  /** Send stdin bytes; `ack` settles when the child has accepted them. */
  write(chunk: Buffer, ack: (err: Error | null) => void): void;
  end(): void;
  kill(signal: NodeJS.Signals): void;
}

export class ChildHandleImpl extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr: PassThrough | null;
  readonly stdin: Writable | null;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  private closed = false;

  constructor(
    private readonly wire: HandleWire,
    options: { stdin: "pipe" | "ignore"; stderr: "pipe" | "inherit" },
  ) {
    super();
    this.stderr = options.stderr === "pipe" ? new PassThrough() : null;
    this.stdin =
      options.stdin === "pipe"
        ? new Writable({
            // A write completes when the CHILD has accepted it (stdin-ack), so
            // write() returns false and 'drain' fires as it would on a pipe.
            write: (chunk: Buffer, _encoding, callback) => this.wire.write(chunk, (err) => callback(err)),
            final: (callback) => {
              this.wire.end();
              callback();
            },
          })
        : null;
  }

  /** Validated here, as ChildProcess.kill does: an unknown signal is a bug. */
  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (!(signal in osConstants.signals)) {
      throw Object.assign(new TypeError(`Unknown signal: ${signal}`), { code: "ERR_UNKNOWN_SIGNAL" });
    }
    if (this.exitCode !== null || this.signalCode !== null || this.closed) return false;
    this.wire.kill(signal);
    this.killed = true;
    return true;
  }

  // --- driven by the connection, from the helper's messages --------------

  data(fd: 1 | 2, chunk: Buffer): void {
    (fd === 1 ? this.stdout : this.stderr)?.write(chunk);
  }

  exited(code: number | null, signal: NodeJS.Signals | null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }

  /** stdout/stderr end before 'close', the order Node guarantees. */
  close(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closed) return;
    this.closed = true;
    const streams = [this.stdout, this.stderr].filter((s): s is PassThrough => s !== null);
    for (const s of streams) s.end();
    const flowing = streams.filter((s) => s.readableFlowing === true && !s.readableEnded);
    let pending = flowing.length;
    const emitClose = () => this.emit("close", code, signal);
    if (pending === 0) return void setImmediate(emitClose);
    for (const s of flowing)
      s.once("end", () => {
        if (--pending === 0) emitClose();
      });
  }

  /** The helper is gone: the child is lost to this handle. Like a spawn that
   *  failed — 'error', then 'close'. A write still pending was already failed
   *  with the same error (connection.ts), as a write to a dead reader fails
   *  with EPIPE; stdin is then closed without an error of its own, so a caller
   *  that never wrote (the CLI runners leave stdin open) is not handed an
   *  'error' it has no listener for. */
  lost(err: Error): void {
    if (this.closed) return;
    this.stdin?.destroy();
    this.emit("error", err);
    this.close(null, null);
  }
}
