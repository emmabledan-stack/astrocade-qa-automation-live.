import crypto from 'node:crypto';

/**
 * Conservative source-level gameplay fingerprint. It deliberately excludes
 * presentation-only metadata/assets and normalizes comments/whitespace. Only
 * exact matches after normalization are treated as duplicates; uncertain
 * semantic similarities are never auto-skipped.
 */
export function createGameplayFingerprint(filesMap: Record<string, string> | null | undefined): string | null {
  if (!filesMap) return null;

  const executableFiles = Object.entries(filesMap)
    .filter(([name, content]) =>
      /\.(?:html?|js|mjs|cjs|ts|tsx|jsx|css)$/i.test(name) &&
      typeof content === 'string' &&
      content.trim().length > 0
    )
    .map(([name, content]) => {
      const extension = name.split('.').pop()?.toLowerCase() ?? '';
      const normalized = content
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/[^\r\n]*/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
      return { extension, normalized };
    })
    .filter((file) => file.normalized.length > 0)
    .sort((a, b) => a.extension.localeCompare(b.extension) || a.normalized.localeCompare(b.normalized));

  if (executableFiles.length === 0) return null;
  const canonical = executableFiles.map((file) => `${file.extension}: ${file.normalized}`).join('\n');
  return crypto.createHash('sha256').update(canonical).digest('hex');
}
