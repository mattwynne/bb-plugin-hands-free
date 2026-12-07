// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { experimental_useAppPanel, useBbNavigate, useSdk, type PluginSidebarThread } from "@get-bb/plugin-sdk/app";

const app = await loadPluginApp(() => import("./app"));
type FeedState = "ready" | "thinking" | "attention" | "failed";
type ReplyEvent = { turnId: string; itemId: string; kind: "start" | "delta" | "complete"; text: string };
function replyFeed(initial: "ready" | "thinking" = "ready") {
  let state: FeedState = initial;
  let archived = false;
  const events: ReplyEvent[] = [];
  return {
    replies: async (input: unknown) => {
      const { after } = input as { after?: number };
      return { state, archived, cursor: events.length, more: false, events: after === undefined ? [] : events.slice(after) };
    },
    setState(next: FeedState) { state = next; },
    append(...items: ReplyEvent[]) { events.push(...items); },
    async update(page: ReturnType<typeof renderSlot>, phase: FeedState | "archived", text?: string) {
      if (phase === "archived") archived = true;
      else state = phase;
      if (text) {
        const id = String(events.length);
        events.push({ kind: "complete", turnId: id, itemId: id, text });
      }
      await page.behavior.emitRealtime("hands-free/thread-state", { threadId: "th_1" });
    },
  };
}

it("registers Hands-Free on the existing sidebar route", () => {
  expect(app.settingsSections).toHaveLength(1);
  expect(app.settingsSections[0]).toMatchObject({ id: "voice" });
  expect(app.settingsSections[0]?.title).toBeUndefined(); // Avoid a duplicate Voice heading.
  expect(app.navPanels).toHaveLength(1);
  expect(app.navPanels[0]).toMatchObject({ id: "hands-free", path: "hands-free", title: "Hands-Free" });

  const page = renderSlot(app.navPanels[0]!, { subPath: "" }, { sidebarThreads: { threads: [] } });
  expect(page.getByRole("main", { name: "Hands-Free" })).toBeTruthy();
  expect(page.getByRole("heading", { name: "Hands-Free" })).toBeTruthy();
  const settingsLink = page.getByRole("link", { name: "Hands-Free settings" });
  expect(settingsLink.getAttribute("href")).toBe("/settings/plugins/hands-free");
  expect(settingsLink.querySelector('[data-icon="Settings"]')).not.toBeNull();
  expect(page.queryByRole("combobox", { name: "Voice" })).toBeNull();
  const unselectedControl = page.getByRole("button", { name: "Start dictating" }) as HTMLButtonElement;
  expect(unselectedControl.disabled).toBe(true);
  expect(unselectedControl.querySelector('[data-icon="Mic"]')).not.toBeNull();
  page.lifecycle.unmount();
});

it("opens the Hands-Free panel for the thread whose header action ran", () => {
  expect(app.threadActions).toHaveLength(1);
  const registration = app.threadActions[0]!;
  expect(registration).toMatchObject({ id: "open-hands-free", title: "Hands-Free", icon: "Mic", placement: "header" });
  const header = renderSlot({
    component: function HeaderAction() {
      const navigate = useBbNavigate();
      const sdk = useSdk();
      const panel = experimental_useAppPanel();
      const action = registration.item({
        thread: {
          id: "th_1", projectId: "prj_1", parentThreadId: null, parentNotifications: "auto",
          archivedAt: null, pinnedAt: null, sectionId: null, isUnread: false, status: "idle", environment: null,
        },
        data: undefined, sdk, navigate, experimental_panel: panel,
      });
      return action && <button onClick={() => void action.run({ requestRename: vi.fn() })}>{action.label}</button>;
    },
  }, {});
  expect(header.inspection.navigateCalls).toEqual([]);
  fireEvent.click(header.getByRole("button", { name: "Hands-Free" }));
  expect(header.inspection.navigateCalls).toEqual([{ method: "toPluginPanel", path: "hands-free", options: { subPath: "th_1" } }]);
  header.lifecycle.unmount();
});

