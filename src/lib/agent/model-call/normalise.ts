import type { ChatMessage } from "@/lib/assistant/messages";

/** Two turns of one role in a row become one, so roles alternate: local chat
 *  templates — behind Chat Completions and llama.cpp's /v1/messages alike —
 *  refuse anything else. Done once, here, before any API's conversion.
 *  - Consecutive assistant messages, the earlier without tool calls (contents
 *    joined by a blank line): a failed chat turn persists its kept text AND its
 *    error card back to back.
 *  - Consecutive user messages (contents joined, attachments kept in order):
 *    the model's view leaves an error card out (agent-loop.ts), and the user
 *    turns either side of it would otherwise touch. */
export function normaliseTranscript(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  const joined = (a: string | undefined, b: string | undefined) => [a, b].filter((s) => s?.trim()).join("\n\n");
  for (const m of messages) {
    const last = out[out.length - 1];
    if (m.role === "assistant" && last?.role === "assistant" && !last.toolCalls?.length) {
      out[out.length - 1] = { ...m, content: joined(last.content, m.content) };
    } else if (m.role === "user" && last?.role === "user") {
      const attachments = [...(last.attachments ?? []), ...(m.attachments ?? [])];
      out[out.length - 1] = { ...m, content: joined(last.content, m.content), ...(attachments.length ? { attachments } : {}) };
    } else {
      out.push(m);
    }
  }
  return out;
}

