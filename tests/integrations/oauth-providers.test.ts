// The git-provider OAuth manifests (GitHub, GitLab) and their state/callback
// helpers — real code, asserted directly.
//
// The start → callback FLOW used to be "tested" here by a simulated manager
// and an in-memory secrets store written in this file, so it asserted its own
// copy of the routes; a callback page that executed any `?error=` passed it.
// The flow is now driven through the real route handlers in
// tests/integrations/oauth-callback-pages.test.ts.
//
//   npm run test:unit -- tests/integrations/oauth-providers.test.ts

import { test, expect } from "@playwright/test";
import {
  GITHUB_MANIFEST,
  getOAuthState as getGitHubState,
  createOAuthCallbackUrl as createGitHubCallbackUrl,
} from "../../src/lib/integrations/oauth/providers/github";
import {
  GITLAB_MANIFEST,
  getOAuthState as getGitLabState,
  createOAuthCallbackUrl as createGitLabCallbackUrl,
} from "../../src/lib/integrations/oauth/providers/gitlab";
import {
  OAUTH_PROVIDERS,
  getOAuthProvider,
} from "../../src/lib/integrations/oauth/providers";

// ════════════════════════════════════════════════════════════════════════════
// 3. Provider integration — shared contract tests
// ════════════════════════════════════════════════════════════════════════════

test.describe("OAuth provider contracts", () => {
  test("both providers use correct scopes", () => {
    expect(GITHUB_MANIFEST.scopes).toContain("read:user");
    expect(GITHUB_MANIFEST.scopes).toContain("user:email");
    expect(GITHUB_MANIFEST.scopes).toContain("repo");

    expect(GITLAB_MANIFEST.scopes).toContain("api");
    expect(GITLAB_MANIFEST.scopes).toContain("read_user");
    expect(GITLAB_MANIFEST.scopes).toContain("read_repository");
    expect(GITLAB_MANIFEST.scopes).toContain("write_repository");
  });

  test("both providers use correct token URLs", () => {
    expect(GITHUB_MANIFEST.tokenUrl).toBe("https://github.com/login/oauth/access_token");
    expect(GITLAB_MANIFEST.tokenUrl).toBe("https://gitlab.com/oauth/token");
  });

  test("both providers use correct auth URLs", () => {
    expect(GITHUB_MANIFEST.authUrl).toBe("https://github.com/login/oauth/authorize");
    expect(GITLAB_MANIFEST.authUrl).toBe("https://gitlab.com/oauth/authorize");
  });

  test("both providers return correct icon", () => {
    expect(GITHUB_MANIFEST.icon).toBe("Github");
    expect(GITLAB_MANIFEST.icon).toBe("GitBranch");
  });

  test("OAUTH_PROVIDERS barrel includes both providers", () => {
    expect(OAUTH_PROVIDERS).toHaveLength(2);
    const ids = OAUTH_PROVIDERS.map((p) => p.id);
    expect(ids).toContain("github");
    expect(ids).toContain("gitlab");
  });

  test("getOAuthProvider returns correct manifest by id", () => {
    expect(getOAuthProvider("github")).toBe(GITHUB_MANIFEST);
    expect(getOAuthProvider("gitlab")).toBe(GITLAB_MANIFEST);
    expect(getOAuthProvider("unknown")).toBeUndefined();
  });

  test("both providers have required manifest fields", () => {
    for (const manifest of [GITHUB_MANIFEST, GITLAB_MANIFEST]) {
      expect(manifest.id).toBeTruthy();
      expect(manifest.name).toBeTruthy();
      expect(manifest.authUrl).toMatch(/^https?:\/\//);
      expect(manifest.tokenUrl).toMatch(/^https?:\/\//);
      expect(manifest.scopes.length).toBeGreaterThan(0);
      expect(manifest.icon).toBeTruthy();
      expect(manifest.description).toBeTruthy();
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. State uniqueness and URL encoding
// ════════════════════════════════════════════════════════════════════════════

test.describe("OAuth state generation", () => {
  test("consecutive GitHub states are unique", () => {
    const states = new Set(Array.from({ length: 20 }, () => getGitHubState()));
    expect(states.size).toBe(20);
  });

  test("consecutive GitLab states are unique", () => {
    const states = new Set(Array.from({ length: 20 }, () => getGitLabState()));
    expect(states.size).toBe(20);
  });

  test("callback URL encodes special characters in state", () => {
    const specialState = "abc+def/ghi=";
    const url = createGitHubCallbackUrl(specialState);
    expect(url).toContain(encodeURIComponent(specialState));
    expect(url).not.toContain("+");
  });

  test("callback URL starts with correct path", () => {
    const ghUrl = createGitHubCallbackUrl("x");
    const glUrl = createGitLabCallbackUrl("x");
    expect(ghUrl).toMatch(/^\/api\/integrations\/oauth\/callback\?/);
    expect(glUrl).toMatch(/^\/api\/integrations\/oauth\/callback\?/);
  });
});
