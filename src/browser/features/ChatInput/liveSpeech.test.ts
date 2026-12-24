import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import type { APIClient } from "@/browser/contexts/API";
import {
  createControllableAsyncIterable,
  createTestApiClient,
  type ControllableAsyncIterable,
  type TestApiOutput,
} from "@/browser/testUtils";
import { SPEECH_MAX_CHARS } from "@/common/constants/speech";
import { LiveSpeech } from "./liveSpeech";

type Speak = APIClient["voice"]["speak"];
type SpeechEvent = TestApiOutput<Speak> extends AsyncIterable<infer Event> ? Event : never;
interface Request {
  input: Parameters<Speak>[0];
  signal?: AbortSignal;
  stream: ControllableAsyncIterable<SpeechEvent>;
}

class AudioContextStub {
  currentTime = 5;
  resumed = false;
  closed = false;
  readonly destination = {};
  readonly playback: Array<{ at: number; samples: number[]; stopped: boolean; end: () => void }> =
    [];

  resume() {
    this.resumed = true;
    return Promise.resolve();
  }

  close() {
    this.closed = true;
    return Promise.resolve();
  }

  createBuffer(channels: number, frames: number, rate: number) {
    expect([channels, rate]).toEqual([1, 24_000]);
    const samples = new Float32Array(frames);
    return { duration: frames / rate, getChannelData: () => samples };
  }

  createBufferSource() {
    const { playback, destination } = this;
    const entry = { at: 0, samples: [] as number[], stopped: false, end: () => source.onended?.() };
    const source = {
      buffer: undefined as AudioBuffer | undefined,
      onended: undefined as (() => void) | undefined,
      connect(output: unknown) {
        expect(output).toBe(destination);
      },
      start(at: number) {
        entry.at = at;
        entry.samples = Array.from(this.buffer?.getChannelData(0) ?? []);
        playback.push(entry);
      },
      stop() {
        entry.stopped = true;
      },
    };
    return source;
  }
}

const original = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
const schedule = setImmediate;
const settle = () => new Promise<void>((resolve) => schedule(() => resolve()));
const advance = (ms: number) =>
  (jest as typeof jest & { advanceTimersByTime(ms: number): void }).advanceTimersByTime(ms);

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
  if (original) Object.defineProperty(globalThis, "AudioContext", original);
  else Reflect.deleteProperty(globalThis, "AudioContext");
});

function setup() {
  const audio = new AudioContextStub();
  Object.defineProperty(globalThis, "AudioContext", {
    configurable: true,
    value: function () {
      return audio;
    },
  });
  const requests: Request[] = [];
  const errors: string[] = [];
  const onReturn = jest.fn();
  const api = createTestApiClient({
    voice: {
      speak(input, options) {
        const stream = createControllableAsyncIterable<SpeechEvent>({ onReturn });
        requests.push({ input, stream, signal: options?.signal });
        return Promise.resolve(stream.iterable);
      },
    },
  });
  const speech = new LiveSpeech(api, { model: "tts-1", voice: "nova" }, (e) => errors.push(e));
  return {
    speech,
    audio,
    requests,
    errors,
    onReturn,
    phrases: () => requests.map(({ input }) => input.text),
  };
}

function pcm(...bytes: number[]): SpeechEvent {
  return { type: "audio", audioBase64: btoa(String.fromCharCode(...bytes)) };
}

async function finish(request: Request) {
  request.stream.push(pcm(0, 64));
  await settle();
  request.stream.close();
  await settle();
}

test("plays split PCM before the stream ends and prefetches just one phrase without overlap", async () => {
  const { speech, audio, requests, phrases } = setup();
  expect(audio.resumed).toBe(true);
  speech.text("First sen");
  speech.text("tence. Second!");
  speech.flush();
  speech.text("Third?");
  expect(requests.map((r) => r.input)).toEqual([
    { text: "First sentence.", model: "tts-1", voice: "nova" },
  ]);
  requests[0].stream.push(pcm(0, 128, 52));
  await settle();
  expect(audio.playback[0]).toMatchObject({ at: 5, samples: [-1] });
  requests[0].stream.push(pcm(18, 255, 127));
  await settle();
  expect(audio.playback[1]).toMatchObject({
    at: 5 + 1 / 24000,
    samples: [4660 / 32768, 32767 / 32768],
  });
  requests[0].stream.close();
  await settle();
  await finish(requests[1]);
  expect(audio.playback[2].at).toBeCloseTo(5 + 3 / 24000, 10);
  expect(phrases()).toEqual(["First sentence.", "Second!"]);
  audio.playback[1].end();
  await settle();
  expect(phrases()).toEqual(["First sentence.", "Second!", "Third?"]);
});

test("sends the first clause immediately, then batches a queued list up to a partial word", async () => {
  const { speech, requests, phrases, audio } = setup();
  const list = Array.from({ length: 40 }, (_, i) => `item ${i},`);
  speech.text(list.join(" ") + " par");
  expect(phrases()).toEqual([list[0]]);
  await finish(requests[0]);
  expect(phrases()).toEqual([list[0], list.slice(1).join(" ")]);
  speech.text("tial");
  speech.flush();
  speech.text("Later.");
  await finish(requests[1]);
  audio.playback[0].end();
  expect(phrases().at(-1)).toBe("partial");
});

