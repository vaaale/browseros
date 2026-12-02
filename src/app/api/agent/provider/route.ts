import { NextRequest, NextResponse } from "next/server";
import { getProviderConfig, getProviderConfigView, updateProviderConfig, type ProviderConfig } from "@/lib/agent/provider";
import { countingSupport } from "@/lib/agent/compaction/measure";
import { PROVIDER_LIST, PROVIDERS, type ProviderType } from "@/lib/agent/provider-meta";
import { logger } from "@/lib/logging";

export const dynamic = "force-dynamic";

// A provider.json that cannot be read (damaged JSON, or a field such as
// maxContinuations holding a value no code wrote) answers 500 WITH the cause,
// which the Settings form shows — not an opaque 500 it cannot read.
/** The view the Settings form reads, plus what is known about this provider's
 *  token counting — the Token counting subsection's header (022-A, FR-022). */
async function formView() {
  return { ...(await getProviderConfigView()), countingStatus: countingSupport(await getProviderConfig()) };
}

export async function GET() {
  try {
    return NextResponse.json({ config: await formView(), providers: PROVIDER_LIST });
  } catch (err) {
    logger().error("agent.provider", "the provider settings could not be read", err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json();
    const provider = body.provider as ProviderType | undefined;
    if (provider && !PROVIDERS[provider]) {
      return NextResponse.json({ error: `Unknown provider: ${provider}` }, { status: 400 });
    }
    // Only forward keys the client explicitly set — `null` means "clear",
    // omitted means "leave unchanged".
    const patch: Parameters<typeof updateProviderConfig>[0] = { provider };
    if (typeof body.apiKey === "string") patch.apiKey = body.apiKey;
    if (typeof body.baseUrl === "string") patch.baseUrl = body.baseUrl;
    if (typeof body.model === "string") patch.model = body.model;
    if ("maxTokens" in body) {
      patch.maxTokens = typeof body.maxTokens === "number" ? body.maxTokens : undefined;
    }
    if ("maxInputTokens" in body) {
      patch.maxInputTokens = typeof body.maxInputTokens === "number" ? body.maxInputTokens : undefined;
    }
    // Forwarded RAW (spec 056): updateProviderConfig alone decides — an integer
    // ≥ 0 stores, null clears, anything else ("3", -1, 1.5) is refused. Mapping a
    // non-number to "clear" here would turn a typo into a plausible value.
    if ("maxContinuations" in body) patch.maxContinuations = body.maxContinuations;
    // Forwarded RAW for the same reason (065): `updateProviderConfig` alone
    // decides — one of the four levels stores, null clears, anything else is
    // refused. Mapping a typo to "clear" here would turn it into a plausible
    // value, and the user's chosen level would silently stop being sent.
    if ("reasoningEffort" in body) patch.reasoningEffort = body.reasoningEffort;
    // Forwarded RAW too (022-A): auto / on / off store, null clears, anything
    // else is refused by updateProviderConfig.
    if ("tokenCounting" in body) patch.tokenCounting = body.tokenCounting;
    // Sampling forwards WHOLE, unlike the fields above (060): the declared
    // extended parameters are a set, and a per-field merge would make a
    // removed row un-removable.
    if (body.sampling && typeof body.sampling === "object") patch.sampling = body.sampling as ProviderConfig["sampling"];
    // Embeddings forward PER-FIELD, mirroring the flat fields above — a field
    // present as a string (possibly "") is forwarded; an absent field is left
    // unchanged by updateProviderConfig's per-field merge.
    if (body.embeddings && typeof body.embeddings === "object") {
      const eb = body.embeddings as Record<string, unknown>;
      patch.embeddings = {
        ...(typeof eb.baseUrl === "string" ? { baseUrl: eb.baseUrl } : {}),
        ...(typeof eb.apiKey === "string" ? { apiKey: eb.apiKey } : {}),
        ...(typeof eb.model === "string" ? { model: eb.model } : {}),
      };
    }
    await updateProviderConfig(patch);
    return NextResponse.json({ config: await formView() });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
