import { sanitizeDiagnosticText } from './mcpSafety.ts';

export interface StructuredApiErrorPayload {
  ok: false;
  error: string;
  errorCode: string;
  status: number;
  timestamp: string;
}

export class ApiResponseError extends Error {
  public readonly status: number;
  public readonly errorCode: string;
  public readonly isHtmlResponse: boolean;

  constructor(
    message: string,
    options: { status?: number; errorCode?: string; isHtmlResponse?: boolean } = {}
  ) {
    super(message);
    this.name = 'ApiResponseError';
    this.status = options.status ?? 500;
    this.errorCode = options.errorCode ?? 'API_ERROR';
    this.isHtmlResponse = Boolean(options.isHtmlResponse);
  }
}

export function createStructuredApiError(params: {
  status: number;
  errorCode: string;
  message: string;
}): StructuredApiErrorPayload {
  const safeStatus =
    Number.isFinite(params.status) && params.status >= 400 && params.status <= 599
      ? Math.floor(params.status)
      : 500;
  const safeMessage =
    sanitizeDiagnosticText(params.message || 'An unexpected server error occurred.') ||
    'An unexpected server error occurred.';

  return {
    ok: false,
    error: safeMessage,
    errorCode: params.errorCode || 'INTERNAL_ERROR',
    status: safeStatus,
    timestamp: new Date().toISOString(),
  };
}

export function isHtmlResponseBody(contentType: string, rawBody: string): boolean {
  const normalizedCt = contentType.toLowerCase();
  if (normalizedCt.includes('text/html') || normalizedCt.includes('application/xhtml')) {
    return true;
  }
  const trimmed = rawBody.trimStart().toLowerCase();
  return (
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<head') ||
    trimmed.startsWith('<body')
  );
}

export async function parseApiJsonResponse<T = any>(
  res: Response,
  url?: string
): Promise<T> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const rawBody = await res.text();
  const targetLabel = url ? ` (${url})` : '';

  if (isHtmlResponseBody(contentType, rawBody)) {
    throw new ApiResponseError(
      `Backend returned an HTML page instead of JSON (HTTP ${res.status})${targetLabel}. The API route may be missing, restarting, or intercepted by an SPA/proxy fallback.`,
      {
        status: res.status,
        errorCode: 'HTML_INSTEAD_OF_JSON',
        isHtmlResponse: true,
      }
    );
  }

  if (!rawBody.trim()) {
    throw new ApiResponseError(
      `Backend returned an empty response body instead of JSON (HTTP ${res.status})${targetLabel}.`,
      {
        status: res.status,
        errorCode: 'EMPTY_JSON_RESPONSE',
      }
    );
  }

  let parsed: any;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new ApiResponseError(
      `Backend returned invalid JSON (HTTP ${res.status})${targetLabel}.`,
      {
        status: res.status,
        errorCode: 'INVALID_JSON_RESPONSE',
      }
    );
  }

  if (!res.ok) {
    const serverMessage =
      typeof parsed?.error === 'string'
        ? parsed.error
        : typeof parsed?.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed?.message === 'string'
            ? parsed.message
            : `Request failed (HTTP ${res.status})`;
    const errorCode =
      typeof parsed?.errorCode === 'string' ? parsed.errorCode : `HTTP_${res.status}`;
    throw new ApiResponseError(sanitizeDiagnosticText(serverMessage), {
      status: res.status,
      errorCode,
    });
  }

  return parsed as T;
}

export async function safeJsonFetch<T = any>(
  url: string,
  init?: RequestInit
): Promise<T> {
  const res = await fetch(url, init);
  return parseApiJsonResponse<T>(res, url);
}
