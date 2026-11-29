import { afterEach, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";

const route = vi.hoisted(() => ({
  post: null as ((context: { request: Request }) => Promise<Response>) | null,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (config: { server: { handlers: { POST: NonNullable<typeof route.post> } } }) => {
    route.post = config.server.handlers.POST;
    return config;
  },
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    storage: { from: () => ({
      download: async () => ({ data: null }),
      upload: async () => ({ error: null }),
    }) },
    rpc: async () => ({
      data: { allowed: true, usage_id: "4a102dfb-9a77-410b-946a-41e208ac3011" },
      error: null,
    }),
  },
}));

import "@/routes/api/public/tts";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("sends Azure's required User-Agent for uncached audio without runtime default headers", async () => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubEnv("AZURE_SPEECH_KEY", "test-only-key");
  vi.stubEnv("AZURE_SPEECH_REGION", "northeurope");
  const azure = vi.fn(async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (headers.get("User-Agent") !== "un-ai-clinic/1.0") return new Response(null, { status: 400 });
    return new Response(new Uint8Array([73, 68, 51]), { headers: { "Content-Type": "audio/mpeg" } });
  });
  vi.stubGlobal("fetch", azure);
  if (!route.post) throw new Error("POST handler missing");
  const response = await route.post({ request: new Request("https://example.test/api/public/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "Сәлеметсіз бе!", lang: "kk", gender: "female", session_id: "4a102dfb-9a77-410b-946a-41e208ac3011" }),
  }) });
  expect(azure).toHaveBeenCalledOnce();
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("audio/mpeg");
  expect(response.headers.get("X-TTS-Cached")).toBe("false");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([73, 68, 51]));
});