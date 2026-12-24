import { AsyncIteratorClass } from "@orpc/server";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import type { SpeechEvent, SpeechInput } from "@/common/orpc/schemas/api";
import { Err, Ok, type Result } from "@/common/types/result";
import { getErrorMessage } from "@/common/utils/errors";
import { normalizeOpenAICompatibleBaseURL } from "@/common/utils/providers/baseUrl";
import { isProviderDisabledInConfig } from "@/common/utils/providers/isProviderDisabled";
import { resolveProviderCredentials } from "@/node/utils/providerRequirements";
import { ProvidersConfigStore, type Config } from "@/node/config";
import type { ExperimentsService } from "./experimentsService";

const OPENAI_BASE_URL = "https://api.openai.com/v1";

interface OpenAITranscriptionConfig {
  apiKey?: string;
  baseUrl?: string;
  baseURL?: string;
  enabled?: unknown;
}

function speechAudioBody(
  response: Response,
  signal: AbortSignal
): ReadableStream<Uint8Array> | null {
  if (!response.ok || signal.aborted) return null;
  const contentType = response.headers.get("content-type") ?? "";
  return /json|^text\//i.test(contentType) ? null : response.body;
}

async function* readSpeechAudio(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal
): AsyncGenerator<SpeechEvent, void> {
  const reader = body.getReader();
  const cancel = () => {
    reader.cancel().catch(() => undefined);
    reader.releaseLock();
  };
  signal.addEventListener("abort", cancel, { once: true });
  let receivedAudio = false;
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) break;
      if (!value.byteLength) continue;
      receivedAudio = true;
      yield { type: "audio", audioBase64: Buffer.from(value).toString("base64") };
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  if (!receivedAudio && !signal.aborted) {
    yield { type: "error", message: "OpenAI returned no speech audio. Try another model." };
  }
}

export class VoiceService {
  private readonly providersConfigStore: ProvidersConfigStore;

  constructor(config: Config, providersConfigStore?: ProvidersConfigStore) {
    this.providersConfigStore = providersConfigStore ?? new ProvidersConfigStore(config.rootDir);
  }

  speak(input: SpeechInput, experiments: ExperimentsService, signal?: AbortSignal) {
    const disconnect = new AbortController();
    const stream = this.streamSpeech(
      input,
      experiments,
      signal ? AbortSignal.any([signal, disconnect.signal]) : disconnect.signal
    );
    // A generator queues return() behind a pending next(). Abort first so a
    // disconnect can interrupt fetch or a blocked read even without a caller signal.
    return new AsyncIteratorClass(
      () => stream.next(),
      async ({ kind }) => {
        if (kind !== "cancelled") return;
        disconnect.abort();
        await stream.return();
      }
    );
  }

