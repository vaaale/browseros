import { test, expect } from "@playwright/test";
import { strict as assert } from "node:assert";

// Server-only stub must be loaded before any module that imports it.
// Playwright test runner loads modules via its own TS transpiler; we mock
// server-only via module alias in the config.
import { redactSecrets, redactUrlCredentials } from "../../tools/supervisor/redact.cjs";
import {
  _throwIfSensitive,
  _CONSOLE_LEVELS_SET,
  _LEVEL_ORDER,
  type GitLogEntry,
} from "../../src/lib/gitops/logging";

// git-ops.log is redacted by the one log redaction (tools/supervisor/redact.cjs);
// these pin what it does to the shapes git work produces. The file record
// itself: tests/gitops/remote-url-credentials.test.ts.
test.describe("GitLogger URL sanitization", () => {
  test("masks the userinfo of a URL — user:pass@ and a bare token@ alike", () => {
    expect(redactUrlCredentials("https://user:pass@github.com/x/y.git")).toBe("https://***@github.com/x/y.git");
    expect(redactUrlCredentials("http://admin:secret123@gitlab.com/repo.git")).toBe("http://***@gitlab.com/repo.git");
    expect(redactUrlCredentials("https://tok3n@github.com/x/y.git")).toBe("https://***@github.com/x/y.git");
  });

  test("leaves clean URLs, scp-like SSH remotes and plain text unchanged", () => {
    expect(redactUrlCredentials("https://github.com/x/y.git")).toBe("https://github.com/x/y.git");
    expect(redactUrlCredentials("git@github.com:user/repo.git")).toBe("git@github.com:user/repo.git");
    expect(redactUrlCredentials("hello world")).toBe("hello world");
  });
});

test.describe("GitLogger sensitive data redaction", () => {
  test("redacts sensitive keys in flat objects", () => {
    const result = redactSecrets({ token: "abc123", name: "test" }) as Record<string, unknown>;
    expect(result.token).toBe("[redacted]");
    expect(result.name).toBe("test");
  });

  test("redacts all known sensitive key names", () => {
    const sensitive = {
      accessToken: "tok",
      pat: "pat",
      sshKeyData: "key",
      passphrase: "pass",
      secret: "sec",
    };
    const result = redactSecrets(sensitive) as Record<string, unknown>;
    for (const key of Object.keys(sensitive)) {
      expect(result[key]).toBe("[redacted]");
    }
  });

  test("sanitizes URLs in nested objects and arrays", () => {
    expect((redactSecrets({ url: "https://user:pass@host.com/repo.git" }) as Record<string, unknown>).url).toBe("https://***@host.com/repo.git");
    expect(redactSecrets(["https://user:pass@host.com", "plain text"])).toEqual(["https://***@host.com", "plain text"]);
  });

  test("handles non-string, non-object values", () => {
    expect(redactSecrets(42)).toBe(42);
  });
});

test.describe("GitLogger sensitive detection (throwIfSensitive)", () => {
  test("allows normal log entries", () => {
    assert.doesNotThrow(() =>
      _throwIfSensitive({ op: "test", repoPath: "/tmp/repo" }),
    );
  });

  test("allows empty entry", () => {
    assert.doesNotThrow(() => _throwIfSensitive({ op: "test" }));
  });

  test("rejects entries with token in sensitive field", () => {
    assert.throws(
      () =>
        _throwIfSensitive({
          op: "test",
          accessToken: "ghp_abc123",
        } as GitLogEntry),
      /sensitive field/,
    );
  });

  test("rejects entries with PAT in sensitive field", () => {
    assert.throws(
      () =>
        _throwIfSensitive({
          op: "test",
          pat: "glpat-xxxx",
        } as GitLogEntry),
      /sensitive field/,
    );
  });

  test("rejects entries with SSH key data in sensitive field", () => {
    assert.throws(
      () =>
        _throwIfSensitive({
          op: "test",
          sshKeyData: "-----BEGIN OPENSSH PRIVATE KEY-----",
        } as GitLogEntry),
      /sensitive field/,
    );
  });

  test("rejects entries with passphrase in sensitive field", () => {
    assert.throws(
      () =>
        _throwIfSensitive({
          op: "test",
          passphrase: "my-secret",
        } as GitLogEntry),
      /sensitive field/,
    );
  });
});

test.describe("GitLogger log levels", () => {
  test("has all 5 levels in order", () => {
    expect(_LEVEL_ORDER).toEqual([
      "debug",
      "info",
      "warn",
      "error",
      "critical",
    ]);
  });

  test("console levels include warn, error, critical", () => {
    expect(_CONSOLE_LEVELS_SET.has("warn")).toBe(true);
    expect(_CONSOLE_LEVELS_SET.has("error")).toBe(true);
    expect(_CONSOLE_LEVELS_SET.has("critical")).toBe(true);
    expect(_CONSOLE_LEVELS_SET.has("debug")).toBe(false);
    expect(_CONSOLE_LEVELS_SET.has("info")).toBe(false);
  });
});
