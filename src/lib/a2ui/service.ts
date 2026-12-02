import "server-only";
import {
  RENDER_A2UI_TOOL_DEF,
  BASIC_CATALOG_ID,
  MAX_A2UI_ATTEMPTS,
  buildSubagentPrompt,
  validateA2UIComponents,
  augmentPromptWithValidationErrors,
  assembleOps,
  type A2UIValidationError,
} from "@ag-ui/a2ui-toolkit";
import { callModel } from "@/lib/agent/model-call";
import { newMessageId } from "@/lib/assistant/messages";
import { describeCatalogForPrompt } from "./catalog-schema";
import { logger } from "@/lib/logging";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { parseJson } from "@/os/json-file";

// A2UI generation service (025-ui-preview-a2ui-tools). Extracted from the old
// `a2ui_render` tool (since removed): the LLM-driven generation of a validated A2UI v0.9
// operations envelope from a natural-language description, now consumed via an
// API route by the UI Preview app's `ui_preview_generate`/`ui_preview_patch`
// frontend tools (which generate AND render in one step) instead of being a
// standalone agent-visible tool that the model had to remember to chain into
// `ui_preview_render`. Uses @ag-ui/a2ui-toolkit's framework-agnostic prompt +
// validation/recovery helpers with BOS's own configured provider/model.

export const A2UI_DEFAULT_SURFACE_ID = "dynamic-surface";
const RENDER_TOOL = RENDER_A2UI_TOOL_DEF.function;

/** A component in the current surface state, shaped like an A2UI operation
 *  component (`{ id, component, ...props }`) — the same shape the sub-agent
 *  emits, so a patch request can reference existing ids directly. */
export interface A2UIComponentSnapshot {
  id: string;
  component: string;
  [key: string]: unknown;
}

export interface A2UIGenerationResult {
  ok: boolean;
  surfaceId: string;
  operations: Record<string, unknown>[];
  error?: string;
}

