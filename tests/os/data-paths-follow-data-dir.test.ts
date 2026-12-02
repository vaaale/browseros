// Modules resolve their data paths per call: a data dir changed AFTER import is
// the one they read and write.
//
//   npm run test:unit -- tests/os/data-paths-follow-data-dir.test.ts
//
// The bug: seven modules computed their file at module load —
//
//     const FILE = path.join(dataDir(), "provider.json");   // src/lib/agent/provider.ts
//
// — binding whichever data dir was current when the module was FIRST imported.
// A Supervisor preview, a DataFS clone and every unit test change it later, so
// those modules kept reading and writing the old directory. In tests that was
// the developer's real data/ (one such capture wrote a test's patch into the
// real data/voice-config.json). The lint rule bos-lint/no-module-scope-data-path now
// forbids the shape; this proves the seven fixed modules follow the data dir.
//
// Crossing the boundary is the point, so the modules are imported while the
// data dir is A and exercised after it is switched to B. (Never the other way
// round: a red run of the old code then writes into A — a temp dir — not into
// anyone's real data.)

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";

test("every module writes to the data dir that is current at call time", async () => {
  const a = useTestDataDir("data-paths-a");
  const provider = await import("../../src/lib/agent/provider");
  const usage = await import("../../src/lib/agent/skills/usage");
  const sidecar = await import("../../src/lib/agent/compaction/sidecar");
  const curated = await import("../../src/lib/agent/memory/curated");
  const overrides = await import("../../src/lib/agent/tool-metadata-overrides");
  const mounts = await import("../../src/lib/gitops/mount-manager");
  const settings = await import("../../src/os/settings");

  const b = useTestDataDir("data-paths-b");
  try {
    await provider.updateProviderConfig({ model: "probe-model" });
    await usage.touchSkill("probe-skill");
    await sidecar.writeSidecar("c-probe", sidecar.emptySidecar());
    await curated.addEntry("memory", "the probe was here");
    await overrides.setMetadataOverride("file_read", { description: "probe description" });
    await settings.updateSettings({ accent: "#123456" });
    mkdirSync(join(b.dir, "config"), { recursive: true });
    writeFileSync(join(b.dir, "config", "git-mounts.json"), JSON.stringify([{ remoteName: "probe" }]));

    const expected = [
      "provider.json",
      "skills/.usage.json",
      "memory/compaction/c-probe.json",
      "memory/MEMORY.md",
      "tool-metadata-overrides.json",
      "settings.json",
    ];
    for (const rel of expected) {
      expect(existsSync(join(b.dir, rel)), `${rel} in the current data dir`).toBe(true);
      expect(existsSync(join(a.dir, rel)), `${rel} NOT in the data dir at import time`).toBe(false);
    }
    expect(mounts.listMounts().map((m) => m.remoteName)).toEqual(["probe"]);
  } finally {
    await b.cleanup();
    await a.cleanup();
  }
});
