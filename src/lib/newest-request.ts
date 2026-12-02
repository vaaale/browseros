// Only the newest of overlapping requests may apply its answer. A component
// that refetches (a refresh, a branch switch, a re-run effect) can have two of
// the same request in flight, and the network does not keep them in order: an
// older answer that arrives last would overwrite the newer one.
//
//   const isNewest = requests.begin();
//   const res = await fetch(...);
//   if (!isNewest()) return; // a newer request owns the state now
//
// Framework-free; keep one tracker per kind of request (in a ref, for React).

export interface NewestRequest {
  /** Starts a request; the returned check stays true until the next begin(). */
  begin(): () => boolean;
}

export function newestRequest(): NewestRequest {
  let latest = 0;
  return {
    begin() {
      const mine = ++latest;
      return () => mine === latest;
    },
  };
}
