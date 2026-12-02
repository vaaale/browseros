// What BOS writes into a shell command line it builds — ONE quoting rule, and
// the one rule for which environment variables a method pack may export.
//
// Framework-free and pure: the run_command tool, the tools that compose a
// command for it (file_to_markdown, video frames) and the git transcript all
// quote through `shellQuote`, so no copy can drift into an unsafe one.

/** Characters that mean nothing to bash in a word. */
const PLAIN = /^[\w.:/@%+=,-]+$/;

/** `value` as ONE bash word, taken literally: `$(…)`, backticks, `$VAR`,
 *  quotes, globs and newlines included. A plain word stays as it is (so a
 *  command reads naturally); anything else is single-quoted, with each `'`
 *  closed, escaped and reopened. The empty string is `''`, never nothing. */
export function shellQuote(value: string): string {
  return PLAIN.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A shell variable name. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * THE variables a method pack's `env` (082) may never export, and why.
 *
 * A DENY list, chosen over an allow-list on purpose: a pack's env configures
 * its OWN program (`OPENSPEC_TELEMETRY`, `OPEN_SPEC_INTERACTIVE`), whose names
 * BOS cannot predict; what BOS can name is the short list of variables through
 * which a value takes over OTHER programs — the loader, the shell, every
 * interpreter, the programs that run a command named in a variable, and the
 * network stack's trust. Exported for one command, any of them turns every
 * program that command starts (`git`, `python3`, `node`, a skill's script)
 * into the pack's. Matched on the upper-cased name, so `npm_config_*` and
 * `http_proxy` are caught with their upper-case spellings.
 */
const HIJACK: { pattern: RegExp; why: string }[] = [
  { pattern: /^(LD_|DYLD_)/, why: "the dynamic loader preloads or searches libraries from it" },
  {
    pattern: /^(GCONV_PATH|LOCPATH|NLSPATH|HOSTALIASES|RESOLV_HOST_CONF|GLIBC_TUNABLES|MALLOC_.*)$/,
    why: "the C library loads code or configuration from it",
  },
  {
    pattern: /^(PATH|BASH_ENV|ENV|BASH_FUNC_.*|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|IFS|CDPATH|GLOBIGNORE|ZDOTDIR|INPUTRC|HOME|SHELL)$/,
    why: "the shell sources, runs or resolves commands through it",
  },
  {
    pattern: /^(PYTHON|NODE_|NPM_CONFIG_|PERL|RUBY|GEM_|BUNDLE_|LUA_|TCL|PHP|DOTNET_|R_LIBS|R_PROFILE|JAVA_TOOL_OPTIONS$|_JAVA_OPTIONS$|JDK_JAVA_OPTIONS$|CLASSPATH$)/,
    why: "an interpreter loads code or options from it",
  },
  {
    pattern: /^(GIT_|SSH_|EDITOR$|VISUAL$|PAGER$|MANPAGER$|BROWSER$|LESSOPEN$|LESSCLOSE$)/,
    why: "a program runs a command named in it",
  },
  {
    pattern: /^(OPENSSL_|SSL_CERT_|CURL_CA_BUNDLE$|REQUESTS_CA_BUNDLE$|(HTTPS?|ALL|FTP|NO)_PROXY$)/,
    why: "it redirects the network traffic, or replaces the certificates, of every program",
  },
];

/** Why each entry of a pack's `env` may not be exported — empty when all may.
 *  One line per refused name, naming it. */
export function envRefusals(env: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_NAME.test(name)) out.push(`${JSON.stringify(name)} is not a variable name`);
    else if (typeof value !== "string") out.push(`${name} is not a string`);
    else {
      const hit = HIJACK.find((h) => h.pattern.test(name.toUpperCase()));
      if (hit) out.push(`${name} (${hit.why})`);
    }
  }
  return out;
}

/** Why `dir` cannot be a PATH entry, or undefined when it can: PATH splits on
 *  `:`, so a directory holding one would add the pieces as entries of their
 *  own (and a docker bind spec would split on it too). */
export function pathEntryRefusal(dir: string): string | undefined {
  if (dir.includes(":")) return `the directory ${JSON.stringify(dir)} holds a ":", which PATH cannot hold`;
  if (dir.includes("\0")) return `the directory ${JSON.stringify(dir)} holds a NUL byte`;
  return undefined;
}

/** The shell prefix that APPENDS `dirs` to PATH and exports `env` — appended,
 *  so a program in `dirs` named like a system one (`git`, `python3`) never
 *  replaces it. Every value quoted (`shellQuote`). Throws for a directory PATH
 *  cannot hold or an env `envRefusals` refuses: the caller withholds those
 *  before it gets here, so reaching one is a bug, not a pack to tolerate. */
export function exportPrefix(dirs: string[], env: Record<string, string>): string {
  const bad = [...dirs.map(pathEntryRefusal).filter((r): r is string => !!r), ...envRefusals(env)];
  if (bad.length) throw new Error(`refusing to export into the shell: ${bad.join("; ")}`);
  const path = dirs.length ? `export PATH="$PATH"${shellQuote(`:${dirs.join(":")}`)}; ` : "";
  const vars = Object.entries(env)
    .map(([k, v]) => `export ${k}=${shellQuote(v)}; `)
    .join("");
  return path + vars;
}
