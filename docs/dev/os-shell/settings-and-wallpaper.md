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
