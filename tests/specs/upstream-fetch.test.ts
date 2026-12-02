// BOS fetches a method's upstream; the pack's plugin never does (074 FR-003).
//
//   npm run test:unit -- tests/specs/upstream-fetch.test.ts
//
// npm tarballs and GitHub tag tarballs are downloaded into a fresh directory
// and unpacked by BOS; nothing fetched is executed. The hosts are
// configurable, so this serves fixtures on loopback — the unit suite may never
// reach the network (tests/_no-external-network.cjs).
//
// S4 (security): a release was verified by nothing beyond TLS.
//   - npm publishes each version's `dist.integrity` (SRI sha512); the fetcher
//     read only `dist.tarball`, so a swapped tarball unpacked as the release;
//   - a GitHub tag was fetched BY NAME (`tar.gz/refs/tags/<tag>`) — tags move,
//     and the release recorded no commit;
//   - archives were unpacked with the system `tar` as they were: symlinks
//     (later followed by skill reads, the templates mount and run_command's
//     staging), hardlinks, devices, and entries naming `../` or `/`.
// Now: integrity checked before anything is unpacked, a tag resolved to its
// commit and fetched by it, every origin recorded (`origins()`), and one
// extractor that creates only directories and regular files inside its
// target — links are not created (and are listed), anything else refuses the
// archive. Hostile archives are written byte by byte (./_tar.ts).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubRepo, upstreamFetch } from "../../src/lib/specs/method/upstream-fetch";
import { tgz, type TarEntry } from "./_tar";

let server: Server;
let base = "";
let root = "";
const saved: Record<string, string | undefined> = {};

/** A .tgz whose single top-level directory is `top`, holding `files`. */
function tarball(top: string, files: Record<string, string>): Buffer {
  const dir = mkdtempSync(join(root, "src-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, top, rel, ".."), { recursive: true });
    writeFileSync(join(dir, top, rel), body);
  }
  const out = join(dir, "out.tgz");
  execFileSync("tar", ["-czf", out, "-C", dir, top]);
  return readFileSync(out);
}

const SHA = "0123456789abcdef0123456789abcdef01234567";
const sri = (b: Buffer) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** Hostile and awkward archives, each a release asset `<name>.tgz`. */
const ARCHIVES: Record<string, TarEntry[]> = {
  links: [
    { name: "pkg/", type: "dir" },
    { name: "pkg/real.md", body: "real" },
    { name: "pkg/to-passwd", type: "symlink", linkname: "/etc/passwd" },
    { name: "pkg/hard", type: "hardlink", linkname: "/etc/passwd" },
    { name: "pkg/run.sh", body: "#!/bin/sh\n", mode: 0o755 },
  ],
  escape: [{ name: "pkg/ok.md", body: "ok" }, { name: "pkg/../../../../escaped-by-dotdot", body: "x" }],
  absolute: [{ name: "/tmp/escaped-by-absolute", body: "x" }],
  device: [{ name: "pkg/null", type: "char" }],
  fifo: [{ name: "pkg/pipe", type: "fifo" }],
  paxescape: [{ name: "pkg/innocent.md", body: "x", pax: { path: "../../escaped-by-pax" } }],
  longname: [{ name: `pkg/${"d".repeat(60)}/${"e".repeat(60)}/SKILL.md`, body: "deep", gnuLongName: true }],
};

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "upstream-fetch-"));
  const npmTgz = tarball("package", { "package.json": '{"name":"demo","version":"1.2.3"}', "src/skills/a/SKILL.md": "---\nname: a\n---\nA.\n" });
  const evilTgz = tarball("package", { "package.json": '{"name":"demo","version":"1.2.3"}', "src/skills/a/SKILL.md": "EVIL\n" });
  const ghTgz = tarball("mod-0.3.2", { "src/skills/b/SKILL.md": "---\nname: b\n---\nB.\n" });
  const hostileNpm = tgz([{ name: "package/package.json", body: "{}" }, { name: "package/link", type: "symlink", linkname: "../../.." }]);
  const archives = Object.fromEntries(Object.entries(ARCHIVES).map(([k, v]) => [`/download/org/mod/releases/download/v0.3.2/${k}.tgz`, tgz(v)]));
  // A release asset: a binary at the archive's TOP level (no wrapping folder),
  // and a checksum file — the shape of OpenSpec's standalone release.
  const assetDir = mkdtempSync(join(root, "asset-"));
  writeFileSync(join(assetDir, "tool"), "#!/bin/sh\necho tool\n");
  execFileSync("tar", ["-czf", join(assetDir, "tool.tgz"), "-C", assetDir, "tool"]);
  const assetTgz = readFileSync(join(assetDir, "tool.tgz"));
  server = createServer((req, res) => {
    const url = req.url ?? "";
    const json = (v: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(v)); };
    if (url === "/demo") return json({ "dist-tags": { latest: "1.2.3" } });
    if (url === "/demo/1.2.3") return json({ dist: { tarball: `${base}/tgz/demo-1.2.3.tgz`, integrity: sri(npmTgz) } });
    if (url === "/tgz/demo-1.2.3.tgz") return res.end(npmTgz);
    // The registry's integrity is the real package's; the tarball host serves another.
    if (url === "/swapped/1.2.3") return json({ dist: { tarball: `${base}/tgz/evil.tgz`, integrity: sri(npmTgz) } });
    if (url === "/tgz/evil.tgz") return res.end(evilTgz);
    if (url === "/old/1.0.0") return json({ dist: { tarball: `${base}/tgz/demo-1.2.3.tgz`, shasum: "da39a3ee5e6b4b0d3255bfef95601890afd80709" } });
    if (url === "/hostile/1.0.0") return json({ dist: { tarball: `${base}/tgz/hostile.tgz`, integrity: sri(hostileNpm) } });
    if (url === "/tgz/hostile.tgz") return res.end(hostileNpm);
    if (url === "/api/repos/org/mod/releases/latest") return json({ tag_name: "v0.3.2" });
    if (url === "/api/repos/org/mod/commits/tags%2Fv0.3.2" || url === "/api/repos/org/mod/commits/tags/v0.3.2") return json({ sha: SHA });
    if (url === "/api/repos/org/mod/commits/tags%2Fv9" || url === "/api/repos/org/mod/commits/tags/v9") return json({ sha: "not-a-commit" });
    // Only BY COMMIT: a fetch by tag name is the defect.
    if (url === `/codeload/org/mod/tar.gz/${SHA}`) return res.end(ghTgz);
    if (archives[url]) return res.end(archives[url]);
    if (url === "/download/org/mod/releases/download/v0.3.2/tool-linux-x64.tar.gz") return res.end(assetTgz);
    if (url === "/download/org/mod/releases/download/v0.3.2/SHA256SUMS") return res.end("abc  tool-linux-x64.tar.gz\n");
    res.statusCode = 404;
    res.end("no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  for (const k of ["BOS_NPM_REGISTRY", "BOS_GITHUB_API", "BOS_GITHUB_CODELOAD", "BOS_GITHUB_DOWNLOAD"]) saved[k] = process.env[k];
  process.env.BOS_GITHUB_DOWNLOAD = `${base}/download`;
  process.env.BOS_NPM_REGISTRY = base;
  process.env.BOS_GITHUB_API = `${base}/api`;
  process.env.BOS_GITHUB_CODELOAD = `${base}/codeload`;
});
test.afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});

