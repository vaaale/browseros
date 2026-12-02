// FR-072 (Workflow Manager scope-add 003, design §27.1): a headless sub-agent
// run forwards the model's TEXT as it streams.
//
//   npm run test:unit -- tests/agent/subagent-text-stream.test.ts
//
// Reproduction. runLocalHeadless's emit handler (src/lib/agent/subagents/
// runner.ts) forwards `tool_call`, `tool_result` and `reasoning_delta`, and
// hands the loop's per-turn `message` only to the transcript writer:
//
//     } else if (e.type === "message") {
//       if (e.message.role === "assistant" && e.message.content) {
//         …
//         void transcript.appendAssistantText(e.message.content);
//
// The loop's `text_delta` is never forwarded. A Workflow Manager node that
// wrote five passages of text reached the trajectory panel with one — the final
// answer, delivered at the end in `final_text`. The text must arrive as it is
// written, in its place relative to the tool calls.

import "../services/_stub-server-only";
import { test } from "@playwright/test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import type { Agent } from "../../src/lib/agent/subagents/types";
import { pinDataDir } from "../_pin-data-dir";

process.env.BOS_E2E_SCRIPTED = "1";

const PATH = "/Documents/text-stream.txt";
const SCRIPT = `@@e2e ${JSON.stringify({
  turns: [
    { text: "checking the file", deltas: 3, tools: [{ name: "file_write", args: { path: PATH, content: "x" } }] },
    { text: "the file is fine", deltas: 2 },
  ],
})}`;

const AGENT: Agent = {
  id: "text-stream",
  name: "Text Stream",
  description: "d",
  type: "local",
  systemPrompt: "You write.",
  ephemeral: true,
  tools: ["file_write"],
};

function useTempDataDir(): () => void {
  const data = mkdtempSync(join(tmpdir(), "text-stream-"));
  const unpin = pinDataDir(data);
  return () => {
    unpin();
    rmSync(data, { recursive: true, force: true });
  };
}

type Ev = { type?: string; tool?: string; delta?: string; name?: string };

/** The text the deltas spell, split at every non-text event. */
function passages(events: Ev[]): string[] {
  const out: string[] = [];
  let open = false;
  for (const ev of events) {
    if (ev.type === "text_delta") {
      if (!open) out.push("");
      out[out.length - 1] += ev.delta ?? "";
      open = true;
    } else if (ev.type !== "reasoning_delta") {
      open = false;
    }
  }
  return out;
}

test("runSubAgent forwards text_delta, in order around the tool call", async () => {
  const restore = useTempDataDir();
  try {
    const { runSubAgent } = await import("../../src/lib/agent/subagents/runner");
    const events: Ev[] = [];
    await runSubAgent(AGENT, SCRIPT, { onEvent: (ev) => events.push(ev as Ev) });

    assert.deepEqual(passages(events), ["checking the file", "the file is fine"]);
    const firstText = events.findIndex((e) => e.type === "text_delta");
    const toolCall = events.findIndex((e) => e.tool === "file_write");
    const lastText = events.map((e) => e.type).lastIndexOf("text_delta");
    assert.ok(firstText < toolCall && toolCall < lastText, "text, then the tool call, then text");
  } finally {
    restore();
  }
});

test("the delegate route streams the text_delta lines to its caller", async () => {
  const restore = useTempDataDir();
  try {
    const { POST } = await import("../../src/app/api/subagents/delegate/route");
    const res = await POST(
      new NextRequest("http://local/api/subagents/delegate", {
        method: "POST",
        body: JSON.stringify({
          task: SCRIPT,
          contentOnly: true,
          ephemeral: { name: AGENT.name, systemPrompt: AGENT.systemPrompt, tools: AGENT.tools },
        }),
      }),
    );
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Ev);
    assert.deepEqual(passages(lines), ["checking the file", "the file is fine"]);
  } finally {
    restore();
  }
});
