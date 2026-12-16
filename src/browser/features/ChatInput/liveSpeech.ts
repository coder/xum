import type { APIClient } from "@/browser/contexts/API";
import { SPEECH_MAX_CHARS, type SpeechModel, type SpeechVoice } from "@/common/constants/speech";

const MAX_PENDING_CHARS = 16_000;
const PHRASE_DELAY_MS = 300;
const PHRASE_TARGET = 96;
const SAMPLE_RATE = 24_000;
const MAX_QUEUED_FRAMES = 2 * SAMPLE_RATE;
const MAX_SOURCES = 64;

type Trigger = "delta" | "queued" | "deadline";

function clauseEnd(prefix: string, trigger: Trigger): number {
  const ready = trigger === "deadline" ? prefix : prefix.replace(/(\d)\.$/u, "$1");
  let end = 0;
  for (const match of ready.matchAll(/[\n。！？]|[.!?,;:]+(?=\s|$)/gu)) {
    end = match.index + match[0].length;
    if (trigger !== "queued" || match[0] === "\n") break;
  }
  return end;
}

function phraseLength(text: string, trigger: Trigger): number {
  const prefix = text.slice(0, SPEECH_MAX_CHARS);
  const end = clauseEnd(prefix, trigger);
  if (end) return end;
  if (trigger !== "deadline" && prefix.length < PHRASE_TARGET) return 0;

  // The last token may be only part of a word, even when the deadline expires.
  const space = prefix.search(/\s+\S*$/u);
  if (space > 0) return space;
  if (prefix.length < SPEECH_MAX_CHARS) return 0;
  return /[\uD800-\uDBFF]$/u.test(prefix) ? prefix.length - 1 : prefix.length;
}

function cancelableIterator<T>(
  stream: AsyncIterable<T>,
  signal: AbortSignal
): AsyncIterator<T, unknown> {
  const iterator = stream[Symbol.asyncIterator]();
  const cancel = () => {
    iterator.return?.().catch(() => undefined);
  };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  return iterator;
}

export class LiveSpeech {
  private context: AudioContext | undefined;
  private pending = "";
  private timer?: ReturnType<typeof setTimeout>;
  private request?: AbortController;
  private nextStart = 0;
  private queuedFrames = 0;
  private resume?: () => void;
  private readonly sources = new Set<AudioBufferSourceNode>();
  private readonly phraseEnds = new Set<AudioBufferSourceNode>();

  constructor(
    private readonly api: APIClient,
    private readonly preferences: { model: SpeechModel; voice: SpeechVoice },
    private readonly onError: (message: string) => void
  ) {
    const unavailable = "Could not start audio. Allow playback in this browser and try again.";
    this.context = new AudioContext();
    this.context.resume().catch(() => {
      if (this.context) this.fail(unavailable);
    });
  }

  text(delta: string): void {
    if (!this.context) return;
    if (this.pending.length + delta.length > MAX_PENDING_CHARS) {
      this.fail("Speech fell too far behind. Press Listen to resume with new replies.");
      return;
    }
    this.pending += delta;
    this.pump();
  }

  flush(): void {
    // Preserve a tool/end boundary even if an older request is still streaming.
    this.text("\n");
  }

  interrupt(): void {
    this.pending = "";
    clearTimeout(this.timer);
    this.timer = undefined;
    this.request?.abort();
    this.resume?.();
    this.resume = undefined;
    this.queuedFrames = 0;
    this.request = undefined;
    this.phraseEnds.clear();
    for (const source of this.sources) source.stop();
    this.sources.clear();
    this.nextStart = 0;
  }

  close(): void {
    this.interrupt();
    this.context?.close().catch(() => undefined);
    this.context = undefined;
  }

  private fail(message: string): void {
    this.close();
    this.onError(message);
  }

  private nextPhrase(trigger: Trigger): string | undefined {
    this.pending = this.pending.trimStart();
    if (!this.pending) return;
    const length = phraseLength(this.pending, trigger);
    if (!length) {
      if (this.timer == null && /\s|\d\.$/u.test(this.pending)) {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.pump("deadline");
        }, PHRASE_DELAY_MS);
      }
      return;
    }

    clearTimeout(this.timer);
    this.timer = undefined;
    const text = this.pending.slice(0, length).trim();
    this.pending = this.pending.slice(length);
    return text;
  }

  private pump(trigger: Trigger = "delta"): void {
    // One stream at a time, at most one synthesized phrase ahead of playback.
    if (!this.context || this.request || this.phraseEnds.size >= 2) return;
    const text = this.nextPhrase(trigger);
    if (!text) return;
    this.request = new AbortController();
    const { signal } = this.request;
    this.speak(this.context, text, signal).then(
      (last) => {
        if (signal.aborted) return;
        if (this.sources.has(last)) this.phraseEnds.add(last);
        this.request = undefined;
        this.pump("queued");
      },
      () => {
        if (!signal.aborted) {
          this.fail("Could not play speech. Check your OpenAI settings and try again.");
        }
      }
    );
  }

  private get availableFrames(): number {
    if (this.sources.size >= MAX_SOURCES) return 0;
    return MAX_QUEUED_FRAMES - this.queuedFrames;
  }

  private async speak(context: AudioContext, text: string, signal: AbortSignal) {
    const { model, voice } = this.preferences;
    const stream = await this.api.voice.speak({ text, model, voice }, { signal });
    const iterator = cancelableIterator(stream, signal);
    let carry = "";
    let last: AudioBufferSourceNode | undefined;
    while (!signal.aborted) {
      const { done, value } = await iterator.next();
      signal.throwIfAborted();
      if (done) break;
      if (value.type === "error") throw new Error("Speech request failed");
      let bytes = carry + atob(value.audioBase64);
      while (bytes.length >= 2) {
        const frames = Math.min(Math.floor(bytes.length / 2), SAMPLE_RATE, this.availableFrames);
        last = this.play(context, bytes, frames);
        bytes = bytes.slice(frames * 2);
        if (this.availableFrames === 0) {
          await new Promise<void>((resolve) => {
            this.resume = resolve;
          });
          signal.throwIfAborted();
          this.resume = undefined;
        }
      }
      carry = bytes;
    }
    if (!last || carry) throw new Error("Incomplete speech audio");
    return last;
  }

  private play(context: AudioContext, bytes: string, frames: number): AudioBufferSourceNode {
    const buffer = context.createBuffer(1, frames, SAMPLE_RATE);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) {
      const sample = bytes.charCodeAt(i * 2) | (bytes.charCodeAt(i * 2 + 1) << 8);
      samples[i] = (sample >= 32768 ? sample - 65536 : sample) / 32768;
    }

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = () => {
      if (!this.sources.delete(source)) return;
      this.queuedFrames -= frames;
      this.resume?.();
      if (this.phraseEnds.delete(source)) this.pump("queued");
    };
    const start = Math.max(context.currentTime, this.nextStart);
    source.start(start);
    this.sources.add(source);
    this.queuedFrames += frames;
    this.nextStart = start + buffer.duration;
    return source;
  }
}