it("keeps page guidance concise and relevant to the selected thread", async () => {
  const page = renderSlot(app.navPanels[0]!, { subPath: "" }, {
    sidebarThreads: { threads: [{ id: "th_1", title: "My thread" } as PluginSidebarThread] },
  });
  expect(page.getByRole("status").textContent).toBe("Choose a thread to begin.");
  expect(page.queryByText("Keep BB open and unlocked while recording or listening.")).toBeNull();
  expect(page.queryByText(/tone confirms recording/i)).toBeNull();
  expect(page.queryByRole("button", { name: /Open thread/ })).toBeNull();
  page.lifecycle.unmount();

  const selectedPage = renderSlot(app.navPanels[0]!, { subPath: "th_1" }, {
    sidebarThreads: { threads: [{ id: "th_1", title: "My thread" } as PluginSidebarThread] },
    rpc: { replies: replyFeed().replies },
  });
  await waitFor(() => expect(selectedPage.getByRole("status").textContent).toBe("Ready. Tap to talk."));
  expect(selectedPage.getByText("Keep BB open and unlocked while recording or listening.")).toBeTruthy();
  expect(selectedPage.queryByText(/Read Aloud is optional/i)).toBeNull();
  expect(selectedPage.queryByTestId("bb-thread-chat")).toBeNull();
  expect(selectedPage.getByRole("button", { name: "Thread activity" }).getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(selectedPage.getByRole("button", { name: "Thread activity" }));
  const activity = selectedPage.getByTestId("bb-thread-chat");
  expect(activity.dataset).toMatchObject({ threadId: "th_1", variant: "timeline", layout: "document" });
  fireEvent.click(selectedPage.getByRole("button", { name: "Thread activity" }));
  expect(selectedPage.queryByTestId("bb-thread-chat")).toBeNull();
  fireEvent.click(selectedPage.getByRole("button", { name: "My thread Open thread" }));
  expect(selectedPage.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "th_1" }]);
  expect(selectedPage.getByRole("button", { name: "Thread activity" }).getAttribute("aria-expanded")).toBe("false");
  selectedPage.lifecycle.unmount();
});
let slot: ReturnType<typeof renderSlot> | undefined;
afterEach(() => {
  slot?.lifecycle.unmount();
  slot = undefined;
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("reuses the cue player through recording, finish, and an Edge reply without breaking capture", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const createObjectURL = vi.fn().mockReturnValueOnce("blob:thinking").mockReturnValueOnce("blob:shared-cue").mockReturnValueOnce("blob:tap-cue").mockReturnValueOnce("blob:reply-cue");
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL: vi.fn() });
  const stopTracks = vi.fn();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [{ stop: stopTracks }] }) },
  });
  class FakeRecorder {
    static isTypeSupported() { return true; }
    mimeType = "audio/mp4";
    state: RecordingState = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["audio"], { type: "audio/mp4" }) });
      this.onstop?.();
    }
  }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  const players: FakeAudio[] = [];
  class FakeAudio {
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    loop = false;
    constructor(public src: string) { players.push(this); }
    play = vi.fn(async () => {});
    pause = vi.fn();
    removeAttribute = vi.fn();
    load = vi.fn();
  }
  vi.stubGlobal("Audio", FakeAudio);
  localStorage.setItem("hands-free.voice.v1", JSON.stringify({ voiceId: "edge:en-US-AriaNeural", speed: 1 }));
  const fetchMock = vi.fn(async (input: string) => input.endsWith("/voices")
    ? { ok: true, json: async () => ({ voices: [{ id: "edge:en-US-AriaNeural", name: "Aria", engine: "edge", language: "en-US", available: true }] }) }
    : input.includes("voice-transcription")
    ? { ok: true, json: async () => ({ text: "Fix the test" }) }
    : { ok: true, json: async () => ({ audioId: "audio-1", url: "/api/v1/plugins/hands-free/http/speech/audio?id=audio-1", expiresAt: Date.now() + 120000 }) });
  vi.stubGlobal("fetch", fetchMock);

  const sent = vi.fn(async (_input: unknown) => ({ accepted: true }));
  const feed = replyFeed();
  slot = renderSlot(app.navPanels[0]!, { subPath: "th_1" }, {
    sidebarThreads: { threads: [{ id: "th_1", title: "My thread" } as PluginSidebarThread] },
    rpc: { send: (input: unknown) => { feed.setState("thinking"); return sent(input); }, replies: feed.replies },
  });
  expect(slot.queryByText("Latest agent reply")).toBeNull();
  expect(slot.queryByText("Read reply")).toBeNull();
  expect(slot.queryByText("Send this reply")).toBeNull();

  await waitFor(() => expect((slot!.getByRole("button", { name: "Start dictating" }) as HTMLButtonElement).disabled).toBe(false));
  const startControl = slot.getByRole("button", { name: "Start dictating" });
  expect(startControl.getAttribute("data-control-state")).toBe("start");
  expect(startControl.className).toContain("size-28");
  expect(startControl.className).toContain("rounded-full");
  expect(startControl.className).toContain("bg-foreground");
  expect(startControl.className).toContain("text-background");
  expect(startControl.className).toContain("focus-visible:ring-2");
  expect(startControl.querySelector('[data-icon="Mic"]')).not.toBeNull();
  expect(players).toHaveLength(0); // opening an idle thread is silent
  fireEvent.click(slot.getByRole("button", { name: "Start dictating" }));
  await waitFor(() => {
    const finishControl = slot!.getByRole("button", { name: "Finish dictating" });
    expect(finishControl.getAttribute("data-control-state")).toBe("complete");
    expect(finishControl.querySelector('[data-icon="ArrowUp"]')).not.toBeNull();
    expect(finishControl.querySelector('[data-icon="ArrowUp"]')?.className).not.toContain("stroke-0");
    expect(finishControl.querySelector("canvas[aria-hidden]")).not.toBeNull();
  });
  expect(players[0]!.src).toBe("blob:tap-cue");
  await act(async () => { fireEvent.click(slot!.getByRole("button", { name: "Finish dictating" })); });
  expect(slot.container.querySelector("canvas")).toBeNull();
  await waitFor(() => expect(sent).toHaveBeenCalledWith({ threadId: "th_1", text: "Fix the test" }));
  expect(fetchMock).toHaveBeenCalledWith("/api/v1/system/voice-transcription", expect.objectContaining({ method: "POST" }));

  expect((slot.getByRole("button", { name: "Working" }) as HTMLButtonElement).disabled).toBe(true);
  Object.defineProperty(players[0]!, "ended", { value: true });
  await feed.update(slot, "thinking");
  expect(players[0]!.pause).not.toHaveBeenCalled();
  await feed.update(slot, "ready", "**The test** is [fixed](https://example.com).");
  await waitFor(() => expect(players[1]?.play).toHaveBeenCalledTimes(2));
  expect(fetchMock).toHaveBeenCalledWith("/api/v1/plugins/hands-free/http/speech/prepare", expect.objectContaining({
    body: expect.stringContaining('"text":"The test is fixed."'),
  }));
  const cuePlayer = players[0]!;
  const player = players[1];
  expect(players).toHaveLength(2);
  expect(player!.src).toBe("/api/v1/plugins/hands-free/http/speech/audio?id=audio-1");
  expect(player!.loop).toBe(false);
  expect(player!.pause).not.toHaveBeenCalled();
  expect(cuePlayer.src).toBe("blob:shared-cue");
  expect(cuePlayer.play).toHaveBeenCalledTimes(2); // capture started, finish; no opening cue
  expect(stopTracks).toHaveBeenCalledOnce();
  const playbackControl = slot.getByRole("button", { name: "Stop audio" });
  expect(playbackControl.getAttribute("data-control-state")).toBe("playback");
  expect(playbackControl.querySelector('[data-icon="Square"]')?.className).toContain("fill-current");
  expect(slot.queryByText("The test is fixed.")).toBeNull();
  await slot.behavior.emitRealtime("hands-free/thread-state", { threadId: "th_2", state: "ready", hasReply: true });
  expect(player!.play).toHaveBeenCalledTimes(2);
  vi.useFakeTimers();
  Object.defineProperty(player, "ended", { value: true, configurable: true });
  await act(async () => {
    player!.onended?.();
  });
  expect(cuePlayer.play).toHaveBeenCalledTimes(3); // post-reply: distinct source, same player
  expect(cuePlayer.src).toBe("blob:reply-cue");
  expect(createObjectURL).toHaveBeenCalledTimes(4);
  const pauses = cuePlayer.pause.mock.calls.length;
  if (player) expect(player.pause).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1199); });
  expect(cuePlayer.pause).toHaveBeenCalledTimes(pauses);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(cuePlayer.pause).toHaveBeenCalledTimes(pauses);
  expect(cuePlayer.removeAttribute).not.toHaveBeenCalled();
  if (player) {
    expect(player.pause).not.toHaveBeenCalled();
    expect(player.removeAttribute).not.toHaveBeenCalled();
    expect(player.load).not.toHaveBeenCalled();
  }
  vi.useRealTimers();

  await feed.update(slot, "thinking");
  expect(players).toHaveLength(2);
  expect(player!.src).toBe("blob:thinking");
  expect(player!.loop).toBe(true);
  Object.defineProperty(player, "ended", { value: false, configurable: true });
  await feed.update(slot, "ready", "Another reply");
  await waitFor(() => expect(player!.play).toHaveBeenCalledTimes(4));
  expect(player!.loop).toBe(false);
  expect(player!.pause).not.toHaveBeenCalled();
  expect(players).toHaveLength(2);
});

