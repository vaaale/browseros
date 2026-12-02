import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { generateTitle } from "@/lib/agent/title";
import { hasCredentials } from "@/lib/agent/provider";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Background title generation for new conversations. Runs as a separate,
// stateless LLM call so the prompt/response never enters the user-visible chat
// history. Called by the browser once a conversation's first run finishes
// (run-client.ts → maybeGenerateTitleInBackground in src/lib/agent/conversations.ts).
export async function POST(req: NextRequest) {
  let userMessage = "";
  let assistantMessage = "";
  const bodyResult = await readJsonBody<{ userMessage?: unknown; assistantMessage?: unknown } | null>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
  const body = bodyResult.body;
  userMessage = typeof body?.userMessage === "string" ? body.userMessage : "";
  assistantMessage = typeof body?.assistantMessage === "string" ? body.assistantMessage : "";
  if (!userMessage.trim()) {
    return NextResponse.json({ error: "userMessage is required" }, { status: 400 });
  }
  if (!(await hasCredentials())) {
    return NextResponse.json({ error: "No AI provider configured." }, { status: 503 });
  }
  try {
    const title = await generateTitle(userMessage, assistantMessage);
    if (!title) return NextResponse.json({ error: "Empty title" }, { status: 502 });
    return NextResponse.json({ title });
  } catch (err) {
    return NextResponse.json({ error: `Title generation failed: ${(err as Error).message}` }, { status: 502 });
  }
}
