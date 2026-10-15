import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, schema, p } from "./util";
import { runCommand } from "@/lib/system/run-command";
import { repoDirtiedWarning } from "@/lib/system/repo-dirt";

// Sandboxed command execution, ported from RunCommandActions.tsx. The sandbox
// container is keyed on (conversation, agent) — the server-run equivalent of
// the old (browser-session, "main") key.

export function runCommandTools(): Record<string, AssistantTool> {
  return {
    run_command: serverTool(
      "run_command",
      "Run a shell command in a sandboxed environment (Settings → Command Execution; off by default). " +
        "Commands run in bash, so you can call python3, node, pip3, ffmpeg, libreoffice, etc. directly. " +
        "WORKSPACE: the working directory /workspace IS a folder in the user's file system (it appears in the Files app). Files you create under /workspace are ALREADY SAVED and visible to the user — do NOT copy/move them elsewhere and do NOT use file_write to 'transfer' them. " +
        "Do your work in /workspace (persistent, visible to the user) or /tmp (scratch). Other Files folders like /Documents are NOT mounted, so don't cd/copy into them. " +
        "NEVER write into /app — on most deployments this runs directly inside the BOS container, where /app is BOS's LIVE source checkout. Anything you leave there blocks the next promote and may be discarded by the Supervisor's safety gate. If you need a config or script to run something, put it in /tmp and pass an absolute path. " +
        "The image comes with common tools preinstalled (python3 + python-pptx/markitdown/Pillow, node + pptxgenjs, LibreOffice, poppler) — avoid npm/pip install (the sandbox usually has no network). " +
        "To run a SKILL's bundled scripts, pass `skill` = its id: the skill's files are staged into /workspace so the relative paths in its SKILL.md (e.g. `python3 scripts/office/unpack.py`) work as-written. " +
        "Returns merged stdout/stderr, exit code, and duration; killed if it produces no output for the idle timeout or exceeds the max timeout.",
      schema(
        {
          command: p.str("The shell command to run."),
          skill: p.str("Optional skill id: stage that skill's files into the working dir so its SKILL.md relative paths resolve."),
          timeoutMs: p.num("Optional per-call max timeout in ms (capped by Settings)."),
        },
        ["command"],
      ),
      async (input, ctx) => {
        const command = String(input.command ?? "");
        if (!command.trim()) return "Error: run_command: command is required — provide the shell command to run.";
        const result = await runCommand({
          command,
          skill: typeof input.skill === "string" && input.skill ? input.skill : undefined,
          timeoutMs: typeof input.timeoutMs === "number" ? input.timeoutMs : undefined,
          sessionKey: `${ctx.conversationId}:${ctx.agentId}`,
        });
        const warning = repoDirtiedWarning(result.repoDirtied ?? []);
        // Appended to the RESULT, not logged: the agent that dirtied the
        // checkout is the only actor that still knows what it was doing and
        // can undo it, and it only ever sees tool results.
        return warning ? `${JSON.stringify(result)}\n\n${warning}` : JSON.stringify(result);
      },
    ),
  };
}