it("stops Edge playback without reviving its reply cue from late events", async () => {
  vi.stubGlobal("URL", { createObjectURL: () => "blob:cue", revokeObjectURL: vi.fn() });
  const players: Array<{ play: ReturnType<typeof vi.fn>; onended: (() => void) | null }> = [];
  vi.stubGlobal("Audio", class {
    onended: (() => void) | null = null;
    onerror = null;
    play = vi.fn(async () => {});
    pause = vi.fn(); removeAttribute = vi.fn(); load = vi.fn();
    constructor(public src: string) { players.push(this); }
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/voices")
    ? { ok: true, json: async () => ({ voices: [{ id: "edge:en-GB-SoniaNeural", name: "Sonia", engine: "edge", language: "en-GB", available: true }] }) }
    : { ok: true, json: async () => ({ audioId: "a", url: "/api/v1/plugins/hands-free/http/speech/audio?id=a" }) }));
  const feed = replyFeed();
  slot = renderSlot(app.navPanels[0]!, { subPath: "th_1" }, {
    sidebarThreads: { threads: [{ id: "th_1", title: "My thread" } as PluginSidebarThread] },
    rpc: { replies: feed.replies },
  });
  await waitFor(() => expect(slot!.getByRole("status").textContent).toBe("Ready. Tap to talk."));
  await feed.update(slot, "ready", "Reply");
  await waitFor(() => expect(players[0]?.play).toHaveBeenCalledOnce());
  const late = players[0]!.onended;
  fireEvent.click(slot.getByRole("button", { name: "Stop audio" }));
  act(() => late?.());
  expect(players).toHaveLength(1);
  expect(players[0]!.play).toHaveBeenCalledOnce();
});

