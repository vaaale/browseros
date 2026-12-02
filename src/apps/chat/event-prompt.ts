// "Ask the assistant about this event" (086): the message the Chat app starts a
// conversation with. Pure — the Chat app sends it; nothing here talks to a model.

export interface EventForPrompt {
  id: string;
  type: string;
  sequence: number;
  ts: number;
  source: { appId: string; name: string };
  summary: string;
  payload: Record<string, unknown>;
}

/** More payload than this does not belong in a message; the assistant can fetch the
 *  whole event by its id (`query_events` / `get_event`). */
const MAX_PAYLOAD_CHARS = 6000;

export function eventPrompt(e: EventForPrompt): string {
  const lines = [
    "Here is an event from BrowserOS. Tell me what happened and what, if anything, I should do about it.",
    "",
    `- Type: ${e.type}`,
    `- From: ${e.source.name} (${e.source.appId})`,
    `- When: ${new Date(e.ts).toISOString()}`,
    `- Summary: ${e.summary}`,
    `- Event id: ${e.id} (sequence ${e.sequence})`,
    "",
  ];
  const json = JSON.stringify(e.payload ?? {}, null, 2);
  if (!e.payload || Object.keys(e.payload).length === 0) {
    lines.push("The event carried no payload.");
  } else if (json.length > MAX_PAYLOAD_CHARS) {
    lines.push("Payload (the payload was cut — fetch the whole event by its id if you need the rest):", "```json", json.slice(0, MAX_PAYLOAD_CHARS), "```");
  } else {
    lines.push("Payload:", "```json", json, "```");
  }
  return lines.join("\n");
}
