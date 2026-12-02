// An app opens a window of ITSELF (069): the request, its one judge, and the
// window's launch state as its frame carries it. Framework-free and
// dependency-free on purpose (types only) — imported by the OS store, the parent's broker
// and the iframe SDK (bundled into every app), so the frame and the parent
// judge a request with the same function.

import type { WindowInstance } from "./types";

/** A window key: 1–32 characters of a-z, 0-9 and "-", starting with a letter or digit (FR-002). */
export const WINDOW_KEY_RULE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** At most this many keyed windows of one app open at once (FR-010, Q-3). */
export const MAX_KEYED_WINDOWS = 4;
/** The params of a window, as UTF-8 JSON (FR-006). */
export const MAX_WINDOW_PARAMS_BYTES = 16 * 1024;
/** A window's title (FR-007). */
export const MAX_WINDOW_TITLE = 200;

export class WindowOpenRefusedError extends Error {
  override name = "WindowOpenRefusedError";
}

export interface WindowOpenRequest {
  key: string;
  params: Record<string, unknown>;
  title?: string;
  size?: { width: number; height: number };
}

/** A keyed window's launch state: what its frame knows (design ADR-5). */
export interface WindowLaunch {
  key: string;
  /** 1 when the window opened, one more for every reuse. */
  seq: number;
  params: Record<string, unknown>;
}

const OPTIONS = ["key", "params", "title", "size"] as const;
const APP_OPTIONS = new Set(["app", "appId", "appID"]);
/** The window-key rule in words, for a refusal. */
export const KEY_RULE_TEXT = '1–32 characters of a-z, 0-9 and "-", starting with a letter or digit';
const PLAIN_JSON =
  "params must be plain JSON (strings, numbers, booleans, null, arrays and objects): a window is told what to show, and fetches it itself";

const refuse = (why: string): never => {
  throw new WindowOpenRefusedError(`window.open: ${why}`);
};

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What a value is, in words, for a refusal. */
function kind(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  if (typeof v === "object") {
    const tag = Object.prototype.toString.call(v).slice(8, -1);
    return /^[AEIO]/.test(tag) ? `an ${tag}` : `a ${tag}`;
  }
  if (typeof v === "number") return Number.isNaN(v) ? "NaN" : v > 0 ? "Infinity" : "-Infinity";
  if (typeof v === "undefined") return "undefined";
  return `a ${typeof v}`;
}

/** A plain object: made by `{}` or JSON, or with no prototype at all — in
 *  any realm (a frame's object is another realm's until it is cloned). */
export function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v) as object | null;
  return proto === null || (Object.getPrototypeOf(proto) === null && Object.prototype.toString.call(v) === "[object Object]");
}

/** Why `v` is not plain JSON — naming where, e.g. `params.a is a Date` — or
 *  null when every value under it is one JSON keeps as it is. Shared by every
 *  judge of a frame's request (069 `window.open`, US24 `surface.open`); each
 *  names its own call and rule around it. `stack`: the objects above `v`,
 *  with their paths (a cycle). */
export function plainJsonProblem(v: unknown, path: string, stack: Map<object, string> = new Map()): string | null {
  if (v === null || typeof v === "string" || typeof v === "boolean") return null;
  if (typeof v === "number") return Number.isFinite(v) ? null : `${path} is ${kind(v)}`;
  if (typeof v !== "object") return `${path} is ${kind(v)}`;
  const obj = v as object;
  const seen = stack.get(obj);
  if (seen !== undefined) return `${path} refers back to ${seen}`;
  if (!Array.isArray(obj) && !isPlainObject(obj)) return `${path} is ${kind(obj)}`;
  stack.set(obj, path);
  const entries: [string, unknown][] = Array.isArray(obj) ? obj.map((item, i) => [`${path}[${i}]`, item]) : Object.entries(obj).map(([k, item]) => [`${path}.${k}`, item]);
  for (const [at, item] of entries) {
    const problem = plainJsonProblem(item, at, stack);
    if (problem) return problem;
  }
  stack.delete(obj);
  return null;
}

