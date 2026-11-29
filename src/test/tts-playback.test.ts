import { afterEach, describe, expect, it, vi } from "vitest";
import { AzureSpeechProvider, classifyVoiceFailure, splitForTts, TtsError } from "@/lib/tts";

const options = { gender: "female" as const, sessionId: "4a102dfb-9a77-410b-946a-41e208ac3011" };

type FakeAudio = { src: string; onended: (() => void) | null; onerror: (() => void) | null; currentTime: number; play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; setAttribute: ReturnType<typeof vi.fn>; preload: string };

function installAudio(failSpeech = false, autoEnd = true) {
  const elements: FakeAudio[] = [];
  const played: string[] = [];
  vi.stubGlobal("Audio", class {
    constructor() {
      const element: FakeAudio = {
        src: "", onended: null, onerror: null, currentTime: 0, preload: "",
        setAttribute: vi.fn(), pause: vi.fn(),
        play: vi.fn(async () => {
          played.push(element.src);
          if (element.src.startsWith("data:")) return;
          if (failSpeech) throw new DOMException("Blocked", "NotAllowedError");
          if (autoEnd) queueMicrotask(() => element.onended?.());
        }),
      };
      elements.push(element);
      return element;
    }
  });
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:reply"), revokeObjectURL: vi.fn() }));
  return { elements, played };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Phone voice playback", () => {
  it("plays the reply through the same audio element the tap unlocked", async () => {
    const { elements, played } = installAudio();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
    const provider = new AzureSpeechProvider();
    await provider.unlock();
    await provider.speak("Здравствуйте.", "ru", options);
    expect(elements).toHaveLength(1);
    expect(played[0]?.startsWith("data:audio/wav")).toBe(true);
    expect(played[1]).toBe("blob:reply");
  });

  it("synthesizes an ordinary reply in one audio request", async () => {
    installAudio();
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)).text);
      return new Response(new Uint8Array([1, 2, 3]));
    }));
    const text = "Добрый день! К какому врачу вы хотите записаться?";
    await new AzureSpeechProvider().speak(text, "ru", options);
    expect(bodies).toEqual([text]);
  });

  it("keeps the whole long reply without exceeding the 500-character server cap", () => {
    const text = "Добрый день! " + "Расскажите о ваших жалобах. ".repeat(30).trim();
    const parts = splitForTts(text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length <= 500)).toBe(true);
    expect(parts.join(" ")).toBe(text);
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

  it("does not interrupt an audible reply when the user taps again", async () => {
    const { elements } = installAudio(false, false);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
    const provider = new AzureSpeechProvider();
    const audio = () => elements[0]!;
    const speaking = provider.speak("Здравствуйте.", "ru", options);
    await vi.waitFor(() => expect(audio().src).toBe("blob:reply"));
    await provider.unlock();
    expect(audio().src).toBe("blob:reply");
    audio().onended?.();
    await speaking;
  });

  it("rejects blocked playback instead of silently reporting success", async () => {
    installAudio(true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
    await expect(new AzureSpeechProvider().speak("Здравствуйте.", "ru", options)).rejects.toMatchObject({ name: "NotAllowedError" });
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
});
