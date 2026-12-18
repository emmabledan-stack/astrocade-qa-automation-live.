import { generateWithGroqFallback, type GroqFallbackRequest, type GroqFallbackResult } from './groqFallback.ts';
import { generateWithThetaFallback, type ThetaFallbackRequest, type ThetaFallbackResult } from './thetaFallback.ts';

export interface AiProviderFallbackResult<T = string> {
  provider: 'groq' | 'theta';
  model: string;
  result: T;
}

export interface AiFallbackAdapters {
  groq: <T = string>(request: GroqFallbackRequest) => Promise<GroqFallbackResult<T>>;
  theta: (request: ThetaFallbackRequest) => Promise<ThetaFallbackResult>;
}

/**
 * Secondary-provider chain. A provider-specific credential, quota, billing,
 * transport, or service failure must not prevent trying the next configured
 * provider. If every configured provider fails, preserve all errors.
 */
export async function generateWithAiFallback<T = string>(
  request: GroqFallbackRequest,
  adapters: AiFallbackAdapters = {
    groq: generateWithGroqFallback,
    theta: generateWithThetaFallback,
  }
): Promise<AiProviderFallbackResult<T>> {
  const failures: Array<{ provider: 'groq' | 'theta'; error: unknown }> = [];

  if (process.env.GROQ_API_KEY?.trim()) {
    try {
      const result = await adapters.groq<T>(request);
      return { provider: 'groq', ...result };
    } catch (error) {
      failures.push({ provider: 'groq', error });
    }
  }

  const thetaConfigured =
    process.env.THETA_ENABLE_FALLBACK === 'true' &&
    Boolean(process.env.THETA_API_KEY?.trim()) &&
    Boolean(process.env.THETA_MODEL?.trim());

  if (thetaConfigured) {
    try {
      const result = await adapters.theta({
        systemInstruction: request.systemInstruction,
        contents: request.contents,
        timeoutMs: request.timeoutMs,
        model: process.env.THETA_MODEL,
      });
      return { provider: 'theta', model: result.model, result: result.result as T };
    } catch (error) {
      failures.push({ provider: 'theta', error });
    }
  }

  if (failures.length === 1) throw failures[0].error;
  if (failures.length > 1) {
    const summary = failures.map(({ provider, error }) =>
      `${provider}: ${error instanceof Error ? error.message : String(error)}`
    ).join(' | ');
    throw new AggregateError(
      failures.map((failure) => failure.error),
      `All configured secondary AI providers failed. ${summary}`
    );
  }

  throw new Error('No secondary AI provider is configured. Set GROQ_API_KEY or enable Theta with THETA_API_KEY and THETA_MODEL.');
}
