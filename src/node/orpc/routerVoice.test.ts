import { createRouterClient } from "@orpc/server";
import { describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import { SPEECH_MAX_CHARS } from "@/common/constants/speech";
import { Config, ProvidersConfigStore } from "@/node/config";
import { ExperimentsService } from "@/node/services/experimentsService";
import { TelemetryService } from "@/node/services/telemetryService";
import { DisposableTempDir } from "@/node/services/tempDir";
import { VoiceService } from "@/node/services/voiceService";
import { orpcContextFromDoubles } from "./orpcContextDoubles.testHarness";
import { router } from "./router";

const phrase = { text: "A private phrase.", model: "tts-1", voice: "nova" } as const;
const experiment = EXPERIMENT_IDS.VOICE_ASSISTANT;

function setup(baseUrl = "https://proxy.test/v1/") {
  const home = new DisposableTempDir("voice-speak");
  const key = join(home.path, "api-key");
  writeFileSync(key, "sk-from-file\n");
  const providers = new ProvidersConfigStore(home.path);
  providers.saveProvidersConfig({ openai: { apiKeyFile: key, baseUrl } });
  const experimentsService = new ExperimentsService({
    xumHome: home.path,
    telemetryService: new TelemetryService(home.path),
  });
  const context = orpcContextFromDoubles({
    voiceService: new VoiceService(new Config(home.path)),
    experimentsService,
    headers: { authorization: "Bearer test" },
  });
  const client = createRouterClient(router("test"), { context });
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
  return {
    client,
    async speakError() {
      const events = await Array.fromAsync(await client.voice.speak(phrase));
      expect(events).toHaveLength(1);
      const [event] = events;
      if (event.type !== "error") throw new Error("Expected a speech error, not audio");
      return event.message;
    },
    providers,
    experimentsService,
    fetch,
    [Symbol.dispose]() {
      fetch.mockRestore();
      home[Symbol.dispose]();
    },
  };
}

describe("voice.speak", () => {
  test.each([
    ["https://proxy.test", "https://proxy.test/v1/audio/speech"],
    ["https://proxy.test/", "https://proxy.test/audio/speech"],
    [
      "https://proxy.test/custom/api/?version=7",
      "https://proxy.test/custom/api/audio/speech?version=7",
    ],
  ])("uses the OpenAI provider's speech endpoint for %s", async (baseUrl, expected) => {
    using h = setup(baseUrl);
    await h.experimentsService.setOverride(experiment, true);
    h.fetch.mockResolvedValueOnce(new Response(Uint8Array.of(0, 1)));
    await Array.fromAsync(await h.client.voice.speak(phrase));
    expect(new Request(...h.fetch.mock.calls[0]).url).toBe(expected);
  });

  test("posts a bounded phrase to the configured provider and delivers PCM before EOF", async () => {
    using h = setup();
    await h.experimentsService.setOverride(experiment, true);
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const writer = stream.writable.getWriter();
    h.fetch.mockResolvedValueOnce(new Response(stream.readable));
    const events = await h.client.voice.speak(phrase);
    const first = events.next();
    await writer.write(Uint8Array.of(0, 128, 255));
    expect(await first).toEqual({ done: false, value: { type: "audio", audioBase64: "AID/" } });
    const request = new Request(...h.fetch.mock.calls[0]);
    expect(request.url).toBe("https://proxy.test/v1/audio/speech");
    expect(request.redirect).toBe("error");
    expect(request.method).toBe("POST");
    expect(request.headers.get("authorization")).toBe("Bearer sk-from-file");
    expect(request.headers.get("content-type")).toBe("application/json");
    expect(await request.json()).toEqual({
      input: phrase.text,
      model: "tts-1",
      voice: "nova",
      response_format: "pcm",
    });
    const rest = Array.fromAsync(events);
    await writer.write(Uint8Array.of(127));
    await writer.close();
    expect(await rest).toEqual([{ type: "audio", audioBase64: "fw==" }]);
    expect(stream.readable.locked).toBe(false);
  });

  test.each(["abort", "disconnect"])(
    "%s cancels a pending provider read and releases the reader",
    async (action) => {
      using h = setup();
      await h.experimentsService.setOverride(experiment, true);
      const reading = Promise.withResolvers<void>();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull() {
            reading.resolve();
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 }
      );
      h.fetch.mockResolvedValueOnce(new Response(body));
      const controller = new AbortController();
      const events = await h.client.voice.speak(phrase, { signal: controller.signal });
      const pending = events.next();
      await reading.promise;
      const request = new Request(...h.fetch.mock.calls[0]);
      expect(request.signal.aborted).toBe(false);
      if (action === "abort") controller.abort();
      else await events.return();
      expect((await pending).done).toBe(true);
      expect(request.signal.aborted).toBe(true);
      expect(cancelled).toBe(true);
      expect(body.locked).toBe(false);
    }
  );

  test("rejects blank or oversized text and unapproved speech settings at the RPC boundary", async () => {
    using h = setup();
    await h.experimentsService.setOverride(experiment, true);
    for (const invalid of [
      { text: " \n\t" },
      { text: "x".repeat(SPEECH_MAX_CHARS + 1) },
      { model: "tts-1-hd" },
      { voice: "custom" },
    ]) {
      // @ts-expect-error Clients outside TypeScript can send arbitrary settings.
      const request = h.client.voice.speak({ ...phrase, ...invalid });
      const result = await request.catch((error: unknown) => error);
      expect(result).toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(h.fetch).not.toHaveBeenCalled();
  });

  test("requires live server consent and an enabled provider with credentials", async () => {
    using h = setup();
    expect(await h.speakError()).toMatch(/experiment/i);
    await h.experimentsService.setOverride(experiment, true);
    h.providers.saveProvidersConfig({ openai: { enabled: false, apiKey: "sk-disabled" } });
    expect(await h.speakError()).toMatch(/enable.*openai/i);
    h.providers.saveProvidersConfig({ openai: {} });
    const savedKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      expect(await h.speakError()).toMatch(/api key/i);
    } finally {
      if (savedKey !== undefined) process.env.OPENAI_API_KEY = savedKey;
    }
    expect(h.fetch).not.toHaveBeenCalled();
  });

  test("returns safe errors instead of playing or echoing provider diagnostics", async () => {
    using h = setup();
    await h.experimentsService.setOverride(experiment, true);
    const diagnostic = `${phrase.text} sk-from-file`;
    for (const response of [
      new Response(diagnostic, {
        status: 401,
        headers: { "content-type": "application/octet-stream" },
      }),
      Response.json({ error: diagnostic }),
      new Response(diagnostic, { headers: { "content-type": "text/plain" } }),
      new Error(diagnostic),
    ]) {
      if (response instanceof Error) h.fetch.mockRejectedValueOnce(response);
      else h.fetch.mockResolvedValueOnce(response);
      const message = await h.speakError();
      expect(message).not.toContain(phrase.text);
      expect(message).not.toContain("sk-from-file");
    }
  });
});