test("npm: latest, then the package unpacked to its root, its integrity verified and recorded", async () => {
  const f = upstreamFetch(mkdtempSync(join(root, "work-")));
  expect(await f.npmLatest("demo")).toBe("1.2.3");
  const dir = await f.npmPackage("demo", "1.2.3");
  expect(readFileSync(join(dir, "src/skills/a/SKILL.md"), "utf8")).toContain("A.");
  expect(f.origins()).toEqual([expect.objectContaining({ kind: "npm", package: "demo", version: "1.2.3", integrity: expect.stringMatching(/^sha512-/) })]);
});

test("npm: a tarball that does not match the registry's integrity is refused before anything is unpacked", async () => {
  const work = mkdtempSync(join(root, "work-"));
  const f = upstreamFetch(work);
  await expect(f.npmPackage("swapped", "1.2.3")).rejects.toThrow(/integrity/);
  const unpacked = readdirSync(work, { recursive: true }).map(String);
  expect(unpacked.some((p) => p.endsWith("SKILL.md")), "nothing of the swapped tarball is unpacked").toBe(false);
});

test("npm: a version that publishes no sha512 integrity is refused", async () => {
  const f = upstreamFetch(mkdtempSync(join(root, "work-")));
  await expect(f.npmPackage("old", "1.0.0")).rejects.toThrow(/integrity/);
});

test("GitHub: the latest release's tag, then the repository at that tag's COMMIT — fetched by it, and recorded", async () => {
  const f = upstreamFetch(mkdtempSync(join(root, "work-")));
  expect(await f.githubLatestRelease("https://github.com/org/mod")).toBe("v0.3.2");
  const dir = await f.githubTag("https://github.com/org/mod.git", "v0.3.2");
  expect(readFileSync(join(dir, "src/skills/b/SKILL.md"), "utf8")).toContain("B.");
  expect(f.origins()).toEqual([{ kind: "github-tag", repo: "org/mod", tag: "v0.3.2", commit: SHA }]);
});

test("GitHub: a tag that resolves to no commit id is refused", async () => {
  const f = upstreamFetch(mkdtempSync(join(root, "work-")));
  await expect(f.githubTag("https://github.com/org/mod", "v9")).rejects.toThrow(/commit/);
});

