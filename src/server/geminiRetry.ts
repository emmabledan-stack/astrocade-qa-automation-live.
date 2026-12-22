import { sanitizeDiagnosticText } from '../lib/mcpSafety.ts';

export type GeminiErrorCategory =
  | 'auth'
  | 'model_not_found'
  | 'project_quota_exhausted'
  | 'quota_rate_limit'
  | 'service_unavailable'
  | 'timeout'
  | 'invalid_response'
  | 'bad_request'
  | 'network'
  | 'unknown';

export interface ClassifiedGeminiError {
  category: GeminiErrorCategory;
  status?: number;
  message: string;
  retrySameModel: boolean;
  tryFallbackModel: boolean;
  isQuotaError: boolean;
  isUnentitledModelQuota: boolean;
  isModelUnavailable: boolean;
  isAuthError: boolean;
}

export interface GeminiAttemptRecord {
  model: string;
  attempt: number;
  ok: boolean;
  category?: GeminiErrorCategory;
  status?: number;
  message?: string;
}

export interface GeminiModelAttemptEvent {
  model: string;
  attempt: number;
  outcome: 'started' | 'succeeded' | 'failed';
  category?: GeminiErrorCategory;
  status?: number;
  message?: string;
}

export interface GeminiRetryOptions {
  models: readonly string[];
  onModelAttempt?: (event: GeminiModelAttemptEvent) => void;
  retryDelaysMs?: readonly number[];
  maxModelsToTry?: number;
  wait?: (milliseconds: number) => Promise<void>;
  onModelFailed?: (record: GeminiAttemptRecord, classified: ClassifiedGeminiError) => void;
  onModelNotFound?: (model: string) => Promise<readonly string[] | void> | void;
}

export class InvalidGeminiResponseError extends Error {
  public readonly status = 502;
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidGeminiResponseError';
  }
}

function summarizeGoogleJsonError(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.includes('"error"')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { code?: number; message?: string; status?: string };
      };
      if (parsed?.error?.message) {
        const prefix = parsed.error.status || (parsed.error.code ? `HTTP ${parsed.error.code}` : 'Gemini Error');
        const firstLine = parsed.error.message.split('\n')[0]?.trim() ?? parsed.error.message;
        const limitHint = /limit:\s*0/i.test(parsed.error.message) ? ' (limit: 0 for this model/tier)' : '';
        return `${prefix}: ${firstLine}${limitHint}`;
      }
    } catch {
      // Fall through cleanly
    }
  }
  return raw;
}

function extractErrorDetails(error: unknown): {
  status?: number;
  message: string;
  rawMessage: string;
} {
  const value =
    error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const response =
    value.response && typeof value.response === 'object'
      ? (value.response as Record<string, unknown>)
      : {};

  const rawStatus = value.status ?? value.statusCode ?? value.code ?? response.status;
  const numericStatus = Number(rawStatus);
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof value.message === 'string'
        ? value.message
        : String(error);
  const sanitizedRaw = sanitizeDiagnosticText(rawMessage);
  const message = sanitizeDiagnosticText(summarizeGoogleJsonError(sanitizedRaw));

  if (Number.isFinite(numericStatus) && numericStatus >= 100 && numericStatus <= 599) {
    return { status: numericStatus, message, rawMessage: sanitizedRaw };
  }
  if (/API_KEY_INVALID|API key not valid/i.test(sanitizedRaw)) {
    return { status: 400, message, rawMessage: sanitizedRaw };
  }
  if (/PERMISSION_DENIED|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(sanitizedRaw)) {
    return { status: 403, message, rawMessage: sanitizedRaw };
  }
  if (/NOT_FOUND/i.test(sanitizedRaw)) {
    return { status: 404, message, rawMessage: sanitizedRaw };
  }
  if (/RESOURCE_EXHAUSTED/i.test(sanitizedRaw)) {
    return { status: 429, message, rawMessage: sanitizedRaw };
  }
  if (/UNAVAILABLE|overloaded|temporarily unavailable/i.test(sanitizedRaw)) {
    return { status: 503, message, rawMessage: sanitizedRaw };
  }
  if (/DEADLINE_EXCEEDED|gateway timeout/i.test(sanitizedRaw)) {
    return { status: 504, message, rawMessage: sanitizedRaw };
  }
  const match = sanitizedRaw.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
  return {
    status: match ? Number(match[1]) : undefined,
    message,
    rawMessage: sanitizedRaw,
  };
}

