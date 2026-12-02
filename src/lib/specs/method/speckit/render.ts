// spec-kit's commands as skills, rendered the way upstream renders them (090).
//
// Upstream ships command TEMPLATES (`templates/commands/<cmd>.md`, an
// extension's `commands/speckit.<ext>.<cmd>.md`); its Python CLI turns them into
// an agent's skills at `specify init` / `specify extension add`. This is a port
// of that transform for the Claude integration — the one whose output is a
// SKILL.md, which is what BOS's agent reads — and nothing more. Its oracle is
// upstream's own output at the pinned tag, checked in as a fixture
// (tests/specs/speckit-render.test.ts), so a drift in either is a red test, not a
// quietly different prompt.
//
// The upstream functions each step mirrors are named beside it
// (src/specify_cli/… at v1.4.5). Pure: text in, text out.

/** BOS's provenance line in a rendered skill's `metadata`; the only line BOS
 *  adds to upstream's output. */
export const RENDERED_BY = 'rendered-by: "BOS"';

const COMPATIBILITY = "Requires spec-kit project structure with .specify/ directory";

/** integrations/claude/__init__.py ARGUMENT_HINTS — core commands only. */
const ARGUMENT_HINTS: Record<string, string> = {
  specify: "Describe the feature you want to specify",
  plan: "Optional guidance for the planning phase",
  tasks: "Optional task generation constraints",
  implement: "Optional implementation guidance or task filter",
  analyze: "Optional focus areas for analysis",
  clarify: "Optional areas to clarify in the spec",
  constitution: "Principles or values for the project constitution",
  checklist: "Domain or focus area for the checklist",
};

/** integrations/base.py _HOOK_COMMAND_NOTE */
const HOOK_NOTE =
  "- When constructing command invocations from hook command names, replace dots (`.`) with hyphens (`-`). " +
  "For example, `speckit.git.commit` → `/speckit-git-commit`.";

export interface RenderInput {
  /** The command's name: `plan` for a core command, `bug.assess` for an extension's. */
  name: string;
  /** The template file's text. */
  template: string;
  /** spec-kit's version (core) — or the extension's own version (extension). */
  version: string;
  /** The extension it belongs to, for an extension's command. */
  extension?: { id: string; author?: string; file: string };
}

/** How a skill runs upstream's scripts (091). `sh` is upstream's own (vanilla:
 *  `.specify/scripts/bash/<name>.sh`); `bos` is BOS's homes, which have no
 *  `.specify/` and cannot run them — the `speckit_script` tool answers the same
 *  JSON, and `.specify/` reads become the flavor's mount and BOS's constitution. */
export interface RenderOptions {
  script?: "sh" | "bos";
}

/** Where the BOS flavor's `.specify/` is mounted: its templates, its extensions.yml. */
export const BOS_SPECIFY_MOUNT = "/Methods/spec-kit-bos/templates/";
/** BOS's constitution, which a BOS-flavor skill reads for `.specify/memory/constitution.md`. */
export const BOS_CONSTITUTION = "/Specs/bos-system-specs/.specify/memory/constitution.md";

export interface RenderedSkill {
  id: string;
  content: string;
}

/** Render one command as its skill. */
export function renderCommandSkill(input: RenderInput, opts: RenderOptions = {}): RenderedSkill {
  const id = `speckit-${input.name.replace(/\./g, "-")}`;
  const content = input.extension ? renderExtension(id, input, input.extension, opts) : renderCore(id, input, opts);
  return { id, content: postProcess(content, id) };
}

// ---------------------------------------------------------------------------
// Core commands — integrations/base.py SkillsIntegration.setup

