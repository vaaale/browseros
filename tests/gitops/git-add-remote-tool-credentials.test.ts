// REPRODUCTION — a credential given to the agent's git_add_remote was stored
// where nothing reads it:
//   npm run test:unit -- tests/gitops/git-add-remote-tool-credentials.test.ts
//
// src/lib/assistant/tools/server/git-remotes.ts wrote the secret itself:
//
//     const secretKey = `git_remote:${uniqueName}:${authType}`;
//     await store.set("git_remote", secretKey, value);
//
// while every reader goes through git-credential-helper.ts (repositories/002
// FR-011), which keys a remote's token as `token:<name>` and its SSH key as
// `ssh:<name>`. So the token the agent supplied was never used — a push to a
// private remote added this way failed for want of a credential the user had
// given — and git_remove_remote's `.catch(() => {})` deletes of the same wrong
// keys could never remove what the reader would have found.
//
// Driven through the registered tools; asserted through the reader.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";
import { gitRemotesTools } from "../../src/lib/assistant/tools/server/git-remotes";
import { getRemoteSshKey, getRemoteToken } from "../../src/lib/gitops/git-credential-helper";
import type { ToolContext } from "../../src/lib/assistant/tools";

const ctx = { signal: new AbortController().signal, conversationId: "c", agentId: "t", onEvent: () => {}, elicit: async () => "" } as unknown as ToolContext;
async function tool(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t = gitRemotesTools()[name];
  if (!t?.execute) throw new Error(`missing tool ${name}`);
  return JSON.parse(String(await t.execute(input, ctx))) as Record<string, unknown>;
}

test("a token given to git_add_remote is the one the credential helper reads — and git_remove_remote deletes it", async () => {
  const env = useTestDataDir("git-add-remote-token");
  try {
    await ensureStores();
    const repoPath = join(specsRoot(), "user-specs");

    const added = await tool("git_add_remote", { repoPath, name: "private", url: "https://git.example/o/r.git", authType: "token", token: "pat-synthetic-123" });
    expect(added.error, JSON.stringify(added)).toBeUndefined();
    expect(await getRemoteToken("private")).toBe("pat-synthetic-123");

    const removed = await tool("git_remove_remote", { repoPath, name: "private" });
    expect(removed.error, JSON.stringify(removed)).toBeUndefined();
    expect(await getRemoteToken("private")).toBeNull();
  } finally {
    await env.cleanup();
  }
});

test("an SSH key given to git_add_remote is the one the credential helper reads", async () => {
  const env = useTestDataDir("git-add-remote-ssh");
  try {
    await ensureStores();
    const repoPath = join(specsRoot(), "user-specs");

    const added = await tool("git_add_remote", { repoPath, name: "deploy", url: "git@git.example:o/r.git", authType: "ssh", token: "synthetic-key-data" });
    expect(added.error, JSON.stringify(added)).toBeUndefined();
    expect((await getRemoteSshKey("deploy"))?.keyData).toBe("synthetic-key-data");
  } finally {
    await env.cleanup();
  }
});
