// BOS's one look for "you were sent here": the tint a deep link puts on the
// section it opened, cleared only by a click inside it. Build Studio's artifact
// highlight (a heading's section) and Settings' link focus (068 ADR-10) both
// use it, so the two read as one thing.
export const DEEP_LINK_HIGHLIGHT = ["bg-amber-400/15", "-mx-2", "rounded", "px-2", "transition-colors", "duration-300"] as const;
