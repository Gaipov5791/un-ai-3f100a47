import { afterEach, describe, expect, it, vi } from "vitest";
import { AzureSpeechProvider, classifyVoiceFailure, TtsError } from "@/lib/tts";

const options = { gender: "female" as const, sessionId: "4a102dfb-9a77-410b-946a-41e208ac3011" };

function installAudio(failPlayback = false) {
  const sources: { buffer: unknown; loop: boolean; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; onended: (() => void) | null; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = [];
  const context = {
    state: "suspended",
    destination: {}, sampleRate: 24000,
    resume: vi.fn(async () => { context.state = "running"; }),
    createAnalyser: () => ({ fftSize: 256, frequencyBinCount: 128, connect: vi.fn(), getByteFrequencyData: vi.fn() }),
    createBuffer: vi.fn(() => ({ silent: true })),
    decodeAudioData: vi.fn(async () => ({ speech: true })),
    createBufferSource: () => {
      const source = {
        buffer: null as unknown, loop: false, onended: null as (() => void) | null,
        connect: vi.fn(), disconnect: vi.fn(), stop: vi.fn(),
        start: vi.fn(() => {
          if (failPlayback && !source.loop) throw new DOMException("Blocked", "NotAllowedError");
          if (!source.loop) queueMicrotask(() => source.onended?.());
        }),
      };
      sources.push(source);
      return source;
    },
  };
  vi.stubGlobal("AudioContext", class { constructor() { return context; } });
  return { context, sources };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Mobile voice recovery", () => {
  it("synthesizes the greeting and the rest of the reply in one audio request", async () => {
    const { sources } = installAudio();
    const bodies: string[] = [];
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)).text);
      return new Response(new Uint8Array([1, 2, 3]));
    });
    vi.stubGlobal("fetch", fetch);
    const text = "Добрый день! К какому врачу вы хотите записаться?";
    await new AzureSpeechProvider().speak(text, "ru", options);
    expect(fetch).toHaveBeenCalledOnce();
    expect(bodies).toEqual([text]);
    expect(sources.filter((source) => !source.loop)).toHaveLength(1);
  });

  it("preserves the entire long reply without exceeding the server character cap", async () => {
    installAudio();
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)).text);
      return new Response(new Uint8Array([1, 2, 3]));
    }));
    const text = "Добрый день! " + "Расскажите о ваших жалобах. ".repeat(30).trim();
    await new AzureSpeechProvider().speak(text, "ru", options);
    expect(bodies.length).toBeGreaterThan(1);
    expect(bodies.every((body) => body.length <= 500)).toBe(true);
    expect(bodies.join(" ")).toBe(text);
  });

  it("allows a slow mobile resume to finish instead of failing after 1.5 seconds", async () => {
    vi.useFakeTimers();
    const { context } = installAudio();
    context.resume.mockImplementation(() => new Promise<void>((resolve) => {
      setTimeout(() => { context.state = "running"; resolve(); }, 2000);
    }));
    const unlocking = new AzureSpeechProvider().unlock();
    const result = expect(unlocking).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);
    await result;
  });

  it("does not request stale audio when cancelled during unlock", async () => {
    const { context } = installAudio();
    let resume: (() => void) | undefined;
    context.resume.mockImplementation(() => new Promise<void>((resolve) => {
      resume = () => { context.state = "running"; resolve(); };
    }));
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const provider = new AzureSpeechProvider();
    const speaking = provider.speak("Добрый день!", "ru", options);
    provider.cancel();
    resume?.();
    await speaking;
    expect(fetch).not.toHaveBeenCalled();
  });

  it("aborts a pending old audio request when a new reply interrupts it", async () => {
    installAudio();
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      signal = init.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")));
      });
    }));
    const provider = new AzureSpeechProvider();
    const speaking = provider.speak("Добрый день!", "ru", options);
    await vi.waitFor(() => expect(signal).toBeDefined());
    provider.cancel();
    await expect(speaking).resolves.toBeUndefined();
    expect(signal?.aborted).toBe(true);
  });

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

  it("starts a looping silent buffer during the tap before awaiting audio unlock", async () => {
    const { context, sources } = installAudio();
    const provider = new AzureSpeechProvider();
    const unlocking = provider.unlock();
    expect(context.resume).toHaveBeenCalledOnce();
    expect(context.createBuffer).toHaveBeenCalledWith(1, 24000, 24000);
    expect(sources[0]?.loop).toBe(true);
    expect(sources[0]?.start).toHaveBeenCalledOnce();
    await unlocking;
    expect(sources[0]?.stop).not.toHaveBeenCalled();
    provider.stop();
    expect(sources[0]?.stop).toHaveBeenCalledOnce();
  });

  it("reuses one keep-alive loop across unlocks and recreates it after stop", async () => {
    const { sources } = installAudio();
    const provider = new AzureSpeechProvider();
    await provider.unlock();
    await provider.unlock();
    expect(sources).toHaveLength(1);
    provider.stop();
    await provider.unlock();
    expect(sources).toHaveLength(2);
    expect(sources.every((source) => source.loop)).toBe(true);
    provider.stop();
  });

  it("keeps the audio session alive after speech playback finishes", async () => {
    const { sources } = installAudio();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
    const provider = new AzureSpeechProvider();
    await provider.speak("Здравствуйте.", "ru", options);
    expect(sources).toHaveLength(2);
    expect(sources[0]?.loop).toBe(true);
    expect(sources[0]?.stop).not.toHaveBeenCalled();
    expect(sources[1]?.loop).toBe(false);
    provider.stop();
    expect(sources[0]?.stop).toHaveBeenCalledOnce();
  });

  it("interrupts a reply without closing the unlocked mobile audio session", async () => {
    const { sources } = installAudio();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
    const provider = new AzureSpeechProvider();
    await provider.speak("Здравствуйте.", "ru", options);
    provider.cancel();
    await provider.unlock();
    expect(sources).toHaveLength(2);
    expect(sources[0]?.stop).not.toHaveBeenCalled();
    provider.stop();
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