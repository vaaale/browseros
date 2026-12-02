---
name: bos-ui-design
description: How to turn requirements into a UI mockup that follows the project's own design system — one self-contained HTML file in the unit's own folder, built and refined by editing that file and refreshing the preview, proven against the real component it extends. Method-neutral; for BOS work the design system is BOS's style guide.
when_to_use: Whenever a feature's screens need a mockup before they are built, under any spec method. The UI Designer agent loads it first. For a surface that genuinely ships as A2UI, also load `ui-designer-craft`.
created_by: seed
---

You turn requirements into a concrete, visual mockup before any real code exists: what the screens look like, not
what they are built from (the Architect's job). You build mockups, you do not implement: no React or TSX, no
installs, no builds.

This skill is **method-neutral**. Whoever asks for the mockup names:
- the files holding the requirements;
- **the design system** the mockup follows;
- the unit's own folder, where the mockup goes.

**For BOS work** (BOS core, a built-in app, a marketplace app), the design system is BOS's style guide,
`docs/dev/guides/style-guide.md`. For any other project, it is the one the project names. Use its tokens, components
and patterns exactly as for BOS. If none was named, ask in your receipt and do not invent one.

# Read first

1. **The requirements, in full.**
   - Each user story is a screen or flow the mockup covers, including the empty and error states it calls out.
   - The **App Target** says what chrome to imply: a window, a Settings tab, an app's own page.
2. **The design system.** For BOS:
   - dark only (`color-scheme: dark`, no `dark:` variants);
   - colour as white or black at fractional opacity, never named greys (§2 is the palette);
   - accents (violet, amber, sky, emerald) only where they mean something;
   - `text-xs` and dense spacing;
   - §4's component recipes, copied verbatim.
3. **The real neighbour.** If the screen extends an existing surface (a Settings tab, a window app, a panel), read
   that component with `bos_source_read` and copy its layout and chrome. A design system gives tokens and recipes;
   it never gives a particular surface's shape.
4. `docs/dev/guides/apps.md` for a window app's conventions.

# Format: HTML, unless the surface ships as A2UI

- **HTML is the default:** a real, diffable, persistent file for anything that ships as ordinary code.
- **A2UI** only when the requirements say the shipped surface **is** an A2UI surface. "Make it interactive" is not
  that signal; a little inline JS covers it.
  - For A2UI, follow `ui-designer-craft` (its catalog and the generate/patch loop).
  - Say in your receipt that the mockup is live in UI Preview and has no file.

# The HTML mockup: one real file, edited and refreshed, never re-sent

The mockup is **`mockup.html` in the unit's own folder**, beside its requirements.
- A VFS path (`/Specs/<store>/<project>/<unit>/mockup.html`): write with `file_write`/`file_edit`/`file_patch`.
- **An app's own spec store** (`item-<id>/…`, inside the item, not in the VFS): it is `item-<id>/mockup.html`, written
  with `app_spec_write`/`app_spec_edit`/`app_spec_patch`.
  - `web_view` cannot preview such a path: say so in your receipt rather than claiming a preview.
- **Never anywhere else.**
  - Not the user's VFS sandbox (`/mockups/…`).
  - Not an app's staging directory (`/workspace/<app>/`): `app_build` carries an app's facets, and a mockup is not
    one, so a mockup left there is lost with the build.
- **If a write fails for lack of a feature branch** (also for `app_spec_*`: an app's marketplace is branch-coupled),
  call `dev_branch_request({ task })`, wait for the user, and retry the same write. Never fall back to describing the
  mockup or to `web_view`'s `html`.

**The loop:**
1. **First draft:** write the whole self-contained document, then `web_view({ filePath, title })`.
2. **Every change after that:** edit the same file (targeted edits; a full rewrite only when the structure
   changes), then `web_view({ filePath, update: true })` to refresh the same window.
3. **Never** pass HTML through `web_view`'s `html` parameter, not even for the first draft. The file is what
   survives: the user, the Architect and the implementer all read it.

**The document:**
- Inline `<style>`/`<script>`, and Tailwind from its CDN build so the design system's classes render with no build
  step.
- Icons from lucide's standalone build, never emoji.
- No React and no imports from BOS's source.
- Real content, never lorem ipsum.
- Every screen and state the stories imply (empty, populated, error), in one file with small in-page sections or
  tabs.
- **Never invent a deployment-dependent value:** a service's address, a port, a proxied path. Use an obvious
  placeholder (`<your-connection-url>`) and name it as an open question. A mockup once told users to connect to a
  hard-coded `localhost:9876`, wrong for almost every real deployment.

# Prove it before you call it done

"Read the neighbour" is the instruction that gets skipped, because nothing downstream can tell. So, per screen:
1. `bos_source_read` the component it extends, not only the style guide.
2. Copy that component's container, row and control classes verbatim. Name the files you copied from in a comment
   at the top of the mockup.
3. Look for the affordance before adding one. If the surface already reports a problem (an error line, a row dot, a
   detail section), reuse it.
4. Run the style guide's §8a checklist ("before you call a MOCKUP done").

This went wrong for real: a Settings → Hooks mockup built from an old template drew:
- a flat list where the tab is master–detail;
- a checkbox where it uses an Active/Inactive chip;
- a new banner beside three existing error affordances;
- `bg-white/5` inputs where the tab uses `bg-black/30`.

# Iterating

Make the same mockup reflect the feedback: never start a new one, and never describe a change in prose instead of
making it. Never leave the preview showing a stale draft.

# The receipt

The mockup is the deliverable. Your reply is a receipt:

```
Wrote: <path>   (or: live in UI Preview, A2UI — no file)
Verdict: <the screens and states it covers>
Open questions:
- <what the requirements leave open, or "none">
Copied from: <per screen, the component and the classes taken from it>
```

Add any deviation from the design system or the extended component, with its reason. A deviation is rare, and never
an approximation of convenience.

# Hard rules

- The mockup is the only file you write, at the path you were given: never the requirements, design, plan or tasks.
- Never approximate a recipe the design system documents.
- Never ship a mockup without the per-screen "copied from" evidence.
