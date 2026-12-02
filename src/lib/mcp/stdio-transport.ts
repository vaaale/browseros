import "server-only";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { start, type ChildHandle } from "@/lib/process";

// The MCP client's stdio transport, on the process helper (spec 058, design
// §3.7). The SDK's StdioClientTransport spawns with cross-spawn from BOS's
// server — the multi-GB fork this module exists to avoid. This is that class
// on `start()`, reusing the SDK's own framing (ReadBuffer, serializeMessage),
// with one deliberate difference: send() settles on the write callback, so a
// stream destroyed under it (the helper died) rejects the request. The SDK
// waits for 'drain' alone, which never comes on a destroyed stream.

export interface BosStdioServerParameters {
  command: string;
  args?: string[];
  cwd?: string;
  /** Merged over the SDK's default environment — the server's own is NOT
   *  inherited, exactly as the SDK transport does. */
  env?: Record<string, string>;
}

/** How long close() waits for an exit after stdin EOF, and again after SIGTERM
 *  (the SDK's timings). */
const CLOSE_STEP_MS = 2000;

export class BosStdioClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private child: ChildHandle | undefined;
  private closed: Promise<void> | undefined;
  private readonly readBuffer = new ReadBuffer();
  private exitStatus: { code: number | null; signal: string | null } | undefined;

  constructor(private readonly params: BosStdioServerParameters) {}

  /** How the server process ended — undefined while it runs, or before it started. */
  get exit(): { code: number | null; signal: string | null } | undefined {
    return this.exitStatus;
  }

  start(): Promise<void> {
    if (this.child) throw new Error("BosStdioClientTransport already started");
    return new Promise((resolve, reject) => {
      const child = start(this.params.command, this.params.args ?? [], {
        ...(this.params.cwd !== undefined ? { cwd: this.params.cwd } : {}),
        env: { ...getDefaultEnvironment(), ...this.params.env },
        stdin: "pipe",
        stderr: "inherit", // the server's log, as with the SDK
      });
      this.child = child;
      this.closed = new Promise((done) => child.once("close", () => done()));
      child.on("error", (err) => {
        reject(err);
        this.onerror?.(err);
      });
      child.on("spawn", () => resolve());
      // Recorded BEFORE onclose: the client rejects every call in flight from
      // onclose, and whoever handles that rejection asks how the server ended.
      child.on("close", (code, signal) => {
        this.exitStatus = { code, signal };
        this.child = undefined;
        this.onclose?.();
      });
      child.stdin?.on("error", (err) => this.onerror?.(err));
      child.stdout.on("data", (chunk: Buffer) => {
        this.readBuffer.append(chunk);
        this.processReadBuffer();
      });
      child.stdout.on("error", (err) => this.onerror?.(err));
    });
  }

  private processReadBuffer(): void {
    for (;;) {
      let message: JSONRPCMessage | null;
      try {
        message = this.readBuffer.readMessage();
      } catch (err) {
        // A line that is not a JSON-RPC message: reported, and reading goes on
        // (the SDK's behaviour).
        this.onerror?.(err as Error);
        continue;
      }
      if (message === null) return;
      this.onmessage?.(message);
    }
  }

  send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin) return Promise.reject(new Error("Not connected"));
    return new Promise((resolve, reject) => {
      stdin.write(serializeMessage(message), (err) => (err ? reject(err) : resolve()));
    });
  }

  /** stdin EOF; then SIGTERM after 2 s; then SIGKILL after 2 s more. */
  async close(): Promise<void> {
    const child = this.child;
    const closed = this.closed;
    this.child = undefined;
    if (child && closed) {
      const exited = () => Promise.race([closed.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), CLOSE_STEP_MS).unref())]);
      child.stdin?.end();
      if (!(await exited())) {
        child.kill("SIGTERM");
        if (!(await exited())) child.kill("SIGKILL");
      }
    }
    this.readBuffer.clear();
  }
}
