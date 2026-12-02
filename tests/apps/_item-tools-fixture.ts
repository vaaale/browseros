// An installed item whose plugin gives its agents tools through the real
// `sdk.registerTool` (062): `fx_echo` (records each call — its input and the
// context it was handed — on globalThis) and `fx_slow` (takes `ms`; may report
// progress; may ignore a stop), both in group `fx-studio`; a hook set, so
// Settings → Hooks has a row to show the item's failures on; and the agents it
// ships. A plugin is loaded from a FILE and runs in-process, so its handlers
// cannot close over a test's variables.

import { installOwnItem } from "./_item-fixture";

let seq = 0;

export const GROUP = { id: "fx-studio", name: "FX Studio", description: "The fixture item's studio tools." };

/** `sdk.registerTool` calls, as plugin source. */
const ECHO_TOOL = `
    await sdk.registerTool({
      name: "fx_echo",
      description: "Echo the text back, recording the call.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      group: ${JSON.stringify(GROUP)},
    }, async (input, ctx) => {
      (globalThis.__fxToolCalls ??= []).push({
        tool: "fx_echo", input, keys: Object.keys(ctx).sort(), conversationId: ctx.conversationId, agentId: ctx.agentId,
        runId: ctx.runId, signal: ctx.signal instanceof AbortSignal, onEvent: typeof ctx.onEvent, frozen: Object.isFrozen(ctx),
      });
      if (input.text === "throw") throw new Error("the handler threw");
      return "echo:" + input.text;
    });`;

const SLOW_TOOL = `
    await sdk.registerTool({
      name: "fx_slow",
      description: "Take a while; maybe report progress; maybe ignore a stop.",
      inputSchema: { type: "object", properties: { ms: { type: "number" }, report: { type: "boolean" }, ignoreSignal: { type: "boolean" } }, required: ["ms"] },
      group: ${JSON.stringify(GROUP)},
    }, async (input, ctx) => {
      const rec = { tool: "fx_slow", aborted: false, settled: false };
      (globalThis.__fxToolCalls ??= []).push(rec);
      let stopAt = Date.now() + input.ms;
      ctx.signal.addEventListener("abort", () => {
        rec.aborted = true;
        rec.abortReason = String(ctx.signal.reason && ctx.signal.reason.message);
        if (input.ignoreSignal) stopAt = Math.min(stopAt, Date.now() + 300);
      });
      let lastReport = Date.now();
      while (Date.now() < stopAt) {
        if (ctx.signal.aborted && !input.ignoreSignal) throw ctx.signal.reason;
        await new Promise((r) => setTimeout(r, 50));
        if (input.report && Date.now() - lastReport >= 300) {
          lastReport = Date.now();
          ctx.onEvent({ type: "fx_progress" });
        }
      }
      rec.settled = true;
      return "slept " + input.ms;
    });`;

export const DESIGNER = `---\nname: Designer\ndescription: the fixture item's agent\nvisibility: item\ndiscovery: false\ntools: [fx_echo, fx_slow]\n---\nYou design.\n`;
const HOOK_SET = `sdk.registerHooks({ id: "turn", name: "fixture set", hooks: { afterToolCall: async () => {} } });`;

/** A studio-like item: its plugin registers fx_echo and fx_slow (and a hook
 *  set, so Settings → Hooks has a row to show its failures on); it ships agent
 *  `designer`, whose tools they are. */
export async function studio(extraActivate = "", agents: Record<string, string> = { designer: DESIGNER }): Promise<string> {
  const id = `studio-${process.pid}-${++seq}`;
  await installOwnItem({
    id,
    name: "Studio",
    plugin: `  return { activate: async () => {${ECHO_TOOL}${SLOW_TOOL}
    ${HOOK_SET}
    ${extraActivate}
  } };`,
    files: Object.fromEntries(Object.entries(agents).map(([agentId, md]) => [`agents/${agentId}/AGENT.md`, md])),
  });
  return id;
}

