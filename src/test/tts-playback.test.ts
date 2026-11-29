import { afterEach, describe, expect, it, vi } from "vitest";
import { AzureSpeechProvider, classifyVoiceFailure, TtsError } from "@/lib/tts";

const options = { gender: "female" as const, sessionId: "4a102dfb-9a77-410b-946a-41e208ac3011" };

function installAudio(failPlayback = false) {
  const sources: { buffer: unknown; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; onended: (() => void) | null; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = [];
  const context = {
    state: "suspended",
    destination: {}, sampleRate: 24000,
    resume: vi.fn(async () => { context.state = "running"; }),
    createAnalyser: () => ({ fftSize: 256, frequencyBinCount: 128, connect: vi.fn(), getByteFrequencyData: vi.fn() }),
    createBuffer: vi.fn(() => ({ silent: true })),
    decodeAudioData: vi.fn(async () => ({ speech: true })),
    createBufferSource: () => {
      const source = {
        buffer: null as unknown, onended: null as (() => void) | null,
        connect: vi.fn(), disconnect: vi.fn(), stop: vi.fn(),
        start: vi.fn(() => {
          if (failPlayback && sources.length > 1) throw new DOMException("Blocked", "NotAllowedError");
          queueMicrotask(() => source.onended?.());
        }),
      };
      sources.push(source);
      return source;
    },
  };
  vi.stubGlobal("AudioContext", class { constructor() { return context; } });
  return { context, sources };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Mobile voice recovery", () => {
  it("does not classify autoplay denial as an exhausted limit", () => {
    expect(classifyVoiceFailure(new DOMException("Blocked", "NotAllowedError"))).toBe("unavailable");
  });

  it("classifies real daily, monthly and global quotas as limits", () => {
    for (const scope of ["user_daily", "user_monthly", "global"] as const) {
      expect(classifyVoiceFailure(new TtsError(scope))).toBe("limit");
    }
  });

  it("keeps request throttling separate from exhausted character budgets", () => {
    expect(classifyVoiceFailure(new TtsError("rate_limited"))).toBe("rate_limited");
    expect(classifyVoiceFailure(new TtsError("disabled"))).toBe("disabled");
  });

  it("starts a silent buffer during the tap before awaiting audio unlock", async () => {
    const { context, sources } = installAudio();
    const provider = new AzureSpeechProvider();
    const unlocking = provider.unlock();
    expect(context.resume).toHaveBeenCalledOnce();
    expect(context.createBuffer).toHaveBeenCalledWith(1, 1, 24000);
    expect(sources[0]?.start).toHaveBeenCalledOnce();
    await unlocking;
  });

  it("does not accept a quota-looking response from a failing service as a real limit", async () => {
    installAudio();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ scope: "global" }), { status: 503 })));
    await expect(new AzureSpeechProvider().speak("Здравствуйте.", "ru", options)).rejects.toMatchObject({ scope: "unavailable" });
  });

  it("recognizes an explicit HTTP 429 quota response", async () => {
    installAudio();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ scope: "user_daily" }), { status: 429 })));
    await expect(new AzureSpeechProvider().speak("Здравствуйте.", "ru", options)).rejects.toMatchObject({ scope: "user_daily" });
  });

  it("rejects playback errors instead of silently reporting success", async () => {
    installAudio(true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
    await expect(new AzureSpeechProvider().speak("Здравствуйте.", "ru", options)).rejects.toMatchObject({ name: "NotAllowedError" });
  });
});