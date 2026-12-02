// What the parent frame answers an app's `__bos` call with — the one shape,
// for every broker (IframeApp). Framework-free, so it is tested without a
// browser.

export interface BrokerReply {
  __bos_response: true;
  seq: number;
  result: unknown;
  error?: string;
  /** The error's name (067 ADR-10): the SDK rejects with `err.name` set, so
   *  an app can tell a refused microphone from a busy one without parsing a
   *  sentence. An older SDK ignores it. */
  errorName?: string;
}

export function brokerReply(seq: number, outcome: { result: unknown } | { error: Error | string }): BrokerReply {
  if ("result" in outcome) return { __bos_response: true, seq, result: outcome.result };
  if (typeof outcome.error === "string") return { __bos_response: true, seq, result: null, error: outcome.error };
  return { __bos_response: true, seq, result: null, error: outcome.error.message, errorName: outcome.error.name };
}