// Full per-component prop schema derived at call time from the SAME zod schemas
// src/components/a2ui/catalog.tsx renders with — see catalog-schema.ts.
function bosDesignContext(): string {
  return `## What you are building
You are composing an A2UI v0.9 component tree — NOT an HTML/CSS/JavaScript page.
There is no <script>, no custom JavaScript, no CSS you control, no HTML tags.
You may ONLY use the components listed below, and behavior ONLY works through the
interactivity patterns in the "Interactivity" section — anything else (a
"showStep() function", "vanilla JavaScript", "display:none", "localStorage") does
not exist and is silently dropped. Build tabbed or multi-step UIs with the Tabs
component, not with hidden divs.

## Available components (A2UI v0.9 basic catalog)
Use ONLY the components below — do not invent others. Each field is shown as
\`name: type\` (or \`name?: type\` if optional) with its real meaning. Any field
may ALSO be bound to live data via \`{"path": "/some/pointer"}\` or a function
call via \`{"call": "name", "args": {...}}\` instead of a literal value — but for
a static mockup, just pass literal values as shown.

${describeCatalogForPrompt()}

## Interactivity (make the mockup actually work, not just look right)
The surface has a reactive DATA MODEL: components can WRITE values to a path and
READ them back, so clicks and inputs have real effect with no server round-trip.
Use these patterns whenever the request implies interaction:
- **Inputs hold state**: give every TextField / CheckBox / Slider / ChoicePicker /
  DateTimeInput a \`value\` bound to a data path, e.g. \`"value": {"path": "/form/email"}\`
  (NOT a literal). Then the field remembers what the user enters and other
  components can show it.
- **Single choice (radio) / multi-select**: use a ChoicePicker with
  \`"variant": "mutuallyExclusive"\` (single) and bind its \`value\` to a path
  (e.g. \`/plan\`). It already highlights the selected option on click — prefer it
  over hand-built clickable rows when the options are simple text.
- **Selectable Cards (rich option panels)**: for "pick one of several PANELS"
  (e.g. subscription tiers with a title, description and price), give each Card
  an \`action\` that sets the choice and a \`selected\` that reflects it, so the
  picked card highlights its border:
  \`{"id":"pro","component":"Card","child":"pro-col","action":{"event":{"name":"setData","context":{"target":"/plan","value":"pro"}}},"selected":{"call":"equals","args":{"a":{"path":"/plan"},"b":"pro"}}}\`.
  Lay the cards out side by side in a \`Row\`.
- **Buttons that change state**: give the Button an
  \`"action": {"event": {"name": "setData", "context": {"target": "/step", "value": 2}}}\`.
  Clicking it sets \`/step\` to 2 in the data model. (The data path key MUST be
  \`target\`, never \`path\` — \`path\` is reserved for read bindings.)
- **Show a live value** (summaries, confirmations): bind a Text's \`text\`
  directly to the path, e.g. \`"text": {"path": "/form/email"}\`. For a
  "Label: value" line, use a Row with a static label Text plus a second Text
  bound to the path.
- **Links**: a Button action \`{"event": {"name": "openUrl", "context": {"url": "https://…"}}}\`.
- **Sending the user's input** (forms, reviews, anything that asks the user
  something): give the surface ONE Button that sends it, with the action
  \`{"event": {"name": "submit", "context": {}}}\` — e.g. a "Send" button at the
  bottom. The whole data model (every bound field) is handed to whoever asked
  for the surface. Put anything that identifies the click in \`context\`.
- **Tabs / multi-step wizards**: use the Tabs component (one entry per tab, each
  with its own \`child\`). Clicking a tab header switches it automatically. To make
  a **"Next"/"Back" button move between tabs**, bind the Tabs' \`activeTab\` to a
  data path and set \`activeTabPath\` to that same path, then give each button a
  setData action pointing at it. Example:
  \`{"id":"wizard","component":"Tabs","activeTab":{"path":"/step"},"activeTabPath":"/step","tabs":[{"title":"Register","child":"t0"},{"title":"Plan","child":"t1"},{"title":"Finish","child":"t2"}]}\`
  and a Next button inside tab 0: \`"action":{"event":{"name":"setData","context":{"target":"/step","value":1}}}\` (Back would use value 0). Each button hardcodes the index of the tab it goes to.
Only "setData", "openUrl" and "submit" action names are handled; do not invent
other action names (they will do nothing).

## Content
- **Text renders markdown** (headings, lists, bold, code, tables) in its default
  variant — put long-form content in one Text rather than splitting it into
  many. The h1..h5 and caption variants are plain text.
- **Media from the user's files**: an Image, Video or AudioPlayer \`url\` may be
  a path in the user's files, e.g. \`"/Videos/film/shot-01.mp4"\` or
  \`"/Pictures/ref.png"\` — BOS loads it. Web URLs work too.

## BOS design constraints
- Dark theme only — assume a dark host background.
- Dense UI: prefer compact spacing over generous whitespace.
- Keep the same surfaceId across iterations of the same design so updates replace it in place.`;
}

/** The model's render-tool arguments — or, when it produced none it could
 *  use, why not. The reason is fed back into the retry prompt, so it must say
 *  what actually went wrong rather than "returned no components". */
type SubagentReply = { args: Record<string, unknown> } | { problem: string };

const NO_RENDER_CALL = "The model did not call the render tool.";

async function invokeSubagent(prompt: string, signal: AbortSignal): Promise<SubagentReply> {
  // The one model call (spec 056): streamed, the configured output budget
  // sent, and a Responses-API provider called through the Responses API.
  const result = await callModel({
    system: prompt,
    messages: [{ id: newMessageId(), role: "user", content: "Generate the UI now." }],
    tools: [{ name: RENDER_TOOL.name, description: RENDER_TOOL.description, parameters: RENDER_TOOL.parameters as Record<string, unknown> }],
    toolChoice: { name: RENDER_TOOL.name },
    signal,
  });
  const call = result.toolCalls.find((c) => c.name === RENDER_TOOL.name);
  if (!call) return { problem: NO_RENDER_CALL };
  const parsed = parseJsonOrUndefined(call.arguments);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { problem: "The model's render-tool arguments were not a valid JSON object." };
  }
  return { args: parsed as Record<string, unknown> };
}

