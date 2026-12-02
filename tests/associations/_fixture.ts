// What the associations tests share: a data dir with a fixture MIME database, a
// marketplace to install fixture apps into, VFS files to ask about, and the
// association config — all driven through the product's own paths (installItem,
// the config store), never a helper that stands in for them.

import "../services/_stub-server-only";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installItem } from "../../src/lib/apps/store";
import { writeNamespace } from "../../src/lib/config/store";
import { _resetMimeDatabaseForTests } from "../../src/lib/mime/database";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { BASIC, makeMimeDb, type DbSpec } from "../mime/_fixture";
import type { AppFileHandlerDeclaration } from "../../src/os/types";

export interface Env {
  dir: string;
  /** Write a VFS file (`/Samples/a.md`). */
  file: (vfsPath: string, content?: string | Buffer) => void;
  /** Install an app item declaring these handlers. */
  install: (id: string, name: string, fileHandlers: AppFileHandlerDeclaration[], extra?: Record<string, unknown>) => Promise<void>;
  /** The user's associations, as Settings would have saved them. */
  associate: (files: Record<string, string>) => Promise<void>;
  cleanup: () => Promise<void>;
}

/** The shared fixture database plus the extra types these tests need. */
export const ASSOC_DB: DbSpec = {
  ...BASIC,
  globs: [...(BASIC.globs ?? []), "50:text/x-log:*.log", "50:application/pdf:*.pdf", "50:audio/mpeg:*.mp3"],
  subclasses: [...(BASIC.subclasses ?? []), "text/x-log text/plain"],
};

export function setUpAssociationsEnv(env: ReturnType<typeof useTestDataDir>, db: DbSpec = ASSOC_DB): Env {
  const mime = makeMimeDb(db);
  process.env.BOS_MIME_DIR = mime.dir;
  _resetMimeDatabaseForTests();
  makeMarketplace(env.dir, "own");
  return {
    dir: env.dir,
    file: (vfsPath, content = "x") => {
      const abs = join(env.dir, "vfs", vfsPath);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, content);
    },
    install: async (id, name, fileHandlers, extra = {}) => {
      await installItem({
        id,
        name,
        files: { "app/app.json": JSON.stringify({ name, fileHandlers, ...extra }), "app/index.html": "<p>hi</p>" },
      });
    },
    associate: (files) => writeNamespace("app-associations", { files }),
    cleanup: async () => {
      delete process.env.BOS_MIME_DIR;
      _resetMimeDatabaseForTests();
      mime.remove();
      await env.cleanup();
    },
  };
}