export function classifyGeminiError(error: unknown): ClassifiedGeminiError {
  if (error instanceof InvalidGeminiResponseError) {
    return {
      category: 'invalid_response',
      status: 502,
      message: sanitizeDiagnosticText(error.message),
      retrySameModel: false,
      tryFallbackModel: true,
      isQuotaError: false,
      isUnentitledModelQuota: false,
      isModelUnavailable: false,
      isAuthError: false,
    };
  }

  const { status, message, rawMessage } = extractErrorDetails(error);

  // Authentication / credential / permission errors: never retry or switch models
  if (
    status === 401 ||
    status === 403 ||
    /API_KEY_INVALID|API key not valid|Invalid API key|PERMISSION_DENIED|UNAUTHENTICATED|API key should be set/i.test(
      rawMessage
    )
  ) {
    return {
      category: 'auth',
      status,
      message,
      retrySameModel: false,
      tryFallbackModel: false,
      isQuotaError: false,
      isUnentitledModelQuota: false,
      isModelUnavailable: false,
      isAuthError: true,
    };
  }

  // Model not found / deprecated / unsupported endpoint
  if (
    status === 404 ||
    /NOT_FOUND|model[^\n]{0,40}not found|is not supported for generateContent|deprecated model/i.test(
      rawMessage
    )
  ) {
    return {
      category: 'model_not_found',
      status: status ?? 404,
      message,
      retrySameModel: false,
      tryFallbackModel: true,
      isQuotaError: false,
      isUnentitledModelQuota: false,
      isModelUnavailable: true,
      isAuthError: false,
    };
  }

  // Quota / rate-limit errors: only treat explicit project-wide limits as global. Generic provider text mentioning billing instructions is not proof of project-wide exhaustion.
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(rawMessage)) {
    const isPerModelFreeTierLimitZero =
      /limit:\s*0/i.test(rawMessage) &&
      (/PerModel|FreeTier|model:/i.test(rawMessage));

    const isExplicitProjectQuota =
      !isPerModelFreeTierLimitZero &&
      (/spend.?cap|spending.?cap|insufficient credits|account.?quota|project.?quota|GenerateRequestsPerDayPerProject(?!PerModel)|RequestsPerDayPerProject(?!PerModel)|per.?project(?!.*per.?model)/i.test(
        rawMessage
      ));

    if (isExplicitProjectQuota) {
      return {
        category: 'project_quota_exhausted',
        status: status ?? 429,
        message,
        retrySameModel: false,
        tryFallbackModel: false,
        isQuotaError: true,
        isUnentitledModelQuota: false,
        isModelUnavailable: false,
        isAuthError: false,
      };
    }

    const isDailyModelQuota =
      isPerModelFreeTierLimitZero ||
      /daily|per day|quota.{0,30}(exceeded|exhausted)|(?:exceeded|exhausted).{0,30}quota/i.test(
        rawMessage
      );
    return {
      category: 'quota_rate_limit',
      status: status ?? 429,
      message,
      retrySameModel: !isDailyModelQuota,
      tryFallbackModel: true,
      isQuotaError: true,
      isUnentitledModelQuota: isPerModelFreeTierLimitZero,
      isModelUnavailable: isPerModelFreeTierLimitZero,
      isAuthError: false,
    };
  }

  // Timeout errors
  if (
    status === 504 ||
    /timed out|timeout|DEADLINE_EXCEEDED|ETIMEDOUT|AbortError/i.test(rawMessage)
  ) {
    return {
      category: 'timeout',
      status: status ?? 504,
      message,
      retrySameModel: false,
      tryFallbackModel: true,
      isQuotaError: false,
      isUnentitledModelQuota: false,
      isModelUnavailable: true,
      isAuthError: false,
    };
  }

  // Service unavailable / transient 5xx
  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    /UNAVAILABLE|overloaded|temporarily unavailable|internal error/i.test(rawMessage)
  ) {
    return {
      category: 'service_unavailable',
      status: status ?? 503,
      message,
      retrySameModel: true,
      tryFallbackModel: true,
      isQuotaError: false,
      isUnentitledModelQuota: false,
      isModelUnavailable: true,
      isAuthError: false,
    };
  }

  // Transient network failures
  if (/fetch failed|ECONNRESET|ENOTFOUND|ECONNREFUSED|network/i.test(rawMessage)) {
    return {
      category: 'network',
      status,
      message,
      retrySameModel: true,
      tryFallbackModel: true,
      isQuotaError: false,
      isUnentitledModelQuota: false,
      isModelUnavailable: false,
      isAuthError: false,
    };
  }

  // Invalid / malformed API output
  if (/invalid.?response|unexpected json|Unexpected token|empty response/i.test(rawMessage)) {
    return {
      category: 'invalid_response',
      status: status ?? 502,
      message,
      retrySameModel: false,
      tryFallbackModel: true,
      isQuotaError: false,
      isUnentitledModelQuota: false,
      isModelUnavailable: false,
      isAuthError: false,
    };
  }

  // Model-specific unsupported config / bad request
  if (status === 400) {
    return {
      category: 'bad_request',
      status: 400,
      message,
      retrySameModel: false,
      tryFallbackModel: false,
      isQuotaError: false,
      isUnentitledModelQuota: false,
      isModelUnavailable: false,
      isAuthError: false,
    };
  }

  return {
    category: 'unknown',
    status,
    message,
    retrySameModel: false,
    tryFallbackModel: false,
    isQuotaError: false,
    isUnentitledModelQuota: false,
    isModelUnavailable: false,
    isAuthError: false,
  };
}

