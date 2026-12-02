import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import {
  _readMounts,
  _remoteHash,
  validateMountPath,
} from "../../src/lib/gitops/mount-manager";
import type { GitMountConfig } from "../../src/lib/gitops/mount-manager";

// Each test reads and writes its OWN data dir. These used to write a fixture
// to a shared ".tmp-mount-manager-test" that _readMounts never read (it reads
// dataDir()), so they asserted the shape of whatever mounts the worker's data
// held — and parallel workers deleted that directory under each other.
let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("mount-manager");
});
test.afterEach(async () => {
  await env.cleanup();
});

function setupTmpConfig(): string {
  const configDir = join(env.dir, "config");
  mkdirSync(configDir, { recursive: true });
  return join(configDir, "git-mounts.json");
}

test.describe("validateMountPath", () => {
  test("allows paths inside data/vfs/", () => {
    expect(validateMountPath("Documents/Projects")).toBe(true);
    expect(validateMountPath("Apps/MyApp")).toBe(true);
    expect(validateMountPath("foo/bar/baz")).toBe(true);
  });

  test("rejects paths outside data/vfs/", () => {
    expect(validateMountPath("../../etc/passwd")).toBe(false);
    expect(validateMountPath("/etc/passwd")).toBe(false);
    expect(validateMountPath("../config")).toBe(false);
  });

  test("rejects absolute paths", () => {
    expect(validateMountPath("/absolute/path")).toBe(false);
  });

  test("rejects paths with directory traversal", () => {
    expect(validateMountPath("Documents/../../../etc")).toBe(false);
    expect(validateMountPath("a/../../b")).toBe(false);
  });
});

test.describe("_remoteHash", () => {
  test("produces consistent hash for same input", () => {
    const hash1 = _remoteHash("https://github.com/user/repo.git");
    const hash2 = _remoteHash("https://github.com/user/repo.git");
    expect(hash1).toBe(hash2);
  });

  test("produces different hashes for different inputs", () => {
    const hash1 = _remoteHash("https://github.com/user/repo1.git");
    const hash2 = _remoteHash("https://github.com/user/repo2.git");
    expect(hash1).not.toBe(hash2);
  });

  test("returns 16-char hex string", () => {
    const hash = _remoteHash("https://example.com/repo.git");
    expect(hash).toMatch(/^[a-f0-9]{16}$/);
  });
});

test.describe("Mount config read/write (_readMounts)", () => {
  test("returns empty array when config file does not exist", () => {
    expect(_readMounts()).toEqual([]);
  });

  test("returns array of GitMountConfig when config file exists", () => {
    const configPath = setupTmpConfig();
    const fixture: GitMountConfig[] = [
      {
        remoteName: "test-repo",
        mountPath: "Documents/Projects",
        branch: "main",
        status: "synced",
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      },
    ];
    writeFileSync(configPath, JSON.stringify(fixture));
    // _readMounts reads THIS test's data dir (dataDir() per call), so it
    // answers exactly what was written — not a shape check over someone else's.
    expect(_readMounts()).toEqual(fixture);
  });
});

test.describe("GitMountConfig interface shape", () => {
  test("config has all required fields", () => {
    const config: GitMountConfig = {
      remoteName: "origin",
      mountPath: "Documents/Projects/my-app",
      branch: "main",
      status: "synced",
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    };
    expect(config.remoteName).toBe("origin");
    expect(config.mountPath).toBe("Documents/Projects/my-app");
    expect(config.branch).toBe("main");
    expect(config.status).toBe("synced");
    expect(config.lastSynced).toBeUndefined();
  });

  test("config allows optional lastSynced", () => {
    const config: GitMountConfig = {
      remoteName: "origin",
      mountPath: "Documents/Projects",
      branch: "main",
      status: "synced",
      lastSynced: "2025-01-01T12:00:00.000Z",
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T12:00:00.000Z",
    };
    expect(config.lastSynced).toBe("2025-01-01T12:00:00.000Z");
  });

  test("status is one of the valid values", () => {
    const statuses: GitMountConfig["status"][] = ["synced", "syncing", "error"];
    for (const status of statuses) {
      const config: GitMountConfig = {
        remoteName: "origin",
        mountPath: "test",
        branch: "main",
        status,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      };
      expect(config.status).toBe(status);
    }
  });
});
