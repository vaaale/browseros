import { NextResponse } from "next/server";
import { complete } from "@/lib/agent/llm";
import { hasCredentials, getProviderConfig, getProviderConfigView } from "@/lib/agent/provider";
import { countRequestTokens, countingEndpoint, CountingUnsupportedError, unsupportedAsFailure } from "@/lib/agent/model-call/count";
import { recordCountingSupport } from "@/lib/agent/compaction/measure";
import { REASONING_CAPABILITY } from "@/lib/agent/reasoning";
import { embedTexts, EmbeddingsNotConfiguredError, EmbeddingsRequestError } from "@/lib/agent/embeddings";
import { logger } from "@/lib/logging";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Validates the configured provider by issuing a tiny live completion, PLUS
// (028-memory-curation-retrieval, N1) a distinct 1-token embeddings probe so
// an "unknown" availability (e.g. a local/Responses endpoint) can resolve to
// a real available/unsupported verdict on demand — never auto-probed on save.
//
// And (065) a verdict on the reasoning effort. BOS does not guess from model
// names whether this model takes one: the completion above already carries
// the configured level, so its SUCCESS is the evidence that the endpoint
// accepts it. Its failure is not yet evidence of anything — the key could be
// wrong — so the refusal is ATTRIBUTED by asking the same question again with
// the reasoning turned off. Only an answer that arrives without it convicts
// the parameter.
export async function POST() {
  if (!(await hasCredentials())) {
    return NextResponse.json({ ok: false, error: "No API key configured for this provider." });
  }
  const result: {
    ok: boolean;
    provider?: string;
    model?: string;
    sample?: string;
    error?: string;
    embeddings: { available: boolean; error?: string };
    reasoning?: { effort: string; accepted: boolean; error?: string };
    counting?: CountingVerdict;
  } = { ok: false, embeddings: { available: false } };
  const view = await getProviderConfigView();
  // The level actually being sent: "none" and absent send nothing, so there
  // is no parameter to have a verdict about.
  const effort = view.reasoningEffort && view.reasoningEffort !== "none" ? view.reasoningEffort : undefined;
  const asked = effort !== undefined && REASONING_CAPABILITY[view.provider].wire !== null;
  try {
    // Uses the configured max-tokens so "thinking" models have room to emit
    // final content after their reasoning phase.
    const text = await complete({ prompt: "Reply with the single word: OK" });
    result.ok = true;
    result.provider = view.provider;
    result.model = view.model;
    result.sample = text.trim().slice(0, 120);
    if (asked) result.reasoning = { effort: effort!, accepted: true };
  } catch (err) {
    result.error = (err as Error).message;
    if (asked) result.reasoning = await attributeToReasoning(effort!, result.error);
  }

  // The one embeddings call (065): each typed error is the verdict, with the
  // provider's own reason; anything else is this route's failure.
  try {
    await embedTexts(["connection test"], { caller: "provider-test" });
    result.embeddings = { available: true };
  } catch (err) {
    if (!(err instanceof EmbeddingsNotConfiguredError || err instanceof EmbeddingsRequestError)) throw err;
    result.embeddings = { available: false, error: err.message };
  }

  result.counting = await probeCounting();

  return NextResponse.json(result);
}

type CountingVerdict =
  | { status: "supported"; tokens: number; endpoint: string }
  | { status: "unsupported"; endpoint: string }
  | { status: "failed"; error: string; endpoint: string }
  | { status: "off" };

/** Does this endpoint count tokens (022 Amendment A)? A tiny probe request
 *  with the saved provider, asked even when a 404 was recorded before — the
 *  user is asking now. The verdict is recorded for the turns that follow and
 *  for the Token counting subsection's header. */
async function probeCounting(): Promise<CountingVerdict> {
  const c = await getProviderConfig();
  if ((c.tokenCounting ?? "auto") === "off") return { status: "off" };
  const endpoint = countingEndpoint(c);
  try {
    const tokens = await countRequestTokens(c, { messages: [{ id: "probe", role: "user", content: "Reply with the single word: OK" }] });
    recordCountingSupport(c, "supported");
    return { status: "supported", tokens, endpoint };
  } catch (err) {
    if (err instanceof CountingUnsupportedError) {
      recordCountingSupport(c, "unsupported");
      // Under `on` a 404 fails every turn (FR-023), so that is the verdict.
      if (c.tokenCounting === "on") return { status: "failed", error: unsupportedAsFailure(c, err).message, endpoint };
      return { status: "unsupported", endpoint };
    }
    return { status: "failed", error: (err as Error).message, endpoint };
  }
}

/** Was the refusal the reasoning parameter's fault? Ask again without it.
 *
 *  An answer means yes, and names it — the one verdict worth reporting, since
 *  a parameter the endpoint refuses makes EVERY call fail and the Settings
 *  form would otherwise only show the provider's own wording of it. A second
 *  failure means the first had another cause, which `result.error` already
 *  carries; `accepted` stays true because nothing here disproved it. */
async function attributeToReasoning(
  effort: string,
  firstError: string,
): Promise<{ effort: string; accepted: boolean; error?: string }> {
  try {
    await complete({ prompt: "Reply with the single word: OK", reasoningEffort: "none" });
  } catch (err) {
    // Both ways failed: the reasoning parameter is not what this is about.
    // Logged with its cause anyway — it is the evidence for that conclusion.
    logger().info("agent.provider", "the reasoning-free probe failed too; the refusal is not the reasoning parameter", {
      effort,
      firstError,
      secondError: (err as Error).message,
    });
    return { effort, accepted: true };
  }
  return {
    effort,
    accepted: false,
    error: `This endpoint refused the request with reasoning effort "${effort}" but answered without it, so it does not accept the reasoning parameter: ${firstError}`,
  };
}
