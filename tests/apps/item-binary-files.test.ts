// An item ships its pictures: binary files install byte-for-byte, and anything
// still refused stops the build naming it (055 D-3, FR-004/005/013/015, SC-002;
// design §3.3).
//
//   npm run test:unit -- tests/apps/item-binary-files.test.ts
//
// readProjectDir (src/lib/apps/build.ts) `continue`d past any file over 512 KiB
// ("skip oversized/binary blobs") and any file containing a NUL byte ("skip
// binary files") — no error, no warning — and installItem took only
// `Record<string,string>`. An item's images, PNG fixtures and screenshots never
// shipped, and nobody was told; an app that imported its own logo failed to
// build with "Could not resolve". The JSON install route also wrote any key it
// was given, so "../../x" landed outside the item.
//
// Driven through the route handlers the agent's tools call (app_build →
// POST /api/apps/build, app_install → POST /api/apps), and across the commit
// boundary: the bytes must be the same in git, not only on disk.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { createHash } from "crypto";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { POST as buildPost } from "../../src/app/api/apps/build/route";
import { POST as installPost } from "../../src/app/api/apps/route";
import { saveConversationMessages, setConversationActiveFeatureBranch } from "../../src/lib/assistant/conversation-store";
import { dataDir } from "../../src/os/data-dir";
import { contentOnlyWorkDir } from "../../src/lib/agent/subagents/content-workspace";

const BRANCH = "bos/testfixture-binary-items";
const CONV = "c-binary-items";

/** PNG-like bytes: the signature plus content with NUL bytes, built from
 *  numbers so no source file holds a raw NUL (tests/os/source-files-are-text). */
function pngBytes(seed: number): Buffer {
  const body = Array.from({ length: 64 }, (_, i) => (i * seed) % 256);
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, ...body]);
}
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("item-binary-files");
  await saveConversationMessages(CONV, "a", []);
  await setConversationActiveFeatureBranch(CONV, BRANCH);
  // 071: an item lives in one of the user's marketplaces, and a branch writes
  // into the one its scope names.
  makeMarketplace(env.dir);
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: "user-apps" });
});
test.afterEach(() => env.cleanup());

/** Where the product puts a staged project: a developer run's workspace — the
 *  only place app_build reads from (tests/apps/build-staging-root.test.ts). */
