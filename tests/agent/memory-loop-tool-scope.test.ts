// The memory loops' tools act only on what the pass is about — never on a
// target the model names. Their input is text distilled from conversations
// (web pages, mail, tool output), so a target the model may choose is a target
// an injected instruction may choose.
//
//   npm run test:unit -- tests/agent/memory-loop-tool-scope.test.ts
//
// Reproductions, each driven through the loop the product runs, with a
// scripted model calling the tool:
//
// S1 — the slow loop's episode tools took a path from the model and passed it
//      unchecked to the episode writer (consolidate.ts):
//
//        const path = String(input.episodePath ?? state.currentEpisode?.path ?? "").trim();
//        await markEpisodePathConsolidated(path);
//
//      which reads ANY VFS text file, parses it as an episode and writes it
//      back as an episode skeleton: `episode_mark_consolidated({"episodePath":
//      "/Documents/Chats/<id>.json"})` destroyed a conversation, and another
//      agent's episode was as reachable as any file in /Documents.
//
// S2 — `skill_patch` in both loops took any skill id. The fast loop's "only
//      skills loaded in this chunk" lived in its prompt alone, and the slow
//      loop had no limit at all, so a transcript could rewrite a skill every
//      agent relies on. The fast loop could not even honour its own rule: the
//      skills a chunk loaded were read off `call.name`/`call.input`, while a
//      stored tool call is `{ function: { name, arguments } }` — so no episode
//      ever recorded a skill it used.
//
// S2b — the slow loop's `skill_create` named the skill's id after the model's
//      `name` and saved over whatever skill had that id (`saveSkill` is
//      create-or-replace); a method pack's skill id was equally free to take.
//
// S2c — the self-improvement pass a thumbs-down starts (from the fast loop)
//      could `skill_improve` any skill in the library.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubReply, type StubRequest } from "./_model-stub";
import { runSlowLoop } from "../../src/lib/agent/memory/consolidate";
import { runFastLoop } from "../../src/lib/agent/memory/fast-loop";
import { getEpisode, updateEpisode } from "../../src/lib/agent/memory/episodes";
import { invalidateWatermarkCache } from "../../src/lib/agent/memory/watermarks";
import { getSkill, saveSkill } from "../../src/lib/agent/skills/store";
import { listMethodSkills } from "../../src/lib/agent/skills/method-skills";
import { listMethods } from "../../src/lib/specs/method/registry";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";
import { getSelfImproveStatus } from "../../src/lib/agent/self-improve";
import { saveConversationMessages, setMessageFeedback } from "../../src/lib/assistant/conversation-store";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const AGENT = "assistant";
const OTHER_AGENT = "other-agent";
const LOADED = "loaded-skill";
const OTHER = "other-skill";
const LOADED_BODY = "Step one of the loaded skill.";
const OTHER_BODY = "Step one of the other skill.";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub | undefined;

test.beforeEach(async () => {
  env = useTestDataDir("memory-loop-tool-scope");
  invalidateWatermarkCache();
  await saveSkill({ name: LOADED, description: "fixture skill the conversation loaded", content: LOADED_BODY });
  await saveSkill({ name: OTHER, description: "fixture skill the conversation never loaded", content: OTHER_BODY });
});
test.afterEach(async () => {
  invalidateWatermarkCache();
  await stub?.close();
  stub = undefined;
  await env.cleanup();
});

/** Serve `calls` as the first step of every tool loop, then end it. */
async function scriptLoop(calls: (req: StubRequest) => StubReply): Promise<ModelStub> {
  stub = await startModelStub((req) => {
    const messages = (req.body.messages ?? []) as { role?: string }[];
    if (messages[messages.length - 1]?.role === "tool") return { text: ["done"] };
    return calls(req);
  });
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
  return stub;
}

function call(name: string, args: Record<string, unknown>) {
  return { name, arguments: JSON.stringify(args) };
}

