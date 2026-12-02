import "server-only";
import { createHash } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { extractTgz } from "./tar-extract";

// Fetching a method's upstream (074 FR-003), done by BOS so that a pack's
// plugin never starts a process or touches the network itself. Every archive
// is downloaded into a fresh directory and unpacked by the one extractor
// (`tar-extract.ts`: directories and regular files inside the target, links
// not created, anything else refused); nothing fetched is executed. The hosts
// are configurable so tests serve fixtures on loopback (BOS_NPM_REGISTRY,
// BOS_GITHUB_API, BOS_GITHUB_CODELOAD, BOS_GITHUB_DOWNLOAD).
//
// Verified beyond TLS (S4): an npm tarball against the registry's published
// `dist.integrity` (sha512) BEFORE it is unpacked; a GitHub tag resolved to
// its commit and fetched BY that commit (a tag can be moved); a release
// asset's sha256 recorded. Every fetch is recorded as an origin
// (`origins()`), which the release's report and the release itself carry.

/** One thing fetched, and how it was pinned. */
export type UpstreamOrigin = (
  | { kind: "npm"; package: string; version: string; tarball: string; integrity: string }
  | { kind: "github-tag"; repo: string; tag: string; commit: string }
  | { kind: "github-asset"; repo: string; tag: string; name: string; sha256: string }
) & {
  /** Links in its archive that were not created (`tar-extract.ts`). */
  skipped?: string[];
};

export interface UpstreamFetch {
  /** The npm `latest` dist-tag of a package. */
  npmLatest(pkg: string): Promise<string>;
  /** Download and unpack `pkg@version`; returns the package's root directory. */
  npmPackage(pkg: string, version: string): Promise<string>;
  /** The tag of a GitHub repository's latest (non-prerelease) release. */
  githubLatestRelease(repoUrl: string): Promise<string>;
  /** Download and unpack a GitHub repository at a tag; returns its root directory. */
  githubTag(repoUrl: string, tag: string): Promise<string>;
  /** Download one asset of a GitHub release (082 — e.g. a standalone binary and
   *  its SHA256SUMS); returns the file, or — with `extract` — the directory it
   *  unpacked into, whatever its top level holds. Never executed: verifying it
   *  is the pack's, trusting it is the user's (074's review). */
  githubReleaseAsset(repoUrl: string, tag: string, name: string, opts?: { extract?: boolean }): Promise<string>;
  /** Unpack a .tgz this fetcher downloaded — after the pack has verified it —
   *  into a fresh directory; returns that directory (082). */
  extract(archive: string): Promise<string>;
}

/** The fetcher BOS hands a source, and what it fetched. `origins` is BOS's
 *  record, not the source's: the release's report and `.bos-release.json`. */
export interface UpstreamFetcher extends UpstreamFetch {
  origins(): UpstreamOrigin[];
}

const npmRegistry = () => (process.env.BOS_NPM_REGISTRY ?? "https://registry.npmjs.org").replace(/\/+$/, "");
const githubApi = () => (process.env.BOS_GITHUB_API ?? "https://api.github.com").replace(/\/+$/, "");
const githubCodeload = () => (process.env.BOS_GITHUB_CODELOAD ?? "https://codeload.github.com").replace(/\/+$/, "");
const githubDownload = () => (process.env.BOS_GITHUB_DOWNLOAD ?? "https://github.com").replace(/\/+$/, "");

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`GET ${url} answered ${res.status}`);
  return res.json();
}

/** `owner/repo` of a GitHub URL (`https://github.com/o/r`, `.git` optional). */
export function githubRepo(repoUrl: string): string {
  const m = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(repoUrl.trim());
  if (!m) throw new Error(`not a GitHub repository URL: ${repoUrl}`);
  return `${m[1]}/${m[2]}`;
}

