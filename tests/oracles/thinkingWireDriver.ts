/**
 * The driver of the thinking-wire oracle (thinkingWire.oracle.ts). One send runs the request a
 * headless caller builds (workspaceTitleGenerator, branchSummary ...): the factory picks the route
 * and model from a providers config (`createModelWithPinnedOptions`), `buildProviderOptions` and
 * `buildRequestHeaders` build the options from the same pinned decision, and the real AI SDK
 * serializes the request. A fake global fetch records the HTTP body and answers 400, so nothing
 * leaves the process and the SDK stops after one request. What the oracle reads is the body the
 * SDK wrote, not the provider options: the OpenAI SDK drops a whole `reasoning` object for a
 * model id it does not recognize, and only the body shows that.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { streamText, type ModelMessage } from "ai";
import { Config, ProvidersConfigStore } from "@/node/config";
import type { ProvidersConfig } from "@/node/config";
import { ProviderService } from "@/node/services/providerService";
import { ProviderModelFactory } from "@/node/services/providerModelFactory";
import type { CoderOauthService } from "@/node/services/coderOauthService";
import { buildProviderOptions, buildRequestHeaders } from "@/common/utils/ai/providerOptions";
import { getAvailableThinkingLevels } from "@/common/utils/thinking/policy";
import { getModelStats, getModelStatsResolved } from "@/common/utils/tokens/modelStats";
import type { MuxMessage } from "@/common/types/message";
import type { MuxProviderOptions } from "@/common/types/providerOptions";
import { Ok } from "@/common/types/result";
import { CODER_URL, LEVELS, record, type Fields, type Level, type Prior } from "./thinkingWireModel";

// A base URL from the host moves a route, and a host key must never reach a recorded request.
for (const name of [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "OPENAI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_VERTEX_API_KEY",
  "GOOGLE_VERTEX_PROJECT",
  "GOOGLE_VERTEX_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "MOONSHOT_API_KEY",
  "ZAI_API_KEY",
  "META_API_KEY",
  "GITHUB_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_BEARER_TOKEN_BEDROCK",
]) {
  Reflect.deleteProperty(process.env, name);
}

// The SDK warns about provider options it ignores; the oracle reads the body instead.
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

/** The last request the SDK sent: its URL and its JSON body. */
let lastRequest: { url: string; body: unknown } | undefined;
async function bodyText(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  if (typeof init?.body === "string") return init.body;
  if (init?.body instanceof Uint8Array) return new TextDecoder().decode(init.body);
  return input instanceof Request ? input.clone().text() : "";
}
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const text = await bodyText(input, init);
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // A non-JSON body stays text; no documented thinking field is in it.
    }
    lastRequest = { url, body };
    return new Response(
      JSON.stringify({ error: { type: "invalid_request_error", message: "oracle" } }),
      {
        status: 400,
        headers: { "content-type": "application/json" },
      }
    );
  },
  { preconnect: () => undefined }
);

const coderOauthService = {
  getValidAuth: () =>
    Promise.resolve(
      Ok({
        type: "oauth" as const,
        sessionId: "s",
        deploymentUrl: CODER_URL,
        access: "at",
        refresh: "rt",
        expires: 4_102_444_800_000,
        clientId: "c",
        clientSecret: "s",
      })
    ),
} as unknown as CoderOauthService;

/** A providers config, the route priority and the request options a send runs under. */
export interface Setup {
  providers: Fields;
  routePriority: readonly string[];
  mux?: Fields;
}

