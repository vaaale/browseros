# OS shell: settings & wallpaper

## OS settings (`src/os/settings.ts`)

`OSSettings` (`src/os/types.ts`):

```ts
interface OSSettings {
  wallpaper: string;                 // preset id, image URL, or VFS path
  wallpaperFit: "cover" | "contain";
  accent: string;                    // hex
  theme: "dark" | "light";
  uiOpacity: number;                 // 0-100, 100 = fully opaque (default)
  frostedGlass: boolean;             // blur the wallpaper behind the chrome (default true)
  frostedGlassBlur: number;          // px, 0-24, default 12
}
```

Stored at `data/settings.json`. `getSettings()` / `updateSettings(patch)` are
server‑only. Reached from the client via `/api/settings` (GET, PATCH) and the
`settingsClient` helper in `src/lib/os-client.ts`.

The OS store also keeps `settings` for live UI; `applySettings(patch)` updates the
store, and you persist separately with `settingsClient.patch(...)`. The
[Appearance config tab](../configuration/configuration-system.md) (`appearance`
namespace) `load`/`save` delegate to `getSettings`/`updateSettings`, so changing
appearance via the config API or the assistant goes through the same store.

---

## Deep links into Settings (068)

Settings opens at a page when its window's params carry `link`
(`SettingsLinkRequest`: `{ tab, section?, item?, seq }`, `src/os/settings-link.ts`)
— today from an app's `__bos.settings.open`, after the server judged the link
(`checkSettingsLink`, `src/lib/config/settings-link.ts`; see the
[Apps guide](../guides/apps.md)). Settings is a singleton, so an open window
comes forward and takes the new params (`launch` in `os-store.ts`). A namespace
another tab draws (`drawnIn` — an item's voice-engine panel, drawn only in
Settings → Voice, 066 FR-020) is not in the sidebar, and the judge answers a link to
it with the tab that draws it.

- **`seq`** grows with every open; each level acts on a new one — React's
  "adjust state when a prop changes", during render: `SettingsApp` selects the
  nav entry (`link.tab`, a config namespace) and re-reads `/api/config`;
  `AgentsTab` switches to its Agents sub-tab; `AssistantTab` selects the agent
  (`link.item`) over its default; `AgentDetails` is re-keyed on the seq and opens
  at `link.section`.
- **What a tab may be opened at** is its schema's `link`
  (`ConfigSchema.link: { sections?, item? }`); only Settings → Agents declares
  one (an agent, at `instructions | skills | tools | mcp`).
- **The tint** is BOS's one "you were sent here" look, shared with Build
  Studio's artifact highlight (`DEEP_LINK_HIGHLIGHT`,
  `src/components/ui/deep-link-highlight.ts`) plus `py-2`, on a
  `data-testid="settings-focus"` wrapper around the section's hint and grid —
  scrolled to the centre once, cleared only by a click inside it.

---

## Wallpapers (`src/os/wallpapers.ts`)

Holds the built‑in gradient **presets** and `wallpaperToCss(settings)`, which turns
a `wallpaper` value into a CSS background:

- a **preset id** → its gradient,
- an **http(s) URL** → an image background,
- a **VFS path** → served via `/api/fs/raw?path=…`.

`wallpaperFit` maps to `background-size: cover|contain`.

The Files app can set a wallpaper directly (`applySettings({ wallpaper })` +
`settingsClient.patch`). See the user page
[Appearance](../../usage/settings/appearance.md).

---

## Window chrome appearance (`src/os/chrome.ts`)

`chromeBackground(settings)` is the **single source of truth** for how the window
chrome is painted — the readability floor, the per‑surface alpha the UI
transparency slider produces, and the frosted‑glass blur. `Window.tsx` and the
Appearance tab's live preview both call it; nothing re‑derives the math (040
ADR‑2). It is a pure function of three fields, so it is unit‑tested directly:
`tests/os/chrome-background.test.ts`.

```ts
chromeBackground({ uiOpacity, frostedGlass, frostedGlassBlur })
// -> { background, contentBackground, backdropFilter }
```

- `alpha = CHROME_OPACITY_FLOOR + (nativeAlpha - CHROME_OPACITY_FLOOR) * uiOpacity/100`,
  where `nativeAlpha` is the surface's **pre‑040** alpha — `0.95` for the
  container/title bar (`bg-[#15171e]/95`), `1` for the content area
  (`bg-[#0f1117]`). At `uiOpacity: 100` each surface lands back on its own
  original value, which is what makes the default a genuine no‑op (FR‑013); at
  `0` both land exactly on the floor (`0.45`), so chrome text stays legible.
- `backdropFilter` is a **true on/off gate**. Frosted glass **on** →
  `blur(<frostedGlassBlur>px)`, the slider owning the radius (0–24 px, and a
  radius of `0` drops the filter rather than emitting a no‑op compositing
  layer); Frosted glass **off** → `undefined`, i.e. **no backdrop blur at all**.
  The default is **on at `BASELINE_CHROME_BLUR` (12 px)**, which is exactly the
  `backdrop-blur-md` the window always had — that is what keeps the default a
  no‑op (FR‑013) *while* the toggle does something. An earlier revision let
  "off" fall back to 12 px, which made off and on‑at‑default identical pixels
  and the switch inert (design rev 3); `BASELINE_CHROME_BLUR` is the **default
  radius**, never an off‑state fallback.
- In `Window.tsx` the **container** carries only the blur; the **title bar** and
  the **content area** carry the backgrounds. Painting the container too would
  stack a second translucent layer beneath the content area, and two 80%‑opaque
  layers composite to ~96% — i.e. the transparency setting would barely show.
  The title bar's `bg-white/5` therefore travels inside `background` as its own
  layer, because an inline `background` beats the class.
- `WALLPAPER_DIR` (`/Pictures/wallpapers`) lives here too: the Appearance tab's
  upload posts to the ordinary `POST /api/fs/upload` (via `fsClient.upload`) and
  stores **the path the server returns**, which is collision‑safe. There is no
  wallpaper‑specific endpoint.

v1 covers window chrome only — the top bar, dock and panels are untouched (ADR‑3).
