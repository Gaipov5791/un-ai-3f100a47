import type { Lang } from "@/lib/i18n";
import type { VoiceGender } from "@/lib/tts.shared";

export type TtsFailureScope = "user_daily" | "user_monthly" | "global" | "disabled" | "rate_limited" | "unavailable";

export class TtsError extends Error {
  constructor(public scope: TtsFailureScope) {
    super(scope);
    this.name = "TtsError";
  }
}

export type VoiceFailure = "limit" | "disabled" | "rate_limited" | "unavailable";

export function classifyVoiceFailure(error: unknown): VoiceFailure {
  if (!(error instanceof TtsError)) return "unavailable";
  if (["user_daily", "user_monthly", "global"].includes(error.scope)) return "limit";
  return error.scope === "disabled" || error.scope === "rate_limited" ? error.scope : "unavailable";
}

type SpeakOptions = {
  gender: VoiceGender;
  sessionId: string;
  onLevel?: (level: number) => void;
};

export interface SpeechProvider {
  unlock(): Promise<void>;
  speak(text: string, lang: Lang, options: SpeakOptions): Promise<void>;
  cancel(): void;
  stop(): void;
}

const MAX_CHARS = 500;
const ENVELOPE_STEP = 0.05;

/** Splits text into parts of at most 500 characters, preferring sentence boundaries. */
export function splitForTts(text: string) {
  const parts: string[] = [];
  let remaining = text.trim();
  while (remaining) {
    let end = Math.min(MAX_CHARS, remaining.length);
    if (remaining.length > MAX_CHARS) {
      const prefix = remaining.slice(0, MAX_CHARS);
      const boundary = Math.max(prefix.lastIndexOf(". "), prefix.lastIndexOf("! "), prefix.lastIndexOf("? "));
      const space = prefix.lastIndexOf(" ");
      end = boundary > 0 ? boundary + 1 : space > 0 ? space : MAX_CHARS;
    }
    const part = remaining.slice(0, end).trim();
    if (part) parts.push(part);
    remaining = remaining.slice(end).trim();
  }
  return parts;
}

let silentClip: string | null = null;
/** A 0.1 s silent WAV, played inside the user's tap to unlock the shared audio element. */
function silentWav() {
  if (silentClip) return silentClip;
  const samples = 800;
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => { for (let i = 0; i < value.length; i += 1) bytes[offset + i] = value.charCodeAt(i); };
  text(0, "RIFF"); view.setUint32(4, 36 + samples, true); text(8, "WAVE");
  text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true); view.setUint32(28, 8000, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true);
  text(36, "data"); view.setUint32(40, samples, true);
  bytes.fill(128, 44);
  let binary = "";
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  silentClip = `data:audio/wav;base64,${btoa(binary)}`;
  return silentClip;
}

/**
 * Plays Azure MP3 replies through one reused HTMLAudioElement. Mobile browsers let an element
 * that played inside a tap keep playing later without a new tap, and unlike Web Audio it is not
 * muted by the iPhone silent switch. Web Audio is used only offline to measure the voice level.
 */
export class AzureSpeechProvider implements SpeechProvider {
  private audio: HTMLAudioElement | null = null;
  private generation = 0;
  private animation = 0;
  private request: AbortController | null = null;
  private finishPlayback: (() => void) | null = null;

  private element() {
    if (!this.audio) {
      const audio = new Audio();
      audio.preload = "auto";
      audio.setAttribute("playsinline", "");
      this.audio = audio;
    }
    return this.audio;
  }

  async unlock() {
    if (typeof window === "undefined") return;
    // A reply is already audible, so the element is unlocked; never interrupt it.
    if (this.finishPlayback) return;
    const audio = this.element();
    const clip = silentWav();
    audio.src = clip;
    let played: Promise<void> | undefined;
    try {
      played = audio.play();
    } catch {
      throw new TtsError("unavailable");
    }
    try {
      await played;
    } catch (error) {
      // A reply replaced the silent clip before it started: that is not a failure.
      if (audio.src !== clip || (error instanceof DOMException && error.name === "AbortError")) return;
      throw error instanceof DOMException && error.name === "NotAllowedError" ? new TtsError("unavailable") : error;
    }
  }

