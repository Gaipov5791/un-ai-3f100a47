import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeWav, needsServerStt } from "@/lib/stt";

function ua(agent: string, touch = 5) {
  vi.stubGlobal("navigator", { userAgent: agent, platform: "", maxTouchPoints: touch });
}
afterEach(() => vi.unstubAllGlobals());

describe("server speech recognition routing", () => {
  it("uses the server for Kazakh on iPhone", () => {
    ua("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)");
    expect(needsServerStt("kk", true)).toBe(true);
  });
  it("keeps the built-in recognizer for Russian on iPhone", () => {
    ua("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)");
    expect(needsServerStt("ru", true)).toBe(false);
  });
  it("keeps the built-in recognizer for Kazakh on Android", () => {
    ua("Mozilla/5.0 (Linux; Android 14; Pixel 7)");
    expect(needsServerStt("kk", true)).toBe(false);
  });
  it("uses the server when the browser has no recognizer", () => {
    ua("Mozilla/5.0 (Linux; Android 14) Telegram");
    expect(needsServerStt("ru", false)).toBe(true);
  });
  it("encodes 16 kHz mono WAV", () => {
    expect(encodeWav(new Float32Array(160)).size).toBe(44 + 320);
  });
});
