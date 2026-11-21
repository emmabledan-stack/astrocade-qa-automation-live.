import test from "node:test";
import assert from "node:assert/strict";
import {
  generateWithGeminiModelFallback,
  isGeminiModelUnavailableError,
  isRetryableGeminiError,
} from "./geminiRetry";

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
      wait: async (ms) => { waits.push(ms); },
    }
  );

  assert.equal(result.model, "primary");
  assert.equal(result.result, "generated");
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
  assert.deepEqual(calls, ["primary", "primary", "primary", "fallback"]);
});

test("skips short waits after a clearly exhausted daily quota and tries fallback", async () => {
  const calls: string[] = [];
  let waits = 0;

  const result = await generateWithGeminiModelFallback(
    async (model) => {
      calls.push(model);
      if (model === "primary") {
        throw providerError(429, "Daily quota exceeded for this model.");
      }
      return "fallback-generated";
    },
    {
      models: ["primary", "fallback"],
      retryDelaysMs: [10, 20],
      wait: async () => { waits += 1; },
    }
  );

  assert.equal(result.model, "fallback");
  assert.equal(waits, 0);
  assert.deepEqual(calls, ["primary", "fallback"]);
});

test("falls through to the next model when the preferred model is unavailable", async () => {
  const calls: string[] = [];

  const result = await generateWithGeminiModelFallback(
    async (model) => {
      calls.push(model);
      if (model === "primary") {
        throw providerError(404, "Model gemini-primary is not found for this API version.");
      }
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
  assert.deepEqual(calls, ["primary", "fallback"]);
  assert.equal(
    isGeminiModelUnavailableError(providerError(404, "Model xyz is not supported.")),
    true
  );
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

test("recognises Gemini transient availability and rate-limit responses", () => {
  assert.equal(isRetryableGeminiError(providerError(503, "service unavailable")), true);
  assert.equal(isRetryableGeminiError(providerError(429, "rate limit exceeded")), true);
  assert.equal(isRetryableGeminiError(providerError(401, "invalid API key")), false);
});
