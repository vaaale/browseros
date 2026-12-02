// A real MCP stdio server for tests/mcp/stdio-transport.test.ts and
// tests/mcp/stdio-sessions.test.ts: the SDK's own McpServer over
// StdioServerTransport. Modes (argv[2]):
//   normal   — exits when its stdin closes, as a well-behaved server does
//   stubborn — ignores stdin EOF and SIGTERM, so close() has to SIGKILL it
//   mute     — reads stdin and never answers anything, `initialize` included
//              (a connect that times out, 062 A-4)
// Tools, in every answering mode:
//   pid, env, echo  — 058's
//   stats { }       — { pid, listCalls }: how many tools/list this process answered
//   sleep { ms }    — a progress notification every 50 ms, then "slept <ms>"
//   crash { }       — process.exit(3) 50 ms into the call, mid-call
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const mode = process.argv[2] ?? "normal";
if (mode === "mute") {
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
} else {
  const server = new McpServer({ name: "fixture-058", version: "1.0.0" });
  const text = (t) => ({ content: [{ type: "text", text: t }] });
  let listCalls = 0;
  server.tool("pid", async () => text(String(process.pid)));
  server.tool("env", async () => text(JSON.stringify(Object.keys(process.env).sort())));
  server.tool("echo", { value: z.string() }, async ({ value }) => text(value));
  server.tool("stats", async () => text(JSON.stringify({ pid: process.pid, listCalls })));
  server.tool("sleep", { ms: z.number() }, async ({ ms }, extra) => {
    const token = extra._meta?.progressToken;
    const steps = Math.max(1, Math.ceil(ms / 50));
    for (let i = 1; i <= steps; i++) {
      await new Promise((r) => setTimeout(r, 50));
      if (token !== undefined) await extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: i, total: steps } });
    }
    return text(`slept ${ms}`);
  });
  server.tool("crash", async () => {
    setTimeout(() => process.exit(3), 50);
    return new Promise(() => {});
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Counted where the message arrives, so the count is what the CLIENT asked.
  const onmessage = transport.onmessage;
  transport.onmessage = (message, extra) => {
    if (message?.method === "tools/list") listCalls += 1;
    onmessage?.(message, extra);
  };
  if (mode === "stubborn") {
    process.on("SIGTERM", () => process.stderr.write("fixture-058: SIGTERM ignored\n"));
    setInterval(() => {}, 1000);
  } else {
    process.stdin.on("end", () => process.exit(0));
  }
}
