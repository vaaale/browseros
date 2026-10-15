# Settings → Appearance

Customize how the desktop looks.

---

## Fields

- **Wallpaper** — accepts any of:
  - a **preset** id (a built‑in gradient),
  - an **image URL**, or
  - a **path to an image in your files** (the VFS), e.g.
    `/Pictures/sunset.jpg`.
- **Fit** — how an image wallpaper fills the screen:
  - **cover** — fill the screen, cropping as needed.
  - **contain** — fit the whole image, possibly with letterboxing.
- **Accent color** — the highlight color used across the UI (a hex value like
  `#5b8cff`).
- **UI transparency** — how see‑through the window chrome is over the wallpaper.
- **Frosted glass** — whether the wallpaper behind that chrome is blurred, and by
  how much. On by default, at 12 px.

---

## Uploading your own image

Under the wallpaper presets there is an **Upload image** area. Either click it to
pick a file, or drag an image straight onto it — both do the same thing:

1. The image is saved into your files under **`/Pictures/wallpapers/`**, so you
   can see, move, rename or delete it later in the [Files](../apps/files.md) app.
2. The wallpaper switches to it immediately, on the desktop and in the tab's live
   preview, and it stays your wallpaper across restarts.

Limits: **PNG, JPEG or WebP**, up to **10 MB**. Anything else is refused with a
message right under the upload area and nothing is saved.

An uploaded image behaves like any other image wallpaper — the **Fit** setting
applies to it, and picking a built‑in gradient afterwards simply switches away
from it. The file itself is never deleted for you, and uploading a second image
with the same name never overwrites the first.

---

## Setting a wallpaper from your files

You can also set a wallpaper directly from the [Files](../apps/files.md) app: open
an image and choose **Set as wallpaper**. That updates this setting for you.

---

## UI transparency

The **UI transparency** slider decides how much of the wallpaper shows through
your windows.

- **100%** (the default) is fully opaque — exactly how BrowserOS looked before
  this control existed. If you never touch the slider, nothing changes.
- Lower values let the wallpaper through the window's title bar and body.
- The slider stops at a built‑in **readability floor**: even at 0 the chrome keeps
  enough of its own colour for text on it to stay legible.

In this version the setting applies to **windows** — their title bar and body.
The top bar, the dock and the desktop icons are unaffected for now. Apps that
paint their own solid background (most of the built‑in apps do) stay solid inside
their window; the window frame around them still follows the slider.

---

## Frosted glass

**Frosted glass** is a separate switch, with its own blur‑radius slider (0–24 px)
that appears once it is on. It decides whether the wallpaper you see through the
chrome looks **sharp** or **frosted**.

It starts **on, at 12 px** — which is precisely the blur BrowserOS windows have
always had, so leaving it alone changes nothing. Switching it **off** removes the
blur completely: whatever shows through your windows then shows through sharp.

The two controls compose:

| Transparency | Frosted glass | What you see |
| --- | --- | --- |
| 100% | on (the default) | today's look — solid chrome |
| 100% | off | still solid: there is nothing to see through either way, so turning the blur off changes nothing visible |
| 70% | on | the wallpaper shows through the chrome, blurred |
| 70% | off | the wallpaper shows through the chrome, sharp |

Both settings — and the blur radius — are saved and restored when you restart.

---

## Live preview

The bottom of the tab shows a **live preview**: the current wallpaper with a
sample piece of window chrome on top of it, drawn exactly the way real windows
are. It updates as you move the sliders, so you can judge a setting before you go
looking at your windows.

---

## Asking the assistant

Since Appearance is a configuration namespace, the assistant can change it too:

> "Set the wallpaper to /Pictures/forest.jpg and make the accent green."

> "Make the UI 70% opaque and turn on frosted glass."

(Uploading a file is the one thing that needs you: the assistant can point the
wallpaper at an image that is already in your files, but it cannot reach into
your computer to pick one.)