const isPositive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** The request, judged: normalised, or refused by name (FR-008). The frame
 *  calls it before posting and the parent again before opening. */
export function parseWindowOpen(raw: unknown): WindowOpenRequest {
  if (!isObject(raw)) return refuse("the request must be an object { key, params?, title?, size? }");
  for (const option of Object.keys(raw)) {
    if ((OPTIONS as readonly string[]).includes(option)) continue;
    refuse(`unknown option "${option}" (${OPTIONS.join(", ")})${APP_OPTIONS.has(option) ? " — an app opens only windows of itself" : ""}`);
  }
  const { key, params, title, size } = raw;
  if (typeof key !== "string") return refuse(`key is required — ${KEY_RULE_TEXT}`);
  if (!WINDOW_KEY_RULE.test(key)) refuse(`key ${JSON.stringify(key)} is not a window key — ${KEY_RULE_TEXT}`);

  let checked: Record<string, unknown> = {};
  if (params !== undefined) {
    if (!isObject(params) || !isPlainObject(params)) return refuse(`params must be a JSON object, not ${kind(params)}`);
    const problem = plainJsonProblem(params, "params");
    if (problem) refuse(`${problem} — ${PLAIN_JSON}`);
    const bytes = new TextEncoder().encode(JSON.stringify(params)).length;
    if (bytes > MAX_WINDOW_PARAMS_BYTES) refuse(`params are ${bytes.toLocaleString("en-US")} bytes as JSON — at most ${MAX_WINDOW_PARAMS_BYTES.toLocaleString("en-US")}`);
    checked = params;
  }

  const req: WindowOpenRequest = { key, params: checked };
  if (title !== undefined) {
    if (typeof title !== "string") return refuse("title must be a string");
    if (title.length > MAX_WINDOW_TITLE) refuse(`title is ${title.length} characters — at most ${MAX_WINDOW_TITLE}`);
    req.title = title;
  }
  if (size !== undefined) {
    if (!isObject(size) || !isPositive(size.width) || !isPositive(size.height)) return refuse("size must be { width, height }, two positive numbers");
    req.size = { width: size.width, height: size.height };
  }
  return req;
}

/** Marks a frame's `window.name` as BOS's launch state for a keyed window. */
const NAME_PREFIX = "__bos_window:";

/** The frame's `window.name` for a keyed window (design ADR-5). */
export function encodeWindowName(launch: WindowLaunch): string {
  return NAME_PREFIX + JSON.stringify({ key: launch.key, seq: launch.seq, params: launch.params });
}

/** A keyed window's launch state from its frame's `window.name`; null when the
 *  name is not BOS's (an unkeyed window has none). A name that is BOS's but
 *  damaged is an error naming it — never "no key". */
export function decodeWindowName(name: unknown): WindowLaunch | null {
  if (typeof name !== "string" || !name.startsWith(NAME_PREFIX)) return null;
  const damaged = (why: string): never => {
    throw new Error(`window.name holds a damaged launch state: ${why} — BOS keeps a keyed window's launch state there; an app must not set window.name`);
  };
  let value: unknown;
  try {
    value = JSON.parse(name.slice(NAME_PREFIX.length));
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return damaged(err.message);
  }
  if (!isObject(value)) return damaged("not an object");
  const { key, seq, params } = value;
  if (typeof key !== "string" || !WINDOW_KEY_RULE.test(key)) return damaged(`key ${JSON.stringify(key)}`);
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) return damaged(`seq ${JSON.stringify(seq)}`);
  if (!isObject(params)) return damaged("params is not an object");
  return { key, seq, params };
}

/** A window's launch state, as its frame is told it — or undefined for a
 *  window the user or BOS opened (no key). */
export function launchOf(win: Pick<WindowInstance, "key" | "appParams" | "appParamsSeq">): WindowLaunch | undefined {
  if (!win.key) return undefined;
  return { key: win.key, seq: win.appParamsSeq ?? 1, params: win.appParams ?? {} };
}
