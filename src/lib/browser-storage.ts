// A client-side preference in localStorage. The browser may refuse storage with
// a DOMException — a SecurityError when it is disabled (or the origin is
// opaque), a QuotaExceededError when it is full — and for a preference that is
// the expected "no": a read finds nothing kept, a write keeps nothing. Any
// other failure is a bug and propagates.

export function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch (err) {
    if (err instanceof DOMException) return null;
    throw err;
  }
}

export function writeLocal(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch (err) {
    if (!(err instanceof DOMException)) throw err;
  }
}