/** One providers setup: a temporary Xum root with its providers config and route priority. */
export interface Env {
  factory: ProviderModelFactory;
  providers: () => ReturnType<ProviderService["getConfig"]>;
}
export async function withEnv<T>(setup: Setup, run: (env: Env) => Promise<T>): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "thinking-wire-"));
  const config = new Config(root);
  const store = new ProvidersConfigStore(config.rootDir);
  store.saveProvidersConfig(setup.providers as ProvidersConfig);
  await config.editConfig((current) => ({ ...current, routePriority: [...setup.routePriority] }));
  const providerService = new ProviderService(config, store);
  try {
    const factory = new ProviderModelFactory(
      config,
      providerService,
      { coderOauthService },
      undefined,
      store
    );
    return await run({
      factory,
      providers: () => providerService.getConfig(store.loadProvidersConfig() ?? {}),
    });
  } finally {
    providerService.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The levels the picker lists for a model with the floor lowered to "off". */
export function ladderOf(env: Env, raw: string): Level[] {
  return [...getAvailableThinkingLevels(raw, "off", env.providers())];
}

/**
 * What one send recorded: the request's URL and settings (the body without the conversation,
 * tools and identity); or the route's refusal to build a model, which is not a send; or what
 * threw before a request went out.
 */
export type Sent = { url: string; settings: Fields } | { refused: string } | { threw: string };

const CONVERSATION = new Set([
  "messages",
  "input",
  "contents",
  "system",
  "systemInstruction",
  "system_instruction",
  "tools",
  "tool_choice",
  "toolConfig",
  "instructions",
  "prompt_cache_key",
  "metadata",
  "user",
]);
function settingsOf(body: unknown): Fields {
  return Object.fromEntries(
    Object.entries(record(body) ?? {}).filter(([key]) => !CONVERSATION.has(key))
  );
}

const PROMPT: ModelMessage[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];

/** Earlier assistant turns of the conversation, as message preparation records their levels. */
function historyOf(prior: Prior): MuxMessage[] {
  return prior.map((level, index) => ({
    id: `assistant-${index}`,
    role: "assistant",
    parts: [{ type: "text", text: "ok" }],
    metadata: level === null ? {} : { thinkingLevel: level },
  }));
}

/** Send one turn of `raw` at `level` and record the request the SDK wrote. */
export async function send(
  env: Env,
  raw: string,
  level: Level,
  mux: Fields | undefined,
  prior: Prior
): Promise<Sent> {
  try {
    const pinned = await env.factory.createModelWithPinnedOptions(raw, {
      thinkingLevel: level,
      providerOptions: mux as MuxProviderOptions | undefined,
      workspaceId: "oracle-workspace",
    });
    if (!pinned.success) return { refused: pinned.error.type };
    const pinnedOptions = pinned.data;
    const providerOptions = buildProviderOptions(
      pinnedOptions.optionsModelString,
      level,
      historyOf(prior),
      undefined,
      pinnedOptions.optionsMuxProviderOptions,
      "oracle-workspace",
      undefined,
      pinnedOptions.optionsProvidersConfig,
      pinnedOptions.optionsRouteProvider,
      "oracle-scope"
    );
    const headers = buildRequestHeaders(
      pinnedOptions.optionsModelString,
      pinnedOptions.optionsMuxProviderOptions,
      "oracle-workspace",
      pinnedOptions.optionsProvidersConfig,
      pinnedOptions.optionsRouteProvider
    );
    const stats =
      getModelStats(pinnedOptions.effectiveModelString) ??
      getModelStatsResolved(
        pinnedOptions.effectiveModelString,
        pinnedOptions.optionsProvidersConfig
      );
    lastRequest = undefined;
    let streamError: unknown;
    const stream = streamText({
      model: pinnedOptions.model,
      system: "You are the thinking-wire oracle.",
      messages: PROMPT,
      providerOptions: providerOptions as Parameters<typeof streamText>[0]["providerOptions"],
      headers,
      maxOutputTokens: stats?.max_output_tokens,
      maxRetries: 0,
      onError: ({ error }) => {
        streamError = error;
      },
    });
    for await (const _part of stream.fullStream) {
      // Drain: the fake fetch answers 400, which ends the stream.
    }
    const request = lastRequest as { url: string; body: unknown } | undefined;
    if (request === undefined) {
      return {
        threw: `no request was sent${streamError instanceof Error ? `: ${streamError.name}` : ""}`,
      };
    }
    return { url: request.url, settings: settingsOf(request.body) };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

/** The levels the picker lists for one model and every level's request. */
export interface Ladder {
  ladder: Level[];
  sends: Record<Level, Sent>;
}

/**
 * Every level's request of `raw` in one setup after `prior`, sent once per process and read by
 * every law that judges it. A user picks only the listed levels, but a headless caller can send
 * one the picker does not list (branchSummary sends "off" without asking the policy), so the
 * no-throw law reads every level. Sending is deterministic, and the no-throw law sends each level
 * again itself to show it.
 */
const ladders = new Map<string, Promise<Ladder>>();
export function ladderSends(setup: Setup, raw: string, prior: Prior): Promise<Ladder> {
  const key = JSON.stringify([setup, raw, prior]);
  let ladder = ladders.get(key);
  if (ladder === undefined) {
    ladder = withEnv(setup, async (env) => {
      const sends: Partial<Record<Level, Sent>> = {};
      for (const level of LEVELS) sends[level] = await send(env, raw, level, setup.mux, prior);
      return { ladder: ladderOf(env, raw), sends: sends as Record<Level, Sent> };
    });
    ladders.set(key, ladder);
  }
  return ladder;
}