  private resolveSpeechProvider(
    experiments: ExperimentsService
  ): Result<{ url: URL; apiKey: string }> {
    if (!experiments.isExperimentEnabled(EXPERIMENT_IDS.VOICE_ASSISTANT)) {
      return Err("Enable Voice assistant in Settings → Experiments.");
    }
    const config = this.providersConfigStore.loadProvidersConfig()?.openai ?? {};
    if (isProviderDisabledInConfig(config)) {
      return Err("Enable OpenAI in Settings → Providers to use speech.");
    }
    const { apiKey, baseUrl } = resolveProviderCredentials("openai", config);
    if (!apiKey) {
      return Err("Configure an OpenAI API key in Settings → Providers to use speech.");
    }
    const url = new URL(normalizeOpenAICompatibleBaseURL(baseUrl ?? OPENAI_BASE_URL));
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/audio/speech`;
    return Ok({ url, apiKey });
  }

  private async *streamSpeech(
    input: SpeechInput,
    experiments: ExperimentsService,
    signal: AbortSignal
  ): AsyncGenerator<SpeechEvent, void> {
    if (signal.aborted) return;
    try {
      const provider = this.resolveSpeechProvider(experiments);
      if (!provider.success) {
        yield { type: "error", message: provider.error };
        return;
      }
      const { url, apiKey } = provider.data;
      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: input.model,
          voice: input.voice,
          input: input.text,
          response_format: "pcm",
        }),
        signal,
        redirect: "error",
      });
      const audio = speechAudioBody(response, signal);
      if (!audio) {
        await response.body?.cancel();
        if (!signal.aborted) {
          yield {
            type: "error",
            message: `OpenAI speech unavailable (HTTP ${response.status}). Check the API key, provider URL and speech model.`,
          };
        }
        return;
      }

      yield* readSpeechAudio(audio, signal);
    } catch {
      if (!signal.aborted) {
        yield {
          type: "error",
          message:
            "Speech request failed. Check the OpenAI provider URL and connection, then retry.",
        };
      }
    }
  }

  /**
   * Transcribe audio from base64-encoded data using OpenAI.
   * @param audioBase64 Base64-encoded audio data
   * @returns Transcribed text or error
   */
  async transcribe(audioBase64: string): Promise<Result<string, string>> {
    try {
      const providersConfig = this.providersConfigStore.loadProvidersConfig() ?? {};
      const openaiConfig = providersConfig.openai as OpenAITranscriptionConfig | undefined;

      if (isProviderDisabledInConfig(openaiConfig ?? {})) {
        return {
          success: false,
          error:
            "OpenAI provider is disabled. Enable it in Settings → Providers to use voice input.",
        };
      }

      // Resolve through the shared config -> file -> env funnel so voice honors
      // the same credential fallbacks as chat requests (and ignores legacy
      // op:// references from the removed 1Password integration).
      const openaiApiKey = resolveProviderCredentials(
        "openai",
        providersConfig.openai ?? {}
      ).apiKey;
      if (!openaiApiKey) {
        return {
          success: false,
          error: "Voice input requires an OpenAI API key. Configure in Settings → Providers.",
        };
      }

      return await this.transcribeWithOpenAI(audioBase64, openaiApiKey, openaiConfig);
    } catch (error) {
      const message = getErrorMessage(error);
      return { success: false, error: `Transcription failed: ${message}` };
    }
  }

  private async transcribeWithOpenAI(
    audioBase64: string,
    apiKey: string,
    openaiConfig: OpenAITranscriptionConfig | undefined
  ): Promise<Result<string, string>> {
    const response = await fetch(this.resolveOpenAITranscriptionUrl(openaiConfig), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: this.createTranscriptionFormData(audioBase64),
    });

    if (!response.ok) {
      return { success: false, error: await this.extractErrorMessage(response) };
    }

    const text = await response.text();
    return { success: true, data: text };
  }

  private resolveOpenAITranscriptionUrl(
    openaiConfig: OpenAITranscriptionConfig | undefined
  ): string {
    const baseURL = openaiConfig?.baseUrl ?? openaiConfig?.baseURL;
    if (!baseURL) {
      return `${OPENAI_BASE_URL}/audio/transcriptions`;
    }

    return `${baseURL.replace(/\/+$/, "")}/audio/transcriptions`;
  }

  private createTranscriptionFormData(audioBase64: string): FormData {
    // Decode base64 to binary.
    const binaryString = atob(audioBase64);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }

    const audioBlob = new Blob([bytes], { type: "audio/webm" });
    const formData = new FormData();
    formData.append("file", audioBlob, "audio.webm");
    formData.append("model", "whisper-1");
    formData.append("response_format", "text");
    return formData;
  }

  private async extractErrorMessage(response: Response): Promise<string> {
    const errorText = await response.text();
    let errorMessage = `Transcription failed: ${response.status}`;

    try {
      const errorJson = JSON.parse(errorText) as { error?: { message?: string } };
      if (errorJson.error?.message) {
        errorMessage = errorJson.error.message;
      }
    } catch {
      if (errorText) {
        errorMessage = errorText;
      }
    }

    return errorMessage;
  }
}