function currentStateBlock(surfaceId: string, components: A2UIComponentSnapshot[]): string {
  return `

## Current surface state
Surface "${surfaceId}" currently contains these components (each shown as its
\`{ id, component, ...props }\`). Apply the requested change by returning ONLY
the components that must change — do NOT re-send unchanged components:
- To CHANGE a component in place, return it with its EXISTING id and the new props.
- To ADD a component, return it with a NEW id AND return its parent with the new
  id inserted into the parent's \`children\` array (or \`child\`).
- To REMOVE a component, return its parent with that child's id omitted from the
  parent's \`children\`/\`child\`. Do not return the removed component itself.

${JSON.stringify(components, null, 2)}`;
}

// Deterministic e2e bypass: when BOS_E2E_SCRIPTED=1 and the description is an
// `@@e2e {"operations":[...]}` directive, return those operations verbatim
// without calling the LLM — the same convention e2e-provider.ts uses for model
// turns. This is what lets Playwright tests push a handcrafted envelope through
// ui_preview_generate deterministically (e.g. the catalog smoke test), now that
// there is no separate raw-operations tool.
const E2E_PREFIX = "@@e2e ";
function scriptedOperations(description: string): Record<string, unknown>[] | null {
  if (process.env.BOS_E2E_SCRIPTED !== "1") return null;
  if (!description.startsWith(E2E_PREFIX)) return null;
  // A malformed directive is a broken TEST — never an empty envelope.
  const parsed = parseJson(description.slice(E2E_PREFIX.length), "@@e2e A2UI directive") as { operations?: unknown };
  return Array.isArray(parsed.operations) ? (parsed.operations as Record<string, unknown>[]) : [];
}

/** The surface id the given operations target (from any op payload carrying
 *  one), so a scripted render resolves to the same surface the ops build. */
function surfaceIdOf(operations: Record<string, unknown>[]): string | undefined {
  for (const op of operations) {
    for (const value of Object.values(op)) {
      if (value && typeof value === "object" && typeof (value as { surfaceId?: unknown }).surfaceId === "string") {
        return (value as { surfaceId: string }).surfaceId;
      }
    }
  }
  return undefined;
}

/** One line per value under `data`, as a JSON pointer and its type — arrays
 *  by length and their first item, strings cut short: the model binds to the
 *  paths and never needs the content itself. */
function describeDataShape(value: unknown, pointer = "", lines: string[] = []): string[] {
  const at = pointer || "/";
  if (Array.isArray(value)) {
    lines.push(`${at}: array of ${value.length}`);
    if (value.length > 0) describeDataShape(value[0], `${pointer}/0`, lines);
  } else if (value && typeof value === "object") {
    if (pointer) lines.push(`${at}: object`);
    for (const [k, v] of Object.entries(value)) describeDataShape(v, `${pointer}/${k}`, lines);
  } else if (typeof value === "string") {
    lines.push(`${at}: string, e.g. ${JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value)}`);
  } else {
    lines.push(`${at}: ${value === null ? "null" : typeof value}`);
  }
  return lines;
}

function dataBlock(data: Record<string, unknown>): string {
  return `

## Data
The surface's data model is ALREADY set to the caller's data — its shape is:
${describeDataShape(data).map((l) => `- ${l}`).join("\n")}
Show this content by binding to these paths with {"path": "/…"} — never restate
or copy it as literal text: the user must see it exactly as written. Repeat a
component over an array with a List whose children are a template bound to the
array. Bind each input to a NEW path of its own (e.g. a comment per item under
\`/comments/<item id>\`), never to a path above.`;
}

