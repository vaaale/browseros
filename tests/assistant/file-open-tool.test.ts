// 086 FR-018: the assistant opens files the way a person does. `bos_file_open` is
// Open without an app (the file's default, or the Files app's own viewer) and Open
// with when it names one (refused, with the reason, unless that app declared the file);
// `file_handlers` answers "what would open this?" without opening anything. Setting a
// default needs no tool — the associations are a config namespace, set by config_set
// (tests/associations/config.test.ts drives that path).
//
//   npm run test:unit -- tests/assistant/file-open-tool.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { openForAssistant } from "../../src/lib/open-client";
import { FRONTEND_TOOL_DECLARATIONS } from "../../src/lib/assistant/tools/frontend-declarations";
import { associationsTools } from "../../src/lib/assistant/tools/server/associations";
import { CAPABILITIES } from "../../src/lib/agent/capabilities-registry";
import type { CapableApp, FileAnswer } from "../../src/os/associations";
import { useTestDataDir } from "../services/_test-env";
import { setUpAssociationsEnv, type Env } from "../associations/_fixture";

const calls: [string, Record<string, unknown> | undefined][] = [];
let nextResult: string | null = "w-1";
const launch = (appId: string, params?: Record<string, unknown>) => {
  calls.push([appId, params]);
  return nextResult;
};
test.beforeEach(() => {
  calls.length = 0;
  nextResult = "w-1";
});

const app = (appId: string, label: string): CapableApp => ({ appId, name: label, icon: "Puzzle", label, capabilities: ["render"], via: "text/plain", decl: { type: "text/plain", capabilities: ["render"] } });
const answer = (over: Partial<FileAnswer> = {}): FileAnswer => ({ path: "/Docs/a.md", mime: "text/markdown", ancestors: ["text/plain"], source: "name", open: null, skipped: [], capable: [], configError: null, ...over });

test("Open, with a default: the file opens in that app, and the message says which", () => {
  const editor = { ...app("editor", "Editor"), key: ".md" };
  const msg = openForAssistant(launch, answer({ open: editor, capable: [editor] }));
  expect(calls[0][0]).toBe("editor");
  expect(msg).toBe("Opened /Docs/a.md in Editor (window w-1) — its default app, from your .md association.");
});

test("Open, with no default: the Files app's own preview/editor, as a double-click gives", () => {
  const msg = openForAssistant(launch, answer({ capable: [app("editor", "Editor")] }));
  expect(calls[0]).toEqual(["files", { path: "/Docs", openFile: "/Docs/a.md" }]);
  expect(msg).toBe("Opened /Docs/a.md in the Files app's own viewer (window w-1) — no default app is set for it.");
});

test("Open with an app that declared the file: opens it there once, and says the default is unchanged", () => {
  const editor = app("editor", "Editor");
  const msg = openForAssistant(launch, answer({ capable: [editor] }), "editor");
  expect(calls[0][0]).toBe("editor");
  expect(msg).toBe("Opened /Docs/a.md in Editor (window w-1), once — the default app for it is unchanged.");
});

test("Open with the Files app is always possible", () => {
  openForAssistant(launch, answer(), "files");
  expect(calls[0][0]).toBe("files");
});

test("an app that did not declare the file is refused, naming the apps that did", () => {
  const msg = openForAssistant(launch, answer({ capable: [app("editor", "Editor"), app("viewer", "Web View")] }), "player");
  expect(calls).toEqual([]);
  expect(msg).toBe('Error: bos_file_open: "player" cannot open /Docs/a.md — it has not declared that it can. Apps that can: editor (Editor), viewer (Web View), files (the Files app\'s own viewer).');
});

test("when no app declared the file the refusal says so", () => {
  expect(openForAssistant(launch, answer(), "player")).toMatch(/No installed app declared it; only files \(the Files app's own viewer\)/);
});

test("an app that could not be launched is an error, not a success", () => {
  nextResult = null;
  expect(openForAssistant(launch, answer({ capable: [app("editor", "Editor")] }), "editor")).toMatch(/^Error: bos_file_open: .*could not be launched/);
});

test("a damaged associations file is said beside the result — the open still happened", () => {
  const msg = openForAssistant(launch, answer({ configError: "settings file app-associations.json is damaged" }));
  expect(calls).toHaveLength(1);
  expect(msg).toMatch(/Your associations could not be read: settings file app-associations\.json is damaged/);
});

test("the tool the model is offered: one required path, an optional appId, and it says what each does", () => {
  const d = FRONTEND_TOOL_DECLARATIONS.find((x) => x.name === "bos_file_open");
  expect(d).toBeTruthy();
  const params = d!.parameters as { required: string[]; properties: Record<string, unknown> };
  expect(params.required).toEqual(["path"]);
  expect(Object.keys(params.properties).sort()).toEqual(["appId", "path"]);
  expect(d!.description).toMatch(/default/i);
  expect(d!.description).toMatch(/file_handlers/);
});

test("bos_app_launch no longer teaches the stale `params:{file}` shape; it points at bos_file_open", () => {
  const d = FRONTEND_TOOL_DECLARATIONS.find((x) => x.name === "bos_app_launch")!;
  expect(d.description).not.toMatch(/params:\{file:/);
  expect(d.description).toMatch(/bos_file_open/);
});

test("both tools can be found by an agent that does not know their names", () => {
  const ids = new Set(CAPABILITIES.map((c) => c.id));
  expect(ids.has("bos_file_open")).toBe(true);
  expect(ids.has("file_handlers")).toBe(true);
});

test.describe("file_handlers (server tool)", () => {
  let env: Env;
  test.beforeEach(async () => {
    env = setUpAssociationsEnv(useTestDataDir("file-handlers-tool"));
    await env.install("editor", "Editor", [{ type: "text/plain", capabilities: ["render", "edit"], label: "Text Editor" }]);
    env.file("/Samples/a.md", "# hi");
  });
  test.afterEach(() => env.cleanup());

  const run = async (input: Record<string, unknown>) => String(await associationsTools().file_handlers.execute(input, {} as never));

  test("answers the type, what it is a kind of, every app that can open it, and what Open would use", async () => {
    await env.associate({ ".md": "editor" });
    const a = JSON.parse(await run({ path: "/Samples/a.md" })) as { mime: string; ancestors: string[]; capable: { appId: string }[]; open: { appId: string; key: string } | null };
    expect(a.mime).toBe("text/markdown");
    expect(a.ancestors).toContain("text/plain");
    expect(a.capable.map((c) => c.appId)).toContain("editor");
    expect(a.open).toMatchObject({ appId: "editor", key: ".md" });
  });

  test("a missing file is an error the model can read; no path is too", async () => {
    expect(await run({ path: "/Samples/nope.md" })).toMatch(/^Error: file_handlers: /);
    expect(await run({})).toMatch(/^Error: file_handlers: path is required/);
  });
});