  async speak(text: string, lang: Lang, options: SpeakOptions) {
    this.cancelPlayback();
    const generation = this.generation;
    const request = new AbortController();
    this.request = request;
    try {
      for (const part of splitForTts(text)) {
        const bytes = await this.fetchAudio(part, lang, options, request.signal);
        if (generation !== this.generation) return;
        const envelope = await this.envelope(bytes);
        if (generation !== this.generation) return;
        await this.play(bytes, envelope, generation, options);
        if (generation !== this.generation) return;
      }
    } catch (error) {
      if (generation !== this.generation) return;
      throw error;
    } finally {
      if (this.request === request) this.request = null;
    }
  }

  private async fetchAudio(text: string, lang: Lang, options: SpeakOptions, signal: AbortSignal) {
    const response = await fetch("/api/public/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, lang, gender: options.gender, session_id: options.sessionId }),
      signal,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { scope?: TtsFailureScope } | null;
      const scope = body?.scope;
      const knownScopes: TtsFailureScope[] = ["user_daily", "user_monthly", "global", "disabled", "rate_limited"];
      throw new TtsError(response.status === 429 && scope && knownScopes.includes(scope) ? scope : "unavailable");
    }
    return response.arrayBuffer();
  }

  /** Loudness per 50 ms for the sphere; null when the browser cannot decode offline. */
  private async envelope(bytes: ArrayBuffer): Promise<number[] | null> {
    const Offline = typeof OfflineAudioContext === "undefined" ? undefined : OfflineAudioContext;
    if (!Offline) return null;
    try {
      const decoded = await new Offline(1, 1, 24000).decodeAudioData(bytes.slice(0));
      const data = decoded.getChannelData(0);
      const step = Math.max(1, Math.round(decoded.sampleRate * ENVELOPE_STEP));
      const levels: number[] = [];
      for (let start = 0; start < data.length; start += step) {
        let sum = 0;
        const end = Math.min(data.length, start + step);
        for (let i = start; i < end; i += 1) { const value = data[i] ?? 0; sum += value * value; }
        levels.push(Math.min(1, Math.sqrt(sum / (end - start)) * 4));
      }
      return levels;
    } catch {
      return null;
    }
  }

  private play(bytes: ArrayBuffer, envelope: number[] | null, generation: number, options: SpeakOptions) {
    const audio = this.element();
    const url = URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }));
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        audio.onended = null;
        audio.onerror = null;
        cancelAnimationFrame(this.animation);
        options.onLevel?.(0);
        URL.revokeObjectURL(url);
        if (this.finishPlayback === finish) this.finishPlayback = null;
      };
      const finish = () => { if (done) return; done = true; cleanup(); resolve(); };
      const fail = (error: unknown) => { if (done) return; done = true; cleanup(); reject(error); };
      this.finishPlayback = finish;
      audio.onended = finish;
      audio.onerror = () => fail(new TtsError("unavailable"));
      audio.src = url;
      let played: Promise<void> | undefined;
      try {
        played = audio.play();
      } catch (error) {
        fail(error);
        return;
      }
      Promise.resolve(played).then(
        () => { if (!done) this.animateLevel(audio, envelope, generation, options.onLevel); },
        (error: unknown) => { if (generation !== this.generation) finish(); else fail(error); },
      );
    });
  }

  private animateLevel(audio: HTMLAudioElement, envelope: number[] | null, generation: number, onLevel?: (level: number) => void) {
    if (generation !== this.generation || !this.finishPlayback) return;
    const time = audio.currentTime;
    const level = envelope ? envelope[Math.floor(time / ENVELOPE_STEP)] ?? 0 : 0.45 + 0.3 * Math.sin(time * 9);
    onLevel?.(level);
    this.animation = requestAnimationFrame(() => this.animateLevel(audio, envelope, generation, onLevel));
  }

  private cancelPlayback() {
    this.generation += 1;
    this.request?.abort();
    this.request = null;
    cancelAnimationFrame(this.animation);
    const finish = this.finishPlayback;
    if (finish) {
      this.audio?.pause();
      finish();
    }
    this.finishPlayback = null;
  }

  cancel() {
    this.cancelPlayback();
  }

  stop() {
    this.cancelPlayback();
    this.audio?.pause();
  }
}

export const tts: SpeechProvider = new AzureSpeechProvider();
