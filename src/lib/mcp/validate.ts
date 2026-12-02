import "server-only";
import { createHash } from "crypto";
import Ajv, { type ValidateFunction } from "ajv";
import { logger } from "@/lib/logging";

const ajv = new Ajv({ allErrors: true, strict: false });

const schemaCache = new Map<string, ValidateFunction>();

// Keyed by the schema's content as well as the tool: a server that changes a
// tool's schema is validated against the new one, not the one first seen in
// this process (062 A-5).
function cacheKey(server: string, tool: string, inputSchema: object): string {
  return `${server}.${tool}:${createHash("sha256").update(JSON.stringify(inputSchema)).digest("hex")}`;
}

export function validateToolArguments(
  server: string,
  tool: string,
  inputSchema: unknown,
  args: Record<string, unknown>,
): { valid: boolean; error?: string } {
  if (!inputSchema || typeof inputSchema !== "object") {
    return { valid: true };
  }

  const key = cacheKey(server, tool, inputSchema);
  let validate = schemaCache.get(key);
  if (!validate) {
    try {
      validate = ajv.compile(inputSchema as object);
    } catch (err) {
      // A tool whose own input schema ajv cannot compile: BOS cannot validate
      // its arguments, so the call goes through unvalidated and the MCP server
      // validates them itself. A deliberate fail-open, logged once per tool —
      // the pass-through is cached so it is not recompiled (or re-logged) on
      // every call.
      logger().warn("mcp.validate", `input schema for ${server}/${tool} does not compile — arguments are not validated by BOS`, {
        error: (err as Error).message,
      });
      validate = Object.assign(() => true, { errors: null }) as unknown as ValidateFunction;
    }
    schemaCache.set(key, validate);
  }

  const valid = validate(args);
  if (!valid) {
    return {
      valid: false,
      error: ajv.errorsText(validate.errors, { separator: ", " }),
    };
  }
  return { valid: true };
}
