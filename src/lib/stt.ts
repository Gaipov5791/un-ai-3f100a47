// Records microphone audio as 16 kHz mono WAV and transcribes it on the server (Azure STT).
// Used where the browser's own recognizer cannot handle the language (e.g. Kazakh on iPhone).
const TARGET_RATE = 16000;

export function encodeWav(samples: Float32Array, rate = TARGET_RATE) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buffer);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); str(8, "WAVE"); str(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

export function downsample(input: Float32Array, from: number, to = TARGET_RATE) {
  if (from === to) return input;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio), end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0; for (let j = start; j < end; j++) sum += input[j] ?? 0;
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

export type ServerRecording = { stop: () => void; cancel: () => void; result: Promise<Blob | null> };

/** Must be called inside the user's tap. Auto-stops after 1.5 s of silence following speech, or 15 s. */
export async function startServerRecording(onLevel: (level: number) => void): Promise<ServerRecording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const Ctx = window.AudioContext || (window as any).webkitAudioContext;
  const ctx: AudioContext = new Ctx();
  await ctx.resume().catch(() => undefined);
  const source = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  let heard = false, quietSince = 0, done = false, cancelled = false;
  const started = performance.now();
  let resolve!: (b: Blob | null) => void;
  const result = new Promise<Blob | null>((r) => (resolve = r));
  const finish = () => {
    if (done) return; done = true;
    proc.disconnect(); source.disconnect(); stream.getTracks().forEach((t) => t.stop());
    void ctx.close().catch(() => undefined); onLevel(0);
    if (cancelled || !heard) return resolve(null);
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const all = new Float32Array(total); let o = 0;
    for (const c of chunks) { all.set(c, o); o += c.length; }
    resolve(encodeWav(downsample(all, ctx.sampleRate)));
  };
  proc.onaudioprocess = (e) => {
    if (done) return;
    const data = new Float32Array(e.inputBuffer.getChannelData(0));
    chunks.push(data);
    let sq = 0; for (let i = 0; i < data.length; i++) sq += (data[i] ?? 0) ** 2;
    const rms = Math.sqrt(sq / data.length);
    onLevel(Math.min(1, rms * 12));
    const now = performance.now();
    if (rms > 0.02) { heard = true; quietSince = 0; } else if (heard && !quietSince) quietSince = now;
    if ((heard && quietSince && now - quietSince > 1500) || now - started > 15000) finish();
  };
  source.connect(proc); proc.connect(ctx.destination);
  return { stop: finish, cancel: () => { cancelled = true; finish(); }, result };
}

export async function transcribe(wav: Blob, lang: "kk" | "ru", sessionId: string): Promise<string> {
  const res = await fetch(`/api/public/stt?lang=${lang}&session_id=${encodeURIComponent(sessionId)}`, {
    method: "POST", headers: { "Content-Type": "audio/wav" }, body: wav,
  });
  if (!res.ok) throw new Error(`stt_${res.status}`);
  const json = (await res.json()) as { text?: string };
  return json.text ?? "";
}

/** iPhone/iPad browsers (all WebKit) have no Kazakh in the built-in recognizer. */
export function needsServerStt(lang: "kk" | "ru", hasBrowserRecognizer: boolean) {
  if (!hasBrowserRecognizer) return true;
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return lang === "kk" && ios;
}