test("holds a possible decimal until more text, a deadline or a flush", () => {
  const { speech, phrases } = setup();
  speech.text("Coverage 93.");
  speech.text("75%.");
  expect(phrases()).toEqual(["Coverage 93.75%."]);
  speech.interrupt();
  speech.text("42.");
  expect(phrases()).toHaveLength(1);
  advance(300);
  expect(phrases().at(-1)).toBe("42.");
  speech.interrupt();
  speech.text("Count 3.");
  speech.flush();
  expect(phrases().at(-1)).toBe("Count 3.");
});

test("limits tiny queued sources, resumes in order and releases a stalled stream on mute", async () => {
  const { speech, requests, audio, onReturn, errors } = setup();
  speech.text("Many chunks.");
  for (let i = 0; i < 2000; i++) requests[0].stream.push(pcm(i % 256, 0));
  await settle();
  const queued = audio.playback.length;
  expect(queued).toBeLessThanOrEqual(64);
  audio.playback[0].end();
  await settle();
  expect(audio.playback[queued].samples).toEqual([queued / 32768]);
  speech.close();
  expect(onReturn).toHaveBeenCalledTimes(1);
  expect(audio.playback.slice(1).every((entry) => entry.stopped)).toBe(true);
  audio.playback[1].end();
  await settle();
  expect(audio.playback).toHaveLength(queued + 1);
  expect(errors).toEqual([]);
});

test("bounds a single oversized chunk to two seconds of scheduled PCM and drains its tail", async () => {
  const { speech, requests, audio } = setup();
  speech.text("Long chunk.");
  requests[0].stream.push({
    type: "audio",
    audioBase64: btoa("\x00@".repeat(48_000) + "\x00\x80"),
  });
  await settle();
  expect(audio.playback.reduce((sum, entry) => sum + entry.samples.length, 0)).toBeLessThanOrEqual(
    48_000
  );
  audio.playback[0].end();
  await settle();
  expect(audio.playback.at(-1)).toMatchObject({ at: 7, samples: [-1] });
});

test("steady deltas cannot starve speech or split the unfinished word across a flush", async () => {
  const { speech, requests, phrases } = setup();
  speech.text("Here are ");
  for (const delta of ["some ", "useful ", "ex"]) {
    advance(80);
    speech.text(delta);
  }
  advance(120);
  expect(phrases()).toEqual(["Here are some useful"]);
  speech.text("amples");
  speech.flush();
  speech.text("Later");
  speech.flush();
  await finish(requests[0]);
  expect(phrases()).toEqual(["Here are some useful", "examples"]);
});

test("length fallback sends complete words early and caps even a single oversized token", async () => {
  const { speech, requests, audio, phrases } = setup();
  const words = "lengthy words ".repeat(10);
  speech.text(words + "unt");
  expect(phrases()).toEqual([words.trim()]);
  const token = "x".repeat(SPEECH_MAX_CHARS - 1) + "😃done";
  speech.text("il " + token);
  speech.flush();
  for (let i = 0; i < requests.length; i++) {
    await finish(requests[i]);
    audio.playback[i].end();
    await settle();
  }
  expect(phrases().slice(0, 2)).toEqual([words.trim(), "until"]);
  expect(phrases().slice(2).join("")).toBe(token);
  for (const text of phrases()) {
    expect(text.length).toBeLessThanOrEqual(SPEECH_MAX_CHARS);
    expect(text).not.toMatch(/[\uD800-\uDBFF]$/u);
  }
});

test("interrupt cancels queued text, timers, playback and stale audio; close is terminal", async () => {
  const { speech, requests, audio, errors, phrases, onReturn } = setup();
  speech.text("Canceled words ");
  advance(240);
  speech.interrupt();
  speech.text("No stale deadline ");
  advance(100);
  expect(requests).toHaveLength(0);
  speech.interrupt();
  speech.text("Old. Queued.");
  requests[0].stream.push(pcm(0, 64));
  await settle();
  requests[0].stream.push(pcm(0, 128));
  speech.interrupt();
  expect(requests[0].signal?.aborted).toBe(true);
  expect(onReturn).toHaveBeenCalledTimes(1);
  expect(audio.playback[0].stopped).toBe(true);
  speech.text("New.");
  audio.playback[0].end();
  await settle();
  requests[1].stream.push(pcm(0, 32));
  await settle();
  expect(audio.playback.slice(1)).toMatchObject([{ at: 5, samples: [0.25] }]);
  speech.close();
  expect(audio.closed).toBe(true);
  expect(audio.playback[1].stopped).toBe(true);
  expect(requests[1].signal?.aborted).toBe(true);
  expect(onReturn).toHaveBeenCalledTimes(2);
  speech.text("Forbidden.");
  speech.flush();
  await settle();
  expect(phrases()).toEqual(["Old.", "New."]);
  expect(errors).toEqual([]);
});

test("an error shuts down speech without exposing provider details", async () => {
  const { speech, requests, errors, audio } = setup();
  speech.text("Private. Next.");
  requests[0].stream.push({ type: "error", message: "sensitive provider response" });
  await settle();
  expect(errors).toHaveLength(1);
  expect(errors[0]).not.toContain("sensitive");
  expect(audio.closed).toBe(true);
  expect(requests).toHaveLength(1);
});
