// The one rule for what BOS writes into a shell line it builds (S3).
//
//   npm run test:unit -- tests/assistant/shell-export.test.ts
//
// A method pack's `env` was exported whole into every run_command its method
// applied to, and its tools directory went unescaped into `export PATH="…"`
// (`run-command.ts`: `export PATH="${tools.dirs.join(":")}:$PATH"`). The
// product path is driven in run-command-method-tools.test.ts; this pins the
// policy's list — each name below hijacks programs OTHER than the pack's own —
// and the quoting, by running what it builds through bash.

import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { envRefusals, exportPrefix, pathEntryRefusal, shellQuote } from "../../src/lib/system/shell-export";

const HIJACKERS = [
  "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "DYLD_INSERT_LIBRARIES", "GCONV_PATH", "GLIBC_TUNABLES",
  "BASH_ENV", "ENV", "BASH_FUNC_git%%", "SHELLOPTS", "PS4", "PROMPT_COMMAND", "IFS", "PATH", "HOME",
  "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "NODE_OPTIONS", "NODE_PATH", "npm_config_script_shell",
  "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB", "JAVA_TOOL_OPTIONS", "CLASSPATH",
  "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_CONFIG_GLOBAL", "SSH_ASKPASS", "EDITOR", "PAGER", "LESSOPEN",
  "http_proxy", "HTTPS_PROXY", "SSL_CERT_FILE", "OPENSSL_CONF",
];

test("every loader, shell, interpreter and command-running variable is refused, by name", () => {
  for (const name of HIJACKERS) {
    const refused = envRefusals({ [name]: "x" });
    expect(refused, name).toHaveLength(1);
    expect(refused[0], name).toContain(name);
  }
});

test("a pack's own settings pass — the names BOS cannot predict", () => {
  expect(envRefusals({ OPENSPEC_TELEMETRY: "0", OPEN_SPEC_INTERACTIVE: "0", OPENSPEC_NO_UPDATE_CHECK: "1", FX_MODE: "fast" })).toEqual([]);
});

test("a name that is not a variable, or a value that is not a string, is refused", () => {
  expect(envRefusals({ "A=B": "x" })[0]).toMatch(/not a variable name/);
  expect(envRefusals({ "1X": "x" })[0]).toMatch(/not a variable name/);
  expect(envRefusals({ X: 1 as unknown as string })[0]).toMatch(/not a string/);
});

test("a directory PATH cannot hold is refused", () => {
  expect(pathEntryRefusal("/a:b")).toMatch(/":"/);
  expect(pathEntryRefusal("/a b/$(x)")).toBeUndefined();
});

test("what exportPrefix builds runs as written: values stay literal, the directory is appended", () => {
  const dir = "/tmp/no such $(echo INJECTED) `echo TICK` 'q\" \\ *\nnext";
  const value = "$(echo INJECTED) `echo TICK` '\"\n$HOME *";
  const out = execFileSync("bash", ["-c", `${exportPrefix([dir], { FX_V: value })}printf '%s\\n' "$PATH" "$FX_V"`], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin" },
  });
  expect(out).toBe(`/usr/bin:/bin:${dir}\n${value}\n`);
  expect(shellQuote("")).toBe("''");
  expect(shellQuote("plain/word-1.2")).toBe("plain/word-1.2");
  expect(() => exportPrefix(["/x"], { LD_PRELOAD: "/evil.so" })).toThrow(/LD_PRELOAD/);
});