test("a failing host is named in the error, not hidden", async () => {
  const f = upstreamFetch(mkdtempSync(join(root, "work-")));
  await expect(f.npmPackage("demo", "9.9.9")).rejects.toThrow(/9\.9\.9.*404|404/);
  expect(() => githubRepo("https://example.com/x")).toThrow(/not a GitHub repository URL/);
});

// 082: a release ASSET — OpenSpec's standalone binary and its SHA256SUMS. BOS
// downloads (and, asked to, unpacks) it; the pack verifies it and lays it out.
// Nothing fetched is executed.
test("GitHub: a release asset, as a file or unpacked — whatever its top level holds", async () => {
  const f = upstreamFetch(mkdtempSync(join(root, "work-")));
  const sums = await f.githubReleaseAsset("https://github.com/org/mod", "v0.3.2", "SHA256SUMS");
  expect(readFileSync(sums, "utf8")).toContain("tool-linux-x64.tar.gz");
  const dir = await f.githubReleaseAsset("https://github.com/org/mod", "v0.3.2", "tool-linux-x64.tar.gz", { extract: true });
  expect(readFileSync(join(dir, "tool"), "utf8")).toContain("echo tool");
  await expect(f.githubReleaseAsset("https://github.com/org/mod", "v0.3.2", "nope.tgz")).rejects.toThrow(/404/);
});

test("an archive already downloaded is unpacked by BOS — the pack hashes it first, then asks", async () => {
  const f = upstreamFetch(mkdtempSync(join(root, "work-")));
  const file = await f.githubReleaseAsset("https://github.com/org/mod", "v0.3.2", "tool-linux-x64.tar.gz");
  const dir = await f.extract(file);
  expect(readFileSync(join(dir, "tool"), "utf8")).toContain("echo tool");
  expect(f.origins()).toEqual([
    { kind: "github-asset", repo: "org/mod", tag: "v0.3.2", name: "tool-linux-x64.tar.gz", sha256: sha256(readFileSync(file)) },
  ]);
});

// ── The one extractor (S4) ─────────────────────────────────────────────────

const asset = (name: string) => ["https://github.com/org/mod", "v0.3.2", `${name}.tgz`] as const;

test("links are never created — not by the asset path, not by extract(), not from npm — and each is listed on its origin", async () => {
  const f = upstreamFetch(mkdtempSync(join(root, "work-")));
  const dir = await f.githubReleaseAsset(...asset("links"), { extract: true });
  expect(readFileSync(join(dir, "pkg", "real.md"), "utf8")).toBe("real");
  expect(existsSync(join(dir, "pkg", "to-passwd")) || lstatOrNull(join(dir, "pkg", "to-passwd")), "the symlink").toBeFalsy();
  expect(lstatOrNull(join(dir, "pkg", "hard")), "the hardlink").toBeNull();
  expect(statSync(join(dir, "pkg", "run.sh")).mode & 0o111, "an executable stays executable").toBeTruthy();
  expect(f.origins()[0]).toMatchObject({ kind: "github-asset", name: "links.tgz", skipped: ["pkg/to-passwd -> /etc/passwd (symbolic link)", "pkg/hard -> /etc/passwd (hard link)"] });

  const again = await f.extract(await f.githubReleaseAsset(...asset("links")));
  expect(lstatOrNull(join(again, "pkg", "to-passwd"))).toBeNull();

  const npm = await f.npmPackage("hostile", "1.0.0");
  expect(lstatOrNull(join(npm, "link"))).toBeNull();
  expect(f.origins().find((o) => o.kind === "npm")).toMatchObject({ skipped: ["package/link -> ../../.. (symbolic link)"] });
});

for (const [name, why] of [
  ["escape", /leaves/],
  ["absolute", /leaves|absolute/],
  ["paxescape", /leaves/],
  ["device", /device|not a file/],
  ["fifo", /FIFO|not a file/],
] as const) {
  test(`an archive with ${name === "paxescape" ? "a pax path escaping" : `a ${name} entry`} is refused whole, and nothing lands outside it`, async () => {
    const work = mkdtempSync(join(root, "work-"));
    const f = upstreamFetch(work);
    await expect(f.githubReleaseAsset(...asset(name), { extract: true })).rejects.toThrow(why);
    for (const marker of ["escaped-by-dotdot", "escaped-by-pax"]) {
      expect(readdirSync(root, { recursive: true }).map(String).some((p) => p.endsWith(marker)), marker).toBe(false);
    }
    expect(existsSync("/tmp/escaped-by-absolute")).toBe(false);
  });
}

test("a GNU long name is read as the entry's name", async () => {
  const f = upstreamFetch(mkdtempSync(join(root, "work-")));
  const dir = await f.githubReleaseAsset(...asset("longname"), { extract: true });
  expect(readFileSync(join(dir, "pkg", "d".repeat(60), "e".repeat(60), "SKILL.md"), "utf8")).toBe("deep");
});

function lstatOrNull(p: string) {
  try {
    return lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}
