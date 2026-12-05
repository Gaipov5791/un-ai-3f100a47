import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
const querySchema = z.object({ lang: z.enum(["kk", "ru"]), session_id: z.string().uuid() });
const MAX_BYTES = 640_000; // ~20 s of 16 kHz mono PCM
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 20;
const hits = new Map<string, number[]>();

function limited(sessionId: string) {
  const now = Date.now();
  const recent = (hits.get(sessionId) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(sessionId, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > MAX_PER_WINDOW;
}

export const Route = createFileRoute("/api/public/stt")({
  server: {
    handlers: {
      OPTIONS: async () => new Response(null, { status: 204, headers: corsHeaders }),
      POST: async ({ request }) => {
        const url = new URL(request.url);
        const query = querySchema.safeParse({ lang: url.searchParams.get("lang"), session_id: url.searchParams.get("session_id") });
        if (!query.success || !(request.headers.get("content-type") ?? "").startsWith("audio/wav")) {
          return Response.json({ error: "invalid_input" }, { status: 400, headers: corsHeaders });
        }
        if (limited(query.data.session_id)) {
          return Response.json({ error: "rate_limited" }, { status: 429, headers: corsHeaders });
        }
        const audio = await request.arrayBuffer();
        if (audio.byteLength < 1000 || audio.byteLength > MAX_BYTES) {
          return Response.json({ error: "invalid_input" }, { status: 400, headers: corsHeaders });
        }
        const key = process.env["AZURE_SPEECH_KEY"];
        const region = process.env["AZURE_SPEECH_REGION"];
        if (!key || !region) return Response.json({ error: "stt_unavailable" }, { status: 503, headers: corsHeaders });
        const language = query.data.lang === "kk" ? "kk-KZ" : "ru-RU";
        try {
          const azure = await fetch(
            `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${language}&format=simple`,
            {
              method: "POST",
              headers: {
                "Ocp-Apim-Subscription-Key": key,
                // Workers do not supply this automatically; Azure requires it.
                "User-Agent": "un-ai-clinic/1.0",
                "Content-Type": "audio/wav; codecs=audio/pcm; samplerate=16000",
                Accept: "application/json",
              },
              body: audio,
              signal: request.signal,
            },
          );
          if (!azure.ok) {
            console.error("Azure STT request failed", azure.status);
            return Response.json({ error: "stt_unavailable" }, { status: 502, headers: corsHeaders });
          }
          const result = (await azure.json()) as { RecognitionStatus?: string; DisplayText?: string };
          const text = result.RecognitionStatus === "Success" ? (result.DisplayText ?? "").trim() : "";
          return Response.json({ text }, { headers: corsHeaders });
        } catch (error) {
          console.error("Azure STT unavailable", error instanceof Error ? error.message : "unknown");
          return Response.json({ error: "stt_unavailable" }, { status: 502, headers: corsHeaders });
        }
      },
    },
  },
});
