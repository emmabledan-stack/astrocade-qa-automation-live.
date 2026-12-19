/** Accept OAuth popup messages only from the exact application origin. */
export function isTrustedOAuthMessageOrigin(origin: string, expectedOrigin: string): boolean {
  try {
    return origin === new URL(expectedOrigin).origin;
  } catch {
    return false;
  }
}