it("keeps the final reply playing when its thread archives", async () => {
  vi.stubGlobal("URL", { createObjectURL: () => "blob:cue", revokeObjectURL: vi.fn() });
  const players: Array<{ play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; onended: (() => void) | null }> = [];
  vi.stubGlobal("Audio", class {
    onended: (() => void) | null = null;
    onerror = null; onplaying = null; onpause = null;
    play = vi.fn(async () => {});
    pause = vi.fn(); removeAttribute = vi.fn(); load = vi.fn();
    constructor(public src: string) { players.push(this); }
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/voices")
    ? { ok: true, json: async () => ({ voices: [{ id: "edge:en-GB-SoniaNeural", name: "Sonia", engine: "edge", language: "en-GB", available: true }] }) }
    : { ok: true, json: async () => ({ audioId: "a", url: "/api/v1/plugins/hands-free/http/speech/audio?id=a" }) }));
  const feed = replyFeed();
  slot = renderSlot(app.navPanels[0]!, { subPath: "th_1" }, {
    sidebarThreads: { threads: [{ id: "th_1", title: "My thread" } as PluginSidebarThread] },
    rpc: { replies: feed.replies },
  });
  await waitFor(() => expect(slot!.getByRole("status").textContent).toBe("Ready. Tap to talk."));
  await feed.update(slot, "archived");
  expect(slot.getByText(/Thread archived.*final reply can still play/i)).toBeTruthy();
  await feed.update(slot, "ready", "Final reply");
  await waitFor(() => expect(players[0]?.play).toHaveBeenCalledOnce());
  expect(slot.getByText(/Thread archived.*reply is still playing/i)).toBeTruthy();
  expect((slot.getByRole("button", { name: "Stop audio" }) as HTMLButtonElement).disabled).toBe(false);
  expect(players[0]!.pause).not.toHaveBeenCalled();
  fireEvent.click(slot.getByRole("button", { name: "Stop audio" }));
  expect((slot.getByRole("button", { name: "Start dictating" }) as HTMLButtonElement).disabled).toBe(true);
});

it("reports a browser playback abort without leaking the reply", async () => {
  vi.stubGlobal("URL", { createObjectURL: () => "blob:cue", revokeObjectURL: vi.fn() });
  vi.stubGlobal("Audio", class {
    onended = null; onerror = null; onplaying = null; onpause = null;
    play = vi.fn(async () => { throw new DOMException("The operation was aborted", "AbortError"); });
    pause() {} removeAttribute() {} load() {}
    constructor(public src: string) {}
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/voices")
    ? { ok: true, json: async () => ({ voices: [{ id: "edge:en-GB-SoniaNeural", name: "Sonia", engine: "edge", language: "en-GB", available: true }] }) }
    : { ok: true, json: async () => ({ audioId: "a", url: "/api/v1/plugins/hands-free/http/speech/audio?id=a" }) }));
  const diagnostic = vi.fn(async () => ({ recorded: true }));
  const feed = replyFeed();
  slot = renderSlot(app.navPanels[0]!, { subPath: "th_1" }, {
    sidebarThreads: { threads: [{ id: "th_1", title: "My thread" } as PluginSidebarThread] },
    rpc: { replies: feed.replies, audioDiagnostic: diagnostic },
  });
  await waitFor(() => expect(slot!.getByRole("status").textContent).toBe("Ready. Tap to talk."));
  await feed.update(slot, "ready", "Private answer");
  await waitFor(() => expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({ event: "speech-failed", detail: "aborted" })));
  expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private answer");
});

it("shows the scrolling indicator during browser recognition and removes it on cancellation", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.stubGlobal("URL", { createObjectURL: () => "blob:cue", revokeObjectURL: vi.fn() });
  vi.stubGlobal("Audio", class { play = vi.fn(async () => {}); pause() {} removeAttribute() {} load() {} });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
  const abort = vi.fn();
  class FakeRecognition {
    lang = ""; interimResults = false; continuous = false;
    onresult = null; onerror = null; onend = null;
    start = vi.fn(); stop = vi.fn(); abort = abort;
  }
  vi.stubGlobal("SpeechRecognition", FakeRecognition);
  const feed = replyFeed();
  slot = renderSlot(app.navPanels[0]!, { subPath: "th_1" }, {
    sidebarThreads: { threads: [{ id: "th_1", title: "My thread" } as PluginSidebarThread] },
    rpc: { replies: feed.replies },
  });
  await waitFor(() => expect((slot!.getByRole("button", { name: "Start dictating" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(slot.getByRole("button", { name: "Start dictating" }));
  expect(slot.getByRole("button", { name: "Finish dictating" }).querySelector("canvas")).not.toBeNull();
  await feed.update(slot, "thinking");
  expect(abort).toHaveBeenCalledOnce();
  expect(slot.container.querySelector("canvas")).toBeNull();
});

it("locks the microphone during agent work and unlocks it after a silent idle or failure", async () => {
  const feed = replyFeed("thinking");
  slot = renderSlot(app.navPanels[0]!, { subPath: "th_1" }, {
    sidebarThreads: { threads: [{ id: "th_1", title: "My thread" } as PluginSidebarThread] },
    rpc: {
      replies: feed.replies,
      send: async () => ({ accepted: true }),
    },
  });
  await waitFor(() => expect(slot!.getByRole("status").textContent).toBe("Agent is thinking. Talk is disabled until it finishes."));
  const workingControl = slot.getByRole("button", { name: "Working" }) as HTMLButtonElement;
  expect(workingControl.disabled).toBe(true);
  expect(workingControl.getAttribute("data-control-state")).toBe("working");
  expect(workingControl.querySelector('[data-icon="Spinner"]')?.className).toContain("animate-spin");
  expect(workingControl.querySelector('[data-icon="Spinner"]')?.className).toContain("motion-reduce:animate-none");
  fireEvent.click(slot.getByRole("button", { name: "Thread activity" }));
  expect(slot.getByTestId("bb-thread-chat").dataset.variant).toBe("timeline");
  await feed.update(slot, "attention");
  const attentionControl = slot.getByRole("button", { name: "Needs attention" }) as HTMLButtonElement;
  expect(attentionControl.disabled).toBe(true);
  expect(attentionControl.querySelector('[data-icon="AlertTriangle"]')).not.toBeNull();
  await feed.update(slot, "ready");
  expect((slot.getByRole("button", { name: "Start dictating" }) as HTMLButtonElement).disabled).toBe(false);
  await feed.update(slot, "thinking");
  expect((slot.getByRole("button", { name: "Working" }) as HTMLButtonElement).disabled).toBe(true);
  await feed.update(slot, "failed");
  expect((slot.getByRole("button", { name: "Start dictating" }) as HTMLButtonElement).disabled).toBe(false);
});


it("migrates a retired selection for Edge replies", async () => {
  localStorage.setItem("hands-free.voice.v1", JSON.stringify({ voiceId: "openai:coral", speed: 1.2 }));
  vi.stubGlobal("URL", { createObjectURL: () => "blob:cue", revokeObjectURL: vi.fn() });
  const play = vi.fn(async () => {});
  vi.stubGlobal("Audio", class { play = play; pause() {} removeAttribute() {} load() {} });
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => url.endsWith("/voices")
    ? { ok: true, json: async () => ({ voices: [{ id: "edge:en-GB-SoniaNeural", name: "Sonia", engine: "edge", language: "en-GB", available: true }] }) }
    : { ok: true, json: async () => ({ audioId: "a", url: "/api/v1/plugins/hands-free/http/speech/audio?id=a" }) });
  vi.stubGlobal("fetch", fetcher);
  const feed = replyFeed();
  slot = renderSlot(app.navPanels[0]!, { subPath: "th_1" }, {
    sidebarThreads: { threads: [{ id: "th_1", title: "My thread" } as PluginSidebarThread] },
    rpc: { replies: feed.replies },
  });
  await waitFor(() => expect(slot!.getByRole("status").textContent).toBe("Ready. Tap to talk."));
  await feed.update(slot, "ready", "Hello there");
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("/speech/prepare"), expect.objectContaining({ body: expect.stringContaining('"voiceId":"edge:en-GB-SoniaNeural"') })));
  expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("/speech/prepare"), expect.objectContaining({ body: expect.stringContaining('"speed":1.2') }));
});

