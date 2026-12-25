export function describeFirestoreError(error: unknown): string {
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; message?: unknown };
    const code = typeof candidate.code === 'string' ? candidate.code : '';
    const message = typeof candidate.message === 'string' ? candidate.message : '';
    if (code === 'permission-denied') {
      return 'Firestore denied this dashboard operation. Check that the signed-in Google account is verified and owns this user-scoped data.';
    }
    if (code === 'unauthenticated') {
      return 'Your Firebase sign-in has expired. Sign in again before synchronising.';
    }
    if (code === 'unavailable' || code === 'deadline-exceeded') {
      return 'Firestore is temporarily unavailable. The GitHub Actions worker connection is checked separately.';
    }
    if (message) return message.slice(0, 500);
  }
  return 'The dashboard could not complete its Firestore operation.';
}