export function isRetryableGeminiError(error: unknown): boolean {
  const c = classifyGeminiError(error);
  return (
    c.category === 'quota_rate_limit' ||
    c.category === 'service_unavailable' ||
    c.category === 'timeout' ||
    c.category === 'network'
  );
}

function defaultWait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export class GeminiFailoverExhaustedError extends Error {
  public readonly attempts: GeminiAttemptRecord[];
  public readonly lastClassification: ClassifiedGeminiError;

  public constructor(
    message: string,
    attempts: GeminiAttemptRecord[],
    lastClassification: ClassifiedGeminiError
  ) {
    super(message);
    this.name = 'GeminiFailoverExhaustedError';
    this.attempts = attempts;
    this.lastClassification = lastClassification;
  }
}

/**
 * Invokes Gemini using dynamically discovered compatible models.
 * - Retries transient 503/network errors with bounded backoff.
 * - Immediately fails over on 404 model_not_found and triggers optional discovery refresh.
 * - Skips pointless delays on daily model quotas and halts rotation if project-wide
 *   quota exhaustion is detected or consecutive models both hit quota limits.
 * - Stops immediately on 401/403 authentication errors without rotating models.
 */
export async function generateWithGeminiModelFallback<T>(
  invoke: (model: string) => Promise<T>,
  options: GeminiRetryOptions
): Promise<{ model: string; result: T; attempts: GeminiAttemptRecord[]; usedFallback: boolean }> {
  const retryDelaysMs = options.retryDelaysMs ?? [800, 2_000];
  const wait = options.wait ?? defaultWait;
  const maxModelsToTry = Math.max(1, options.maxModelsToTry ?? 8);

  const initialQueue = Array.from(new Set(options.models.filter(Boolean)));
  if (initialQueue.length === 0) {
    throw new Error('No compatible Gemini models are currently available from model discovery.');
  }

  const queue: string[] = [...initialQueue];
  const triedModels = new Set<string>();
  const attempts: GeminiAttemptRecord[] = [];
  let lastError: unknown;
  let lastClassified: ClassifiedGeminiError | null = null;
  let consecutiveQuotaFailures = 0;

  for (let idx = 0; idx < queue.length && triedModels.size < maxModelsToTry; idx += 1) {
    const model = queue[idx];
    if (triedModels.has(model)) continue;
    triedModels.add(model);

    const maxAttempts = retryDelaysMs.length + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      options.onModelAttempt?.({ model, attempt, outcome: 'started' });
      try {
        const result = await invoke(model);
        attempts.push({ model, attempt, ok: true });
        options.onModelAttempt?.({ model, attempt, outcome: 'succeeded' });
        return {
          model,
          result,
          attempts,
          usedFallback: triedModels.size > 1,
        };
      } catch (error) {
        lastError = error;
        const classified = classifyGeminiError(error);
        lastClassified = classified;
        const exactSafeMessage = sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error)
        );

        const record: GeminiAttemptRecord = {
          model,
          attempt,
          ok: false,
          category: classified.category,
          status: classified.status,
          message: exactSafeMessage,
        };
        attempts.push(record);
        options.onModelAttempt?.({
          model,
          attempt,
          outcome: 'failed',
          category: classified.category,
          status: classified.status,
          message: exactSafeMessage,
        });
        options.onModelFailed?.(record, classified);

        // Auth or non-recoverable 400 / project-wide quota -> stop immediately
        if (classified.isAuthError || classified.category === 'project_quota_exhausted') {
          throw error;
        }

        if (!classified.tryFallbackModel && !classified.retrySameModel) {
          throw error;
        }

        if (classified.category === 'model_not_found' && options.onModelNotFound) {
          const refreshed = await Promise.resolve(options.onModelNotFound(model)).catch(
            () => undefined
          );
          if (Array.isArray(refreshed)) {
            for (const candidate of refreshed) {
              if (candidate && !triedModels.has(candidate) && !queue.includes(candidate)) {
                queue.push(candidate);
              }
            }
          }
          // Immediately move to next discovered model
          break;
        }

        if (classified.isQuotaError) {
          if (!classified.isUnentitledModelQuota) {
            consecutiveQuotaFailures += 1;
            // Do not endlessly rotate models to bypass real quota restrictions:
            // stop once 2 distinct entitled models both hit quota/rate limits
            if (consecutiveQuotaFailures >= 2) {
              const attemptEvidence = attempts
                .map((item) => `${item.model}#${item.attempt} ${item.category ?? (item.ok ? 'success' : 'failed')}: ${item.message ?? 'ok'}`)
                .join(' | ');
              throw new GeminiFailoverExhaustedError(
                `Quota limits reached across multiple Gemini models. Attempts: ${attemptEvidence}. Stopping safely without further rotation.`,
                attempts,
                classified
              );
            }
          }
          // Skip futile backoff waits on per-model daily quota / limit:0
          if (!classified.retrySameModel) {
            break;
          }
        } else {
          consecutiveQuotaFailures = 0;
        }

        if (!classified.retrySameModel) {
          break;
        }

        if (attempt < maxAttempts) {
          await wait(retryDelaysMs[attempt - 1]);
        }
      }
    }
  }

  if (lastClassified) {
    const attemptEvidence = attempts
      .map((item) => `${item.model}#${item.attempt} ${item.category ?? (item.ok ? 'success' : 'failed')}: ${item.message ?? 'ok'}`)
      .join(' | ');
    throw new GeminiFailoverExhaustedError(
      `All compatible Gemini models failed. Attempts: ${attemptEvidence || lastClassified.message}`,
      attempts,
      lastClassified
    );
  }
  throw lastError ?? new Error('Gemini generation failed across all discovered models.');
}
