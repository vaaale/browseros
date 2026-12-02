// What an item's `sdk.mcp` rejects with (062 ADR-4) — told apart by `err.name`,
// since CommonJS plugin code cannot `instanceof` BOS's classes. Their wording
// comes from the gateway's one sentence per failure (describeMcpFailure).
// Framework-free.

export type McpRefusalReason = "not-its-agent" | "unknown-agent" | "no-such-server" | "not-allowed" | "no-servers-allowed";

/** The call was refused before any request reached a server. */
export class McpCallRefusedError extends Error {
  readonly reason: McpRefusalReason;
  readonly agentId: string;
  readonly server?: string;
  constructor(message: string, fields: { reason: McpRefusalReason; agentId: string; server?: string }) {
    super(message);
    this.name = "McpCallRefusedError";
    this.reason = fields.reason;
    this.agentId = fields.agentId;
    if (fields.server !== undefined) this.server = fields.server;
  }
}

export type McpFailureKind = "connect" | "unknown-tool" | "invalid-arguments" | "timeout" | "server-exited" | "call";

/** The call did not happen, or did not finish. A tool that ran and failed is a
 *  result with `isError: true`, never this. */
export class McpCallFailedError extends Error {
  readonly kind: McpFailureKind;
  readonly server: string;
  readonly tool?: string;
  constructor(message: string, fields: { kind: McpFailureKind; server: string; tool?: string }) {
    super(message);
    this.name = "McpCallFailedError";
    this.kind = fields.kind;
    this.server = fields.server;
    if (fields.tool !== undefined) this.tool = fields.tool;
  }
}
