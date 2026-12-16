import type { APIClient } from "@/browser/contexts/API";
import { SPEECH_MAX_CHARS, type SpeechModel, type SpeechVoice } from "@/common/constants/speech";

const MAX_PENDING_CHARS = 16_000;
const PHRASE_DELAY_MS = 300;
const PHRASE_TARGET = 96;
const SAMPLE_RATE = 24_000;

function phraseLength(text: string, due: boolean): number {
  const prefix = text.slice(0, SPEECH_MAX_CHARS);
  const boundary = /[\n。！？]|[.!?,;:]+(?=\s|$)/u.exec(prefix);
  if (boundary) return boundary.index + boundary[0].length;
  if (!due && prefix.length < PHRASE_TARGET) return 0;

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

  private nextPhrase(due: boolean): string | undefined {
    this.pending = this.pending.trimStart();
    if (!this.pending) return;
    const length = phraseLength(this.pending, due);
    if (!length) {
      if (this.timer == null && /\s/u.test(this.pending)) {
        this.timer = setTimeout(() => this.pump(true), PHRASE_DELAY_MS);
      }
      return;
    }

    clearTimeout(this.timer);
    this.timer = undefined;
    const text = this.pending.slice(0, length).trim();
    this.pending = this.pending.slice(length);
    return text;
  }

  private pump(due = false): void {
    // One stream at a time, at most one synthesized phrase ahead of playback.
    if (!this.context || this.request || this.phraseEnds.size >= 2) return;
    const text = this.nextPhrase(due);
    if (!text) return;
    this.request = new AbortController();
    const { signal } = this.request;
    this.speak(this.context, text, signal).then(
      (last) => {
        if (signal.aborted) return;
        if (this.sources.has(last)) this.phraseEnds.add(last);
        this.request = undefined;
        this.pump();
      },
      () => {
        if (!signal.aborted) {
          this.fail("Could not play speech. Check your OpenAI settings and try again.");
        }
      }
    );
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
      const bytes = carry + atob(value.audioBase64);
      carry = bytes.length % 2 ? bytes.slice(-1) : "";
      if (bytes.length >= 2) last = this.play(context, bytes);
    }
    if (!last || carry) throw new Error("Incomplete speech audio");
    return last;
  }

  private play(context: AudioContext, bytes: string): AudioBufferSourceNode {
    const buffer = context.createBuffer(1, Math.floor(bytes.length / 2), SAMPLE_RATE);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) {
      const sample = bytes.charCodeAt(i * 2) | (bytes.charCodeAt(i * 2 + 1) << 8);
      samples[i] = (sample >= 32768 ? sample - 65536 : sample) / 32768;
    }

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = () => {
      this.sources.delete(source);
      if (this.phraseEnds.delete(source)) this.pump();
    };
    const start = Math.max(context.currentTime, this.nextStart);
    source.start(start);
    this.sources.add(source);
    this.nextStart = start + buffer.duration;
    return source;
  }
}
