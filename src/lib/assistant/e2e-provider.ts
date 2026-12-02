import "server-only";
import type { StreamTurn, TurnResult } from "./agent-loop";
import { parseJson } from "@/os/json-file";

// Test-only scripted provider (Milestone E). Enabled ONLY when
// BOS_E2E_SCRIPTED=1 AND the task text contains a line beginning with an
// `@@e2e ` directive carrying a JSON script. This lets browser e2e tests drive the server-owned
// run deterministically (the model call is server-side and can't be intercepted
// from the page, unlike the retired CopilotKit path). No effect in production.
//
// Directive: a line beginning `@@e2e ` carrying a JSON script —
//   `@@e2e {"turns":[{ "text": "...", "deltas": 6, "delayMs": 80,
//   "tools":[{"name":"bos_app_list","args":{}}] }, ...]}`
// Each turn streams `text` as `deltas` chunks with `delayMs` between them
// (abortable), then returns its tool calls. Turns are consumed across loop
// steps in order.
//
// Three options exist for spec 064's message alternatives, whose Regenerate
// starts every run from the SAME user message (so the same script):
//   - `tagRun: true` — append the run id (all of it: its first characters are
//     a timestamp, shared by runs minutes apart), so two regenerates of one
//     script are told apart;
//   - `error: "…"` — fail the turn with that text after what it streamed, as
//     a provider failure (the error card);
//   - script-level `runs: [[turn, …], …]` — the n-th scripted run in a
//     conversation plays `runs[n-1]`, and `turns` once the list is exhausted.

interface ScriptTurn {
  text?: string;
  deltas?: number;
  delayMs?: number;
  tools?: { name: string; args?: unknown }[];
  /** Append the content of the LAST user message in the model's context to this
   *  turn's text. The script is chosen from the message that STARTED the run, so
   *  without this a scripted run cannot react to anything that arrived later —
   *  which is exactly what a steering test has to observe (049 SC-003: a later
   *  step reflects the correction). Echoing the context back is the smallest
   *  thing that makes "did the next model turn actually see it?" assertable from
   *  the transcript. */
  echoUser?: boolean;
  /** Append ` [<the run id>]` to the text (064). */
  tagRun?: boolean;
  /** Fail the turn with this text after streaming its text (064). */
  error?: string;
}

interface Script {
  turns?: ScriptTurn[];
  /** Per scripted run in a conversation: `runs[n-1]` for the n-th (064). */
  runs?: ScriptTurn[][];
}

const PREFIX = "@@e2e ";

function parseScript(message: string): Script | null {
  if (process.env.BOS_E2E_SCRIPTED !== "1") return null;
  // The directive may be the whole message (an assistant-chat test types it) OR
  // any line of it. The second form is what lets a test drive a task the SERVER
  // composed — the GitLab triage dispatcher, say, wraps the issue's own text in
  // a context block, so the directive is never at offset zero. Matching per
  // line only widens what can be scripted; a message with no such line behaves
  // exactly as before and falls through to the real provider.
  const line = message.split("\n").find((l) => l.startsWith(PREFIX));
  if (line === undefined) return null;
  // A directive that is not valid JSON is a broken TEST. Returning null here
  // used to fall through to the REAL provider — a billable model call from a
  // test that only meant to script one. Fail it instead.
  const parsed = parseJson(line.slice(PREFIX.length), "@@e2e script directive") as Script;
  const turns = Array.isArray(parsed.turns) ? parsed.turns : undefined;
  const runs = Array.isArray(parsed.runs) ? parsed.runs : undefined;
  return turns || runs ? { turns, runs } : null;
}

/** How many scripted runs each conversation has started, in this process —
 *  what `runs` is indexed by. On globalThis for the reason every per-process
 *  registry here is: route handlers and instrumentation are separate module
 *  graphs. */
function scriptedRunsSoFar(): Map<string, number> {
  const g = globalThis as Record<string, unknown>;
  if (!g.__bosE2eScriptedRuns) g.__bosE2eScriptedRuns = new Map<string, number>();
  return g.__bosE2eScriptedRuns as Map<string, number>;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Returns a scripted StreamTurn when the run is an e2e-scripted one, else null
 *  (the caller falls back to the real provider). */
export function e2eScriptedTurn(message: string): StreamTurn | null {
  const script = parseScript(message);
  if (!script) return null;
  let turns: ScriptTurn[] | undefined;
  let i = 0;
  return async (opts): Promise<TurnResult> => {
    if (!turns) {
      // The run's first model turn decides which of the script's runs it is.
      const counts = scriptedRunsSoFar();
      const n = counts.get(opts.conversationId) ?? 0;
      counts.set(opts.conversationId, n + 1);
      turns = script.runs?.[n] ?? script.turns ?? [];
    }
    const turn = turns[i++] ?? { text: "(e2e script exhausted)" };
    let text = turn.text ?? "";
    if (turn.echoUser) {
      const lastUser = [...opts.messages].reverse().find((m) => m.role === "user");
      text = `${text}[saw: ${lastUser?.content ?? ""}]`;
    }
    if (turn.tagRun) text = `${text} [${opts.runId}]`;
    const deltas = Math.max(1, turn.deltas ?? 1);
    const chunk = Math.ceil(text.length / deltas) || text.length;
    for (let p = 0; p < text.length; p += chunk) {
      if (opts.signal.aborted) throw new Error("aborted");
      opts.onDelta({ kind: "text", messageId: opts.messageId, delta: text.slice(p, p + chunk) });
      if (turn.delayMs) await sleepAbortable(turn.delayMs, opts.signal);
    }
    if (opts.signal.aborted) throw new Error("aborted");
    if (turn.error) throw new Error(turn.error);
    return {
      text,
      toolCalls: (turn.tools ?? []).map((t, idx) => ({
        id: `e2e-${opts.messageId}-${idx}`,
        name: t.name,
        arguments: JSON.stringify(t.args ?? {}),
      })),
    };
  };
}
