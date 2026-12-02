// `file_to_markdown` must invoke markitdown with plugins ENABLED.
//
// markitdown 0.1.6-0.1.8 routes an entire PDF through pdfplumber as soon as a
// single page looks like a table, and pdfplumber infers word breaks from glyph
// geometry — so prose comes back fused:
//
//   "Wedescribethearchitectureandablationsof"
//
// BOS corrects this with a markitdown plugin (docker/run-command/
// markitdown-pdf-plugin) that routes each page to the right extractor. But
// markitdown plugins are OPT-IN on the CLI: without `-p`, the plugin is
// installed, loaded by nobody, and completely inert. The image would look
// correctly provisioned and every conversion would still be wrong.
//
// Nothing fails loudly if `-p` is dropped — the output is merely wrong — so
// this is the test that has to catch it.
//
//   npm run test:unit -- tests/assistant/file-to-markdown-plugins.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import {
  fileToMarkdownTools,
  _setRunCommandForTests,
} from "../../src/lib/assistant/tools/server/file-to-markdown";
import { useTestDataDir } from "../services/_test-env";
import { writeText } from "../../src/os/vfs";

const ctx = { conversationId: "c1", agentId: "a1" } as never;

/** Drive the real tool and capture the command it dispatches. */
async function runConversion(input: Record<string, unknown>) {
  const commands: string[] = [];
  _setRunCommandForTests(async ({ command }) => {
    commands.push(command);
    // Stand in for markitdown: write the output file the tool will read back.
    // The path is one shell word: quoted, or plain when nothing in it needs it.
    const m = command.match(/-o (?:'([^']+)'|(\S+))/);
    const outPath = m?.[1] ?? m?.[2];
    if (outPath) await writeText(outPath, "# converted");
    return { ok: true, exitCode: 0, output: "" };
  });
  try {
    const result = await fileToMarkdownTools().file_to_markdown.execute!(input, ctx);
    return { commands, result };
  } finally {
    _setRunCommandForTests(null);
  }
}

test("the dispatched markitdown command enables plugins", async () => {
  const env = useTestDataDir("file-to-markdown-plugins");
  try {
    const { commands, result } = await runConversion({ path: "/workspace/report.pdf" });

    expect(commands).toHaveLength(1);
    expect(
      commands[0],
      "without -p/--use-plugins the PDF page-routing plugin is installed but never loaded",
    ).toMatch(/\s(-p|--use-plugins)\s/);
    expect(result).toContain("# converted");
  } finally {
    await env.cleanup();
  }
});

test("enabling plugins does not disturb path quoting", async () => {
  // The flag is inserted into a command built by string concatenation, so a
  // sloppy edit could just as easily break the quoting it sits next to.
  const env = useTestDataDir("file-to-markdown-plugins-quoting");
  try {
    const { commands } = await runConversion({ path: "/workspace/an awkward's name.pdf" });

    expect(commands[0]).toContain(`'/workspace/an awkward'\\''s name.pdf'`);
  } finally {
    await env.cleanup();
  }
});

test("a rejected path never reaches the shell", async () => {
  const env = useTestDataDir("file-to-markdown-plugins-traversal");
  try {
    const { commands, result } = await runConversion({ path: "/workspace/../etc/passwd" });

    expect(commands).toHaveLength(0);
    expect(result).toContain("Error");
  } finally {
    await env.cleanup();
  }
});
