// A seed agent BOS archives goes to the CURRENT data dir's archive (found by
// 057 T047, cleaning src/lib/agent/subagents/store.ts).
//
//   npm run test:unit -- tests/agent/agent-archive-dir.test.ts
//
//   const ARCHIVE_DIR = path.join(agentsDir(), ".archive");   // module scope
//
// `agentsDir()` resolves `dataDir()`, so the archive was whichever data dir was
// current when the module was first imported — a feature-branch clone's
// dropped seed agent was archived into base, or the reverse. The lint rule for
// module-scope data paths does not see through the local helper.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
// Imported at file load — before any test's data dir is set.
import { listSubAgents } from "../../src/lib/agent/subagents/store";
import { seedRev, writeSeedStamp } from "../../src/lib/agent/seed-sync";

test("an agent the seed no longer ships is archived under this data dir", async () => {
  const env = useTestDataDir("agent-archive-dir");
  try {
    const dir = path.join(env.dir, "agents", "retired-seed-agent");
    const body = "---\nname: Retired\n---\nGone from the seed.\n";
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "AGENT.md"), body);
    // BOS's own, untouched copy of a seed agent the seed has since dropped.
    await writeSeedStamp(dir, { seed: seedRev([body]), live: seedRev([body]) });

    await listSubAgents();

    await expect(fs.access(dir)).rejects.toThrow();
    const archived = await fs.readdir(path.join(env.dir, "agents", ".archive"));
    expect(archived.some((name) => name.startsWith("retired-seed-agent"))).toBe(true);
  } finally {
    await env.cleanup();
  }
});