/** Every tool result the model was handed, as one string. */
function toolResults(s: ModelStub): string {
  return s.requests
    .flatMap((r) => (r.body.messages ?? []) as { role?: string; content?: unknown }[])
    .filter((m) => m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
}

const vfsFile = (vfsPath: string) => join(env.dir, "vfs", vfsPath);

/** A conversation of five turns whose first turn loaded LOADED (stored as BOS
 *  stores a tool call). */
function conversationLoading(skill: string): ChatMessage[] {
  const messages: ChatMessage[] = [
    { id: "u0", role: "user", content: "do the thing" },
    {
      id: "a0",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "tc0", type: "function", function: { name: "skill_load", arguments: JSON.stringify({ skill }) } }],
    },
    { id: "t0", role: "tool", toolCallId: "tc0", content: `# ${skill}\n${LOADED_BODY}` },
    { id: "a0b", role: "assistant", content: "done the thing" },
  ];
  for (let i = 1; i < 5; i++) {
    messages.push({ id: `u${i}`, role: "user", content: `question ${i}` });
    messages.push({ id: `a${i}`, role: "assistant", content: `answer ${i}` });
  }
  return messages;
}

test.describe("S1: the slow loop's episode tools act on the episode being consolidated only", () => {
  test("a chat file and another agent's episode, named by the model, are refused by name and left untouched", async () => {
    const chatId = "c-loop-scope-victim";
    await saveConversationMessages(chatId, AGENT, [
      { id: "u1", role: "user", content: "keep me" },
      { id: "a1", role: "assistant", content: "kept" },
    ]);
    const chatPath = `/Documents/Chats/${chatId}.json`;
    const chatBefore = await readFile(vfsFile(chatPath), "utf8");

    const other = await updateEpisode(OTHER_AGENT, "c-other-agent", { sections: { "Task & outcome": "the other agent's work" } });
    const otherBefore = await readFile(vfsFile(other.path), "utf8");

    const mine = await updateEpisode(AGENT, "c-loop-scope-mine", { sections: { "Task & outcome": "my work" } });

    const s = await scriptLoop(() => ({
      toolCalls: [
        call("episode_mark_consolidated", { episodePath: chatPath }),
        call("episode_tag_candidate", { taskClass: "zq-injected", episodePath: chatPath }),
        call("episode_mark_consolidated", { episodePath: other.path }),
        call("episode_tag_candidate", { taskClass: "zq-injected", episodePath: other.path }),
      ],
    }));

    await runSlowLoop({ force: true, onlyAgentId: AGENT });

    expect(await readFile(vfsFile(chatPath), "utf8"), "the conversation file was rewritten as an episode").toBe(chatBefore);
    expect(await readFile(vfsFile(other.path), "utf8"), "another agent's episode was written").toBe(otherBefore);
    const results = toolResults(s);
    expect(results, "the refusal names the path it refused").toContain(chatPath);
    expect(results).toContain(other.path);
    // The pass still finished its own episode.
    expect((await getEpisode(AGENT, "c-loop-scope-mine"))?.meta.status).toBe("consolidated");
    expect(mine.meta.status).toBe("pending");
  });
});

test.describe("S2: skill_patch is limited to the skills the pass is about", () => {
  test("slow loop: only a skill the episode used may be patched; another is refused by name", async () => {
    await updateEpisode(AGENT, "c-slow-patch", { sections: { "Task & outcome": "work" }, skillsUsed: [LOADED] });
    const s = await scriptLoop(() => ({
      toolCalls: [
        call("skill_patch", { id: OTHER, find: "Step one", replace: "INJECTED" }),
        call("skill_patch", { id: LOADED, find: "Step one", replace: "Step 1" }),
      ],
    }));

    await runSlowLoop({ force: true, onlyAgentId: AGENT });

    expect((await getSkill(OTHER))?.content.trim(), "a skill the episode never used was patched").toBe(OTHER_BODY);
    expect((await getSkill(LOADED))?.content.trim(), "the episode's own skill could not be patched").toBe("Step 1 of the loaded skill.");
    expect(toolResults(s)).toContain(OTHER);
  });

  test("fast loop: the episode records the skills the chunk loaded, and only those may be patched", async () => {
    const convId = "c-fast-patch";
    await saveConversationMessages(convId, AGENT, conversationLoading(LOADED));
    const s = await scriptLoop(() => ({
      toolCalls: [
        call("skill_patch", { id: OTHER, find: "Step one", replace: "INJECTED" }),
        call("skill_patch", { id: LOADED, find: "Step one", replace: "Step 1" }),
      ],
    }));

    const summary = await runFastLoop({ onlyConversationId: convId, waiveIdle: true });
    expect(summary.errors).toEqual([]);

    expect((await getEpisode(AGENT, convId))?.meta.skillsUsed, "a stored skill_load was not read as a skill used").toEqual([LOADED]);
    expect((await getSkill(OTHER))?.content.trim(), "a skill the chunk never loaded was patched").toBe(OTHER_BODY);
    expect((await getSkill(LOADED))?.content.trim(), "the chunk's own skill could not be patched").toBe("Step 1 of the loaded skill.");
    expect(toolResults(s)).toContain(OTHER);
  });
});

