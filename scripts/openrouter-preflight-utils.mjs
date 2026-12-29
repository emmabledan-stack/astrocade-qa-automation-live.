export function buildOpenRouterPreflightModels(primaryModel, fallbackModel, availableModels = []) {
  const primary = String(primaryModel || '').trim() || 'openrouter/free';
  const fallback = String(fallbackModel || '').trim() || 'google/gemma-4-26b-a4b-it:free';
  // Only zero-priced or explicitly :free routes are eligible. Never silently
  // fall back to a paid OpenRouter model, even if it appears in the catalogue.
  const catalog = (Array.isArray(availableModels) ? availableModels : [])
    .map(item => typeof item === 'string' ? { id: item } : item)
    .filter(item => {
      if (typeof item?.id !== 'string' || !item.id.trim()) return false;
      const id = item.id.trim();
      const freeById = id === 'openrouter/free' || /:free$/.test(id);
      const promptPrice = item.pricing?.prompt;
      const completionPrice = item.pricing?.completion;
      const freeByPrice = promptPrice !== undefined && promptPrice !== null &&
        completionPrice !== undefined && completionPrice !== null &&
        Number.isFinite(Number(promptPrice)) && Number.isFinite(Number(completionPrice)) &&
        Number(promptPrice) === 0 && Number(completionPrice) === 0;
      return (freeById || freeByPrice) &&
        (!item.architecture?.modality || String(item.architecture.modality).includes('->text')) &&
        !/(embedding|moderation|whisper|tts|speech|audio|image|video)/i.test(id);
    })
    .sort((a, b) => Number(a.pricing?.prompt ?? 0) - Number(b.pricing?.prompt ?? 0) ||
      String(a.id).localeCompare(String(b.id)))
    .map(item => String(item.id).trim());
  const freeCatalogIds = new Set(catalog);
  const configuredFree = [primary, fallback].filter(id =>
    id === 'openrouter/free' || /:free$/.test(id) || freeCatalogIds.has(id)
  );
  return [...new Set([...configuredFree, 'openrouter/free', ...catalog].filter(Boolean))].slice(0, 20);
}

export function shouldContinueOpenRouterPreflight(status, message = '', validRepair = false) {
  if (status === 200) return !validRepair;
  if (status === 402) return false;
  if (status === 429) {
    const text = String(message || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const accountWideLimit = /insufficient (?:credits|balance)|credits exhausted|no resource package|account.?wide.*(?:quota|limit)|organization.?wide.*(?:quota|limit)|payment required|billing|spend.?cap|free[\s-]?models? daily (?:quota|limit).*(?:exhausted|exceeded|reached)|free daily (?:quota|limit).*(?:exhausted|exceeded|reached)|daily (?:quota|limit).*(?:exhausted|exceeded|reached)|rate limit exceeded/.test(text);
    return !accountWideLimit;
  }
  if (status === 404 || status >= 500) return true;
  if (status === 400) {
    return /model|response.?format|json.?mode|unsupported parameter|not supported|no endpoints/i.test(String(message));
  }
  return false;
}
export function isValidOpenRouterRepairPayload(payload) {
  // Provider adapters supply JSON text, while unit tests and some callers
  // supply an already-parsed object. Accept both at this shared boundary.
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { return false; }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (payload.canSafelyRepair !== true || typeof payload.rootCause !== 'string' || !payload.rootCause.trim() ||
      typeof payload.summary !== 'string' || !payload.summary.trim() || !Array.isArray(payload.patches) ||
      payload.patches.length !== 1) return false;
  const patch = payload.patches[0];
  return Boolean(patch && typeof patch === 'object' && patch.fileName === 'game.js' &&
    typeof patch.updatedContent === 'string' && patch.updatedContent.trim().length > 0);
}

export function shouldRotateOpenRouterAccount(detail = '') {
  const text = String(detail || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const statusMatch = text.match(/(?:^|[;:\\s])http_(401|403|402|429)(?=$|[;\\s])/i);
  if (!statusMatch) return false;
  if (statusMatch[1] === '401' || statusMatch[1] === '403' || statusMatch[1] === '402') return true;
  return /insufficient (?:credits|balance)|credits exhausted|no resource package|account.?wide.*(?:quota|limit)|organization.?wide.*(?:quota|limit)|payment required|billing|spend.?cap|free[\s-]?models? daily (?:quota|limit).*(?:exhausted|exceeded|reached)|free daily (?:quota|limit).*(?:exhausted|exceeded|reached)|daily (?:quota|limit).*(?:exhausted|exceeded|reached)|rate limit exceeded/.test(text);
}