it("reads a streamed sentence while working, then recovers a missed idle notification without rereading it", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("URL", { createObjectURL: () => "blob:cue", revokeObjectURL: vi.fn() });
  let player!: FakeAudio;
  class FakeAudio {
    onended: (() => void) | null = null;
    play = vi.fn(async () => {});
    pause() {} removeAttribute() {} load() {}
    constructor() { player = this; }
  }
  vi.stubGlobal("Audio", FakeAudio);
  const prepared: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
    if (url.endsWith("/voices")) return { ok: true, json: async () => ({
      voices: [{ id: "edge:en-GB-SoniaNeural", name: "Sonia", engine: "edge", language: "en-GB", available: true }],
    }) };
    if (url.endsWith("/prepare")) prepared.push(JSON.parse(String(options?.body)).text);
    return { ok: true, json: async () => ({ audioId: "a", url: "/api/v1/plugins/hands-free/http/speech/audio?id=a" }) };
  }));
  const feed = replyFeed("thinking");
  slot = renderSlot(app.navPanels[0]!, { subPath: "th_1" }, {
    sidebarThreads: { threads: [{ id: "th_1", title: "My thread" } as PluginSidebarThread] },
    rpc: { replies: feed.replies },
  });
  await act(async () => {});
  feed.append(
    { kind: "start", turnId: "turn", itemId: "answer", text: "" },
    { kind: "delta", turnId: "turn", itemId: "answer", text: "The first sentence is ready. Here is" },
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(prepared).toEqual(["The first sentence is ready."]);
  expect(slot.getByRole("button", { name: "Stop audio" })).toBeTruthy();
  feed.append({ kind: "complete", turnId: "turn", itemId: "answer", text: "The first sentence is ready. Here is the rest." });
  // Change the snapshot without a realtime notification.
  feed.setState("ready");
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(prepared).toEqual(["The first sentence is ready.", "Here is the rest."]);
  expect(player.play).toHaveBeenCalledTimes(2); // thinking loop and first clip
  await act(async () => { player.onended?.(); });
  expect(player.play).toHaveBeenCalledTimes(3);
  fireEvent.click(slot.getByRole("button", { name: "Stop audio" }));
  expect((slot.getByRole("button", { name: "Start dictating" }) as HTMLButtonElement).disabled).toBe(false);
});