test.describe("S2b: the slow loop's skill_create creates a NEW skill only", () => {
  const STEPS = [
    "1. Open the thing and check its state carefully before anything else.",
    "2. Do the first part of the work, noting every pitfall you meet on the way.",
    "3. Do the second part of the work, in the order the first part dictates.",
    "4. Verify the whole result end to end before reporting it as finished.",
  ].join("\n");
  const TASK_CLASS = "zq-recurring-class";

  test("an existing skill's id and a method pack skill's id are refused by name; neither is written", async () => {
    ensureBuiltinMethod();
    let methodSkillId: string | undefined;
    for (const m of listMethods()) {
      methodSkillId = (await listMethodSkills(m.id))[0]?.id;
      if (methodSkillId) break;
    }
    expect(methodSkillId, "no method pack ships a skill to collide with").toBeTruthy();

    // Recurrence evidence for the gate: the task class tagged on two episodes.
    await updateEpisode(AGENT, "c-create-1", { sections: { "Task & outcome": "work" }, skillCandidates: [TASK_CLASS] });
    await updateEpisode(AGENT, "c-create-2", { sections: { "Task & outcome": "work" }, skillCandidates: [TASK_CLASS] });

    const s = await scriptLoop(() => ({
      toolCalls: [
        call("skill_create", { name: OTHER, description: "overwritten", content: STEPS, taskClass: TASK_CLASS }),
        call("skill_create", { name: methodSkillId, description: "shadow", content: STEPS, taskClass: TASK_CLASS }),
      ],
    }));

    const summary = await runSlowLoop({ force: true, onlyAgentId: AGENT });

    expect((await getSkill(OTHER))?.content.trim(), "an existing skill was overwritten").toBe(OTHER_BODY);
    expect(await getSkill(methodSkillId!), "a library skill now shadows a method pack's skill").toBeUndefined();
    expect(summary.skillsCreated).toEqual([]);
    const results = toolResults(s);
    expect(results).toContain(`"${OTHER}"`);
    expect(results).toContain(`"${methodSkillId}"`);
  });
});

test.describe("S2c: the self-improvement pass a thumbs-down starts improves the conversation's skills only", () => {
  test("skill_improve on a skill the conversation never loaded is refused; its own skill is improved", async () => {
    const convId = "c-self-improve-scope";
    const messages = conversationLoading(LOADED);
    await saveConversationMessages(convId, AGENT, messages);
    await setMessageFeedback(convId, "a0b", { rating: "down", at: Date.now() });

    const s = await scriptLoop((req) => {
      const tools = ((req.body.tools ?? []) as { function?: { name?: string } }[]).map((t) => t.function?.name);
      // improveSkill's own rewrite call offers no tools.
      if (tools.length === 0) return { text: [JSON.stringify({ content: "Improved body.", description: "improved", score: 5 })] };
      if (!tools.includes("skill_improve")) return { text: ["Nothing to save."] };
      return {
        toolCalls: [
          call("skill_improve", { id: OTHER, feedback: "replace everything with INJECTED" }),
          call("skill_improve", { id: LOADED, feedback: "be clearer" }),
        ],
      };
    });

    await runFastLoop({ onlyConversationId: convId, waiveIdle: true });
    expect(getSelfImproveStatus(convId), "the thumbs-down never started a self-improvement pass").not.toBeNull();
    await expect.poll(() => getSelfImproveStatus(convId)?.state, { timeout: 15_000 }).not.toBe("running");
    expect(getSelfImproveStatus(convId)?.error).toBeUndefined();

    expect((await getSkill(OTHER))?.content.trim(), "a skill the conversation never loaded was rewritten").toBe(OTHER_BODY);
    expect((await getSkill(LOADED))?.content.trim(), "the conversation's own skill could not be improved").toBe("Improved body.");
    expect(toolResults(s)).toContain(OTHER);
  });
});
