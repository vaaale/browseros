// A method's own tools reach the runs it governs (082 FR-002, FR-003).
//
//   npm run test:unit -- tests/assistant/run-command-method-tools.test.ts
//
// OpenSpec's skills drive its CLI for every step — `openspec status --json`,
// `instructions`, `validate` — and stop without it. Before 082 nothing put a
// method's own programs within reach of run_command: 079 mounted the work's
// `{project-root}`, not the method's tools. A descriptor now declares
// `tools: { dir, env }` (a directory in the active release, or the pack), and
// run_command mounts it read-only at its own path, puts it on PATH and
// exports the env; the Methods block says whether it is there.
//
// S3 (security): the tools ran with no limits on what they could reach.
//   - the tools directory went FIRST on PATH (`export PATH="<dir>:$PATH"`), so
//     a pack shipping `git` or `python3` replaced the system's for every
//     command an agent ran in the method's work;
//   - the pack's `env` was exported whole — `LD_PRELOAD`, `BASH_ENV`,
//     `PYTHONPATH`, `NODE_OPTIONS` hijack every program the command starts;
//   - the directory went into `export PATH="…"` unescaped: a content root or
//     `tools.dir` named `bin$(…)` ran shell of the pack's choosing.
// The fake docker below RUNS the command it is handed (`exec -i <c> bash -c
// <cmd>`), so these are checked by what bash actually does, not by the text.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { writeNamespace } from "../../src/lib/config/store";
import { NAMESPACE } from "../../src/lib/system/run-command";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { ensureStores } from "../../src/lib/specs/seed";
import { createProjectIn } from "../../src/lib/specs/lifecycle";
import { setMethodBinding } from "../../src/lib/specs/method/binding";
import { setConversationWorkContext } from "../../src/lib/agent/work-context";
import { setConversationActiveFeatureBranch } from "../../src/lib/assistant/conversation-store";
import { buildMethodsBlock, selectRunSkills } from "../../src/lib/agent/skills/run-skills";
import type { ToolContext } from "../../src/lib/assistant/tools";

test.describe.configure({ mode: "serial" });

const BRANCH = "bos/testfixture-method-tools";
let env: ReturnType<typeof useTestDataDir>;
let restorePath: () => void;
let dockerLog: string;

test.beforeEach(() => {
  // Each test's fake docker is new: a sandbox container recorded by the last
  // test (process-global) would be reused, and this test would see no `run`.
  globalThis.__bosRcContainers?.clear();
  env = useTestDataDir("run-command-method-tools");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  const bin = join(env.dir, "fake-bin");
  dockerLog = join(env.dir, "docker.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(dockerLog, "");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(dockerLog)}
case "$1" in
  version) echo 27.0.0 ;;
  rm) echo "Error response from daemon: No such container: $3" >&2; exit 1 ;;
  run) echo cafe ;;
  inspect) echo true ;;
  exec) shift 3; exec "$@" ;;
esac
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  restorePath = () => {
    process.env.PATH = path;
  };
});
test.afterEach(async () => {
  restorePath();
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

/** Pack `fx` declaring `tools: <dir>` with an env, bound to user-specs. Its
 *  tools: `fxtool`, and `git` — named like a system program. */
async function setup(withTool: boolean, tools: { dir?: string; env?: Record<string, string> } = {}): Promise<string> {
  const pack = writeMethodPack(env.dir, { packId: "fx", modules: [{ id: "m1", required: true }] });
  const methodJson = join(pack.itemPath, "method", "method.json");
  const d = JSON.parse(readFileSync(methodJson, "utf8"));
  const dir = tools.dir ?? "runtime/bin";
  d.tools = { dir, env: tools.env ?? { FX_TELEMETRY: "0" } };
  writeFileSync(methodJson, JSON.stringify(d, null, 2));
  const binDir = join(pack.itemPath, "method", dir);
  if (withTool) {
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "fxtool"), "#!/bin/sh\necho fx\n");
    writeFileSync(join(binDir, "git"), "#!/bin/sh\necho SHADOWED\n");
    chmodSync(join(binDir, "fxtool"), 0o755);
    chmodSync(join(binDir, "git"), 0o755);
  } else {
    rmSync(binDir, { recursive: true, force: true });
  }
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
  await ensureStores();
  await createProjectIn("user-specs", "Checkout", { branch: BRANCH });
  await setMethodBinding({ storeId: "user-specs", methodId: "fx", branch: BRANCH });
  await writeNamespace(NAMESPACE, { enabled: true, backend: "docker", vfsMounts: [{ vfsPath: "/workspace", containerPath: "/workspace", mode: "rw", enabled: true }] });
  await setConversationWorkContext("c-tools", { store: "user-specs", project: "checkout" }, { createWith: { agentId: "tools-test" } });
  await setConversationActiveFeatureBranch("c-tools", BRANCH);
  return binDir;
}

