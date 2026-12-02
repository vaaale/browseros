// THE way BOS opens the microphone (067 ADR-9, A-9). Every way it can fail is
// a named error, so a refusal reaches the user — and an app — as what it is,
// not as a TypeError about reading `getUserMedia` of undefined. Settings'
// clone recorder, voice input (useVoice) and an app's recording all open it
// here. Framework-free: `navigator` is read per call, so a test can fake it.

/** The page has no microphone to offer: not a secure context, no device, or
 *  the device would not open. The message says which. */
export class MicrophoneUnavailableError extends Error {
  constructor(message: string, opts?: { cause?: unknown }) {
    super(message, opts);
    this.name = "MicrophoneUnavailableError";
  }
}

/** The user (or the browser's policy) refused the microphone. */
export class MicrophoneRefusedError extends Error {
  constructor(message: string, opts?: { cause?: unknown }) {
    super(message, opts);
    this.name = "MicrophoneRefusedError";
  }
}

/** Open the microphone, or throw a named error saying why it could not be. */
export async function openMicrophone(constraints: MediaStreamConstraints = { audio: true }): Promise<MediaStream> {
  const media = (globalThis.navigator as Navigator | undefined)?.mediaDevices;
  if (!media?.getUserMedia) {
    // Browsers offer `mediaDevices` to secure contexts only: a BOS served over
    // plain HTTP from another host (the LAN box) has none.
    const g = globalThis as { isSecureContext?: boolean; location?: { origin?: string } };
    throw new MicrophoneUnavailableError(
      g.isSecureContext === false
        ? `the browser offers no microphone to this page: it is not a secure context (served over plain HTTP from ${g.location?.origin ?? "this address"}) — the microphone needs HTTPS or localhost`
        : "the browser offers no microphone to this page",
    );
  }
  try {
    return await media.getUserMedia(constraints);
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name;
    const said = (err as Error | null)?.message ?? String(err);
    if (name === "NotAllowedError" || name === "SecurityError") {
      throw new MicrophoneRefusedError(`the microphone was refused — allow it for this site in the browser to record (${said})`, { cause: err });
    }
    if (name === "NotFoundError") throw new MicrophoneUnavailableError(`no microphone was found (${said})`, { cause: err });
    if (name === "OverconstrainedError") throw new MicrophoneUnavailableError(`the microphone cannot record as asked (${said})`, { cause: err });
    if (name === "NotReadableError") {
      throw new MicrophoneUnavailableError(`the microphone could not be opened — another program may be using it (${said})`, { cause: err });
    }
    throw err;
  }
}

/** What the user is shown when the microphone could not be used: the named
 *  error's own words (067 A-9) — not "Microphone error: Cannot read
 *  properties of undefined". */
export function microphoneErrorText(err: unknown): string {
  const said = err instanceof Error ? err.message : String(err);
  return said ? said[0]!.toUpperCase() + said.slice(1) : "The microphone could not be used";
}
