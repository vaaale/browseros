import { NextRequest, NextResponse } from "next/server";
import { withFeatureScope, scopeFromHeaders } from "@/lib/specs/feature-context";
import { SttNotConfiguredError, TranscribeRefusedError, transcribeClip, type Clip } from "@/lib/voice/transcribe";
import { SttServerError } from "@/lib/voice/stt-client";

export const dynamic = "force-dynamic";

// POST /api/voice/stt — BOS's one speech recognition (066 FR-019), a thin
// delegate over src/lib/voice/transcribe.ts. Multipart: `audio` (the
// recording's bytes) or `path` (a recording in Files, read by BOS).
//   → { transcript }
//   → { error, name } — 400/404/413 a refused request, 503 not configured
//     (`SttNotConfiguredError`), 502 the server's failure (`SttServerError`)

export async function POST(req: NextRequest) {
  let clip: Clip;
  try {
    clip = await clipOf(req);
  } catch (err) {
    if (err instanceof TranscribeRefusedError) return refusal(err, err.status);
    throw err;
  }
  // A path is read inside the caller's feature scope, exactly as /api/fs does.
  return withFeatureScope(scopeFromHeaders(req.headers), async () => {
    try {
      return NextResponse.json(await transcribeClip(clip));
    } catch (err) {
      if (err instanceof TranscribeRefusedError || err instanceof SttNotConfiguredError || err instanceof SttServerError) {
        return refusal(err, err.status);
      }
      return NextResponse.json({ error: (err as Error).message }, { status: 500 });
    }
  });
}

function refusal(err: Error, status: number): NextResponse {
  return NextResponse.json({ error: err.message, name: err.name }, { status });
}

async function clipOf(req: NextRequest): Promise<Clip> {
  if (!req.headers.get("content-type")?.includes("multipart/form-data")) {
    throw new TranscribeRefusedError("the body must be multipart form data with `audio` (a recording) or `path` (a recording in Files)", 400);
  }
  let form: FormData;
  try {
    form = await req.formData();
  } catch (err) {
    throw new TranscribeRefusedError(`the multipart body could not be read: ${(err as Error).message}`, 400);
  }
  const audio = form.get("audio");
  const vfsPath = form.get("path");
  if (audio instanceof Blob) return { bytes: Buffer.from(await audio.arrayBuffer()), mimeType: audio.type || "audio/webm" };
  if (typeof vfsPath === "string" && vfsPath) return { path: vfsPath };
  throw new TranscribeRefusedError("give `audio` (a recording) or `path` (a recording in Files)", 400);
}
