// 086 ADR-1: the resolver against the host's REAL shared-mime-info database —
// the fixture tests prove the algorithm, this proves the data BOS depends on says
// what BOS relies on. It FAILS, naming the package, when the database is absent:
// BOS refuses to boot without it (src/lib/boot), so a suite that skipped here
// would be green on a machine BOS cannot run on.
//
//   npm run test:unit -- tests/mime/real-database.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { ancestorsOf, loadMimeDatabase, MimeDatabaseMissing, type MimeDatabase } from "../../src/lib/mime/database";
import { mimeForName, resolveMime } from "../../src/lib/mime/resolve";

let db: MimeDatabase;
test.beforeAll(async () => {
  delete process.env.BOS_MIME_DIR;
  try {
    db = await loadMimeDatabase();
  } catch (err) {
    if (!(err instanceof MimeDatabaseMissing)) throw err;
    throw new Error(`BOS needs the shared-mime-info package on this host (apt install shared-mime-info): ${(err as Error).message}`);
  }
});

const noRead = async () => {
  throw new Error("the name alone should have decided");
};

test("source code is text: .py reaches text/plain through its parents", async () => {
  const r = await resolveMime(db, "/p/build.py", { readHead: noRead });
  expect(r.mime).toMatch(/^text\/x-python/);
  expect(r.ancestors).toContain("text/plain");
});

test("the types BOS hands to html-viewer and the editor are known", () => {
  expect(mimeForName(db, "a.md")).toBe("text/markdown");
  expect(mimeForName(db, "a.html")).toBe("text/html");
  expect(mimeForName(db, "a.mp4")).toBe("video/mp4");
  expect(mimeForName(db, "a.png")).toBe("image/png");
  expect(mimeForName(db, "a.pdf")).toBe("application/pdf");
  expect(ancestorsOf(db, "text/markdown")).toContain("text/plain");
  expect(ancestorsOf(db, "text/html")).toContain("text/plain");
  expect(ancestorsOf(db, "image/svg+xml")).toContain("text/plain");
});

test("a file with no extension is typed by its content", async () => {
  const text = await resolveMime(db, "/p/notes", { readHead: async () => Buffer.from("just words\n") });
  expect(text).toMatchObject({ mime: "text/plain", source: "content" });
  const png = await resolveMime(db, "/p/picture", { readHead: async () => Buffer.from("\x89PNG\r\n\x1a\n\0\0\0\rIHDR", "latin1") });
  expect(png.mime).toBe("image/png");
});

test("a shell script by name and a Makefile by literal name", async () => {
  expect(ancestorsOf(db, mimeForName(db, "run.sh") as string)).toContain("text/plain");
  expect(mimeForName(db, "Makefile")).toMatch(/makefile/);
});