function renderCore(id: string, { name, template, version }: RenderInput, opts: RenderOptions): string {
  const fm = readFrontmatter(template);
  let processed = processTemplate(template, "claude", opts.script ?? "sh");
  // The body is whatever follows the closing `---` (its line's remainder
  // included), byte for byte.
  const lines = splitKeep(processed);
  if (processed.startsWith("---")) {
    const close = lines.findIndex((l, i) => i > 0 && l.trimEnd() === "---");
    if (close > 0) processed = lines[close].slice(3) + lines.slice(close + 1).join("");
  }
  const description = fm.scalars.description || `Spec Kit: ${name} workflow`;
  const head = [
    `name: ${yamlQuote(id)}`,
    `description: ${yamlQuote(description)}`,
    `compatibility: ${yamlQuote(COMPATIBILITY)}`,
    "metadata:",
    `  author: ${yamlQuote("github-spec-kit")}`,
    `  source: ${yamlQuote(`templates/commands/${name}.md`)}`,
    `  version: ${yamlQuote(version)}`,
    `  ${RENDERED_BY}`,
  ].join("\n");
  return `---\n${head}\n---\n${processed}`;
}

/** integrations/base.py IntegrationBase.process_template, for `sh` scripts and
 *  a `-` invoke separator. */
function processTemplate(content: string, agentName: string, variant: "sh" | "bos"): string {
  const scripts = readFrontmatter(content).scripts;
  const script = scripts.sh && (variant === "bos" ? toolCall(scripts.sh) : scripts.sh);
  if (script) content = content.replaceAll("{SCRIPT}", script);
  // Strip the frontmatter's `scripts:` section (and its indented lines).
  const out: string[] = [];
  let inFm = false;
  let skip = false;
  let dashes = 0;
  for (const line of splitKeep(content)) {
    const s = line.replace(/[\r\n]+$/, "");
    if (s === "---") {
      dashes += 1;
      inFm = dashes === 1;
      skip = false;
      out.push(line);
      continue;
    }
    if (inFm) {
      if (s === "scripts:") {
        skip = true;
        continue;
      }
      if (skip) {
        if (/^\s/.test(line.slice(0, 1))) continue;
        skip = false;
      }
    }
    out.push(line);
  }
  content = out.join("");
  content = content.replaceAll("{ARGS}", "$ARGUMENTS").replaceAll("__AGENT__", agentName);
  content = rewriteProjectRelativePaths(content);
  if (variant === "bos") content = toBosHome(content);
  return resolveCommandRefs(content);
}

/** `scripts/bash/setup-plan.sh --json` → `speckit_script setup-plan --json`. */
function toolCall(sh: string): string {
  return sh.replace(/^scripts\/bash\/([A-Za-z0-9_-]+)\.sh/, "speckit_script $1");
}

