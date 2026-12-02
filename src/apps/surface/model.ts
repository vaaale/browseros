// What the `surface` window shows around the surface it renders (Workflows
// US24, FR-104; design §34.5). Framework-free, so it is tested without React.

import { hasSubmitAction, openerGoneMessage, surfaceIdOf } from "@/os/surface-open";
import type { SurfaceView } from "@/components/apps/surface-broker";

export interface SurfaceChrome {
  /** The header line naming the app that asked. */
  askedBy: string;
  /** The surface the operations create — what the renderer shows. */
  surfaceId: string;
  /** A Send in the footer: only when the surface has no submit of its own,
   *  so a surface the generator gave no button is never a dead end. */
  footerSubmit: boolean;
  /** False once the app window that asked has closed: nothing would receive it. */
  canSubmit: boolean;
  notice: string | null;
}

export function surfaceChrome(view: SurfaceView): SurfaceChrome {
  return {
    askedBy: `Asked by ${view.appName}`,
    // parseSurfaceOpen refused operations without a createSurface.
    surfaceId: surfaceIdOf(view.operations)!,
    footerSubmit: !hasSubmitAction(view.operations),
    canSubmit: view.openerPresent,
    notice: view.openerPresent ? null : openerGoneMessage(view.appName),
  };
}

/** What the renderer is given: a COPY of the surface's operations, then the
 *  user's draft (a minimised window's input) if there is one. A copy because
 *  the A2UI processor adopts an `updateDataModel` value as its live data and
 *  mutates it as the user types — handed the broker's own operations, typing
 *  rewrote them, so the app asking again for the same surface looked like new
 *  content and the draft was thrown away. */
export function surfaceMessages(view: SurfaceView): Record<string, unknown>[] {
  const messages = structuredClone(view.operations);
  if (view.draft !== undefined) {
    messages.push({ version: "v0.9", updateDataModel: { surfaceId: surfaceIdOf(view.operations)!, path: "/", value: structuredClone(view.draft) } });
  }
  return messages;
}
