import { NextRequest, NextResponse } from "next/server";
import { AgentExistsError, createSubAgent } from "@/lib/agent/subagents/store";
import { agentsView, applyAgentPatch, parseAgentPatch } from "@/lib/agent/subagents/settings-view";
import { readJsonBody } from "@/lib/http/json-body";

export const dynamic = "force-dynamic";

// Agents live in data/agents. There is no global "active agent" — each
// conversation carries its own. `?agentId` composes that specific agent's
// instructions (for debugging/preview); omitted → no `composed` is returned.
// `?list=all` (Settings → Agents, 057 FR-016a): every agent, for what it is —
// delegate-only and item agents included, each with its visibility, discovery
// and, for an item's copy, the item, whether the user edited it and the lists
// the item ships (068). Without it, the picker's agents only.
export async function GET(req: NextRequest) {
  const params = new URL(req.url).searchParams;
  return NextResponse.json(await agentsView({ all: params.get("list") === "all", agentId: params.get("agentId") || undefined }));
}

// PATCH — an agent's prompt, default-prompt toggle and permission lists, in
// one save through the one writer (068 ADR-4). The caller's mistake is a 400
// naming it (a body that is not JSON, a value of the wrong kind); a failure to
// save is BOS's — a 500 with its cause (068 A-5).
export async function PATCH(req: NextRequest) {
  const parsed = await readJsonBody(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const patch = parseAgentPatch(parsed.body);
  if (!patch.ok) return NextResponse.json({ error: patch.error }, { status: 400 });
  try {
    const updated = await applyAgentPatch(patch.patch);
    if (!updated) return NextResponse.json({ error: `No agent found with id "${patch.patch.agentId}"` }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const parsed = await readJsonBody<{ name?: unknown; description?: unknown; body?: unknown }>(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const body = parsed.body ?? {};
  if (!body.name || !body.body) return NextResponse.json({ error: "name and body are required" }, { status: 400 });
  try {
    const agent = await createSubAgent({
      name: String(body.name),
      description: String(body.description ?? ""),
      type: "local",
      systemPrompt: String(body.body),
    });
    return NextResponse.json({ agent });
  } catch (err) {
    if (err instanceof AgentExistsError) return NextResponse.json({ error: err.message }, { status: 409 });
    // A well-formed request that could not be saved: BOS's failure.
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