async function mountPlayback(options: { statuses?: number[]; rejectPlay?: boolean; defer?: boolean } = {}) {
  vi.useFakeTimers();
  vi.stubGlobal("URL", { createObjectURL: () => "blob:cue", revokeObjectURL: vi.fn() });
  vi.stubGlobal("MediaError", { MEDIA_ERR_NETWORK: 2 });
  const audioPath = "/api/v1/plugins/hands-free/http/speech/audio";
  const players: FakeAudio[] = [];
  const played: string[] = [];
  const released: string[] = [];
  let rejectPlay = options.rejectPlay;
  class FakeAudio {
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    error = { code: 2 };
    play = vi.fn(async () => {
      if (rejectPlay && this.src?.startsWith(audioPath)) {
        rejectPlay = false;
        throw new DOMException("private playback error", "NotAllowedError");
      }
      if (this.src?.startsWith(audioPath)) played.push(this.src.split("?id=")[1]!);
    });
    pause = vi.fn();
    removeAttribute() { this.src = undefined; }
    load() {}
    constructor(public src?: string) { players.push(this); }
  }
  vi.stubGlobal("Audio", FakeAudio);
  const prepared: Array<{ text: string; attempt: string; signal: AbortSignal; audioId: string }> = [];
  const deferred: Array<(expiresAt: number) => void> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, request?: RequestInit) => {
    if (url.endsWith("/voices")) return { ok: true, json: async () => ({
      voices: [{ id: "edge:en-GB-SoniaNeural", name: "Sonia", engine: "edge", language: "en-GB", available: true }],
    }) };
    if (!url.endsWith("/prepare")) {
      if (request?.method === "DELETE") released.push(url.split("?id=")[1]!);
      return { ok: true };
    }
    const audioId = `clip-${prepared.length + 1}`;
    prepared.push({
      text: JSON.parse(String(request?.body)).text,
      attempt: new Headers(request?.headers).get("x-hands-free-attempt")!,
      signal: request?.signal as AbortSignal,
      audioId,
    });
    const status = options.statuses?.shift() ?? 200;
    if (status !== 200) return { ok: false, status, json: async () => ({ error: "private upstream error" }) };
    const expiresAt = options.defer
      ? await new Promise<number>(resolve => { deferred[prepared.length - 1] = resolve; })
      : Date.now() + 120_000;
    return { ok: true, json: async () => ({ audioId, url: `${audioPath}?id=${audioId}`, expiresAt }) };
  }));
  const diagnostic = vi.fn(async (_input: unknown) => ({ recorded: true }));
  const feed = replyFeed("thinking");
  const page = slot = renderSlot(app.navPanels[0]!, { subPath: "th_1" }, {
    sidebarThreads: { threads: [{ id: "th_1", title: "My thread" } as PluginSidebarThread] },
    rpc: { replies: feed.replies, audioDiagnostic: diagnostic },
  });
  await act(async () => {});
  const push = async (state: FeedState, ...events: Array<Pick<ReplyEvent, "kind" | "text"> & { itemId?: string }>) => {
    feed.append(...events.map(({ itemId = "private-item-id", ...event }) => ({ turnId: "private-turn-id", itemId, ...event })));
    await feed.update(page, state);
  };
  const player = () => players.find(audio => audio.src?.startsWith(audioPath))!;
  return {
    page, push, diagnostic, prepared, player, released,
    texts: () => prepared.map(chunk => chunk.text),
    playedTexts: () => played.map(id => prepared.find(clip => clip.audioId === id)?.text),
    respond: (index: number, expiresAt = Date.now() + 120_000) => act(async () => { deferred[index]!(expiresAt); }),
    end: () => act(async () => { player().onended?.(); }),
    cues: () => diagnostic.mock.calls.filter(([input]) => (input as { event: string }).event === "cue-play").length,
  };
}

it("retries temporary synthesis once, then resumes the failed clip and subsequent final text", async () => {
  const playback = await mountPlayback({ statuses: [200, 504, 502] });
  await playback.push("thinking", { kind: "start", text: "" }, { kind: "delta", text: "First sentence is spoken. Second" });
  const player = playback.player();
  await playback.push("thinking", { kind: "delta", text: " sentence should resume. Final" });
  expect(playback.texts()).toEqual(["First sentence is spoken.", "Second sentence should resume."]);
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(playback.texts()).toEqual(["First sentence is spoken.", "Second sentence should resume.", "Second sentence should resume."]);
  expect(player.pause).not.toHaveBeenCalled();
  expect(playback.page.queryByRole("button", { name: "Resume audio" })).toBeNull();
  await playback.end();
  await playback.push("ready", { kind: "complete", text: "First sentence is spoken. Second sentence should resume. Final sentence arrived later." });
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(playback.prepared).toHaveLength(3);
  expect(playback.cues()).toBe(0);
  expect(playback.page.getByRole("button", { name: "Stop audio" })).toBeTruthy();
  const playsBeforeResume = player.play.mock.calls.length;
  await act(async () => {
    fireEvent.click(playback.page.getByRole("button", { name: "Resume audio" }));
    expect(player.play).toHaveBeenCalledTimes(playsBeforeResume + 1);
    expect(player.src).toBe("blob:cue");
  });
  expect(playback.player()).toBe(player);
  expect(playback.playedTexts().at(-1)).toBe("Second sentence should resume.");
  const [session, turn, item, clip] = playback.prepared[1]!.attempt.split(".");
  expect(playback.prepared.filter(entry => entry.text === "Second sentence should resume.").map(entry => entry.attempt)).toEqual(
    [1, 2, 3].map(attempt => [session, turn, item, clip, attempt].join(".")),
  );
  expect(playback.diagnostic).toHaveBeenCalledWith(expect.objectContaining({
    session, event: "speech-paused", stage: "synthesis", queue: 1,
    scope: { turn: Number(turn), item: Number(item), clip: Number(clip), attempt: 2 },
  }));
  await playback.end();
  expect(playback.playedTexts().at(-1)).toBe("Final sentence arrived later.");
  expect(playback.cues()).toBe(0);
  await playback.end();
  expect(playback.cues()).toBe(1);
  expect(JSON.stringify(playback.diagnostic.mock.calls)).not.toMatch(/private-|private upstream error|sentence should resume/);
});