/** Run `command` through the run_command tool; the command's own output. */
async function run(command = "fxtool --version"): Promise<string> {
  const { runCommandTools } = await import("../../src/lib/assistant/tools/server/run-command");
  const ctx = { signal: new AbortController().signal, conversationId: "c-tools", agentId: "tools-test", runId: "r-tools", onEvent: () => undefined } as ToolContext;
  const out = String(await runCommandTools().run_command.execute!({ command }, ctx));
  return (JSON.parse(out) as { output: string }).output;
}

const lines = (verb: string) => readFileSync(dockerLog, "utf8").split("\n").filter((l) => l.startsWith(`${verb} `));

test("the method's tool directory is mounted read-only, on PATH, with its env", async () => {
  const binDir = await setup(true);
  const out = await run(`fxtool; echo "telemetry=$FX_TELEMETRY"`);
  expect(lines("run").at(-1)).toContain(`-v ${binDir}:${binDir}:ro`);
  expect(out).toContain("fx\n");
  expect(out).toContain("telemetry=0");
});

test("the tool directory comes AFTER the system's on PATH: a tool named like a system program does not replace it", async () => {
  const binDir = await setup(true);
  const out = await run(`git --version; printf '%s\\n' "$PATH"`);
  expect(out, "the pack's `git` shadowed the system's").not.toContain("SHADOWED");
  expect(out).toMatch(/git version/);
  expect(out.trim().split("\n").at(-1)!.endsWith(`:${binDir}`), "appended, last").toBe(true);
});

test("every value exported into the shell is quoted: $(…), backticks, quotes and newlines stay literal", async () => {
  const dir = "bin $(echo INJECTED-DIR)`echo TICK-DIR`'q\"";
  const note = "a $(echo INJECTED-ENV) `echo TICK-ENV` 'single' \"double\"\nsecond line";
  const binDir = await setup(true, { dir, env: { FX_NOTE: note } });
  const out = await run(`printf '%s\\n' "$PATH"; printf '[%s]\\n' "$FX_NOTE"; fxtool`);
  expect(out, "the directory name ran as shell").not.toMatch(/^INJECTED-DIR|^TICK-DIR/m);
  expect(out).toContain(`:${binDir}\n`);
  expect(out).toContain(`[${note}]`);
  expect(out).toContain("fx\n");
});

// A deny list, not an allow-list: a pack's env configures its own program
// (`OPENSPEC_TELEMETRY`, `OPEN_SPEC_INTERACTIVE`), whose names BOS cannot
// predict; what it can name is the short list of variables through which a
// value hijacks OTHER programs — src/lib/system/shell-export.ts states it.
for (const key of ["LD_PRELOAD", "BASH_ENV", "PYTHONPATH", "NODE_OPTIONS", "PATH"]) {
  test(`an env declaring ${key} withholds the method's tools, and the Methods block says why`, async () => {
    const binDir = await setup(true, { env: { FX_TELEMETRY: "0", [key]: "/tmp/hijack" } });
    const out = await run(`echo "[$${key}]"; command -v fxtool || echo NO-TOOL`);
    expect(out).not.toContain("[/tmp/hijack]");
    expect(out).toContain("NO-TOOL");
    expect(lines("run").at(-1), "never mounted").not.toContain(binDir);
    const block = buildMethodsBlock(await selectRunSkills({ agentId: "tools-test", conversationId: "c-tools" }));
    expect(block).toMatch(new RegExp(`withheld.*${key}`));
  });
}

test("a tool directory PATH cannot hold — one with a `:` — withholds the tools, naming it", async () => {
  await setup(true, { dir: "bin:extra" });
  const out = await run("command -v fxtool || echo NO-TOOL");
  expect(out).toContain("NO-TOOL");
  const block = buildMethodsBlock(await selectRunSkills({ agentId: "tools-test", conversationId: "c-tools" }));
  expect(block).toMatch(/withheld.*:/);
});

test("the Methods block says the tool is available — or that it is not yet, and how to get it", async () => {
  await setup(true);
  const block = buildMethodsBlock(await selectRunSkills({ agentId: "tools-test", conversationId: "c-tools" }));
  expect(block).toMatch(/fxtool.*on PATH/);
});

test("absent tools: no mount, and the block says how to get them", async () => {
  const binDir = await setup(false);
  await run();
  expect(lines("run").at(-1)).not.toContain(binDir);
  const block = buildMethodsBlock(await selectRunSkills({ agentId: "tools-test", conversationId: "c-tools" }));
  expect(block).toMatch(/not available yet.*Updates/);
});
