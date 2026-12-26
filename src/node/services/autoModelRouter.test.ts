import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import type {
  Experimental_DecisionModelV4,
  Experimental_DecisionModelV4Result,
} from "@ai-sdk/provider";
import { createOpenAI } from "@ai-sdk/openai";
import { APICallError } from "ai";
import { Effect } from "effect";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";
import { AutoModelRouter } from "./autoModelRouter";
import * as evaluationModelFactory from "./evaluationModelFactory";
import {
  createEvaluationModel,
  resolveEvaluationModelTarget,
  type EvaluationModelFactoryDeps,
} from "./evaluationModelFactory";
import { evaluationModelFromLanguageModel } from "./evaluation/evaluationService";
import type { ProvidersConfig } from "@/node/config/providersConfigStore";
import { Err, Ok } from "@/common/types/result";
import { DEFAULT_AUTO_MODEL_ROUTING_TIERS } from "@/common/types/autoModelRouting";
import {
  DEFAULT_AUTO_MODEL_ROUTING_EVALUATION_MODEL,
  TYPESAFE_PROVIDER_KEY,
} from "@/constants/autoModelRouting";
import { providerDispatcher } from "@/node/utils/network/providerDispatcher";

const TIERS = DEFAULT_AUTO_MODEL_ROUTING_TIERS.map((tier) => ({ ...tier }));
const EVALUATION_MODEL = DEFAULT_AUTO_MODEL_ROUTING_EVALUATION_MODEL;

type DoDecide = Experimental_DecisionModelV4["doDecide"];

function fakeEvaluationModel(doDecide: DoDecide): Experimental_DecisionModelV4 {
  return {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "fake-judge",
    supportedQuestionTypes: ["choice"],
    doDecide,
  };
}

function verdict(
  choice = "hard",
  extra: Partial<Experimental_DecisionModelV4Result> = {}
): Experimental_DecisionModelV4Result {
  return {
    answers: {
      difficulty: {
        type: "choice",
        choice,
        probabilities: { easy: 0.1, medium: 0.2, hard: 0.6, extreme: 0.1 },
      },
    },
    warnings: [],
    providerMetadata: { [TYPESAFE_PROVIDER_KEY]: { confidence: { difficulty: 0.6 } } },
    ...extra,
  };
}

function providersStore(providers: Record<string, unknown> | null) {
  return { loadProvidersConfig: () => providers as ProvidersConfig | null };
}

/**
 * Router whose providers.jsonc-backed factory yields a fake evaluation model, so the real
 * experimental_decide runs, minus I/O.
 */
function createRouter(options: {
  doDecide?: DoDecide;
  /** A real provider evaluation model instead of the fake; `doDecide` is then unused. */
  model?: Experimental_DecisionModelV4;
}) {
  const doDecide = mock<DoDecide>(options.doDecide ?? (() => Promise.resolve(verdict())));
  const buildModel = spyOn(evaluationModelFactory, "createEvaluationModel").mockImplementation(() =>
    Effect.succeed(Ok(options.model ?? fakeEvaluationModel(doDecide)))
  );
  const router = new AutoModelRouter({
    providersConfigStore: providersStore({}),
    env: {},
  });
  return { router, doDecide, buildModel };
}