async function runGeneration(params: {
  intent: "create" | "update";
  description: string;
  surfaceId: string;
  currentComponents?: A2UIComponentSnapshot[];
  data?: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<A2UIGenerationResult> {
  const { intent, description, surfaceId, currentComponents, data, signal } = params;

  const scripted = scriptedOperations(description);
  if (scripted) {
    const resolved = surfaceIdOf(scripted) ?? surfaceId;
    // The caller's data is bound whoever wrote the layout (FR-108).
    const bound = data ? [...scripted, { version: "v0.9", updateDataModel: { surfaceId: resolved, path: "/", value: data } }] : scripted;
    return { ok: true, surfaceId: resolved, operations: bound };
  }

  const stateBlock = currentComponents?.length ? currentStateBlock(surfaceId, currentComponents) : "";
  const basePrompt = buildSubagentPrompt({
    contextPrompt: `${bosDesignContext()}\n\n## Request\nSurface id: ${surfaceId}\nIntent: ${intent}\n${description}${stateBlock}${data ? dataBlock(data) : ""}`,
  });

  // Own the validate→retry loop (instead of the toolkit's runA2UIGenerationWithRecovery)
  // so validation matches how THIS tool works — see the two adjustments below.
  // Both were causing correct designs to be rejected and retried to exhaustion:
  //   1. A `ui_preview_patch` returns only the CHANGED components (an upsert into
  //      the live surface). Validated alone, that delta spuriously fails `no_root`
  //      and `unresolved_child` (its children live in the un-returned rest of the
  //      tree). So for a patch we validate the delta OVERLAID on the current tree.
  //   2. `validateBindings:false` — at design time the data model is empty, so
  //      every `{path}` binding is legitimately "unresolved"; validating them
  //      false-fails any interactive mockup.
  let prompt = basePrompt;
  let lastErrors: A2UIValidationError[] = [];
  for (let attempt = 1; attempt <= MAX_A2UI_ATTEMPTS; attempt++) {
    const reply = await invokeSubagent(prompt, signal);
    const args = "args" in reply ? reply.args : undefined;
    const returned = Array.isArray(args?.components) ? (args!.components as Record<string, unknown>[]) : [];
    if (returned.length === 0) {
      const message = "problem" in reply ? reply.problem : "The model returned no components.";
      lastErrors = [{ code: "empty_components", path: "components", message }];
      prompt = augmentPromptWithValidationErrors(basePrompt, lastErrors);
      continue;
    }
    const validationSet =
      intent === "update" && currentComponents?.length ? mergeComponentsById(currentComponents, returned) : returned;
    const { valid, errors } = validateA2UIComponents({ components: validationSet, validateBindings: false });
    if (valid) {
      const resolvedSurfaceId = String(args!.surfaceId ?? surfaceId) || surfaceId;
      const operations = assembleOps({
        intent,
        surfaceId: resolvedSurfaceId,
        catalogId: BASIC_CATALOG_ID,
        components: returned,
        // The caller's data, verbatim, when there is any — never the model's
        // retelling of it (FR-108).
        data: data ?? (args!.data as Record<string, unknown>) ?? undefined,
      }) as Record<string, unknown>[];
      return { ok: true, surfaceId: resolvedSurfaceId, operations };
    }
    lastErrors = errors;
    prompt = augmentPromptWithValidationErrors(basePrompt, errors);
  }

  // Surface WHY it failed (was previously swallowed) — the per-attempt
  // validation errors are the real signal for debugging a persistent failure.
  logger().warn("assistant.a2ui", "a2ui generation failed after all attempts", {
    intent,
    surfaceId,
    attempts: MAX_A2UI_ATTEMPTS,
    errorCodes: [...new Set(lastErrors.map((e) => e.code))],
    lastErrors: lastErrors.slice(0, 10).map((e) => ({ code: e.code, path: e.path, message: e.message })),
  });
  return { ok: false, surfaceId, operations: [], error: explainFailure(lastErrors) };
}

// Per-code guidance phrased for the CALLING agent, which writes natural-language
// descriptions (not raw components) — so "add an id" style advice is useless;
// tell it what to change ABOUT THE DESCRIPTION. Only codes that can actually
// surface here are covered (binding validation is disabled; the patch-delta
// false-positives for no_root/unresolved_child are handled by the merge above,
// but a GENUINE dangling reference can still occur, so they're kept).
const FAILURE_HINTS: Partial<Record<A2UIValidationError["code"], string>> = {
  unknown_component:
    "The design asked for a component that doesn't exist. Use ONLY: Text, Row, Column, List, Card, Tabs, Divider, Modal, Button, TextField, CheckBox, ChoicePicker, Slider, DateTimeInput, Image, Icon, Video, AudioPlayer — approximate anything else (e.g. a table = a List of Rows, a chart = Text/'—' placeholders).",
  unresolved_child: "Describe a complete layout — every element you reference (a card, a button, a panel) must also be described so it actually exists.",
  no_root: "Describe a single top-level container (e.g. a Column or Card) that holds everything else.",
  child_cycle: "Keep the layout a simple tree — containers hold elements; an element must not (directly or indirectly) contain itself.",
  missing_required_prop: "Be specific about each element's content — e.g. give every Button a label, every Tabs its tab titles, every field its label.",
  missing_component_type: "Name a concrete component for each element (Text, Button, Card, …) so the generator knows what to build.",
  duplicate_id: "Avoid describing two elements with the same name/role in a way that collides — give each a distinct purpose.",
  empty_components: "The request was too vague or too large to build. Break it into a concrete list of sections and the elements inside each.",
};

/** Turn the exhausted-retry validation errors into an actionable tool result the
 *  calling agent can act on, instead of a dead-end generic message. */
function explainFailure(errors: A2UIValidationError[]): string {
  if (errors.length === 0) {
    return "The UI generator returned nothing usable. Describe the layout more concretely — which containers, fields, and buttons — and try again.";
  }
  // The toolkit's own messages already name the offending component/id; surface
  // a few, deduped, then add the BOS-level hint(s) for the codes seen.
  const seen = new Set<string>();
  const details: string[] = [];
  for (const e of errors) {
    const line = e.message.trim();
    if (line && !seen.has(line)) {
      seen.add(line);
      details.push(line);
    }
    if (details.length >= 4) break;
  }
  const hints: string[] = [];
  const seenCode = new Set<string>();
  for (const e of errors) {
    const hint = FAILURE_HINTS[e.code];
    if (hint && !seenCode.has(e.code)) {
      seenCode.add(e.code);
      hints.push(hint);
    }
  }
  const detailBlock = details.length ? ` Problems found: ${details.join("; ")}.` : "";
  const hintBlock = hints.length ? ` ${hints.join(" ")}` : " Try rephrasing or simplifying the request.";
  return `The UI couldn't be built after ${MAX_A2UI_ATTEMPTS} attempts.${detailBlock}${hintBlock}`;
}

/** Overlay a patch's returned delta on the current tree (by id, delta wins) to
 *  form a self-contained set to validate — so a partial patch's child/root
 *  references resolve. */
function mergeComponentsById(base: A2UIComponentSnapshot[], overlay: Record<string, unknown>[]): Record<string, unknown>[] {
  const byId = new Map<string, Record<string, unknown>>();
  for (const c of base) if (typeof c.id === "string") byId.set(c.id, c);
  for (const c of overlay) if (typeof c.id === "string") byId.set(c.id, c);
  return [...byId.values()];
}

/** Generate a fresh A2UI surface from a natural-language description. */
export function generateA2UI(params: {
  description: string;
  surfaceId?: string;
  /** Content to show, set as the surface's data model verbatim; the model
   *  only binds to it (Workflows US24, FR-108). */
  data?: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<A2UIGenerationResult> {
  return runGeneration({
    intent: "create",
    description: params.description,
    surfaceId: params.surfaceId?.trim() || A2UI_DEFAULT_SURFACE_ID,
    ...(params.data ? { data: params.data } : {}),
    signal: params.signal,
  });
}

/** Patch an already-rendered A2UI surface: the current component snapshot is
 *  supplied so the sub-agent can target real existing ids (add/replace in
 *  place / remove-by-omission) instead of relying on a prose description of
 *  what already exists. */
export function patchA2UI(params: {
  description: string;
  surfaceId?: string;
  currentComponents: A2UIComponentSnapshot[];
  signal: AbortSignal;
}): Promise<A2UIGenerationResult> {
  return runGeneration({
    intent: "update",
    description: params.description,
    surfaceId: params.surfaceId?.trim() || A2UI_DEFAULT_SURFACE_ID,
    currentComponents: params.currentComponents,
    signal: params.signal,
  });
}
