import "server-only";
import path from "path";
import { dataDir } from "./data-dir";
import { writeFileAtomic } from "./atomic-write";
import { readJsonFile } from "./json-file";
import type { OSSettings } from "./types";
import { DEFAULT_WALLPAPER } from "./wallpapers";

// Resolved per call — never at module load (see bos-lint/no-module-scope-data-path).
const settingsFile = () => path.join(dataDir(), "settings.json");

export const DEFAULT_SETTINGS: OSSettings = {
  wallpaper: DEFAULT_WALLPAPER,
  wallpaperFit: "cover",
  accent: "#5b8cff",
  theme: "dark",
  chatFont: "system",
  chatFontSize: 15,
  // 040: the entire persistence migration for the appearance fields.
  // getSettings() is `{ ...DEFAULT_SETTINGS, ...parsed }`, so settings.json
  // written before this feature gains them on the next read, at values that
  // reproduce the pre-040 chrome exactly.
  uiOpacity: 100,
  // Frosted glass is ON by default at the baseline 12px radius: that is exactly
  // the `backdrop-blur-md` the window chrome has always had, so the default
  // render is unchanged (SC-005) while the toggle genuinely gates the effect
  // (design.md rev 3 — "off" used to fall back to 12px, making it inert).
  frostedGlass: true,
  frostedGlassBlur: 12,
};

/** The saved settings over the defaults; the defaults alone when nothing is
 *  saved yet. A damaged settings.json THROWS — read as defaults, the next
 *  updateSettings would write the defaults over the user's appearance. */
export async function getSettings(): Promise<OSSettings> {
  const saved = (await readJsonFile(settingsFile(), "appearance settings file settings.json")) as Partial<OSSettings> | undefined;
  return saved === undefined ? DEFAULT_SETTINGS : { ...DEFAULT_SETTINGS, ...saved };
}

export async function updateSettings(patch: Partial<OSSettings>): Promise<OSSettings> {
  const next = { ...(await getSettings()), ...patch };
  await writeFileAtomic(settingsFile(), JSON.stringify(next, null, 2));
  return next;
}