const tempPaths: string[] = [];
afterEach(() => {
  mock.restore();
  for (const p of tempPaths.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

describe("AutoModelRouter.classify", () => {
  it("asks one choice question keyed by tier id and maps the verdict", async () => {
    const { router, doDecide, buildModel } = createRouter({});

    const result = await router.classify({
      prompt: "Rename a variable",
      recentUserMessages: ["a", "b", "c", "d"],
      tiers: TIERS,
      evaluationModel: EVALUATION_MODEL,
    });

    expect(result).toEqual({
      success: true,
      data: {
        tierId: "hard",
        confidence: 0.6,
        probabilities: { easy: 0.1, medium: 0.2, hard: 0.6, extreme: 0.1 },
        evaluationModel: EVALUATION_MODEL,
        providerMetadata: { [TYPESAFE_PROVIDER_KEY]: { confidence: { difficulty: 0.6 } } },
      },
    });
    // The judge is built from the requested evaluation model, not a default.
    expect(buildModel.mock.calls.map(([modelString]) => modelString)).toEqual([EVALUATION_MODEL]);
    expect(doDecide).toHaveBeenCalledTimes(1);
    const call = doDecide.mock.calls[0][0];
    // Only the most recent messages ride along, as one JSON state part.
    expect(call.state).toEqual([
      { type: "json", value: { prompt: "Rename a variable", recentUserMessages: ["b", "c", "d"] } },
    ]);
    const question = call.questions.difficulty;
    expect(question.type).toBe("choice");
    if (question.type !== "choice") return;
    expect(Object.keys(question.criteria)).toEqual(TIERS.map((tier) => tier.id));
    expect(question.criteria.easy).toBe(TIERS[0].description);
  });

  it("omits confidence and probabilities when the evaluator reports none", async () => {
    const { router } = createRouter({
      doDecide: () =>
        Promise.resolve({
          answers: { difficulty: { type: "choice", choice: "easy" } },
          warnings: [],
        }),
    });
    const result = await router.classify({
      prompt: "x",
      tiers: TIERS,
      evaluationModel: "openai:gpt-5-nano",
    });
    expect(result).toEqual({
      success: true,
      data: { tierId: "easy", evaluationModel: "openai:gpt-5-nano" },
    });
  });

  it("fails when the evaluator chooses outside the tiers", async () => {
    const { router } = createRouter({ doDecide: () => Promise.resolve(verdict("impossible")) });
    const result = await router.classify({
      prompt: "x",
      tiers: TIERS,
      evaluationModel: EVALUATION_MODEL,
    });
    expect(result.success).toBe(false);
  });

  it("fails when the evaluator throws, without leaking the error body into the reason", async () => {
    const { router } = createRouter({
      doDecide: () => Promise.reject(new Error("HTTP 429 sk-secret rate limited")),
    });
    const result = await router.classify({
      prompt: "x",
      tiers: TIERS,
      evaluationModel: EVALUATION_MODEL,
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.reason).toContain("Evaluation failed");
    expect(JSON.stringify(result.error)).not.toContain("sk-secret");
    // No response arrived, so nothing was billed.
    expect(result.error.usage).toBeUndefined();
  });

  it("reduces a provider HTTP failure to its status code", async () => {
    const { router } = createRouter({
      doDecide: () =>
        Promise.reject(
          new APICallError({
            message: 'Rate limited: {"error":"key sk-secret exhausted"}',
            url: "https://api.example.test/evaluate",
            requestBodyValues: {},
            statusCode: 429,
            responseBody: '{"error":"key sk-secret exhausted"}',
          })
        ),
    });
    const result = await router.classify({
      prompt: "x",
      tiers: TIERS,
      evaluationModel: EVALUATION_MODEL,
    });
    expect(result).toEqual(Err({ reason: "Evaluation request failed with HTTP 429" }));
  });

  it("passes the evaluator's usage and provider metadata through for cost accounting", async () => {
    const { router } = createRouter({
      doDecide: () =>
        Promise.resolve(verdict("hard", { usage: { inputTokens: 40, outputTokens: 3 } })),
    });
    const result = await router.classify({
      prompt: "x",
      tiers: TIERS,
      evaluationModel: EVALUATION_MODEL,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.usage).toMatchObject({ inputTokens: 40, outputTokens: 3 });
    expect(result.data.providerMetadata).toEqual({
      [TYPESAFE_PROVIDER_KEY]: { confidence: { difficulty: 0.6 } },
    });
  });

  // #4774: the provider billed these responses even though the answer was rejected.
  it("keeps the billed usage of a verdict outside the tiers", async () => {
    const { router } = createRouter({
      doDecide: () =>
        Promise.resolve(
          verdict("impossible", {
            usage: { inputTokens: 40, outputTokens: 4 },
            providerMetadata: { openai: { reasoningTokens: 2, responseId: "resp_secret" } },
          })
        ),
    });
    const result = await router.classify({
      prompt: "x",
      tiers: TIERS,
      evaluationModel: EVALUATION_MODEL,
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toEqual({
      reason: expect.stringContaining("Evaluation failed") as unknown as string,
      usage: { inputTokens: 40, outputTokens: 4, totalTokens: 44 },
      // Only the allowlisted usage metadata survives, as for other evaluations.
      providerMetadata: { openai: { reasoningTokens: 2 } },
    });
  });

  it("omits a billed total that overflows the safe-integer range", async () => {
    const { router } = createRouter({
      doDecide: () =>
        Promise.resolve(
          verdict("impossible", {
            usage: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 },
          })
        ),
    });
    const result = await router.classify({
      prompt: "x",
      tiers: TIERS,
      evaluationModel: EVALUATION_MODEL,
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.usage).toEqual({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 });
  });

  it("keeps the billed usage of an answer the real OpenAI evaluation adapter rejects", async () => {
    // "c9" is not one of the tier option codes, so provider-utils throws inside
    // doDecide before it would return usage.
    const fetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            id: "resp_test",
            created_at: 0,
            model: "gpt-5-nano",
            output: [
              {
                type: "message",
                role: "assistant",
                id: "msg_test",
                content: [
                  { type: "output_text", text: JSON.stringify({ q0: "c9" }), annotations: [] },
                ],
              },
            ],
            usage: { input_tokens: 120, output_tokens: 30 },
          }),
          { headers: { "Content-Type": "application/json" } }
        )
      )) as unknown as typeof globalThis.fetch;
    const { router } = createRouter({
      model: evaluationModelFromLanguageModel(
        createOpenAI({ apiKey: "test", fetch }).responses("gpt-5-nano"),
        "openai"
      ),
    });
    const result = await router.classify({
      prompt: "x",
      tiers: TIERS,
      evaluationModel: "openai:gpt-5-nano",
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toEqual({
      reason: expect.stringContaining("Evaluation failed") as unknown as string,
      usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
    });
  });

  it("fails when the caller aborts", async () => {
    const controller = new AbortController();
    controller.abort();
    const { router, doDecide } = createRouter({});
    const result = await router.classify({
      prompt: "x",
      tiers: TIERS,
      evaluationModel: EVALUATION_MODEL,
      signal: controller.signal,
    });
    expect(result.success).toBe(false);
    expect(doDecide).not.toHaveBeenCalled();
  });

  it("requires at least two tiers", async () => {
    const { router, doDecide } = createRouter({});
    const result = await router.classify({
      prompt: "x",
      tiers: TIERS.slice(0, 1),
      evaluationModel: EVALUATION_MODEL,
    });
    expect(result.success).toBe(false);
    expect(doDecide).not.toHaveBeenCalled();
  });

  it("fails without evaluating when the evaluation model cannot be built", async () => {
    const router = new AutoModelRouter({ providersConfigStore: providersStore({}), env: {} });
    const result = await router.classify({
      prompt: "x",
      tiers: TIERS,
      evaluationModel: EVALUATION_MODEL,
    });
    expect(result).toEqual(
      Err({ reason: `No API key configured for ${TYPESAFE_PROVIDER_KEY} in providers.jsonc` })
    );
    expect(router.getEvaluationStatus(EVALUATION_MODEL)).toEqual({
      evaluationModel: EVALUATION_MODEL,
      available: false,
      reason: `No API key configured for ${TYPESAFE_PROVIDER_KEY} in providers.jsonc`,
    });
  });
});

describe("evaluation model factory", () => {
  function deps(
    providers: Record<string, unknown> | null,
    extra: Partial<EvaluationModelFactoryDeps> = {}
  ): EvaluationModelFactoryDeps {
    return { providersConfigStore: providersStore(providers), env: {}, ...extra };
  }

  it("builds a TypeSafe evaluation model from the reserved providers.jsonc entry", async () => {
    const target = resolveEvaluationModelTarget(
      EVALUATION_MODEL,
      deps({ typesafe: { apiKey: "sk-test" } })
    );
    expect(target.success).toBe(true);
    if (!target.success) return;
    expect(target.data.provider).toBe(TYPESAFE_PROVIDER_KEY);
    expect(target.data.modelId).toBe("jev-latest");
    expect(target.data.settings.apiKey).toBe("sk-test");
    expect(target.data.settings.baseURL).toBeUndefined();
    expect(Object.keys(target.data.settings.headers)).toContain("user-agent");

    // Proxy setups: both providers.jsonc base-URL spellings and configured headers reach
    // the evaluator, as they do for chat requests.
    for (const key of ["baseUrl", "baseURL"]) {
      const proxied = resolveEvaluationModelTarget(
        EVALUATION_MODEL,
        deps({
          typesafe: {
            apiKey: "sk-test",
            [key]: "https://proxy.example.test/jev",
            headers: { "X-Proxy-Token": "proxy-token" },
          },
        })
      );
      expect(proxied.success && proxied.data.settings.baseURL).toBe(
        "https://proxy.example.test/jev"
      );
      expect(proxied.success && proxied.data.settings.headers).toMatchObject({
        "x-proxy-token": "proxy-token",
      });
    }

    const model = await Effect.runPromise(
      createEvaluationModel(EVALUATION_MODEL, deps({ typesafe: { apiKey: "sk-test" } }))
    );
    expect(model.success).toBe(true);
    if (!model.success) return;
    expect(model.data.modelId).toBe("jev-latest");
    expect(model.data.supportedQuestionTypes).toContain("choice");
  });

  it("resolves language-model evaluators through the same providers.jsonc credentials", () => {
    const target = resolveEvaluationModelTarget(
      "openai:gpt-5-nano",
      deps({ openai: { apiKey: "sk-openai", baseUrl: "https://proxy.example.test/v1" } })
    );
    expect(target.success).toBe(true);
    if (!target.success) return;
    expect(target.data).toMatchObject({
      provider: "openai",
      modelId: "gpt-5-nano",
      settings: { apiKey: "sk-openai", baseURL: "https://proxy.example.test/v1" },
    });
    expect(target.data.organization).toBeUndefined();
    // Multi-org OpenAI keys evaluate against the same organization chat requests use.
    const withOrg = resolveEvaluationModelTarget(
      "openai:gpt-5-nano",
      deps({ openai: { apiKey: "sk-openai" } }, { env: { OPENAI_ORG_ID: "org-env" } })
    );
    expect(withOrg.success && withOrg.data.organization).toBe("org-env");
    // Origin-only proxy URLs get the provider path the chat factory adds; an explicit path and
    // the TypeSafe endpoint are left alone.
    const originOnly = (evaluator: string, providerKey: string) =>
      resolveEvaluationModelTarget(
        evaluator,
        deps({ [providerKey]: { apiKey: "sk", baseUrl: "https://proxy.example.test" } })
      );
    expect(originOnly("openai:gpt-5-nano", "openai")).toMatchObject({
      data: { settings: { baseURL: "https://proxy.example.test/v1" } },
    });
    expect(originOnly("anthropic:claude-haiku-4-5", "anthropic")).toMatchObject({
      data: { settings: { baseURL: "https://proxy.example.test/v1" } },
    });
    expect(originOnly(EVALUATION_MODEL, "typesafe")).toMatchObject({
      data: { settings: { baseURL: "https://proxy.example.test" } },
    });
    expect(resolveEvaluationModelTarget("anthropic:claude-haiku-4-5", deps({}))).toMatchObject({
      success: false,
      error: { code: "missing_api_key" },
    });
  });

  // @ai-sdk/openai and @ai-sdk/google route `.evaluationModel()` to native `/decisions`
  // endpoints that serve only dedicated decision models; chat model ids must keep going
  // through the chat API with the JSON answer the language-model adapter asks for.
  const answerText = JSON.stringify({ q0: "c2" }); // c2 = the third tier option, "hard"
  it.each([
    [
      "openai:gpt-5-nano",
      "/v1/responses",
      {
        id: "resp_test",
        created_at: 0,
        model: "gpt-5-nano",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            id: "msg_test",
            content: [{ type: "output_text", text: answerText, annotations: [] }],
          },
        ],
        usage: { input_tokens: 12, output_tokens: 3 },
      },
    ],
    [
      "google:gemini-2.5-flash",
      "/v1beta/models/gemini-2.5-flash:generateContent",
      {
        candidates: [
          { content: { role: "model", parts: [{ text: answerText }] }, finishReason: "STOP" },
        ],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, totalTokenCount: 15 },
      },
    ],
  ] as const)(
    "classifies with %s through its chat API, not a /decisions endpoint",
    async (evaluationModel, expectedPath, reply) => {
      // A configured base URL keeps the SDKs from reading the host's *_BASE_URL env.
      const paths: string[] = [];
      const dispatchers: unknown[] = [];
      spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
          (input: Parameters<typeof fetch>[0], init?: { dispatcher?: unknown }) => {
            dispatchers.push(init?.dispatcher);
            paths.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
            return Promise.resolve(
              new Response(JSON.stringify(reply), {
                headers: { "Content-Type": "application/json" },
              })
            );
          },
          { preconnect: () => undefined }
        )
      );
      const provider = evaluationModel.slice(0, evaluationModel.indexOf(":"));
      const baseUrl = `https://proxy.example.test/${expectedPath.split("/")[1]}`;
      const router = new AutoModelRouter(deps({ [provider]: { apiKey: "sk-test", baseUrl } }));
      const result = await router.classify({ prompt: "x", tiers: TIERS, evaluationModel });
      expect(paths).toEqual([expectedPath]);
      // It adds a key that the credential broker holds.
      expect(dispatchers).toEqual([providerDispatcher]);
      expect(result).toMatchObject({ success: true, data: { tierId: "hard" } });
    }
  );

  it("rejects model strings outside the evaluation-capable providers", () => {
    for (const modelString of ["coder:openai/gpt-5", "typesafe", "openai:", "unknown-provider:x"]) {
      expect(
        resolveEvaluationModelTarget(modelString, deps({ openai: { apiKey: "k" } }))
      ).toMatchObject({
        success: false,
        error: { code: "invalid_model" },
      });
    }
  });

  it("honors provider enablement", () => {
    expect(
      resolveEvaluationModelTarget(
        "openai:gpt-5-nano",
        deps({ openai: { apiKey: "k", enabled: false } })
      )
    ).toMatchObject({ success: false, error: { code: "provider_disabled" } });
  });

  it("refuses an id shadowed by a custom chat provider instead of using env credentials", () => {
    const custom = {
      providerType: "openai-compatible",
      baseUrl: "http://localhost:8000/v1",
      apiKey: "chat-provider-key",
    };
    // The custom entry's key never reaches an evaluation API, and a native env key must not
    // route the prompt around the endpoint the user pointed that id at.
    for (const [modelString, providers, env] of [
      [EVALUATION_MODEL, { typesafe: custom }, { TYPESAFE_API_KEY: "env-key" }],
      ["openai:gpt-5-nano", { openai: custom }, { OPENAI_API_KEY: "env-key" }],
    ] as const) {
      expect(resolveEvaluationModelTarget(modelString, deps(providers, { env }))).toMatchObject({
        success: false,
        error: { code: "custom_provider" },
      });
    }
  });

  it("prefers the providers.jsonc apiKey, then apiKeyFile, then the env vars in order", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-model-routing-"));
    tempPaths.push(dir);
    const keyFile = path.join(dir, "typesafe.key");
    await fsp.writeFile(keyFile, "file-key\n");
    const apiKeyOf = (providers: Record<string, unknown> | null, env: Record<string, string>) => {
      const target = resolveEvaluationModelTarget(EVALUATION_MODEL, deps(providers, { env }));
      return target.success ? target.data.settings.apiKey : target.error.code;
    };

    const env = {
      TYPESAFE_API_KEY: "env-key",
      TYPESAFE_AI_API_KEY: "sdk-env-key",
      JEV_API_KEY: "jev",
    };
    expect(apiKeyOf({ typesafe: { apiKey: "config-key", apiKeyFile: keyFile } }, env)).toBe(
      "config-key"
    );
    expect(apiKeyOf({ typesafe: { apiKeyFile: keyFile } }, env)).toBe("file-key");
    expect(apiKeyOf(null, env)).toBe("env-key");
    expect(apiKeyOf({}, { TYPESAFE_AI_API_KEY: "sdk-env-key", JEV_API_KEY: "jev" })).toBe(
      "sdk-env-key"
    );
    expect(apiKeyOf({}, { JEV_API_KEY: "jev" })).toBe("jev");
    expect(apiKeyOf({}, {})).toBe("missing_api_key");
  });
});