/** `.specify/…` → the flavor's mount; the constitution → BOS's own. */
function toBosHome(content: string): string {
  return content
    .replace(/(?<![\w/])\.specify\/memory\/constitution\.md/g, BOS_CONSTITUTION)
    .replace(/(?<![\w/])\.specify\//g, BOS_SPECIFY_MOUNT);
}

// ---------------------------------------------------------------------------
// Extension commands — agents.py CommandRegistrar.render_skill_command

function renderExtension(id: string, { template, version }: RenderInput, ext: NonNullable<RenderInput["extension"]>, opts: RenderOptions): string {
  const fm = readFrontmatter(template);
  let body = bodyOf(template);
  const bos = opts.script === "bos";
  const script = fm.scripts.sh && (bos ? toolCall(fm.scripts.sh) : fm.scripts.sh);
  if (script) body = body.replaceAll("{SCRIPT}", script.replaceAll("{ARGS}", "$ARGUMENTS"));
  body = body.replaceAll("{ARGS}", "$ARGUMENTS").replaceAll("__AGENT__", "claude");
  body = rewriteProjectRelativePaths(body, ext.id);
  if (bos) body = toBosHome(body);
  body = resolveCommandRefs(body);
  const description = fm.scalars.description || `Spec-kit workflow command: ${id}`;
  const head = [
    `name: ${yamlPlain(id)}`,
    `description: ${yamlPlain(description)}`,
    `compatibility: ${yamlPlain(COMPATIBILITY)}`,
    "metadata:",
    `  author: ${yamlPlain(ext.author || "github-spec-kit")}`,
    `  source: ${yamlPlain(`${ext.id}:${ext.file}`)}`,
    `  version: ${yamlPlain(version)}`,
    `  ${RENDERED_BY}`,
  ].join("\n");
  return `---\n${head}\n---\n\n${body}`;
}

// ---------------------------------------------------------------------------
// Shared post-processing — ClaudeIntegration.post_process_skill_content

function postProcess(content: string, id: string): string {
  content = injectHookNote(content);
  content = injectFlag(content, "user-invocable", "true");
  content = injectFlag(content, "disable-model-invocation", "false");
  const hint = ARGUMENT_HINTS[id.replace(/^speckit-/, "")];
  return hint ? injectArgumentHint(content, hint) : content;
}

/** base.py _inject_hook_command_note */
function injectHookNote(content: string): string {
  return content.replace(/^([ \t]*)(- For each executable hook, output the following[^\r\n]*)(\r\n|\n|$)/gm, (m, indent: string, instruction: string, eol: string, offset: number) => {
    const previous = content.slice(0, offset).split(/\r?\n/);
    if (previous.length > 1 && previous[previous.length - 2] === indent + HOOK_NOTE) return m;
    return `${indent}${HOOK_NOTE}${eol || "\n"}${indent}${instruction}${eol}`;
  });
}

/** claude _inject_frontmatter_flag: `key: value` before the closing `---`. */
function injectFlag(content: string, key: string, value: string): string {
  const lines = splitKeep(content);
  let dashes = 0;
  for (const line of lines) {
    const s = line.replace(/[\r\n]+$/, "");
    if (s === "---" && ++dashes === 2) break;
    if (dashes === 1 && s.startsWith(`${key}:`)) return content;
  }
  dashes = 0;
  const out: string[] = [];
  let injected = false;
  for (const line of lines) {
    if (line.replace(/[\r\n]+$/, "") === "---" && ++dashes === 2 && !injected) {
      out.push(`${key}: ${value}${line.endsWith("\r\n") ? "\r\n" : "\n"}`);
      injected = true;
    }
    out.push(line);
  }
  return out.join("");
}

/** claude inject_argument_hint: after the `description:` scalar. */
function injectArgumentHint(content: string, hint: string): string {
  const lines = splitKeep(content);
  const out: string[] = [];
  let dashes = 0;
  let injected = false;
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const s = line.replace(/[\r\n]+$/, "");
    if (s === "---") {
      dashes += 1;
      out.push(line);
      i += 1;
      continue;
    }
    if (dashes === 1 && s.startsWith("argument-hint:")) return content;
    if (dashes === 1 && !injected && s.startsWith("description:")) {
      out.push(line);
      i += 1;
      while (i < lines.length && (/^[ \t]/.test(lines[i]) || lines[i].replace(/[\r\n]+$/, "") === "")) out.push(lines[i++]);
      const eol = line.endsWith("\r\n") ? "\r\n" : line.endsWith("\n") ? "\n" : "";
      out.push(`argument-hint: "${hint.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"${eol}`);
      injected = true;
      continue;
    }
    out.push(line);
    i += 1;
  }
  return out.join("");
}

// ---------------------------------------------------------------------------
// Paths and command references

