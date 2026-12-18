import { generateWithGroqFallback, GroqProviderError, type GroqFallbackRequest } from './groqFallback.ts';
import { generateWithThetaFallback, ThetaProviderError } from './thetaFallback.ts';

export interface AiProviderFallbackResult<T = string> {
  provider: 'groq' | 'theta';
  model: string;
  result: T;
}

export async function generateWithAiFallback<T = string>(
  request: GroqFallbackRequest
): Promise<AiProviderFallbackResult<T>> {
  let groqError: unknown;
  if (process.env.GROQ_API_KEY?.trim()) {
    try {
      const result = await generateWithGroqFallback<T>(request);
      return { provider: 'groq', ...result };
    } catch (error) {
      groqError = error;
    }
  }

  if (process.env.THETA_ENABLE_FALLBACK === 'true' && process.env.THETA_API_KEY?.trim() && process.env.THETA_MODEL?.trim()) {
    try {
      const result = await generateWithThetaFallback({
        systemInstruction: request.systemInstruction,
        contents: request.contents,
        timeoutMs: request.timeoutMs,
        model: process.env.THETA_MODEL,
      });
      return { provider: 'theta', ...result as { model: string; result: T } };
    } catch (thetaError) {
      if (thetaError instanceof ThetaProviderError && thetaError.quotaLimited) throw thetaError;
      if (groqError instanceof GroqProviderError && groqError.quotaLimited) {
        throw new AggregateError([groqError, thetaError], 'Groq quota was exhausted and Theta fallback also failed.');
      }
      throw thetaError;
    }
  }

  if (groqError) throw groqError;
  throw new GroqProviderError(401, 'No secondary AI provider is configured. Set GROQ_API_KEY or both THETA_API_KEY and THETA_MODEL.');
}
