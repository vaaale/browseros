// Switching "Context Compaction" off in Settings → Hooks actually stops it.
//
//   npm run test:unit -- tests/assistant/compaction-toggle.test.ts
//
// Compaction is not a hook: model-turn.ts calls compactChatMessages()
// directly, and the `bos-compaction` plugin registers no hooks at all — it is
// settings plumbing. So the Active toggle Settings → Hooks shows for it was
// read by nothing: readCompactionConfig() looked only at the plugin's own
// `enabled` field. Switched off, compaction kept clearing and summarizing.
//
// The contract: compaction is off exactly when the user switched it off
// (`plugins.json` `disabled`, which the toggle writes). A plugin not yet
// listed anywhere — a fresh install before Settings first loads — stays on.
// (Making compaction a real, replaceable hook is the roleplay PRD's P-26.)

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { writeNamespace } from "../../src/lib/config/store";
import { savePluginSettings } from "../../src/lib/plugins/settings";
import { compactChatMessages } from "../../src/lib/agent/compaction/v2";
import { _resetCompactionConfigCache } from "../../src/lib/agent/compaction/config";
import type { ChatMessage } from "../../src/lib/assistant/messages";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("compaction-toggle");
  _resetCompactionConfigCache();
});
test.afterEach(async () => {
  _resetCompactionConfigCache();
  await env.cleanup();
});

/** A tool-heavy conversation far over a tiny budget: compaction has old tool
 *  results to clear. */
function heavyConversation(): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (let i = 0; i < 6; i++) {
    messages.push({ id: `u${i}`, role: "user", content: `question ${i}` });
    messages.push({ id: `a${i}`, role: "assistant", content: "", toolCalls: [{ id: `t${i}`, type: "function", function: { name: "file_read", arguments: "{}" } }] });
    messages.push({ id: `r${i}`, role: "tool", toolCallId: `t${i}`, content: `result ${i} `.repeat(800) });
    messages.push({ id: `f${i}`, role: "assistant", content: `answer ${i}` });
  }
  return messages;
}

async function configure(plugins: { active: string[]; disabled?: string[] }) {
  await writeNamespace("plugins", {
    ...plugins,
    config: { "bos-compaction": { assumedContextTokens: 4096, keepToolResults: 1 } },
  });
  _resetCompactionConfigCache();
}

const compacted = async () => {
  const input = heavyConversation();
  const out = await compactChatMessages("c-toggle", "system", input, 512, 4096);
  return JSON.stringify(out) !== JSON.stringify(input);
};

test("switched on, a conversation over budget is compacted", async () => {
  await configure({ active: ["bos-compaction"] });
  expect(await compacted()).toBe(true);
});

test("switched off in Settings → Hooks, it is passed through untouched", async () => {
  await configure({ active: ["bos-compaction"] });
  await savePluginSettings("bos-compaction", { active: false });
  _resetCompactionConfigCache(); // the config cache lives 1.5 s; the toggle is honoured after it
  expect(await compacted()).toBe(false);
});

test("not yet listed anywhere (a fresh install), it stays on", async () => {
  await configure({ active: [] });
  expect(await compacted()).toBe(true);
});
