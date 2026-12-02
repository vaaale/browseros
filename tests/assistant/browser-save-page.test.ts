// REPRODUCTION — okf-ingest could not acquire a Medium article (prod, 2026-10-13,
// job run-1022, agent-transcripts/okf-ingest/headless-okf-ingest-1791914178050):
//   npm run test:unit -- tests/assistant/browser-save-page.test.ts
//
// web_fetch got `HTTP 403` three times: Medium sits behind Cloudflare, whose
// JavaScript challenge no plain fetch passes. browser_navigate, with the user's
// saved Medium login, loaded the full member article — and then the agent was
// stuck: "I need it as a markdown file on disk … I don't have an evaluate-JS
// tool." The browser_* tools return page SNAPSHOTS into the model's context;
// none of them puts the page in a FILE. The earlier chats that did get a
// Medium article saved did it with browser_evaluate + file_write — the model
// retyping the whole article as output tokens, the cost FR-024's `output_path`
// exists to avoid, and a tool the ingest agent is deliberately not given.
//
// browser_save_page is the missing step: it writes the page open in the
// agent's OWN session (so its login state applies) to a VFS path as markdown,
// and returns a receipt — the page never passes through the model.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { tmpdir } from "os";
import { useTestDataDir } from "../services/_test-env";
import { browserTools } from "../../src/lib/assistant/tools/server/browser";
import type { ToolContext, ToolExecuteResult } from "../../src/lib/assistant/tools";
import { readText } from "../../src/os/vfs";
import {
  shutdownBrowserSessions,
  _setBrowserSessionHooksForTests,
  type BrowserMcpClient,
} from "../../src/lib/automation/browser-session";

const URL_ = "https://medium.com/@someone/harness-engineering-1234";
const OUT_DIR = join(tmpdir(), "bos-browser-save-page-out");

const ctx = {
  signal: new AbortController().signal,
  conversationId: "c-test",
  agentId: "okf-ingest",
  runId: "run-test",
  onEvent: () => {},
  elicit: async () => "",
} as unknown as ToolContext;

function run(name: string, input: Record<string, unknown>): Promise<string | ToolExecuteResult> {
  const tool = browserTools()[name];
  if (!tool?.execute) throw new Error(`missing server tool: ${name}`);
  return tool.execute(input, ctx);
}

/** What @playwright/mcp 0.0.76 returns from browser_evaluate: the value,
 *  JSON.stringify'd with indent 2, under `### Result`, then the code it ran. */
function evaluated(value: unknown) {
  return {
    content: [
      {
        type: "text",
        text: `### Result\n${JSON.stringify(value, null, 2)}\n### Ran Playwright code\n\`\`\`js\nawait page.evaluate('() => …');\n\`\`\``,
      },
    ],
  };
}

const ARTICLE_TEXT = "The harness is the product.";
const ARTICLE = {
  title: "Harness Engineering | Medium",
  url: URL_,
  html:
    "<article><h1>Harness Engineering</h1><p>The <strong>harness</strong> is the product.</p>" +
    '<pre><code class="language-ts">const a = 1;\nconst b = a &lt; 2;</code></pre>' +
    '<p>See <a href="/@someone/part-2">part two</a>.</p></article>',
};

type Reply = { content: Array<{ type: string; text?: string }>; isError?: boolean };
const ok = (text = ""): Reply => ({ content: [{ type: "text", text }] });

function installBrowser(onEvaluate: () => Reply, enabled = true) {
  const state = { connects: 0, calls: [] as string[], args: [] as Record<string, unknown>[] };
  _setBrowserSessionHooksForTests({
    status: async () => ({
      enabled,
      browser: true,
      server: enabled ? { name: "browser-automation", transport: "stdio" as const, command: "true" } : null,
      outputHostDir: OUT_DIR,
      outputVfsDir: "/Screenshots",
    }),
    connect: async (): Promise<BrowserMcpClient> => {
      state.connects += 1;
      return {
        async callTool({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) {
          state.calls.push(name);
          state.args.push(args ?? {});
          return name === "browser_evaluate" ? onEvaluate() : ok();
        },
        async close() {},
      };
    },
  });
  return state;
}

test.describe("browser_save_page", () => {
  let env: ReturnType<typeof useTestDataDir>;

  test.beforeEach(() => {
    env = useTestDataDir("browser-save-page");
  });

  test.afterEach(async () => {
    await shutdownBrowserSessions();
    _setBrowserSessionHooksForTests(null);
    await env.cleanup();
  });

  test("writes the page open in the agent's own session to output_path as markdown, and returns only a receipt", async () => {
    const browser = installBrowser(() => evaluated(ARTICLE));

    await run("browser_navigate", { url: URL_ });
    const receipt = String(await run("browser_save_page", { output_path: "/workspace/harness.md" }));

    expect(receipt).not.toMatch(/^Error/);
    expect(receipt).toContain("/workspace/harness.md");
    expect(receipt).toContain(URL_);
    expect(receipt, "the page must not come back through the model's context").not.toContain(ARTICLE_TEXT);
    // the SAME browser the agent navigated (and logged in) with
    expect(browser.connects).toBe(1);
    expect(browser.calls).toContain("browser_evaluate");

    const stored = await readText("/workspace/harness.md");
    expect(stored).toContain("# Harness Engineering");
    expect(stored).toContain("The **harness** is the product.");
    expect(stored).toContain("```ts\nconst a = 1;\nconst b = a < 2;\n```");
    expect(stored).toContain("[part two](https://medium.com/@someone/part-2)");
  });

  test("a page still showing a bot check is an error — the challenge page is never saved as the document", async () => {
    installBrowser(() => evaluated({ title: "Just a moment...", url: URL_, html: "<div>Enable JavaScript and cookies to continue</div>" }));

    const out = String(await run("browser_save_page", { output_path: "/workspace/harness.md" }));

    expect(out).toMatch(/^Error: browser_save_page: /);
    expect(out).toMatch(/bot check/i);
    expect(out).toContain("browser_wait_for");
    await expect(readText("/workspace/harness.md")).rejects.toThrow();
  });

  test("with no page open, it says to browser_navigate first", async () => {
    installBrowser(() => evaluated({ title: "", url: "about:blank", html: "<body></body>" }));

    const out = String(await run("browser_save_page", { output_path: "/workspace/x.md" }));

    expect(out).toMatch(/^Error: browser_save_page: /);
    expect(out).toContain("browser_navigate");
  });

  test("refuses an output_path outside the VFS rules before touching the browser", async () => {
    const browser = installBrowser(() => evaluated(ARTICLE));

    const out = String(await run("browser_save_page", { output_path: "/workspace/../etc/x.md" }));

    expect(out).toMatch(/^Error: browser_save_page: .*output_path/);
    expect(browser.calls).toHaveLength(0);
  });

  test("a browser_evaluate failure surfaces with its cause", async () => {
    installBrowser(() => ({ content: [{ type: "text", text: "### Error\nTarget page, context or browser has been closed" }], isError: true }));

    const out = String(await run("browser_save_page", { output_path: "/workspace/x.md" }));

    expect(out).toMatch(/^Error: browser_save_page: .*has been closed/);
  });

  test("with browser automation off, the error names the setting", async () => {
    installBrowser(() => evaluated(ARTICLE), false);

    const out = String(await run("browser_save_page", { output_path: "/workspace/x.md" }));

    expect(out).toContain("Settings → Browser Automation");
  });
});