it("cancels a scheduled synthesis retry when the user stops the turn", async () => {
  const playback = await mountPlayback({ statuses: [503] });
  await playback.push("thinking", { kind: "start", text: "" }, { kind: "delta", text: "The first clip fails. More" });
  expect(playback.diagnostic).toHaveBeenCalledWith(expect.objectContaining({ event: "speech-retry" }));
  fireEvent.click(playback.page.getByRole("button", { name: "Stop audio" }));
  await playback.push("ready", { kind: "complete", text: "The first clip fails. More text stays silent." });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(playback.texts()).toEqual(["The first clip fails."]);
  expect(playback.cues()).toBe(0);
});

it.each(["play", "media"] as const)("pauses on a %s failure and Stop audio discards later text from the turn", async stage => {
  const playback = await mountPlayback({ rejectPlay: stage === "play" });
  await playback.push("thinking", { kind: "start", text: "" }, { kind: "delta", text: "First sentence is interrupted. Second" });
  if (stage === "media") await act(async () => { playback.player().onerror?.(); });
  expect(playback.page.getByRole("button", { name: "Resume audio" })).toBeTruthy();
  expect(playback.diagnostic).toHaveBeenCalledWith(expect.objectContaining({
    event: stage === "play" ? "speech-failed" : "speech-error", stage,
  }));
  fireEvent.click(playback.page.getByRole("button", { name: "Stop audio" }));
  await playback.push("ready", { kind: "complete", text: "The rewritten answer should stay silent." });
  expect(playback.texts()).toEqual(["First sentence is interrupted."]);
  expect(playback.page.queryByRole("button", { name: "Resume audio" })).toBeNull();
  expect(playback.cues()).toBe(0);
});

it.each([true, false])("replaces queued draft speech with a final rewrite (active clip matches: %s)", async activeMatches => {
  const playback = await mountPlayback();
  await playback.push("thinking", { kind: "start", text: "" }, { kind: "delta", text: "Keep the heard sentence. Keep the active" });
  await playback.push("thinking", { kind: "delta", text: " sentence. Discard" });
  await playback.end();
  await playback.push("thinking", { kind: "delta", text: " the queued sentence. Pending" });
  const player = playback.player();
  const staleEnd = player.onended;
  const replacement = "Read the canonical explanation.";
  const finalTail = activeMatches ? replacement : "The active sentence was rewritten. " + replacement;
  await playback.push("ready", {
    kind: "complete",
    text: "Keep the heard sentence. " + (activeMatches ? "Keep the active sentence. " : "") + finalTail,
  });
  expect(playback.cues()).toBe(0);
  if (activeMatches) {
    expect(playback.playedTexts()).toHaveLength(2);
    expect(player.pause).not.toHaveBeenCalled();
    await playback.end();
  } else {
    expect(player.pause).toHaveBeenCalledTimes(1);
    await act(async () => { staleEnd?.(); });
    expect(playback.cues()).toBe(0);
  }
  expect(playback.player()).toBe(player);
  const stale = playback.prepared.find(chunk => chunk.text === "Discard the queued sentence.")!;
  expect(playback.released).toContain(stale.audioId);
  expect(playback.playedTexts()).toEqual(["Keep the heard sentence.", "Keep the active sentence.", finalTail]);
  await playback.end();
  expect(playback.cues()).toBe(1);
});

it("keeps active and queued draft clips and reads the unread tail after an empty completion", async () => {
  const playback = await mountPlayback();
  await playback.push("thinking", { kind: "start", text: "" }, { kind: "delta", text: "Keep the active sentence. Keep the queued" });
  await playback.push("thinking", { kind: "delta", text: " sentence. Read the final fragment" });
  const player = playback.player();
  await playback.push("ready", { kind: "complete", text: "" });
  expect(playback.player()).toBe(player);
  expect(player.pause).not.toHaveBeenCalled();
  expect(playback.diagnostic).toHaveBeenCalledWith(expect.objectContaining({
    event: "speech-reconcile", detail: "draft-fallback", queue: 2,
  }));
  await playback.end();
  await playback.end();
  expect(playback.texts()).toEqual(["Keep the active sentence.", "Keep the queued sentence.", "Read the final fragment"]);
  expect(playback.cues()).toBe(0);
  await playback.end();
  expect(playback.cues()).toBe(1);
});

it.each(["active", "paused"] as const)("keeps an interleaved reply in order when the rewritten item is %s", async state => {
  const playback = await mountPlayback();
  // The other item starts first but its clip only queues after the draft starts playing.
  await playback.push("thinking",
    { itemId: "other", kind: "start", text: "" },
    { kind: "start", text: "" },
    { kind: "delta", text: "The draft opening is obsolete. Pending" },
  );
  await playback.push("thinking", { itemId: "other", kind: "complete", text: "The other item follows." });
  if (state === "paused") await act(async () => { playback.player().onerror?.(); });
  await playback.push("ready", { kind: "complete", text: "Read the canonical opening first." });
  if (state === "paused") {
    await act(async () => { fireEvent.click(playback.page.getByRole("button", { name: "Resume audio" })); });
  }
  expect(playback.playedTexts()).toEqual(["The draft opening is obsolete.", "Read the canonical opening first."]);
  await playback.end();
  expect(playback.playedTexts().at(-1)).toBe("The other item follows.");
});

