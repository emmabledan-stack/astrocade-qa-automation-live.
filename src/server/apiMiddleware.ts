import type { NextFunction, Request, Response } from 'express';
import { createStructuredApiError } from '../lib/apiJson.ts';
import { sanitizeDiagnosticText } from '../lib/mcpSafety.ts';

export function apiNotFoundHandler(req: Request, res: Response): void {
  res.status(404).json(
    createStructuredApiError({
      status: 404,
      errorCode: 'API_ROUTE_NOT_FOUND',
      message: `API endpoint not found: ${req.method} ${req.originalUrl}`,
    })
  );
}

export function apiJsonErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const isApiRequest =
    req.originalUrl.startsWith('/api/') ||
    req.originalUrl === '/api' ||
    req.path.startsWith('/api');

  const errObj = err as unknown as { status?: unknown; statusCode?: unknown; code?: unknown };
  const isJsonBodySyntaxError =
    err instanceof SyntaxError &&
    typeof errObj?.status === 'number' &&
    errObj.status === 400;

  if (!isApiRequest && !isJsonBodySyntaxError) {
    next(err);
    return;
  }

  if (res.headersSent) {
    next(err);
    return;
  }

  const rawStatus =
    typeof (err as { status?: unknown })?.status === 'number'
      ? (err as { status: number }).status
      : typeof (err as { statusCode?: unknown })?.statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;

  const status =
    rawStatus >= 400 && rawStatus <= 599 ? Math.floor(rawStatus) : 500;

  const rawMessage = err instanceof Error ? err.message : String(err);
  const sanitized = sanitizeDiagnosticText(rawMessage);
  const message = isJsonBodySyntaxError
    ? 'Invalid JSON request payload.'
    : status >= 500
      ? sanitized || 'Internal server error while processing API request.'
      : sanitized || 'API request failed.';

  const errorCode = isJsonBodySyntaxError
    ? 'INVALID_REQUEST_JSON'
    : typeof (err as { code?: unknown })?.code === 'string'
      ? String((err as { code: string }).code)
      : status >= 500
        ? 'INTERNAL_SERVER_ERROR'
        : 'BAD_REQUEST';

  res.status(status).json(
    createStructuredApiError({
      status,
      errorCode,
      message,
    })
  );
}
