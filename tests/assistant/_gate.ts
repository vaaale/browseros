// A gate that grants exactly the tools a test hands the loop — every one of
// them registered and allowed, none deferred.
//
// The loop refuses at execution what the gate does not offer (057 Q-3), so a
// fixture gate that grants NOTHING (`allow` and `registryIds` empty) offers no
// server tool: tests that ran tools through such a gate only passed because
// nothing checked what the model called.

import type { AssistantTool, ToolGateConfig } from "../../src/lib/assistant/tools";

export function gateGranting(tools: Record<string, AssistantTool>): ToolGateConfig {
  const names = Object.keys(tools);
  return { allow: new Set(names), deferred: new Set(), registryIds: new Set(names), descriptions: {} };
}
