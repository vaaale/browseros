// 086: a directory listing says what each file is — by NAME only (no file is
// opened to list a folder) — so the Files app draws an icon and picks its own
// preview from the resolver's answer instead of a regular expression of its own.
//
//   npm run test:unit -- tests/files/list-mime.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { GET } from "../../src/app/api/fs/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("list-mime");
  const dir = join(env.dir, "vfs", "Samples");
  mkdirSync(join(dir, "sub"), { recursive: true });
  for (const f of ["a.png", "notes.md", "run.py", "mystery"]) writeFileSync(join(dir, f), "x");
});
test.afterEach(() => env.cleanup());

test("files carry the type their name gives; a folder and a name no rule knows carry none", async () => {
  const res = await GET(new NextRequest(`http://bos/api/fs?op=list&path=${encodeURIComponent("/Samples")}`));
  const { entries } = (await res.json()) as { entries: { name: string; mime?: string }[] };
  const by = Object.fromEntries(entries.map((e) => [e.name, e.mime]));
  expect(by["a.png"]).toBe("image/png");
  expect(by["notes.md"]).toBe("text/markdown");
  expect(by["run.py"]).toMatch(/^text\/x-python/);
  expect(by["mystery"]).toBeUndefined();
  expect(by["sub"]).toBeUndefined();
});
