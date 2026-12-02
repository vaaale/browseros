// An app asks BOS to show the user an A2UI surface (Workflows US24, FR-102 –
// FR-104; design §34.3): the request, its one judge, and what BOS reads off a
// surface's operations. Framework-free and dependency-free on purpose —
// imported by the iframe SDK (bundled into every app) and by the parent's
// surface broker, so the frame and the parent judge a request with the same
// function, as `parseWindowOpen` (069) does for a window.

import { KEY_RULE_TEXT, MAX_WINDOW_TITLE, WINDOW_KEY_RULE, isObject, plainJsonProblem } from "./window-open";

/** The operations of one surface request, as UTF-8 JSON. */
export const MAX_SURFACE_OPERATIONS_BYTES = 256 * 1024;

/** The request is not one BOS can show — refused by the SDK and the parent alike. */
export class SurfaceOpenRefusedError extends Error {
  override name = "SurfaceOpenRefusedError";
}
/** The user closed the surface window without submitting. */
export class SurfaceClosedError extends Error {
  override name = "SurfaceClosedError";
}
/** A later `surface.open` for the same key took the surface over. */
export class SurfaceReplacedError extends Error {
  override name = "SurfaceReplacedError";
}
/** The app window that asked has closed; nothing would receive a submit. */
export class SurfaceOpenerGoneError extends Error {
  override name = "SurfaceOpenerGoneError";
}

/** What the user is told when the app window that asked has closed — by the
 *  refusal and by the surface window alike. */
export function openerGoneMessage(appName: string): string {
  return `${appName} was closed — open this again from ${appName} to send it`;
}

export interface SurfaceOpenRequest {
  key: string;
  title?: string;
  operations: Record<string, unknown>[];
}

/** What `surface.open` resolves with: the surface's whole data model as the
 *  user left it, and the submitting action's context. */
export interface SurfaceSubmission {
  values: unknown;
  context: Record<string, unknown>;
}

const OPTIONS = ["key", "operations", "title"] as const;

const refuse = (why: string): never => {
  throw new SurfaceOpenRefusedError(`surface.open: ${why}`);
};

/** The request, judged: kept as given, or refused by name. */
export function parseSurfaceOpen(raw: unknown): SurfaceOpenRequest {
  if (!isObject(raw)) return refuse("the request must be an object { key, operations, title? }");
  for (const option of Object.keys(raw)) {
    if (!(OPTIONS as readonly string[]).includes(option)) refuse(`unknown option "${option}" — the options are ${OPTIONS.join(", ")}`);
  }
  const { key, operations, title } = raw;
  if (typeof key !== "string") return refuse(`key is required — ${KEY_RULE_TEXT}`);
  if (!WINDOW_KEY_RULE.test(key)) refuse(`key ${JSON.stringify(key)} is not a window key — ${KEY_RULE_TEXT}`);

  if (!Array.isArray(operations) || operations.length === 0) return refuse("operations must be a non-empty array of A2UI operations");
  operations.forEach((op, i) => {
    if (!isObject(op)) refuse(`operations[${i}] must be an object`);
  });
  const problem = plainJsonProblem(operations, "operations");
  if (problem) refuse(`${problem} — operations must be plain JSON`);
  const bytes = new TextEncoder().encode(JSON.stringify(operations)).length;
  if (bytes > MAX_SURFACE_OPERATIONS_BYTES) refuse(`operations are ${bytes} bytes of JSON — at most ${MAX_SURFACE_OPERATIONS_BYTES}`);
  const ops = operations as Record<string, unknown>[];
  if (surfaceIdOf(ops) === undefined) refuse("operations have no createSurface — there is no surface to show");

  const req: SurfaceOpenRequest = { key, operations: ops };
  if (title !== undefined) {
    if (typeof title !== "string") return refuse("title must be a string");
    if (title.length > MAX_WINDOW_TITLE) refuse(`title is ${title.length} characters — at most ${MAX_WINDOW_TITLE}`);
    req.title = title;
  }
  return req;
}

/** The id of the surface the operations' `createSurface` makes, if any. */
export function surfaceIdOf(operations: Record<string, unknown>[]): string | undefined {
  for (const op of operations) {
    const create = op.createSurface;
    if (isObject(create) && typeof create.surfaceId === "string") return create.surfaceId;
  }
  return undefined;
}

/** True when a component the user can see — one reachable from the
 *  surface's `root` — carries a `submit` action: the surface has its own way to
 *  send; otherwise the host offers one (design §34.5). A Send defined but never
 *  placed in the layout does not count: it is never drawn. */
export function hasSubmitAction(operations: Record<string, unknown>[]): boolean {
  const byId = new Map<string, Record<string, unknown>>();
  for (const op of operations) {
    const update = op.updateComponents;
    if (!isObject(update) || !Array.isArray(update.components)) continue;
    for (const c of update.components) if (isObject(c) && typeof c.id === "string") byId.set(c.id, c);
  }
  const isSubmit = (c: Record<string, unknown>) => {
    const event = isObject(c.action) ? c.action.event : undefined;
    return isObject(event) && event.name === "submit";
  };
  /** Every component id a value names — a child, children, a tab's child, a
   *  modal's trigger and content, a list template's componentId — whatever
   *  the prop is called. */
  const named = (v: unknown, out: string[]): string[] => {
    if (typeof v === "string") {
      if (byId.has(v)) out.push(v);
    } else if (Array.isArray(v)) v.forEach((item) => named(item, out));
    else if (isObject(v)) Object.values(v).forEach((item) => named(item, out));
    return out;
  };
  const seen = new Set<string>();
  const queue = byId.has("root") ? ["root"] : [];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const c = byId.get(id)!;
    if (isSubmit(c)) return true;
    // Its props, less its own id, its type and its action's context.
    const props = Object.entries(c).filter(([k]) => k !== "id" && k !== "component" && k !== "action").map(([, v]) => v);
    queue.push(...named(props, []));
  }
  return false;
}
