export const DEFAULT_GEMINI_REPAIR_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.1-flash-lite",
] as const;

export interface GeminiRetryOptions {
  models?: readonly string[];
  retryDelaysMs?: readonly number[];
  wait?: (milliseconds: number) => Promise<void>;
}

function errorDetails(error: unknown): { status?: number; message: string } {
  const value = error && typeof error === "object"
    ? (error as Record<string, unknown>)
    : {};
  const response = value.response && typeof value.response === "object"
    ? (value.response as Record<string, unknown>)
    : {};

  const rawStatus = value.status ?? value.statusCode ?? value.code ?? response.status;
  const numericStatus = Number(rawStatus);
  const message = error instanceof Error
    ? error.message
    : typeof value.message === "string"
      ? value.message
      : String(error);

  if (Number.isFinite(numericStatus) && numericStatus >= 100 && numericStatus <= 599) {
    return { status: numericStatus, message };
  }
  if (/RESOURCE_EXHAUSTED/i.test(message)) return { status: 429, message };
  if (/UNAVAILABLE|overloaded|temporarily unavailable/i.test(message)) {
    return { status: 503, message };
  }
  if (/DEADLINE_EXCEEDED|gateway timeout/i.test(message)) {
    return { status: 504, message };
  }
  const match = message.match(/\b(429|500|502|503|504)\b/);
  return { status: match ? Number(match[1]) : undefined, message };
}

export function isGeminiModelUnavailableError(error: unknown): boolean {
  const { message } = errorDetails(error);
  return /(?:model|models)[^\n]{0,100}(?:not found|does not exist|not available|unsupported|not supported)|(?:not found|does not exist|not available|unsupported|not supported)[^\n]{0,100}(?:model|models)/i.test(
    message
  );
}

export function isRetryableGeminiError(error: unknown): boolean {
  const { status, message } = errorDetails(error);
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|temporarily unavailable|rate.?limit|timed out|fetch failed|ECONNRESET/i.test(
      message
    )
  );
}

function isHardQuotaExhaustion(error: unknown): boolean {
  const { status, message } = errorDetails(error);
  return (
    status === 429 &&
    /daily|per day|quota.{0,30}(exceeded|exhausted)|(?:exceeded|exhausted).{0,30}quota|billing|spend cap|prepay|insufficient credits/i.test(
      message
    )
  );
}

function defaultWait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Calls the preferred Gemini model, retries transient service/rate-limit failures
 * with bounded backoff, then tries a lower-cost fallback model. Hard daily quota
 * exhaustion skips futile waits and moves directly to the fallback. Non-retryable
 * authentication/configuration errors are returned immediately.
 */
export async function generateWithGeminiModelFallback<T>(
  invoke: (model: string) => Promise<T>,
  options: GeminiRetryOptions = {}
): Promise<{ model: string; result: T }> {
  const models = options.models ?? DEFAULT_GEMINI_REPAIR_MODELS;
  const retryDelaysMs = options.retryDelaysMs ?? [1_000, 2_500];
  const wait = options.wait ?? defaultWait;

  if (models.length === 0) {
    throw new Error("At least one Gemini model must be configured.");
  }

  let lastError: unknown;

  for (const model of models) {
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      try {
        return { model, result: await invoke(model) };
      } catch (error) {
        lastError = error;

        if (isGeminiModelUnavailableError(error)) {
          // Model access/availability differs by API key and rollout. Try the
          // next explicitly configured public API model instead of failing the repair.
          break;
        }

        if (!isRetryableGeminiError(error)) {
          throw error;
        }

        if (isHardQuotaExhaustion(error)) {
          // Daily quota will not recover during a short in-run retry window.
          // Try the configured fallback model once its own loop begins.
          break;
        }

        if (attempt < retryDelaysMs.length) {
          await wait(retryDelaysMs[attempt]);
        }
      }
    }
  }

  throw lastError ?? new Error("Gemini repair generation failed without an error detail.");
}
