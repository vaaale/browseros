import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, parallel, schema, p } from "./util";
import { answerForFile } from "@/lib/associations/open";

// 086 FR-018: what would open this file? — read-only, no window involved, so the
// agent (a headless run too) can ask before it acts. Opening is `bos_file_open`, a
// frontend tool (it opens a window); changing the default is `config_set` on the
// `app-associations` namespace. One answer, the one the Files app acts on.
export function associationsTools(): Record<string, AssistantTool> {
  return {
    file_handlers: parallel(serverTool(
      "file_handlers",
      "For a file: its MIME type and the types it is a kind of, every installed app that can open it (what \"Open with\" lists), and which app a double-click uses — with the association that decided it, or none (then the Files app's own viewer). Nothing is opened.",
      schema({ path: p.str("The file's VFS path, e.g. /Documents/report.md") }, ["path"]),
      async (input) => {
        const path = typeof input.path === "string" ? input.path.trim() : "";
        if (!path) throw new Error("path is required");
        return JSON.stringify(await answerForFile(path));
      },
    )),
  };
}
