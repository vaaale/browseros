import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, schema, p } from "./util";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";
import { runSpeckitScript, SPECKIT_SCRIPTS } from "@/lib/specs/method/speckit/bos-scripts";

// `speckit_script` (091): where a spec-kit · BOS skill says to run one of
// upstream's scripts, the agent calls this. A thin delegate over bos-scripts.ts;
// the branch is the conversation's, as for every spec op.
export function speckitTools(): Record<string, AssistantTool> {
  return {
    speckit_script: serverTool(
      "speckit_script",
      `Run one of spec-kit's scripts for a spec-kit · BOS feature, where a speckit-* skill says \`speckit_script <name> <args>\`. Answers the JSON upstream's script answers (FEATURE_DIR, FEATURE_SPEC, IMPL_PLAN, AVAILABLE_DOCS, TEMPLATE_CONTENT, …) with paths your tools read: /Specs/… with file_*, item-<id>/… with app_spec_*. Scripts: ${SPECKIT_SCRIPTS.join(", ")}.`,
      schema(
        {
          script: p.str(`The script: ${SPECKIT_SCRIPTS.join(", ")}`),
          args: p.str("Its arguments, as the skill gives them, e.g. '--json --paths-only'"),
          feature: p.str("The feature, store-prefixed: user-specs/<project>/<NNN-slug>, or item-<id>/<NNN-slug> in an app"),
        },
        ["script", "feature"],
      ),
      async (input, ctx) => {
        // No `.catch`: a damaged conversation throws, rather than reading as "no branch".
        const branch = await getConversationActiveFeatureBranch(ctx.conversationId);
        return runSpeckitScript(
          { script: String(input.script ?? ""), args: typeof input.args === "string" ? input.args : "", feature: typeof input.feature === "string" ? input.feature : undefined },
          branch ? { branch } : undefined,
        );
      },
    ),
  };
}
