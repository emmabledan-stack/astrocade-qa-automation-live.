import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyGeminiError,
  GeminiFailoverExhaustedError,
  generateWithGeminiModelFallback,
  InvalidGeminiResponseError,
  isRetryableGeminiError,
} from "./geminiRetry.ts";

function providerError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

test("retries a transient 503 on the primary model before returning success", async () => {
  const calls: string[] = [];
  const waits: number[] = [];

  const result = await generateWithGeminiModelFallback(
    async (model) => {
      calls.push(model);
      if (calls.length === 1) throw providerError(503, "UNAVAILABLE");
      return "generated";
    },
    {
      models: ["primary", "fallback"],
      retryDelaysMs: [10],
      wait: async (ms) => {
        waits.push(ms);
      },
    }
  );

  assert.equal(result.model, "primary");
  assert.equal(result.result, "generated");
  assert.equal(result.usedFallback, false);
  assert.deepEqual(calls, ["primary", "primary"]);
  assert.deepEqual(waits, [10]);
});

test("moves to the fallback model after bounded primary-model retries", async () => {
  const calls: string[] = [];

  const result = await generateWithGeminiModelFallback(
    async (model) => {
      calls.push(model);
      if (model === "primary") throw providerError(503, "HTTP 503 temporarily unavailable");
      return "fallback-generated";
    },
    {
      models: ["primary", "fallback"],
      retryDelaysMs: [0, 0],
      wait: async () => undefined,
    }
  );

  assert.equal(result.model, "fallback");
  assert.equal(result.result, "fallback-generated");
  assert.equal(result.usedFallback, true);
  assert.deepEqual(calls, ["primary", "primary", "primary", "fallback"]);
});

test("404 model not found immediately refreshes discovery and switches without retrying dead model", async () => {
  const calls: string[] = [];
  let refreshedCalled = false;

  const result = await generateWithGeminiModelFallback(
    async (model) => {
      calls.push(model);
      if (model === "retired-model") {
        throw providerError(404, "models/retired-model is not found for API version v1beta");
      }
      return "discovered-replacement-ok";
    },
    {
      models: ["retired-model"],
      retryDelaysMs: [50, 50],
      onModelNotFound: async () => {
        refreshedCalled = true;
        return ["newly-discovered-model"];
      },
    }
  );

  assert.equal(refreshedCalled, true);
  assert.equal(result.model, "newly-discovered-model");
  assert.equal(result.usedFallback, true);
  assert.deepEqual(calls, ["retired-model", "newly-discovered-model"]);
});

test("skips short waits after a model daily quota error and stops safely if multiple models hit quota", async () => {
  const calls: string[] = [];
  let waits = 0;

  await assert.rejects(
    () =>
      generateWithGeminiModelFallback(
        async (model) => {
          calls.push(model);
          throw providerError(429, `Daily quota exceeded for ${model}`);
        },
        {
          models: ["model-a", "model-b", "model-c", "model-d"],
          retryDelaysMs: [10, 20],
          wait: async () => {
            waits += 1;
          },
        }
      ),
    (err: unknown) => err instanceof GeminiFailoverExhaustedError
  );

  assert.equal(waits, 0);
  // Stops after 2 distinct models hit quota rather than cycling through c and d
  assert.deepEqual(calls, ["model-a", "model-b"]);
});

test("treats generic quota guidance mentioning billing as ambiguous and tries a discovered fallback model", async () => {
  const calls: string[] = [];
  const genericQuotaMessage =
    "You exceeded your current quota, please check your plan and billing details. For more information, see rate limits.";

  const classified = classifyGeminiError(providerError(429, genericQuotaMessage));
  assert.equal(classified.category, "quota_rate_limit");
  assert.equal(classified.tryFallbackModel, true);

  const result = await generateWithGeminiModelFallback(
    async (model) => {
      calls.push(model);
      if (model === "gemini-4-hydrogen") {
        throw providerError(429, genericQuotaMessage);
      }
      return "fallback-generated";
    },
    {
      models: ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite"],
      retryDelaysMs: [],
    }
  );

  assert.equal(result.model, "gemini-3.8-flash");
  assert.equal(result.result, "fallback-generated");
  assert.equal(result.usedFallback, true);
  assert.deepEqual(calls, ["gemini-4-hydrogen", "gemini-3.8-flash"]);
});

