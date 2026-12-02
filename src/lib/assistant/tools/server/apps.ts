import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, schema, p } from "./util";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";

// The app tools that need no browser, as SERVER tools (071).
//
// `app_build` and `app_list` were frontend tools, and `headlessGate` drops every
// frontend tool from a headless run — so self-heal, which runs headless and
// delivers an app fix through `app_build`, could never call it (FR-041). Under
// the Supervisor neither needs a browser: `app_build` always builds onto a
// feature branch, where the client registered nothing anyway. (In standalone
// dev, a freshly built app appears in the dock after a reload.)

export function appTools(): Record<string, AssistantTool> {
  return {
    app_build: serverTool(
      "app_build",
      "Install a multi-facet marketplace ITEM (not just an app) that a Claude developer sub-agent authored into a staging directory — an app (TypeScript/TSX, may import React), a background service, or both together. The staging directory root IS the item root: put an app under dir/app/ (e.g. dir/app/src/main.tsx), a background service under dir/services/ (service.json + entry script — see the service-daemon item model), any default config under dir/config/, and the item's OWN documentation under dir/docs/ — two audience subfolders, 'usage' and 'dev', each holding one folder named after the app (e.g. dir/docs/usage/<Name>/*.md, dir/docs/dev/<Name>/*.md — inside the item, not BOS's source docs), which BOS's Docs app shows once the item is installed. First delegate to the developer (contentOnly) to WRITE that layout into a fresh staging dir inside its own working directory; then call app_build with the item name and the ABSOLUTE path that run reported. app_build reads only a developer run's working directory — any other path is refused. It lands in the marketplace the active feature branch is tied to. A services-only item (no app/ at all) is valid — nothing needs to be 'an app' for this tool to install it. REBUILDING an already-installed item: call app_list first to find its real id (an item's id is fixed at creation and does NOT track renames of its display name), then pass that id here — omitting id when one already exists for this item creates a second, separate, never-the-one-that's-installed item instead of updating it.",
      schema(
        {
          name: p.str("The item's display name."),
          dir: p.str("The ABSOLUTE path the developer run reported — inside its own working directory."),
          entry: p.str("App build entry relative to app/ (default src/main.tsx or src/main.ts)."),
          icon: p.str("A lucide icon name, only to set or change the app's icon."),
          id: p.str("The item's existing id (from app_list) when rebuilding/updating an already-installed item. Omit only when creating a brand-new item — defaults to a slug of `name`, which will NOT match an existing item whose id was set from a different (e.g. earlier or renamed) name."),
        },
        ["name", "dir"],
      ),
      async (input, ctx) => {
        const { buildItemFromDir } = await import("@/lib/apps/build-item");
        const branch = ctx.conversationId ? await getConversationActiveFeatureBranch(ctx.conversationId) : undefined;
        const res = await buildItemFromDir(
          {
            name: String(input.name ?? ""),
            dir: String(input.dir ?? ""),
            ...(typeof input.entry === "string" ? { entry: input.entry } : {}),
            ...(typeof input.icon === "string" ? { icon: input.icon } : {}),
            ...(typeof input.id === "string" ? { id: input.id } : {}),
          },
          branch,
        );
        const built: string[] = [];
        if (res.app) built.push(`app "${res.app.name}"`);
        if (res.service) built.push(`service "${res.service.name}"`);
        if (!built.length) built.push(`item "${String(input.name ?? "")}"`);
        return res.branch
          ? `Built ${built.join(" + ")} on ${res.branch}. Not running in this version — build that branch and open its Preview to try it, then promote to make it live.`
          : `Built and installed ${built.join(" + ")}. Reload the desktop to see a new app in the dock.`;
      },
    ),
    app_list: serverTool(
      "app_list",
      "List apps that were installed at runtime (not built-in) — each with the marketplace it comes from — and the user's own marketplaces (id and name), which is where a new app can go and what app_move can move an app to.",
      schema({}, []),
      async () => {
        const { listInstalledApps } = await import("@/lib/apps/store");
        const { marketplaceChoices } = await import("@/lib/marketplace/writable");
        const apps = await listInstalledApps();
        return JSON.stringify({
          apps: apps.map((a) => ({ id: a.id, name: a.name, status: a.status ?? "installed", ...(a.marketplaceId ? { marketplace: a.marketplaceId } : {}) })),
          marketplaces: (await marketplaceChoices()).map(({ id, label }) => ({ id, name: label })),
        });
      },
    ),
  };
}
