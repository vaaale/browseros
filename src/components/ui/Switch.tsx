"use client";

import type { CSSProperties, ReactNode } from "react";
import { switchGeometry, type SwitchSize } from "./switch-geometry";

/**
 * The one switch/toggle in BOS. Every knob-on-a-track control renders this —
 * the geometry lives in `./switch-geometry.ts` and nowhere else, because it was
 * previously copy-pasted across Settings, the Event Viewer and the Memory app
 * and three of those copies painted the knob off the end of its track.
 *
 * Two pieces, so a row that is *already* the button (the Memory app's loop rows
 * make the whole row the `role="switch"` target) can still share the geometry
 * without nesting a button inside a button:
 *
 *   <Switch>      track + knob + the <button role="switch"> and its ARIA
 *   <SwitchTrack> track + knob only, for a caller that owns the button
 *
 * Styling follows the style guide: colour/radius/transition are Tailwind
 * utilities, only the pixel geometry is inline (see switch-geometry.ts for why).
 */

export interface SwitchTrackProps {
  checked: boolean;
  /** Renders the muted, non-interactive look. Does not by itself block clicks. */
  disabled?: boolean;
  size?: SwitchSize;
  /** Track classes when on. Default is the violet accent. */
  onClassName?: string;
  /** Track classes when off. */
  offClassName?: string;
  /** Inline track style when on — for a runtime colour (e.g. the user's accent). */
  onStyle?: CSSProperties;
}

export function SwitchTrack({
  checked,
  disabled = false,
  size = "md",
  onClassName = "bg-violet-500",
  offClassName = "bg-white/15",
  onStyle,
}: SwitchTrackProps) {
  const g = switchGeometry(size);
  const tone = disabled ? "bg-white/10 opacity-50" : checked ? onClassName : offClassName;

  return (
    <span
      aria-hidden="true"
      className={`relative block shrink-0 rounded-full transition-colors ${tone}`}
      style={{ width: g.trackW, height: g.trackH, ...(checked && !disabled ? onStyle : undefined) }}
    >
      <span
        className="absolute rounded-full bg-white transition-transform"
        style={{
          // `left` is the fix: without it the knob starts from its static
          // position, which a <button> centres, and every translate is wrong.
          left: g.inset,
          top: g.inset,
          width: g.knob,
          height: g.knob,
          transform: `translateX(${checked ? g.travel : 0}px)`,
        }}
      />
    </span>
  );
}

export interface SwitchProps extends SwitchTrackProps {
  onChange: (next: boolean) => void;
  /** Accessible name. Omit only when visible text beside the switch names it. */
  label?: string;
  /** Extra classes for the button itself (layout/margins), not the track. */
  className?: string;
  title?: string;
  "data-testid"?: string;
  /** Visible text rendered after the track, inside the same button. */
  children?: ReactNode;
}

export function Switch({
  checked,
  onChange,
  disabled = false,
  label,
  className = "",
  title,
  children,
  "data-testid": testId,
  ...track
}: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-disabled={disabled}
      title={title}
      data-testid={testId}
      onClick={() => !disabled && onChange(!checked)}
      className={`inline-flex shrink-0 items-center rounded-full ${disabled ? "cursor-not-allowed" : ""} ${className}`}
    >
      <SwitchTrack checked={checked} disabled={disabled} {...track} />
      {children}
    </button>
  );
}
