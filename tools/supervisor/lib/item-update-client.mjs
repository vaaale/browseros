import { git } from "./gitutil.mjs";
import { state } from "./state.mjs";
import { slog } from "./log.mjs";

// The Supervisor moves canonical repositories that HOST installed items —
// promote merges a feature branch's marketplace work, and fast-forwards the
// coupled bases first — in its own process, and base is already running: it
// loaded the items' plugins at its boot, from the checkout as it was. Inside
// base every move of such a repository goes through the item update
// (src/system/items/update.ts); a move made here is announced to it, and base
// runs the after-move half (POST /api/items/update — the repository by its
// GitFS id, never a path — a marketplace's GitFS id is its folder name, 071).
// Of the coupled repositories only the user's marketplaces can host one: an
// item is installed from one of them or from a registered marketplace clone
// (src/system/items/installed.ts, deriveItemOrigin), and no registered clone
// is ever coupled. A spec store or a project repository is not announced —
// for a project, its coupled id is not even a GitFS id base would know.
//
// BASE NOT RUNNING ⇒ NOTHING TO TELL: it loads every plugin from disk when it
// starts. A request to a base that IS up and fails is a warning on the
// promote — the items run their old code until base restarts.

/** Tell base about every repository whose checkout moved since `heads` (repo
 *  id → the commit its checkout was at, taken before anything moved it). What
 *  base could not do — new code that failed to load, an agent the user
 *  edited — comes back in `warnings`, naming the repository. */
export async function announceMovedItems(repos, heads, warnings, { branch } = {}) {
  for (const repo of repos.filter((r) => r.kind === "marketplace")) {
    const from = heads.get(repo.id);
    if (!from || (await git(["rev-parse", "HEAD"], repo.root)) === from) continue;
    if (!state.base || state.base.state !== "ready" || !state.base.port) {
      slog("info", "promote", `${repo.id}: moved while base is not running — it loads the items' new code when it starts`, { branch });
      continue;
    }
    try {
      const res = await fetch(`http://127.0.0.1:${state.base.port}/api/items/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filesystem: repo.id, from }),
      });
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch (e) {
        throw new Error(`base answered HTTP ${res.status} with no readable result (${e?.message || e})`, { cause: e });
      }
      if (!res.ok || body?.error) {
        throw new Error(typeof body?.error === "string" ? body.error : body?.error?.message || `HTTP ${res.status}`);
      }
      if (body.reloaded?.length) slog("info", "promote", `${repo.id}: base reloaded ${body.reloaded.join(", ")}`, { branch });
      if (body.message) warnings.push(`${repo.id}: ${body.message}`);
    } catch (e) {
      const msg = `${repo.id}: base could not run the new code of the items it installed from here — they run the old code until BrowserOS restarts: ${e?.message || e}`;
      slog("warn", "promote", msg, { branch });
      warnings.push(msg);
    }
  }
}
