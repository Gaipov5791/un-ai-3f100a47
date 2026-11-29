import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "@/routes/index";

const mocks = vi.hoisted(() => ({
  speak: vi.fn(async () => {}),
  unlock: vi.fn(async () => {}),
  stop: vi.fn(), cancel: vi.fn(),
  queryClient: { invalidateQueries: vi.fn() },
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { free: 0, booked: 0 } }),
  useQueryClient: () => mocks.queryClient,
}));
vi.mock("@/components/cockpit/AcousticSphere", () => ({ AcousticSphere: () => null }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    channel: () => ({ on: () => ({ subscribe: () => ({}) }) }),
    removeChannel: vi.fn(),
  },
}));
vi.mock("@/lib/tts", async (original) => ({
  ...await original<typeof import("@/lib/tts")>(),
  tts: mocks,
}));

class Recognition {
  static current: Recognition | undefined;
  onresult: ((event: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  continuous = false;
  start() { Recognition.current = this; }
  stop() { this.onend?.(); }
  abort = vi.fn();
  result(text: string) { this.onresult?.({ results: [[{ transcript: text }]] }); }
}

let requests: { messages: { content: string }[] }[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
  requests = [];
  Recognition.current = undefined;
  Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 2 });
  vi.stubGlobal("SpeechRecognition", Recognition);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("assistant")) {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ reply: "Добрый день! К какому врачу вы хотите записаться?" }));
    }
    return new Response(JSON.stringify({ available: true }));
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function mount() {
  const Component = Route.options.component;
  if (!Component) throw new Error("Cockpit missing");
  render(<Component />);
}

describe("Voice turn ownership", () => {
  it("keeps speech after a one-second pause and sends the full microphone transcript", async () => {
    mount();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Микрофон" })); });
    const rec = Recognition.current;
    if (!rec) throw new Error("Microphone not started");
    vi.useFakeTimers();
    act(() => rec.result("Добрый день"));
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(requests).toHaveLength(0);
    act(() => rec.result("Добрый день, я хочу записаться к врачу"));
    await act(async () => { rec.stop(); });
    expect(requests[0]?.messages.at(-1)?.content).toBe("Добрый день, я хочу записаться к врачу");
    expect(mocks.speak).toHaveBeenCalledWith("Добрый день! К какому врачу вы хотите записаться?", "kk", expect.anything());
  });

  it("detaches the microphone when a ready reply is selected, ignoring its late end event", async () => {
    mount();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Микрофон" })); });
    const rec = Recognition.current;
    if (!rec) throw new Error("Microphone not started");
    act(() => rec.result("Добрый день"));
    const oldEnd = rec.onend;
    fireEvent.click(screen.getByRole("button", { name: "Бүгінгі бос дәрігерлер" }));
    await waitFor(() => expect(mocks.speak).toHaveBeenCalledOnce());
    act(() => oldEnd?.());
    expect(rec.abort).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.messages.at(-1)?.content).toBe("Бүгінгі бос дәрігерлер");
  });
});