import "server-only";
import { readApp, toManifest } from "@/lib/apps/store";
import { isSafeItemId } from "@/os/item-id";
import type { AppManifest } from "@/os/types";

/** Only the standard page of an installed static app can render Presence. */
export async function resolvePresenceApp(url: string | undefined): Promise<AppManifest | null> {
  const match = url && /^\/apps\/([^/]+)\/?$/.exec(url);
  if (!match || !isSafeItemId(match[1])) return null;
  const app = await readApp(match[1]);
  if (app?.status !== "installed" || app.appUrl) return null;
  return { ...toManifest(app), url: `/apps/${app.id}/` };
}
