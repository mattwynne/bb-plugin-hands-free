import { useCallback, useEffect, useRef, useState } from "react";
import { definePluginApp, experimental_Icon as Icon, experimental_THREAD_ACTION_GROUPS, experimental_useSidebarThreads, ThreadChat, UrlLink, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { AudioDiagnostic, PlaybackScope, rpcContract } from "./server";
import { createVoiceCues, type VoiceCues } from "./voice-cues";
import { createThinkingLoopUrl } from "./media-ready-cue";
import { RecordingWaveform } from "./recording-waveform";
import { prepareSpeech, releaseSpeech, SpeechPreparationError } from "./voice-client";
import { heardSpeechPrefix, matchingSpeechPrefix, plainSpeechText, speechChunks, splitSpeechText, stableSpeechPrefix, streamedSpeechChunks } from "./speech-text";
import { useVoiceSettings, VoiceSettingsPage, voiceLabel } from "./voice-settings";

// Web Speech is not part of every iOS WebView. Keep the keyboard-dictation
// path usable when SpeechRecognition is absent or permission is denied.
interface RecognitionResult { isFinal: boolean; 0: { transcript: string } }
interface RecognitionEvent { resultIndex: number; results: ArrayLike<RecognitionResult> }
interface Recognition {
  lang: string; interimResults: boolean; continuous: boolean;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void; stop(): void; abort(): void;
}
type RecognitionConstructor = new () => Recognition;
function recognitionConstructor(): RecognitionConstructor | undefined {
  const browser = window as Window & { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
}

interface ReplyItem {
  turnId: string;
  scope: Pick<PlaybackScope, "turn" | "item">;
  text: string;
  offset: number;
  heard: string[];
  complete: boolean;
}
interface SpeechChunk {
  item: ReplyItem;
  text: string;
  clip: number;
  attempt: number;
  retriedSynthesis: boolean;
  preparation: Preparation;
}
type PreparedAudio = Awaited<ReturnType<typeof prepareSpeech>>;
type Preparation =
  | { kind: "idle" | "expired" }
  | { kind: "preparing"; controller: AbortController }
  | { kind: "retry"; timer: ReturnType<typeof setTimeout> }
  | { kind: "ready"; audio: PreparedAudio; voiceLabel: string }
  | { kind: "failed"; notice: string };

// The server allows two requests and eight total jobs across all clients.
// One playing clip plus up to four buffered clips leaves room for other callers.
const PREPARE_CONCURRENCY = 2;
const SPEECH_LOOKAHEAD = 4;
const AUDIO_EXPIRY_MARGIN_MS = 2000;

const clipScope = ({ item, clip, attempt }: SpeechChunk) => ({ ...item.scope, clip, attempt });
function HandsFreePage({ subPath }: { subPath: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const voice = useVoiceSettings();
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const preparationCount = useRef(0);
  const speechId = useRef<string | null>(null);
  const navigate = useBbNavigate();
  const { threads, status: threadsStatus } = experimental_useSidebarThreads();
  let selectedId = "";
  try { selectedId = decodeURIComponent(subPath.split("/")[0] ?? ""); } catch { /* Invalid URL: leave selection empty. */ }
  // The sidebar can drop an archived thread while its final reply is still
  // being prepared or played. Retain only the current selection's identity.
  const selectedSnapshot = useRef<(typeof threads)[number] | null>(null);
  const listed = threads.find((thread) => thread.id === selectedId);
  if (listed) selectedSnapshot.current = listed;
  else if (selectedSnapshot.current?.id !== selectedId) selectedSnapshot.current = null;
  const selected = listed ?? selectedSnapshot.current;
  const [archivedId, setArchivedId] = useState<string | null>(null);
  const unavailable = Boolean(selectedId && threadsStatus === "ready" && !listed);
  const archived = Boolean(selected?.isArchived || archivedId === selectedId);
  const canDictate = Boolean(listed && !archived);
  const [fallbackText, setFallbackText] = useState("");
  const [showFallback, setShowFallback] = useState(false);
  const [retryText, setRetryText] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [waveformStream, setWaveformStream] = useState<MediaStream | null>(null);
  const [busy, setBusy] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [audioPaused, setAudioPaused] = useState(false);
  const [phase, setPhase] = useState<"loading" | "ready" | "thinking" | "attention">("loading");
  const [notice, setNotice] = useState("");
  const [showActivity, setShowActivity] = useState(false);
  const recognition = useRef<Recognition | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const recordingStream = useRef<MediaStream | null>(null);
  const recordingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const thinkingUrl = useRef<string | null>(null);
  const thinking = useRef(false);
  const playbackCleanupTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const headExpiryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sequence = useRef(0);
  const captureGeneration = useRef(0);
  const sending = useRef(false);
  const active = useRef(false);
  const pendingSpeech = useRef<SpeechChunk[]>([]);
  const playing = useRef<SpeechChunk | null>(null);
  const paused = useRef(false);
  const replySettled = useRef(false);
  const readyCuePending = useRef(false);
  const stoppedSinceReady = useRef(false);
  const mutedTurns = useRef(new Set<string>());
  const syncReplies = useRef<() => void>(() => {});
  const advanceSpeech = useRef<() => void>(() => {});
  const cues = useRef<VoiceCues | null>(null);
  const phaseRef = useRef<typeof phase>("loading");
  const phaseToken = useRef(0);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const diagnosticSession = useRef(crypto.randomUUID());
  const diagnosticStart = useRef(performance.now());
  const diagnosticCounters = useRef({ turn: 0, item: 0, clip: 0 });
  const report = useCallback((event: AudioDiagnostic["event"], detail: AudioDiagnostic["detail"] = "none", scope?: PlaybackScope, stage?: AudioDiagnostic["stage"]) => {
    void rpc.call("audioDiagnostic", {
      session: diagnosticSession.current, event, detail,
      elapsedMs: Math.min(3_600_000, Math.floor(performance.now() - diagnosticStart.current)),
      ...(scope && { scope, queue: pendingSpeech.current.length }),
      ...(stage && { stage }),
    }).catch(() => {});
  }, [rpc]);
  const pausePlayback = useCallback((value: boolean) => {
    paused.current = value;
    setAudioPaused(value);
  }, []);
  useEffect(() => {
    cues.current = createVoiceCues(report);
    if (typeof URL.createObjectURL === "function") thinkingUrl.current = createThinkingLoopUrl();
    return () => {
      cues.current?.dispose();
      cues.current = null;
      if (thinkingUrl.current) URL.revokeObjectURL(thinkingUrl.current);
      thinkingUrl.current = null;
    };
  }, [report]);

  const clearHeadExpiry = useCallback(() => {
    if (headExpiryTimer.current !== null) clearTimeout(headExpiryTimer.current);
    headExpiryTimer.current = null;
  }, []);

  const stopAudio = useCallback(() => {
    sequence.current += 1;
    const chunk = playing.current;
    if (chunk) report("speech-cancel", "aborted", clipScope(chunk));
    playing.current = null;
    thinking.current = false;
    if (speechId.current) releaseSpeech(speechId.current);
    speechId.current = null;
    clearHeadExpiry();
    if (playbackCleanupTimer.current !== null) clearTimeout(playbackCleanupTimer.current);
    playbackCleanupTimer.current = null;
    if (audio.current) {
      // Keep the speech player for same-thread recovery and source changes.
      // The thread effect disposes it when the selection changes.
      const player = audio.current;
      player.onended = null;
      player.onerror = null;
      player.onplaying = null;
      player.onpause = null;
      if (!player.ended) {
        if (!player.paused) player.pause();
        player.removeAttribute("src");
        player.load();
      }
    }
    cues.current?.stopCue(); // stop playback, but keep the already-used cue player
    setSpeaking(false);
  }, [clearHeadExpiry, report]);

  const startThinking = useCallback(() => {
    if (thinking.current || playing.current || paused.current || stoppedSinceReady.current || !thinkingUrl.current || !active.current) return;
    if (playbackCleanupTimer.current !== null) clearTimeout(playbackCleanupTimer.current);
    playbackCleanupTimer.current = null;
    thinking.current = true;
    const player = audio.current ?? new Audio();
    audio.current = player;
    player.onended = null;
    player.onerror = () => { if (thinking.current) { thinking.current = false; report("thinking-failed"); } };
    player.onpause = () => { if (thinking.current) report("thinking-pause", "paused"); };
    player.src = thinkingUrl.current;
    player.loop = true;
    player.onplaying = () => { if (thinking.current) report("thinking-playing"); };
    report("thinking-play");
    void player.play().catch(() => {
      if (thinking.current && audio.current === player) {
        thinking.current = false;
        report("thinking-failed");
      }
    });
  }, [report]);

  const transition = useCallback((next: typeof phase, retainThinking = false) => {
    phaseToken.current += 1;
    phaseRef.current = next;
    setPhase(next);
    if (next === "thinking") startThinking();
    else if (!retainThinking && thinking.current && !playing.current) stopAudio();
    return phaseToken.current;
  }, [startThinking, stopAudio]);

  const finishPlayback = useCallback(() => {
    if (!active.current || !replySettled.current || !readyCuePending.current ||
        stoppedSinceReady.current || playing.current || pendingSpeech.current.length || paused.current) return;
    readyCuePending.current = false;
    const mine = sequence.current;
    const playReadyCue = () => {
      if (mine !== sequence.current || !active.current) return;
      // Play the distinct local reply chime through the established cue
      // player, keeping that player allocated for subsequent replies as well.
      void cues.current?.ready().then((played) => {
        if (!played && mine === sequence.current && active.current) {
          setNotice("Ready tone unavailable or blocked by iOS.");
        }
      });
    };
    playReadyCue();
    playbackCleanupTimer.current = setTimeout(() => {
      playbackCleanupTimer.current = null;
      if (mine === sequence.current) stopAudio();
    }, 1200);
  }, [stopAudio]);
  const cancelCapture = useCallback(() => {
    captureGeneration.current += 1;
    recognition.current?.abort();
    recognition.current = null;
    if (recorder.current?.state === "recording") { recorder.current.onstop = null; recorder.current.stop(); }
    recorder.current = null;
    recordingStream.current?.getTracks().forEach((track) => track.stop());
    recordingStream.current = null;
    if (recordingTimer.current) clearTimeout(recordingTimer.current);
    recordingTimer.current = null;
    setListening(false);
    setWaveformStream(null);
    setBusy(false);
  }, []);

  const cancelPreparation = useCallback((chunk: SpeechChunk) => {
    const preparation = chunk.preparation;
    if (preparation.kind === "preparing") preparation.controller.abort();
    else if (preparation.kind === "retry") clearTimeout(preparation.timer);
    else if (preparation.kind === "ready") releaseSpeech(preparation.audio.audioId);
    else return;
    chunk.preparation = { kind: "idle" };
    report("speech-cancel", "aborted", clipScope(chunk), "synthesis");
  }, [report]);

  const mutePlayback = useCallback(() => {
    const first = playing.current ?? pendingSpeech.current[0];
    if (first) report("speech-stop", "none", clipScope(first));
    if (playing.current) mutedTurns.current.add(playing.current.item.turnId);
    for (const chunk of pendingSpeech.current) {
      mutedTurns.current.add(chunk.item.turnId);
      cancelPreparation(chunk);
    }
    pendingSpeech.current = [];
    stoppedSinceReady.current = true;
    readyCuePending.current = false;
    pausePlayback(false);
    stopAudio();
  }, [cancelPreparation, pausePlayback, report, stopAudio]);

  const prepareChunk = useCallback(async (chunk: SpeechChunk) => {
    const controller = new AbortController();
    const request = { kind: "preparing", controller } as const;
    chunk.preparation = request;
    preparationCount.current += 1;
    chunk.attempt += 1;
    const scope = clipScope(chunk);
    const { selectedVoice, speed } = voiceRef.current;
    try {
      if (!selectedVoice.available) {
        report("speech-failed", "voice-unavailable", scope, "synthesis");
        chunk.preparation = { kind: "failed", notice: "Selected voice unavailable. Choose another Edge voice or tap Resume audio." };
        return;
      }
      report("speech-prepare", "none", scope, "synthesis");
      const attempt = [diagnosticSession.current, scope.turn, scope.item, scope.clip, scope.attempt].join(".");
      const data = await prepareSpeech(chunk.text, selectedVoice.id, speed, controller.signal, attempt);
      if (chunk.preparation !== request) { releaseSpeech(data.audioId); return; }
      if (data.expiresAt <= Date.now() + AUDIO_EXPIRY_MARGIN_MS) {
        releaseSpeech(data.audioId);
        throw new SpeechPreparationError(true);
      }
      chunk.preparation = { kind: "ready", audio: data, voiceLabel: voiceLabel(selectedVoice) };
      report("speech-ready", "none", scope, "synthesis");
    } catch (error) {
      if (chunk.preparation !== request) return;
      report("speech-failed", "none", scope, "synthesis");
      if (error instanceof SpeechPreparationError && error.temporary && !chunk.retriedSynthesis) {
        chunk.retriedSynthesis = true;
        report("speech-retry", "none", scope, "synthesis");
        const timer = setTimeout(() => {
          chunk.preparation = { kind: "idle" };
          advanceSpeech.current();
        }, 500);
        chunk.preparation = { kind: "retry", timer };
      } else {
        chunk.preparation = { kind: "failed", notice: "Could not prepare audio. Tap Resume audio to try again." };
      }
    } finally {
      preparationCount.current -= 1;
      queueMicrotask(() => advanceSpeech.current());
    }
  }, [report]);

  const playPrepared = useCallback(async (chunk: SpeechChunk, prepared: Extract<Preparation, { kind: "ready" }>) => {
    const data = prepared.audio;
    playing.current = chunk;
    speechId.current = data.audioId;
    if (playbackCleanupTimer.current !== null) clearTimeout(playbackCleanupTimer.current);
    playbackCleanupTimer.current = null;
    cues.current?.stopCue();
    const mine = ++sequence.current;
    const owner = selectedRef.current;
    const scope = clipScope(chunk);
    const isCurrent = () => mine === sequence.current && playing.current === chunk && owner === selectedRef.current;
    const retainUnread = (notice: string, stage: AudioDiagnostic["stage"]) => {
      chunk.preparation = { kind: "idle" };
      pendingSpeech.current.unshift(chunk);
      pausePlayback(true);
      playing.current = null;
      report("speech-paused", "none", scope, stage);
      stopAudio();
      setNotice(notice);
    };
    setSpeaking(true);
    try {
      const player = audio.current ?? new Audio();
      audio.current = player;
      thinking.current = false;
      player.loop = false;
      player.onended = () => {
        if (!isCurrent()) return;
        report("speech-ended", "none", scope);
        releaseSpeech(data.audioId);
        speechId.current = null;
        playing.current = null;
        if (!chunk.item.complete) chunk.item.heard.push(chunk.text);
        if (pendingSpeech.current.length) advanceSpeech.current();
        else {
          setSpeaking(false);
          setNotice(phaseRef.current === "ready" ? "Ready. Tap to talk." : "Waiting for more from the agent…");
          finishPlayback();
        }
      };
      player.onerror = () => {
        if (!isCurrent()) return;
        report("speech-error", player.error?.code === MediaError.MEDIA_ERR_NETWORK ? "network" : "other", scope, "media");
        retainUnread("Audio interrupted. Tap Resume audio to continue.", "media");
      };
      player.onplaying = () => { if (isCurrent()) report("speech-playing", "none", scope); };
      player.onpause = () => { if (isCurrent()) report("speech-pause", "paused", scope); };
      player.src = data.url;
      report("speech-play", "none", scope, "play");
      await player.play();
      if (isCurrent()) setNotice(`Reading with ${prepared.voiceLabel}. Tap Stop audio at any time.`);
    } catch (error) {
      if (!isCurrent()) return;
      const errorName = error && typeof error === "object" && "name" in error ? error.name : null;
      report("speech-failed", errorName === "AbortError" ? "aborted" : errorName === "NotAllowedError" ? "not-allowed" : errorName === "NetworkError" ? "network" : "other", scope, "play");
      retainUnread("Could not play audio. Tap Resume audio to continue.", "play");
    }
  }, [finishPlayback, pausePlayback, report, stopAudio]);

  const pumpSpeech = useCallback(() => {
    clearHeadExpiry();
    if (!active.current || selectedRef.current !== selectedId || paused.current ||
        recorder.current || recognition.current || phaseRef.current === "attention") return;
    const queue = pendingSpeech.current;
    // Reconciliation can insert ahead of existing preparations. Trim anything
    // pushed out of the window so the head always has room to make progress.
    for (const chunk of queue.slice(SPEECH_LOOKAHEAD)) cancelPreparation(chunk);
    for (const chunk of queue.slice(0, SPEECH_LOOKAHEAD)) {
      const preparation = chunk.preparation;
      if (preparation.kind === "ready" && preparation.audio.expiresAt <= Date.now() + AUDIO_EXPIRY_MARGIN_MS) {
        releaseSpeech(preparation.audio.audioId);
        chunk.preparation = { kind: "expired" };
      }
    }
    const head = queue[0];
    if (!playing.current && head) {
      const preparation = head.preparation;
      if (preparation.kind === "ready") {
        queue.shift();
        void playPrepared(head, preparation);
        if (paused.current) return;
      } else if (preparation.kind === "failed") {
        pausePlayback(true);
        report("speech-paused", "none", clipScope(head), "synthesis");
        stopAudio();
        setNotice(preparation.notice);
        return;
      } else {
        setSpeaking(true);
        setNotice("Preparing audio…");
      }
    }
    for (const chunk of queue.slice(0, SPEECH_LOOKAHEAD)) {
      if (preparationCount.current >= PREPARE_CONCURRENCY || chunk.preparation.kind === "failed") break;
      if (chunk.preparation.kind === "idle") void prepareChunk(chunk);
      else if (chunk.preparation.kind === "expired" && chunk === queue[0]) {
        report("speech-refresh", "expired", clipScope(chunk), "synthesis");
        void prepareChunk(chunk);
      }
    }
    const next = queue[0]?.preparation;
    if (playing.current && next?.kind === "ready") {
      headExpiryTimer.current = setTimeout(
        () => advanceSpeech.current(),
        Math.max(0, next.audio.expiresAt - Date.now() - AUDIO_EXPIRY_MARGIN_MS),
      );
    }
  }, [cancelPreparation, clearHeadExpiry, pausePlayback, playPrepared, prepareChunk, report, selectedId, stopAudio]);

  useEffect(() => {
    advanceSpeech.current = pumpSpeech;
    cancelCapture();
    setFallbackText("");
    setShowFallback(false);
    setRetryText(null);
    setArchivedId(null);
    pendingSpeech.current = [];
    mutedTurns.current.clear();
    pausePlayback(false);
    replySettled.current = false;
    readyCuePending.current = false;
    stoppedSinceReady.current = false;
    active.current = true;
    transition("loading");
    setNotice(selectedId ? "Checking thread status…" : "Choose a thread to begin.");
    stopAudio();

    let disposed = false;
    let inFlight = false;
    let requested = false;
    let timer: ReturnType<typeof setTimeout>;
    let cursor: number | undefined;
    const drafts = new Map<string, ReplyItem>();
    const turns = new Map<string, number>();

    const newItem = (turnId: string, text: string): ReplyItem => {
      let turn = turns.get(turnId);
      if (turn === undefined) {
        turn = ++diagnosticCounters.current.turn;
        turns.set(turnId, turn);
      }
      return { turnId, scope: { turn, item: ++diagnosticCounters.current.item }, text, offset: 0, heard: [], complete: false };
    };
    const enqueue = (item: ReplyItem, texts: string[], position?: number) => {
      if (!texts.length) return;
      const chunks = texts.map((text): SpeechChunk => ({
        item, text, clip: ++diagnosticCounters.current.clip, attempt: 0, retriedSynthesis: false,
        preparation: { kind: "idle" } as const,
      }));
      const nextItem = position ?? pendingSpeech.current.findIndex(chunk => chunk.item.scope.item > item.scope.item);
      if (nextItem < 0) pendingSpeech.current.push(...chunks);
      else pendingSpeech.current.splice(nextItem, 0, ...chunks);
      stoppedSinceReady.current = false;
      readyCuePending.current = true;
    };
    const reconcile = (item: ReplyItem, completedText: string) => {
      // BB can deliver an empty completion after streaming text for the item.
      const finalText = completedText || item.text;
      const queuedPrefix = item.text.slice(0, item.offset);
      if (finalText.startsWith(queuedPrefix)) {
        enqueue(item, speechChunks(finalText.slice(item.offset)));
        const detail = !completedText && finalText ? "draft-fallback" : finalText === queuedPrefix ? "matched" : "append";
        report("speech-reconcile", detail, item.scope);
        return;
      }
      const canonical = plainSpeechText(finalText);
      let offset = heardSpeechPrefix(canonical, item.heard);
      const activeChunk = playing.current?.item === item ? playing.current : null;
      // Capture the slot before filtering. Clips from other items keep their order.
      const replacedAt = activeChunk ? 0 : pendingSpeech.current.findIndex(chunk => chunk.item === item);
      pendingSpeech.current = pendingSpeech.current.filter(chunk => {
        if (chunk.item !== item) return true;
        cancelPreparation(chunk);
        return false;
      });
      if (activeChunk) {
        const match = matchingSpeechPrefix(canonical.slice(offset), activeChunk.text);
        if (match) offset += match;
        else stopAudio();
      }
      enqueue(item, splitSpeechText(canonical.slice(offset)), replacedAt < 0 ? undefined : replacedAt);
      if (paused.current && !pendingSpeech.current.length) {
        pausePlayback(false);
        setNotice(phaseRef.current === "ready" ? "Ready. Tap to talk." : "Waiting for more from the agent…");
      }
      report("speech-reconcile", offset ? "rewrite" : "restart", item.scope);
    };

    const sync = async () => {
      if (!selectedId || disposed) return;
      if (inFlight) { requested = true; return; }
      clearTimeout(timer);
      inFlight = true;
      requested = false;
      const token = phaseToken.current;
      try {
        const result = await rpc.call("replies", cursor === undefined ? { threadId: selectedId } : { threadId: selectedId, after: cursor });
        if (disposed || selectedRef.current !== selectedId) return;
        if (token !== phaseToken.current || (sending.current && result.state === "ready")) {
          // A send started while this request was outstanding. Keep the cursor
          // so the next read can reconcile the actual turn.
          return;
        }
        cursor = result.cursor;
        requested ||= result.more;
        replySettled.current = !result.more && result.state === "ready";
        if (result.archived) {
          setArchivedId(selectedId);
          if (recorder.current || recognition.current) cancelCapture();
        }
        for (const event of result.events) {
          if (mutedTurns.current.has(event.turnId)) continue;
          const key = JSON.stringify([event.turnId, event.itemId]);
          if (event.kind === "start") {
            if (!drafts.has(key)) drafts.set(key, newItem(event.turnId, event.text));
            continue;
          }
          const draft = drafts.get(key);
          if (event.kind === "complete") {
            const item = draft ?? newItem(event.turnId, "");
            reconcile(item, event.text);
            item.complete = true;
            item.text = "";
            item.heard = [];
            drafts.delete(key);
            continue;
          }
          if (!draft) continue; // A message already in flight when this view opened.
          draft.text += event.text;
          const pending = draft.text.slice(draft.offset);
          const length = stableSpeechPrefix(pending);
          if (length) {
            enqueue(draft, streamedSpeechChunks(pending.slice(0, length)));
            draft.offset += length;
          }
        }

        const settled = !result.more && (result.state === "ready" || result.state === "failed");
        if (settled) {
          for (const [key, draft] of drafts) {
            if (mutedTurns.current.has(draft.turnId)) {
              drafts.delete(key);
              continue;
            }
            enqueue(draft, speechChunks(draft.text.slice(draft.offset)));
            draft.offset = draft.text.length;
          }
        }
        const previous = phaseRef.current;
        const next = result.state === "failed" ? "ready" : result.state;
        if (next !== previous && (!result.more || next !== "ready")) {
          if (next === "thinking" && previous === "ready") stoppedSinceReady.current = false;
          if (next !== "ready" && (recorder.current || recognition.current)) cancelCapture();
          transition(next, next === "ready" && Boolean(playing.current || pendingSpeech.current.length));
          if (next === "ready" && previous !== "loading" && !stoppedSinceReady.current) readyCuePending.current = true;
          if (!paused.current) {
            if (result.state === "failed") setNotice("Agent stopped with an error. Open the thread to inspect it.");
            else if (next === "attention") setNotice("Agent needs your attention. Open the thread to respond.");
            else if (!playing.current && !pendingSpeech.current.length) {
              setNotice(next === "ready" ? "Ready. Tap to talk." : "Agent is thinking. Talk is disabled until it finishes.");
            }
          }
        }
        pumpSpeech();
        finishPlayback();
      } catch {
        if (!disposed && phaseRef.current === "loading") setNotice("Could not check thread status. Retrying…");
      } finally {
        inFlight = false;
        if (!disposed) timer = setTimeout(sync, requested ? 0 : phaseRef.current === "ready" ? 4000 : 1000);
      }
    };
    syncReplies.current = () => { void sync(); };
    void sync();
    return () => {
      disposed = true;
      clearTimeout(timer);
      syncReplies.current = () => {};
      active.current = false;
      phaseToken.current += 1;
      cancelCapture();
      for (const chunk of pendingSpeech.current) cancelPreparation(chunk);
      pendingSpeech.current = [];
      stopAudio();
      if (audio.current) {
        audio.current.removeAttribute("src");
        audio.current.load();
        audio.current = null;
      }
    };
  }, [selectedId, stopAudio, rpc, transition, cancelCapture, cancelPreparation, pumpSpeech, pausePlayback, report, finishPlayback]);

  useRealtime("hands-free/thread-state", (payload) => {
    if (payload && typeof payload === "object" && "threadId" in payload && payload.threadId === selectedRef.current) {
      syncReplies.current();
    }
  });

  const sendText = async (text: string, threadId: string) => {
    const message = text.trim();
    if (!message || message.length > 12000 || !active.current || selectedRef.current !== threadId || sending.current) {
      if (message.length > 12000) setNotice("Dictation is too long to send. Try a shorter message.");
      return;
    }
    sending.current = true;
    stoppedSinceReady.current = false;
    replySettled.current = false;
    readyCuePending.current = false;
    setBusy(true);
    setRetryText(null);
    const token = transition("thinking");
    report("thinking");
    setNotice("Sending your words…");
    try {
      await rpc.call("send", { threadId, text: message });
      if (active.current && selectedRef.current === threadId && phaseRef.current === "thinking") {
        setNotice("Sent. Agent is thinking…");
      }
    } catch (error) {
      if (active.current && selectedRef.current === threadId) {
        setRetryText(message);
        // A rejected send may mean the thread was already running. Query the
        // real state instead of enabling the microphone over an active turn.
        try {
          const current = await rpc.call("state", { threadId });
          if (phaseToken.current === token) {
            transition(current.state);
          }
        } catch { if (phaseToken.current === token) transition("attention"); }
        setNotice(error instanceof Error ? `Not sent: ${error.message}` : "Not sent. Try again.");
      }
    } finally {
      sending.current = false;
      if (active.current && selectedRef.current === threadId) {
        setBusy(false);
        syncReplies.current();
      }
    }
  };

  const startBrowserRecognition = () => {
    const Constructor = recognitionConstructor();
    if (!Constructor) {
      setShowFallback(true);
      setNotice("Microphone unavailable. Use the iPhone keyboard microphone below, then tap Send.");
      window.setTimeout(() => document.getElementById("hands-free-fallback")?.focus(), 0);
      return;
    }
    stopAudio();
    const instance = new Constructor();
    recognition.current = instance;
    const owner = selectedId;
    let recognized = "";
    let failed = false;
    instance.lang = navigator.language || "en-US";
    instance.interimResults = true;
    instance.continuous = false;
    instance.onresult = (event) => {
      recognized = Array.from(event.results)
        .filter((result) => result.isFinal)
        .map((result) => result[0]?.transcript ?? "")
        .join(" ").trim();
    };
    instance.onerror = (event) => {
      failed = true;
      setBusy(false);
      setShowFallback(true);
      setNotice(`Microphone unavailable (${event.error}). Use the iPhone keyboard microphone below.`);
    };
    instance.onend = () => {
      if (recognition.current !== instance) return; // cancelled or changed thread
      recognition.current = null;
      setListening(false);
      setWaveformStream(null);
      if (!failed && recognized) void sendText(recognized, owner);
      else { setBusy(false); if (!failed) setNotice("No words heard. Tap to talk and try again."); }
    };
    try {
      instance.start(); // Synchronous tap gesture, required by iOS permissions.
      cues.current?.started();
      setListening(true);
      setNotice("Listening. Tap Finish dictating to send your words.");
    } catch {
      recognition.current = null;
      setShowFallback(true);
      setNotice("Could not start the microphone. Use the iPhone keyboard microphone below.");
    }
  };
  const startListening = async () => {
    stopAudio();
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      startBrowserRecognition();
      return;
    }
    const owner = selectedId;
    const capture = ++captureGeneration.current;
    setBusy(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (capture !== captureGeneration.current || selectedRef.current !== owner) { stream.getTracks().forEach((track) => track.stop()); return; }
      const mimeType = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find((type) => MediaRecorder.isTypeSupported(type));
      const instance = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const chunks: BlobPart[] = [];
      let recordingFailed = false;
      recorder.current = instance;
      recordingStream.current = stream;
      instance.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      instance.onerror = () => {
        recordingFailed = true;
        if (instance.state === "recording") instance.stop();
        setShowFallback(true);
        setNotice("Recording failed. Use the iPhone keyboard microphone below.");
      };
      instance.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        if (recordingTimer.current) clearTimeout(recordingTimer.current);
        recordingStream.current = null;
        recorder.current = null;
        setListening(false);
        setWaveformStream(null);
        if (capture !== captureGeneration.current || selectedRef.current !== owner) return;
        if (recordingFailed) { setBusy(false); return; }
        const blob = new Blob(chunks, { type: instance.mimeType || "audio/mp4" });
        if (!blob.size) { setBusy(false); setNotice("No audio was recorded. Try again."); return; }
        setBusy(true);
        setNotice("Transcribing…");
        try {
          const form = new FormData();
          form.set("file", blob, instance.mimeType.includes("webm") ? "dictation.webm" : "dictation.mp4");
          const response = await fetch("/api/v1/system/voice-transcription", { method: "POST", body: form });
          if (!response.ok) throw new Error(`Transcription failed (${response.status})`);
          const data: unknown = await response.json();
          if (!data || typeof data !== "object" || !("text" in data) || typeof data.text !== "string") throw new Error("Invalid transcription response");
          if (capture !== captureGeneration.current || selectedRef.current !== owner) return;
          if (!data.text.trim()) { setNotice("No words heard. Tap to talk and try again."); return; }
          await sendText(data.text, owner);
        } catch (error) {
          if (capture === captureGeneration.current && active.current) {
            setShowFallback(true);
            setNotice(`${error instanceof Error ? error.message : "Transcription unavailable"}. Use the iPhone keyboard microphone below. Check BB voice transcription settings.`);
          }
        } finally { if (capture === captureGeneration.current && active.current) setBusy(false); }
      };
      instance.start();
      cues.current?.started();
      setBusy(false);
      setWaveformStream(stream);
      setListening(true);
      setNotice("Recording. Tap Finish dictating; recording ends automatically after one minute.");
      recordingTimer.current = setTimeout(() => {
        if (instance.state === "recording") { cues.current?.finished(); setBusy(true); setListening(false); setWaveformStream(null); instance.stop(); }
      }, 60000);
    } catch {
      if (capture === captureGeneration.current) {
        recordingStream.current?.getTracks().forEach((track) => track.stop());
        recordingStream.current = null;
        setShowFallback(true);
        setNotice("Microphone permission or recording unavailable. Use the iPhone keyboard microphone below.");
      }
    } finally { if (capture === captureGeneration.current && !recorder.current) setBusy(false); }
  };
  const stopListening = () => {
    cues.current?.finished();
    setBusy(true);
    if (recorder.current?.state === "recording") recorder.current.stop();
    else recognition.current?.stop();
    setListening(false);
    setWaveformStream(null);
  };
  const stopReply = () => {
    mutePlayback();
    setNotice(phaseRef.current === "ready" ? "Ready. Tap to talk." : "Audio stopped. Waiting for the agent.");
  };
  const resumeReply = () => {
    const next = pendingSpeech.current[0];
    if (!next) return;
    report("speech-resume", "none", clipScope(next));
    if (next.preparation.kind === "failed") next.preparation = { kind: "idle" };
    pausePlayback(false);
    // Start the media player inside the tap handler on iOS, before the
    // asynchronous prepare request. The reply takes over that same element.
    startThinking();
    pumpSpeech();
  };
  const controlState = audioPaused
    ? "resume"
    : speaking
    ? "playback"
    : !canDictate
      ? "start"
      : listening
        ? "complete"
        : busy || phase === "loading" || phase === "thinking"
          ? "working"
          : phase === "attention"
            ? "attention"
            : "start";
  const controlLabel = controlState === "resume" ? "Resume audio" : controlState === "playback"
    ? "Stop audio"
    : controlState === "complete"
      ? "Finish dictating"
      : controlState === "working"
        ? phase === "loading" ? "Checking thread" : "Working"
        : controlState === "attention"
          ? "Needs attention"
          : "Start dictating";
  const controlIcon = controlState === "resume" ? "Play" : controlState === "playback"
    ? "Square"
    : controlState === "complete"
      ? "ArrowUp"
      : controlState === "working"
        ? "Spinner"
        : controlState === "attention"
          ? "AlertTriangle"
          : "Mic";
  const controlDisabled = audioPaused ? phase === "attention" : !speaking && (!canDictate || busy || phase !== "ready");
  return (
    <main className="h-full min-h-0 overflow-y-auto px-4 py-5" aria-label="Hands-Free">
      <div className="mx-auto max-w-xl space-y-5 pb-12">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-2xl font-bold">Hands-Free</h1>
          <UrlLink href="/settings/plugins/hands-free" aria-label="Hands-Free settings" title="Voice settings" className="inline-flex size-11 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <Icon name="Settings" className="size-5" aria-hidden />
          </UrlLink>
        </div>
        <label className="block text-base font-semibold" htmlFor="hands-free-thread">Thread</label>
        <select id="hands-free-thread" className="w-full min-h-14 rounded-xl border bg-background px-3 text-base" value={selectedId} onChange={(event) => navigate.toPluginPanel("hands-free", { subPath: encodeURIComponent(event.target.value) })}>
          <option value="">Choose a thread</option>
          {threads.map((thread) => <option key={thread.id} value={thread.id}>{thread.title || thread.titleFallback || thread.id}</option>)}
          {selected && !listed && <option value={selectedId}>{selected.title || selected.titleFallback || selected.id} (no longer in list)</option>}
        </select>
        {threadsStatus === "error" && <p role="alert">Unable to load threads.</p>}
        {selectedId && !selected && threadsStatus !== "loading" && <p role="alert">Thread not in the current list. Select another thread.</p>}
        {selected && (archived || unavailable) && <p role="status">{archived ? "Thread archived." : "Thread no longer in the current list."} {audioPaused ? "You can resume or stop the reply here." : speaking ? "The reply is still playing; you can stop it at any time." : "Any final reply can still play here. Choose another thread to dictate."}</p>}
        <div className="flex justify-center py-2">
          <button type="button" disabled={controlDisabled} onClick={audioPaused ? resumeReply : speaking ? stopReply : listening ? stopListening : startListening}
            className="inline-flex size-28 shrink-0 cursor-pointer flex-col items-center justify-center gap-1 rounded-full bg-foreground text-background transition-colors duration-150 hover:bg-foreground/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-40"
            aria-pressed={listening} aria-label={controlLabel} data-control-state={controlState}>
            <Icon name={controlIcon} className={`size-9 ${controlState === "working" ? "animate-spin motion-reduce:animate-none" : controlState === "playback" ? "fill-current [&_*]:stroke-0" : ""}`} aria-hidden />
            {listening && <RecordingWaveform stream={waveformStream} />}
          </button>
        </div>
        {audioPaused && <button type="button" onClick={stopReply} className="min-h-12 w-full rounded-xl border px-3 text-base font-semibold">Stop audio</button>}
        {retryText && <button type="button" disabled={!canDictate || busy || speaking || audioPaused || phase !== "ready"} onClick={() => void sendText(retryText, selectedId)} className="min-h-16 w-full rounded-xl border px-3 text-lg font-semibold disabled:opacity-40">Retry sending</button>}
        {showFallback && <div className="space-y-3 rounded-xl border p-4">
          <label htmlFor="hands-free-fallback" className="block font-semibold">Keyboard dictation fallback</label>
          <textarea id="hands-free-fallback" rows={3} maxLength={12000} value={fallbackText} onChange={(event) => setFallbackText(event.target.value)} placeholder="Use the iPhone keyboard microphone" className="w-full rounded-xl border bg-background p-4 text-lg" />
          <button type="button" disabled={!canDictate || !fallbackText.trim() || busy || speaking || audioPaused || phase !== "ready"} onClick={() => {
            const text = fallbackText;
            setFallbackText("");
            void sendText(text, selectedId);
          }} className="min-h-16 w-full rounded-xl bg-primary px-3 text-lg font-bold text-primary-foreground disabled:opacity-40">Send dictated text</button>
        </div>}
        {notice && <p role="status" aria-live="polite" className="rounded-xl border p-3 text-sm">{notice}</p>}
        {selected && <section aria-label="Thread activity" className="rounded-xl border">
          <button type="button" onClick={() => navigate.toThread(selectedId)} className="flex min-h-12 w-full items-center justify-between gap-3 rounded-t-xl border-b px-3 py-2 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span className="min-w-0 break-words font-semibold underline underline-offset-4">{selected.title || selected.titleFallback || selected.id}</span>
            <span className="shrink-0 text-muted-foreground">Open thread <span aria-hidden="true">↗</span></span>
          </button>
          <button type="button" aria-expanded={showActivity} aria-controls="hands-free-activity" onClick={() => setShowActivity((value) => !value)} className="flex min-h-12 w-full items-center justify-between px-3 text-left text-sm font-semibold">
            Thread activity <span aria-hidden="true">{showActivity ? "▾" : "▸"}</span>
          </button>
          <div id="hands-free-activity" hidden={!showActivity} className="border-t px-2 py-2">
            {/* Host timeline owns live reasoning/tool events and history; do not proxy them through voice RPC. */}
            {showActivity && <ThreadChat key={selectedId} threadId={selectedId} variant="timeline" layout="document" />}
          </div>
        </section>}
        {selected && <p className="text-xs text-muted-foreground">Keep BB open and unlocked while recording or listening.</p>}
      </div>
    </main>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "voice", component: VoiceSettingsPage });
  app.slots.navPanel({ id: "hands-free", title: "Hands-Free", icon: "Mic", path: "hands-free", component: HandsFreePage });
  app.slots.experimental_threadAction({
    id: "open-hands-free",
    title: "Hands-Free",
    icon: "Mic",
    group: experimental_THREAD_ACTION_GROUPS.open,
    placement: "header",
    item: ({ thread, navigate }) => ({
      label: "Hands-Free",
      icon: "Mic",
      run: () => navigate.toPluginPanel("hands-free", { subPath: thread.id }),
    }),
  });
});
