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
import { createHash } from "node:crypto";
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
import { enforceThinkingPolicy, getAvailableThinkingLevels } from "@/common/utils/thinking/policy";
import { getModelStats, getModelStatsResolved } from "@/common/utils/tokens/modelStats";
import type { MuxMessage } from "@/common/types/message";
import type { MuxProviderOptions } from "@/common/types/providerOptions";
import { Ok } from "@/common/types/result";
import {
  CODER_URL,
  LEVELS,
  record,
  type Fields,
  type Level,
  type Prior,
} from "./thinkingWireModel";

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

/** One providers setup: a Xum root with its providers config and route priority. */
export interface Env {
  factory: ProviderModelFactory;
  providers: () => ReturnType<ProviderService["getConfig"]>;
}

/**
 * One Env per setup and process: the histories of one route share their setup. Nothing writes
 * the providers file after setup, so the service's file watcher is released at once.
 */
const envs = new Map<string, Promise<Env>>();

/**
 * Every send reads providers.jsonc from the root, and on a network or VM-shared /tmp that read
 * costs more than the send, so the roots live in memory where Linux offers it. The gap check
 * kills its workers before their exit handlers run, so a root per process would pile up there:
 * each setup has one root, named by its digest and shared by every process. A root appears
 * whole (written aside, then renamed), and no send writes to it.
 */
const ROOTS = path.join(
  fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir(),
  `thinking-wire-${os.userInfo().uid}`
);
const READY = ".ready";
async function rootOf(setup: Setup): Promise<string> {
  const digest = createHash("sha256")
    .update(JSON.stringify(["v1", setup.providers, setup.routePriority]))
    .digest("hex")
    .slice(0, 32);
  const root = path.join(ROOTS, digest);
  if (fs.existsSync(path.join(root, READY))) return root;
  fs.mkdirSync(ROOTS, { recursive: true });
  const staging = fs.mkdtempSync(path.join(ROOTS, "staging-"));
  new ProvidersConfigStore(staging).saveProvidersConfig(setup.providers as ProvidersConfig);
  await new Config(staging).editConfig((current) => ({
    ...current,
    routePriority: [...setup.routePriority],
  }));
  fs.writeFileSync(path.join(staging, READY), "");
  try {
    fs.renameSync(staging, root);
  } catch {
    // Another process made this root first.
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return root;
}

async function createEnv(setup: Setup): Promise<Env> {
  const config = new Config(await rootOf(setup));
  const store = new ProvidersConfigStore(config.rootDir);
  const providerService = new ProviderService(config, store);
  providerService.dispose();
  const factory = new ProviderModelFactory(
    config,
    providerService,
    { coderOauthService },
    undefined,
    store
  );
  return {
    factory,
    providers: () => providerService.getConfig(store.loadProvidersConfig() ?? {}),
  };
}
export async function withEnv<T>(setup: Setup, run: (env: Env) => Promise<T>): Promise<T> {
  const key = JSON.stringify([setup.providers, setup.routePriority]);
  let env = envs.get(key);
  if (env === undefined) {
    env = createEnv(setup);
    envs.set(key, env);
  }
  return run(await env);
}

/** The levels the picker lists for a model with the floor lowered to "off". */
export function ladderOf(env: Env, raw: string): Level[] {
  return [...getAvailableThinkingLevels(raw, "off", env.providers())];
}

/**
 * The listed levels, or every level where listing them throws. The policy's throw is the policy
 * oracle's to judge (probe 14); a caller that skips the policy still sends each level, so the
 * laws judge those requests instead of the history failing with no verdict.
 */
function listedOrEvery(env: Env, raw: string): Level[] {
  try {
    return ladderOf(env, raw);
  } catch {
    return [...LEVELS];
  }
}

/**
 * The level the policy clamps each level to, the level a request at it runs at; each level
 * itself where clamping throws (see listedOrEvery). The clamp is the policy oracle's to judge.
 */
function clampedOrSelf(env: Env, raw: string): Record<Level, Level> {
  return Object.fromEntries(
    LEVELS.map((level) => {
      try {
        return [level, enforceThinkingPolicy(raw, level, "off", env.providers())];
      } catch {
        return [level, level];
      }
    })
  ) as Record<Level, Level>;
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

/**
 * The levels the picker lists for one model, the level each level runs at, and each level's
 * request, sent on first read.
 */
export interface Ladder {
  ladder: Level[];
  runsAt: Record<Level, Level>;
  sendAt: (level: Level) => Promise<Sent>;
}

/**
 * Each level's request of `raw` in one setup after `prior`, sent once per process on its first
 * read and read by every law that judges it. A user picks only the listed levels, but a headless
 * caller can send one the picker does not list (branchSummary sends "off" without asking the
 * policy), so the no-throw law reads every level. Sending is deterministic, and the no-throw law
 * sends a level again itself to show it.
 */
const ladders = new Map<string, Promise<Ladder>>();
// The fake fetch records into one slot, so sends run one at a time.
let lastSend: Promise<unknown> = Promise.resolve();
function serialSend(env: Env, raw: string, level: Level, mux: Fields | undefined, prior: Prior) {
  const sent = lastSend.then(() => send(env, raw, level, mux, prior));
  lastSend = sent;
  return sent;
}
export function ladderSends(setup: Setup, raw: string, prior: Prior): Promise<Ladder> {
  const key = JSON.stringify([setup, raw, prior]);
  let ladder = ladders.get(key);
  if (ladder === undefined) {
    ladder = withEnv(setup, (env) => {
      const sends = new Map<Level, Promise<Sent>>();
      const sendAt = (level: Level): Promise<Sent> => {
        let sent = sends.get(level);
        if (sent === undefined) {
          sent = serialSend(env, raw, level, setup.mux, prior);
          sends.set(level, sent);
        }
        return sent;
      };
      return Promise.resolve({
        ladder: listedOrEvery(env, raw),
        runsAt: clampedOrSelf(env, raw),
        sendAt,
      });
    });
    ladders.set(key, ladder);
  }
  return ladder;
}

/** Send `raw` at `level` after `prior` once more in its setup, past the per-process memo. */
export function sendAgain(setup: Setup, raw: string, level: Level, prior: Prior): Promise<Sent> {
  return withEnv(setup, (env) => serialSend(env, raw, level, setup.mux, prior));
}