function staging(name: string, files: Record<string, Buffer | string>): string {
  const dir = path.join(contentOnlyWorkDir(`run-${name}`), name);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

async function build(name: string, dir: string) {
  const res = await buildPost(
    new NextRequest("http://bos.test/api/apps/build", {
      method: "POST",
      body: JSON.stringify({ name, dir, conversationId: CONV }),
    }),
  );
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

async function install(name: string, files: unknown) {
  const res = await installPost(
    new NextRequest("http://bos.test/api/apps", {
      method: "POST",
      body: JSON.stringify({ name, files, conversationId: CONV }),
    }),
  );
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

const itemDir = (id: string) => path.join(dataDir(), "user-marketplaces", "user-apps", "items", id);

test("a built item keeps every file byte-for-byte — on disk and in git — and an app can import its own image", async () => {
  const files: Record<string, Buffer | string> = {
    "app/src/main.tsx": 'import logo from "./logo.png";\ndocument.body.dataset.logo = logo.slice(0, 22);\n',
    "app/src/logo.png": pngBytes(3),
    "app/assets/fixture.png": pngBytes(7),
    "docs/usage/Probe/shot.png": pngBytes(11),
    "app/assets/has-nul.txt": Buffer.from([0x61, 0x00, 0x62]),
    "app/assets/latin1.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9]), // "café" in Latin-1: not valid UTF-8
    "README.md": "# Probe\n",
  };
  const res = await build("Binary Probe", staging("binary-probe", files));
  expect(res.body.error).toBeUndefined();
  expect(res.status).toBe(200);

  for (const [rel, content] of Object.entries(files)) {
    expect(sha(readFileSync(path.join(itemDir("binary-probe"), rel))), rel).toBe(sha(content));
  }
  const committed = execFileSync("git", ["-C", path.join(dataDir(), "user-marketplaces", "user-apps"), "show", "HEAD:items/binary-probe/app/assets/fixture.png"]);
  expect(sha(committed)).toBe(sha(files["app/assets/fixture.png"]));
  expect(existsSync(path.join(itemDir("binary-probe"), "app", "dist", "bundle.js"))).toBe(true);
});

test("a file over the per-file limit fails the build naming it, and nothing is installed", async () => {
  const dir = staging("too-big", { "app/index.html": "<p>x</p>", "app/assets/huge.bin": "" });
  truncateSync(path.join(dir, "app/assets/huge.bin"), 4 * 1024 * 1024 + 1); // sparse: nothing is written
  const res = await build("Too Big", dir);
  expect(res.status).toBe(400);
  expect(res.body.error).toMatch(/app\/assets\/huge\.bin.*4 MiB/);
  expect(existsSync(itemDir("too-big"))).toBe(false);
});

test("over 500 files, or over 32 MiB in total, fails the build naming the limit", async () => {
  const many: Record<string, string> = { "app/index.html": "<p>x</p>" };
  for (let i = 0; i < 500; i++) many[`docs/f${i}.md`] = "x";
  const tooMany = await build("Too Many", staging("too-many", many));
  expect(tooMany.status).toBe(400);
  expect(tooMany.body.error).toMatch(/500 files/);

  const dir = staging("too-large", { "app/index.html": "<p>x</p>" });
  for (let i = 0; i < 9; i++) {
    const f = path.join(dir, "assets", `part${i}.bin`);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, "");
    truncateSync(f, Math.floor(3.9 * 1024 * 1024));
  }
  const tooLarge = await build("Too Large", dir);
  expect(tooLarge.status).toBe(400);
  expect(tooLarge.body.error).toMatch(/32 MiB/);
});

test("a symlink in a staged project fails the build naming it", async () => {
  const dir = staging("has-link", { "app/index.html": "<p>x</p>", "real.txt": "x" });
  symlinkSync(path.join(dir, "real.txt"), path.join(dir, "link.txt"));
  const res = await build("Has Link", dir);
  expect(res.status).toBe(400);
  expect(res.body.error).toMatch(/link\.txt/);
});

test("the JSON route installs { base64 } as bytes and a string as text; a bad entry is a 400 naming it", async () => {
  const png = pngBytes(5);
  const ok = await install("Json Probe", { "app/index.html": "<p>x</p>", "app/img.png": { base64: png.toString("base64") } });
  expect(ok.body.error).toBeUndefined();
  expect(sha(readFileSync(path.join(itemDir("json-probe"), "app/img.png")))).toBe(sha(png));
  expect(readFileSync(path.join(itemDir("json-probe"), "app/index.html"), "utf8")).toBe("<p>x</p>");

  for (const bad of [{ base64: "not base64!" }, 42, {}]) {
    const res = await install("Json Bad", { "app/index.html": "<p>x</p>", "app/img.png": bad });
    expect(res.status, JSON.stringify(bad)).toBe(400);
    expect(res.body.error).toMatch(/app\/img\.png/);
  }
});

test("a file path that leaves the item is refused before anything is written", async () => {
  for (const key of ["../escaped.txt", "app/../../escaped.txt", "/etc/escaped.txt"]) {
    const res = await install("Escape Probe", { "app/index.html": "<p>x</p>", [key]: "x" });
    expect(res.status, key).toBe(400);
    expect(res.body.error).toContain(key);
  }
  expect(existsSync(path.join(dataDir(), "user-apps", "escaped.txt"))).toBe(false);
  expect(existsSync(path.join(dataDir(), "user-marketplaces", "user-apps", "items", "escaped.txt"))).toBe(false);
  expect(existsSync(itemDir("escape-probe"))).toBe(false);
});