it("replaces queued draft audio between two other items without moving either", async () => {
  const playback = await mountPlayback();
  await playback.push("thinking",
    { itemId: "playing", kind: "complete", text: "Already playing." },
    { itemId: "before", kind: "complete", text: "Queued before the draft." },
    { kind: "start", text: "" },
    { kind: "delta", text: "The draft opening is obsolete. Pending" },
    { itemId: "after", kind: "complete", text: "Queued after the draft." },
  );
  await playback.push("ready", { kind: "complete", text: "Canonical replacement." });
  for (let clip = 0; clip < 3; clip += 1) await playback.end();
  expect(playback.playedTexts()).toEqual([
    "Already playing.", "Queued before the draft.", "Canonical replacement.", "Queued after the draft.",
  ]);
});

it("prepares the second and third streamed sentences during playback and waits for them in order", async () => {
  const playback = await mountPlayback({ defer: true });
  await playback.push("thinking", { kind: "start", text: "" }, {
    kind: "delta", text: "First sentence starts. Second sentence waits. Third sentence follows. An unfinished",
  });
  expect(playback.texts()).toEqual(["First sentence starts.", "Second sentence waits."]);
  await playback.respond(0);
  expect(playback.playedTexts()).toEqual(["First sentence starts."]);
  expect(playback.texts()).toEqual(["First sentence starts.", "Second sentence waits.", "Third sentence follows."]);
  await playback.respond(2);
  await playback.end();
  expect(playback.playedTexts()).toEqual(["First sentence starts."]);
  expect(playback.cues()).toBe(0);
  await playback.respond(1);
  expect(playback.playedTexts()).toEqual(["First sentence starts.", "Second sentence waits."]);
  await playback.end();
  expect(playback.playedTexts()).toEqual(["First sentence starts.", "Second sentence waits.", "Third sentence follows."]);
});

it("buffers at most four clips ahead and fills the next slot when playback advances", async () => {
  const playback = await mountPlayback();
  const sentences = ["First clip.", "Second clip.", "Third clip.", "Fourth clip.", "Fifth clip.", "Sixth clip."];
  await playback.push("thinking", { kind: "start", text: "" }, {
    kind: "delta", text: sentences.join(" ") + " Pending",
  });
  expect(playback.texts()).toEqual(sentences.slice(0, 5));
  expect(playback.playedTexts()).toEqual(sentences.slice(0, 1));
  await playback.end();
  expect(playback.texts()).toEqual(sentences);
  expect(playback.playedTexts()).toEqual(sentences.slice(0, 2));
});

it("refreshes an expired head during playback and waits to refresh farther-back expired clips", async () => {
  const playback = await mountPlayback({ defer: true });
  await playback.push("thinking", { kind: "start", text: "" }, {
    kind: "delta", text: "First sentence holds the player. Second sentence expires. Third sentence also expires. Pending",
  });
  await playback.respond(0);
  const soon = Date.now() + 2500;
  await playback.respond(1, soon);
  await playback.respond(2, soon);
  await act(async () => { await vi.advanceTimersByTimeAsync(501); }); // before the next feed poll
  expect(playback.released).toEqual(["clip-2", "clip-3"]);
  expect(playback.texts()).toEqual([
    "First sentence holds the player.", "Second sentence expires.", "Third sentence also expires.", "Second sentence expires.",
  ]);
  await playback.respond(3);
  expect(playback.playedTexts()).toEqual(["First sentence holds the player."]);
  await playback.end();
  expect(playback.playedTexts().at(-1)).toBe("Second sentence expires.");
  expect(playback.texts().at(-1)).toBe("Third sentence also expires.");
  await playback.respond(4);
  await playback.end();
  expect(playback.playedTexts().at(-1)).toBe("Third sentence also expires.");
  expect(playback.diagnostic).toHaveBeenCalledWith(expect.objectContaining({
    event: "speech-refresh", stage: "synthesis", detail: "expired",
  }));
});

it.each(["stop", "rewrite", "thread change"] as const)("releases ready and late speech data on %s", async action => {
  const playback = await mountPlayback({ defer: true });
  await playback.push("thinking", { kind: "start", text: "" }, {
    kind: "delta", text: "The first draft is playing. The next draft is buffered. The last draft is preparing. Pending",
  });
  await playback.respond(0);
  await playback.respond(1);
  const staleEnd = playback.player().onended;
  const stale = playback.prepared[2]!;
  if (action === "stop") {
    fireEvent.click(playback.page.getByRole("button", { name: "Stop audio" }));
  } else if (action === "thread change") {
    const Panel = app.navPanels[0]!.component;
    await act(async () => { playback.page.lifecycle.rerender(<Panel subPath="th_2" />); });
  } else {
    await playback.push("ready", { kind: "complete", text: "Only the canonical new reply plays now." });
    await playback.respond(3);
  }
  expect(stale.signal.aborted).toBe(true);
  expect(playback.released).toEqual(expect.arrayContaining(["clip-1", "clip-2"]));
  await playback.respond(2);
  await act(async () => { staleEnd?.(); });
  expect(playback.released).toContain(stale.audioId);
  expect(playback.playedTexts()).toEqual([
    "The first draft is playing.",
    ...(action === "rewrite" ? ["Only the canonical new reply plays now."] : []),
  ]);
  expect(playback.cues()).toBe(0);
});
