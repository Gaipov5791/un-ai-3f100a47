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

type ActivePlayback = {
  source: AudioBufferSourceNode;
  finish: () => void;
};

export class AzureSpeechProvider implements SpeechProvider {
  private context: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private playback: ActivePlayback | null = null;
  private keepAlive: AudioBufferSourceNode | null = null;
  private generation = 0;
  private animation = 0;
  private request: AbortController | null = null;

  async unlock() {
    if (typeof window === "undefined") return;
    if (!this.context) {
      const AudioContextConstructor = window.AudioContext ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextConstructor) throw new TtsError("unavailable");
      this.context = new AudioContextConstructor();
      this.analyser = this.context.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.connect(this.context.destination);
    }
    const context = this.context;
    // Resume and start the loop synchronously inside the original tap. Unlike the old
    // one-frame pulse, the loop keeps mobile audio sessions active while listening and awaiting AI.
    const resumed = context.state !== "running" ? context.resume() : Promise.resolve();
    this.startKeepAlive(context);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        resumed,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TtsError("unavailable")), 10000); }),
      ]);
      if (context.state !== "running") throw new TtsError("unavailable");
    } finally {
      clearTimeout(timer);
    }
  }

  async speak(text: string, lang: Lang, options: SpeakOptions) {
    // Cancel only audible playback. The active keep-alive loop must survive this await,
    // otherwise mobile browsers can demand a fresh tap when the AI response arrives.
    this.cancelPlayback();
    const generation = this.generation;
    await this.unlock();
    if (generation !== this.generation) return;
    // A normal reply is one MP3: no separate greeting or second mobile playback transition.
    // Longer replies use bounded chunks so the server's 500-character cap never truncates them.
    let remaining = text.trim();
    const request = new AbortController();
    this.request = request;
    try {
    while (remaining) {
      let end = Math.min(500, remaining.length);
      if (remaining.length > 500) {
        const prefix = remaining.slice(0, 500);
        const boundary = Math.max(prefix.lastIndexOf(". "), prefix.lastIndexOf("! "), prefix.lastIndexOf("? "));
        const space = prefix.lastIndexOf(" ");
        end = boundary > 0 ? boundary + 1 : space > 0 ? space : 500;
      }
      const part = remaining.slice(0, end).trim();
      remaining = remaining.slice(end).trim();
      const bytes = await this.fetchAudio(part, lang, options, request.signal);
      if (generation !== this.generation || !this.context || !this.analyser) return;
      const audio = await this.context.decodeAudioData(bytes.slice(0));
      if (generation !== this.generation) return;
      if (this.context.state !== "running") await this.unlock();
      if (generation !== this.generation) return;
      await this.play(audio, generation, options);
      if (generation !== this.generation) return;
    }
    } catch (error) {
      if (generation !== this.generation) return;
      throw error;
    } finally {
      if (this.request === request) this.request = null;
    }
  }

  private startKeepAlive(context: AudioContext) {
    if (this.keepAlive) return;
    const source = context.createBufferSource();
    source.buffer = context.createBuffer(1, context.sampleRate, context.sampleRate);
    source.loop = true;
    source.connect(context.destination);
    source.onended = () => {
      source.disconnect();
      if (this.keepAlive === source) this.keepAlive = null;
    };
    this.keepAlive = source;
    try {
      source.start();
    } catch (error) {
      source.onended = null;
      source.disconnect();
      this.keepAlive = null;
      throw error;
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

  private play(audio: AudioBuffer, generation: number, options: SpeakOptions) {
    const context = this.context;
    const analyser = this.analyser;
    if (!context || !analyser || context.state !== "running") return Promise.reject(new TtsError("unavailable"));
    return new Promise<void>((resolve, reject) => {
      const source = context.createBufferSource();
      source.buffer = audio;
      source.connect(analyser);
      let finished = false;
      const finish = (success = true) => {
        if (finished) return;
        finished = true;
        cancelAnimationFrame(this.animation);
        options.onLevel?.(0);
        if (this.playback?.source === source) this.playback = null;
        source.disconnect();
        if (success) resolve();
      };
      source.onended = () => finish();
      this.playback = { source, finish: () => finish() };
      try { source.start(); } catch (error) { finish(false); reject(error); return; }
      this.animateLevel(generation, options.onLevel);
    });
  }

  private animateLevel(generation: number, onLevel?: (level: number) => void) {
    if (!this.analyser || generation !== this.generation || !this.playback) return;
    const values = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteFrequencyData(values);
    const average = values.reduce((sum, value) => sum + value, 0) / values.length;
    onLevel?.(Math.min(1, average / 70));
    this.animation = requestAnimationFrame(() => this.animateLevel(generation, onLevel));
  }

  private cancelPlayback() {
    this.generation += 1;
    this.request?.abort();
    this.request = null;
    cancelAnimationFrame(this.animation);
    const playback = this.playback;
    if (playback) {
      try { playback.source.stop(); } catch { /* source already ended */ }
      playback.finish();
    }
    this.playback = null;
  }

  cancel() {
    this.cancelPlayback();
  }

  stop() {
    this.cancelPlayback();
    const keepAlive = this.keepAlive;
    if (!keepAlive) return;
    this.keepAlive = null;
    keepAlive.onended = null;
    try { keepAlive.stop(); } catch { /* source already ended */ }
    keepAlive.disconnect();
  }
}

export const tts: SpeechProvider = new AzureSpeechProvider();
