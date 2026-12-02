// A damaged state file is reported and left alone — never read as "nothing
// saved" and then overwritten with the defaults.
//
//   npm run test:unit -- tests/os/damaged-state-files.test.ts
//
// Each of these modules read its file as `try { JSON.parse(...) } catch {
// return DEFAULTS }` and saved by load → merge → write, so one save after the
// file was damaged replaced the user's data:
//
//   settings.json                  appearance (wallpaper, accent, theme, …)
//   provider.json                  model provider, model and API key
//   skills/.usage.json             skill usage counts — the Curator retires
//                                  skills it believes are unused
//   tool-metadata-overrides.json   every tool-description override
//   memory/MEMORY.md (unreadable)  the assistant's curated memory
//   integrations/<id>/state.json   a connected integration's state
//   tool-group-overrides.json      every tool-group override
//   mcp-servers.json               the user's MCP servers (read as "use the env")
//   config/app-associations.json  every app the user chose to open a file type
//   system/credentials-index.json  the credential → service index
//   system/.method-pack-opt-ins.json  per-item security opt-ins (consent)
//   config/marketplaces.json       every registered marketplace
//
// Driven through each module's own save function — the one its route calls.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { updateSettings } from "../../src/os/settings";
import { updateProviderConfig } from "../../src/lib/agent/provider";
import { touchSkill } from "../../src/lib/agent/skills/usage";
import { setMetadataOverride } from "../../src/lib/agent/tool-metadata-overrides";
import { addEntry } from "../../src/lib/agent/memory/curated";
import { mutateState } from "../../src/lib/integrations/state/store";
import { setGroupOverride } from "../../src/lib/agent/tool-group-overrides";
import { addMcpServer } from "../../src/lib/mcp/store";
import { associationsRegistration } from "../../src/lib/associations/config";
import { writeIndexEntry } from "../../src/lib/secrets/credentials-index";
import { recordOriginOptIn } from "../../src/system/items/origin-opt-in";
import { removeMarketplace } from "../../src/lib/marketplace/client";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => { env = useTestDataDir("damaged-state-files"); });
test.afterEach(() => env.cleanup());

function plant(rel: string, content: string): string {
  const file = join(env.dir, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

const CASES: { rel: string; save: () => Promise<unknown> }[] = [
  { rel: "settings.json", save: () => updateSettings({ accent: "#000000" }) },
  { rel: "provider.json", save: () => updateProviderConfig({ model: "other-model" }) },
  { rel: "skills/.usage.json", save: () => touchSkill("some-skill") },
  { rel: "tool-metadata-overrides.json", save: () => setMetadataOverride("file_read", { description: "x" }) },
  { rel: "integrations/gitlab/state.json", save: () => mutateState("gitlab", (s) => s) },
  { rel: "tool-group-overrides.json", save: () => setGroupOverride("files", { description: "x" }) },
  { rel: "mcp-servers.json", save: () => addMcpServer({ name: "probe", endpoint: "http://127.0.0.1:1/mcp", transport: "http" }) },
  { rel: "config/app-associations.json", save: () => associationsRegistration().save({ files: { ".md": "editor" } }) },
  { rel: "system/credentials-index.json", save: () => writeIndexEntry("h", "svc") },
  { rel: "system/.method-pack-opt-ins.json", save: () => recordOriginOptIn("some-item") },
  { rel: "config/marketplaces.json", save: () => removeMarketplace("some-marketplace") },
];

for (const { rel, save } of CASES) {
  test(`a damaged ${rel} fails the save and is left as it was`, async () => {
    const damaged = '{"saved":"by the user", "and":';
    const file = plant(rel, damaged);

    await expect(save()).rejects.toThrow(new RegExp(rel.split("/").pop()!.replace(/\./g, "\\.")));
    expect(readFileSync(file, "utf8")).toBe(damaged);
  });
}

test("an unreadable MEMORY.md fails memory_save instead of being replaced by one entry", async () => {
  test.skip(process.getuid?.() === 0, "root reads every file");
  const file = plant("memory/MEMORY.md", "first fact\n§\nsecond fact");
  chmodSync(file, 0o000);
  try {
    await expect(addEntry("memory", "a third fact")).rejects.toThrow(/MEMORY\.md/);
  } finally {
    chmodSync(file, 0o600);
  }
  expect(readFileSync(file, "utf8")).toBe("first fact\n§\nsecond fact");
});

test("a credentials index written by a newer BOS is refused, not overwritten as empty", async () => {
  const newer = JSON.stringify({ version: 2, entries: { h1: { service: "svc", createdAt: "x" } }, extra: true });
  const file = plant("system/credentials-index.json", newer);
  await expect(writeIndexEntry("h2", "svc")).rejects.toThrow(/version 2/);
  expect(readFileSync(file, "utf8")).toBe(newer);
});