/** agents.py CommandRegistrar.rewrite_project_relative_paths */
function rewriteProjectRelativePaths(text: string, extensionId?: string): string {
  const scriptsReplacement = extensionId ? `.specify/extensions/${extensionId}/scripts/` : ".specify/scripts/";
  // Groups, in order: two or more `../` (the repo-root signal); the boundary
  // before a bare path; an optional `.specify/`, `/` or `./`; the target folder.
  const pattern = /(?:(?<![.\w])((?:\.\.\/){2,})|(^|[\s`"'(\[{<=])(\.specify\/|(?:\.?\/))?)(scripts|memory|templates)\//g;
  return text.replace(pattern, (whole, parent: string | undefined, boundary: string | undefined, rel: string | undefined, target: string) => {
    if (parent) return `.specify/${target}/`;
    if (rel === ".specify/") return whole;
    const prefix = boundary ?? "";
    return target === "scripts" ? `${prefix}${scriptsReplacement}` : `${prefix}.specify/${target}/`;
  });
}

/** base.py resolve_command_refs, separator `-`, prefix `/`. */
export function resolveCommandRefs(content: string): string {
  return content.replace(/__SPECKIT_COMMAND_([A-Z][A-Z0-9_-]*)__/g, (_m, name: string) => `/speckit-${name.toLowerCase().replace(/_/g, "-")}`);
}

// ---------------------------------------------------------------------------
// Frontmatter and YAML scalars

interface Frontmatter {
  scalars: Record<string, string>;
  /** `scripts:` — script type → command. */
  scripts: Record<string, string>;
}

/** The template frontmatter's top-level plain scalars and its `scripts:` map.
 *  Upstream's templates use nothing richer for what rendering reads. */
function readFrontmatter(text: string): Frontmatter {
  const out: Frontmatter = { scalars: {}, scripts: {} };
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0] !== "---") return out;
  let section: string | undefined;
  for (let i = 1; i < lines.length && lines[i].trimEnd() !== "---"; i++) {
    const line = lines[i];
    const top = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (top) {
      section = top[2] === "" ? top[1] : undefined;
      if (top[2] !== "") out.scalars[top[1]] = unquote(top[2].trim());
      continue;
    }
    const nested = /^\s+([A-Za-z0-9_-]+):\s*(.+)$/.exec(line);
    if (nested && section === "scripts") out.scripts[nested[1]] = nested[2].trim();
  }
  return out;
}

/** The body of a command file — after the frontmatter, trimmed (agents.py parse_frontmatter). */
function bodyOf(text: string): string {
  const lines = splitKeep(text.replace(/^﻿/, ""));
  if (!lines[0]?.startsWith("---")) return text;
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === "---");
  return end < 0 ? text : lines.slice(end + 1).join("").trim();
}

function unquote(v: string): string {
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/** base.py yaml_quote: a double-quoted scalar on one line. */
function yamlQuote(v: string): string {
  const escaped = v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

/** yaml.dump's plain style, single-quoting only what YAML would misread. */
function yamlPlain(v: string): string {
  const needsQuotes =
    v === "" ||
    /^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(v) ||
    /[:#]\s|\s#|:$|\s$/.test(v) ||
    // YAML 1.1's booleans, null, ints and floats (PyYAML's resolver) — not "1.0.2".
    /^(true|false|yes|no|on|off|y|n|null|~)$/i.test(v) ||
    /^[-+]?(0|[1-9][0-9_]*)$/.test(v) ||
    /^[-+]?(\.[0-9]+|[0-9][0-9_]*(\.[0-9_]*)?([eE][-+]?[0-9]+)?)$/.test(v);
  return needsQuotes ? `'${v.replace(/'/g, "''")}'` : v;
}

function splitKeep(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** shared_infra.py _resolve_dynamic_command_refs, for the bash scripts:
 *  `$(format_speckit_command plan "$REPO_ROOT")` → `/speckit-plan`. */
export function resolveScriptCommandRefs(content: string): string {
  return content.replace(/\$\(\s*format_speckit_command\s+(['"]?)([A-Za-z0-9_.-]+)\1(?:\s+[^)]*)?\)/g, (_m, _q, name: string) => {
    const bare = name.trim().replace(/^\/+/, "").replace(/^speckit[.-]/, "");
    return `/speckit-${bare.replace(/\./g, "-")}`;
  });
}
