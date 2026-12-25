export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

function safePath(path: string | null): string | null {
  if (!path) return null;
  return path.replace(/^users\/[^/]+/, 'users/[owner]').slice(0, 240);
}

function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Unknown Firestore error';
  return message
    .replace(/(key|token|authorization)=([^&\s]+)/gi, '$1=[redacted]')
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .slice(0, 400);
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const details = {
    error: safeMessage(error),
    operationType,
    path: safePath(path),
  };
  console.error('Firestore operation failed:', JSON.stringify(details));
  throw new Error(JSON.stringify(details));
}
