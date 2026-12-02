// buildAppDir accepts the app directory however it is written (src/lib/apps/
// build.ts).
//
//   npm run test:unit -- tests/apps/build-app-dir.test.ts
//
// The entry is resolved (`path.resolve(appDir, entry)`) and then checked to be
// inside `appDir` — which was NOT resolved. A directory given with a `..` in it
// (`/work/browseros/../bos-marketplace/items/roleplay/app`) failed that check
// against its own `src/main.tsx`, with "entry … is outside the app directory":
// a refusal that named the wrong problem. Found building the role-play item
// from a sibling checkout.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { buildAppDir } from "../../src/lib/apps/build";

test("an app directory written with '..' builds, and an entry outside it is still refused", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "build-app-dir-"));
  try {
    const app = path.join(root, "item", "app");
    mkdirSync(path.join(app, "src"), { recursive: true });
    writeFileSync(path.join(app, "src", "main.tsx"), "document.body.textContent = 'ok';\n");
    // A plain string: path.join would normalise the ".." away, and the test
    // would pass against the broken code (its first version did).
    const roundabout = `${root}/elsewhere/../item/app`;

    await buildAppDir(roundabout, "src/main.tsx", "Fixture");
    expect(existsSync(path.join(app, "dist", "index.html"))).toBe(true);

    await expect(buildAppDir(roundabout, "../outside.tsx", "Fixture")).rejects.toThrow(/outside the app directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