test("records exact per-model quota fallback attempts and the successful fallback model", async () => {
  const events: Array<{
    model: string;
    attempt: number;
    outcome: string;
    category?: string;
    status?: number;
    message?: string;
  }> = [];
  const genericQuotaMessage =
    "RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.";

  const result = await generateWithGeminiModelFallback(
    async (model) => {
      if (model === "gemini-4-hydrogen") throw providerError(429, genericQuotaMessage);
      return "flash-result";
    },
    {
      models: ["gemini-4-hydrogen", "gemini-3.8-flash"],
      retryDelaysMs: [],
      onModelAttempt: (event) => events.push(event),
    }
  );

  assert.equal(result.model, "gemini-3.8-flash");
  assert.equal(result.result, "flash-result");
  assert.deepEqual(events.map(({ model, attempt, outcome }) => ({ model, attempt, outcome })), [
    { model: "gemini-4-hydrogen", attempt: 1, outcome: "started" },
    { model: "gemini-4-hydrogen", attempt: 1, outcome: "failed" },
    { model: "gemini-3.8-flash", attempt: 1, outcome: "started" },
    { model: "gemini-3.8-flash", attempt: 1, outcome: "succeeded" },
  ]);
  assert.equal(events[1].category, "quota_rate_limit");
  assert.equal(events[1].status, 429);
  assert.match(events[1].message || "", /RESOURCE_EXHAUSTED: You exceeded your current quota/);
});

test("stops immediately without rotating models on project-wide quota exhaustion", async () => {
  const calls: string[] = [];

  await assert.rejects(
    () =>
      generateWithGeminiModelFallback(
        async (model) => {
          calls.push(model);
          throw providerError(
            429,
            "RESOURCE_EXHAUSTED: GenerateRequestsPerDayPerProject exceeded billing spend cap."
          );
        },
        {
          models: ["model-a", "model-b", "model-c"],
          retryDelaysMs: [0],
        }
      ),
    /PerProject|spend cap/i
  );

  assert.deepEqual(calls, ["model-a"]);
});

test("does not retry or change models for non-retryable authentication errors", async () => {
  const calls: string[] = [];

  await assert.rejects(
    generateWithGeminiModelFallback(
      async (model) => {
        calls.push(model);
        throw providerError(401, "Invalid API key");
      },
      { models: ["primary", "fallback"], retryDelaysMs: [0] }
    ),
    /Invalid API key/
  );

  assert.deepEqual(calls, ["primary"]);
});

test("fails over on invalid API responses and network timeouts", async () => {
  const calls: string[] = [];

  const result = await generateWithGeminiModelFallback(
    async (model) => {
      calls.push(model);
      if (model === "model-timeout") {
        throw new Error("Gemini request timed out after 10000ms");
      }
      if (model === "model-bad-json") {
        throw new InvalidGeminiResponseError("Empty response body");
      }
      return "clean-result";
    },
    {
      models: ["model-timeout", "model-bad-json", "model-healthy"],
      retryDelaysMs: [],
    }
  );

  assert.equal(result.model, "model-healthy");
  assert.equal(result.result, "clean-result");
  assert.deepEqual(calls, ["model-timeout", "model-bad-json", "model-healthy"]);
});

test("skips PerProjectPerModel limit:0 unentitled models to reach entitled compatible fallback", async () => {
  const calls: string[] = [];

  const result = await generateWithGeminiModelFallback(
    async (model) => {
      calls.push(model);
      if (model === "gemini-4-argon" || model === "gemini-4-neon") {
        throw providerError(
          429,
          JSON.stringify({
            error: {
              code: 429,
              status: "RESOURCE_EXHAUSTED",
              message: `Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: ${model}\nGenerateRequestsPerDayPerProjectPerModel-FreeTier`,
            },
          })
        );
      }
      return "ok-free-tier";
    },
    {
      models: ["gemini-4-argon", "gemini-4-neon", "gemini-2.5-flash"],
      retryDelaysMs: [0],
    }
  );

  assert.equal(result.model, "gemini-2.5-flash");
  assert.equal(result.result, "ok-free-tier");
  assert.deepEqual(calls, ["gemini-4-argon", "gemini-4-neon", "gemini-2.5-flash"]);
});

test("classifies Gemini error categories accurately", () => {
  assert.equal(isRetryableGeminiError(providerError(503, "service unavailable")), true);
  assert.equal(isRetryableGeminiError(providerError(429, "rate limit exceeded")), true);
  assert.equal(isRetryableGeminiError(providerError(401, "invalid API key")), false);
  assert.equal(classifyGeminiError(providerError(404, "NOT_FOUND")).category, "model_not_found");
  assert.equal(classifyGeminiError(providerError(403, "PERMISSION_DENIED")).category, "auth");
});
