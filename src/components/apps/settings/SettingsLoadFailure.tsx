"use client";

/** A settings tab whose settings could not be read says why — instead of its
 *  defaults, which would read as the user's settings and which its next save
 *  would write over them (design-heuristics: "A settings read must not fail
 *  into defaults"). */
export function SettingsLoadFailure({ title, error }: { title: string; error: string }) {
  return (
    <p role="alert" className="text-xs text-red-400">
      Could not load the {title} settings: {error}
    </p>
  );
}