async function download(url: string, file: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`GET ${url} answered ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(file, bytes);
  return bytes;
}

/** Check `bytes` against an npm `dist.integrity` (SRI): one of its sha512
 *  hashes must match. A version publishing no sha512 is refused — sha1
 *  (`shasum`) is no verification. Returns the matching SRI string. */
function verifyIntegrity(what: string, integrity: unknown, bytes: Buffer): string {
  const sha512 = typeof integrity === "string" ? integrity.split(/\s+/).filter((h) => h.startsWith("sha512-")) : [];
  if (!sha512.length) throw new Error(`${what} publishes no sha512 integrity — BOS does not unpack an npm tarball it cannot verify`);
  const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const hit = sha512.find((h) => h.split("?")[0] === actual);
  if (!hit) throw new Error(`${what}'s tarball does not match the registry's integrity (expected ${sha512[0]}, got ${actual}) — refused`);
  return actual;
}

/** Unpack a .tgz into `dir`, recording on `origin` the links not created. */
async function extractInto(archive: string, dir: string, origin?: UpstreamOrigin): Promise<string> {
  const { skipped } = await extractTgz(archive, dir);
  if (origin && skipped.length) origin.skipped = [...(origin.skipped ?? []), ...skipped];
  return dir;
}

/** Unpack a .tgz into `dir`, and return its single top-level directory. */
async function unpack(archive: string, dir: string, origin: UpstreamOrigin): Promise<string> {
  await extractInto(archive, dir, origin);
  const top = (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory());
  if (top.length !== 1) throw new Error(`${path.basename(archive)} unpacked to ${top.length} top-level directories, expected 1`);
  return path.join(dir, top[0].name);
}

const COMMIT = /^[0-9a-f]{40}$/;

/** The fetcher, rooted at `workDir` (a staging area). */
export function upstreamFetch(workDir: string): UpstreamFetcher {
  let n = 0;
  const fresh = async (label: string) => {
    const d = path.join(workDir, `${++n}-${label.replace(/[^a-z0-9.-]+/gi, "_")}`);
    await fs.mkdir(d, { recursive: true });
    return d;
  };
  const origins: UpstreamOrigin[] = [];
  /** The origin of each archive this fetcher downloaded, by path. */
  const archives = new Map<string, UpstreamOrigin>();
  return {
    origins: () => origins.map((o) => ({ ...o, ...(o.skipped ? { skipped: [...o.skipped] } : {}) })),
    async npmLatest(pkg) {
      const meta = (await getJson(`${npmRegistry()}/${encodeURIComponent(pkg).replace("%40", "@")}`)) as { "dist-tags"?: { latest?: string } };
      const latest = meta["dist-tags"]?.latest;
      if (!latest) throw new Error(`npm package ${pkg} has no latest version`);
      return latest;
    },
    async npmPackage(pkg, version) {
      const meta = (await getJson(`${npmRegistry()}/${encodeURIComponent(pkg).replace("%40", "@")}/${encodeURIComponent(version)}`)) as {
        dist?: { tarball?: string; integrity?: unknown };
      };
      const tarball = meta.dist?.tarball;
      if (!tarball) throw new Error(`npm package ${pkg}@${version} names no tarball`);
      const d = await fresh(`${pkg}-${version}`);
      const archive = path.join(d, "package.tgz");
      const integrity = verifyIntegrity(`npm package ${pkg}@${version}`, meta.dist?.integrity, await download(tarball, archive));
      const origin: UpstreamOrigin = { kind: "npm", package: pkg, version, tarball, integrity };
      origins.push(origin);
      return unpack(archive, path.join(d, "x"), origin);
    },
    async githubLatestRelease(repoUrl) {
      const repo = githubRepo(repoUrl);
      const rel = (await getJson(`${githubApi()}/repos/${repo}/releases/latest`)) as { tag_name?: string };
      if (!rel.tag_name) throw new Error(`${repo} has no latest release`);
      return rel.tag_name;
    },
    async githubTag(repoUrl, tag) {
      const repo = githubRepo(repoUrl);
      // A tag is a name that can be moved: resolve it to its commit once, and
      // fetch THAT — the commit is what the release records and the user reviews.
      const resolved = (await getJson(`${githubApi()}/repos/${repo}/commits/${encodeURIComponent(`tags/${tag}`)}`)) as { sha?: unknown };
      const commit = typeof resolved.sha === "string" ? resolved.sha.toLowerCase() : "";
      if (!COMMIT.test(commit)) throw new Error(`${repo}'s tag ${tag} resolved to no commit id (${JSON.stringify(resolved.sha)})`);
      const d = await fresh(`${repo}-${tag}`);
      const archive = path.join(d, "repo.tgz");
      await download(`${githubCodeload()}/${repo}/tar.gz/${commit}`, archive);
      const origin: UpstreamOrigin = { kind: "github-tag", repo, tag, commit };
      origins.push(origin);
      return unpack(archive, path.join(d, "x"), origin);
    },
    async githubReleaseAsset(repoUrl, tag, name, opts = {}) {
      const repo = githubRepo(repoUrl);
      if (!/^[\w.-]+$/.test(name)) throw new Error(`not a release asset name: ${name}`);
      const d = await fresh(`${repo}-${tag}-${name}`);
      const file = path.join(d, name);
      const bytes = await download(`${githubDownload()}/${repo}/releases/download/${encodeURIComponent(tag)}/${name}`, file);
      const origin: UpstreamOrigin = { kind: "github-asset", repo, tag, name, sha256: createHash("sha256").update(bytes).digest("hex") };
      origins.push(origin);
      archives.set(path.resolve(file), origin);
      return opts.extract ? extractInto(file, path.join(d, "x"), origin) : file;
    },
    async extract(archive) {
      // Only what this fetcher fetched: a pack may not point it elsewhere.
      const rel = path.relative(workDir, archive);
      if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`not an archive this fetch downloaded: ${archive}`);
      return extractInto(archive, path.join(await fresh("extract"), "x"), archives.get(path.resolve(archive)));
    },
  };
}
