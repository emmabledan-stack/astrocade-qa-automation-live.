export function buildOpenRouterPreflightModels(primaryModel, fallbackModel, availableModels = []) {
  const primary = String(primaryModel || '').trim() || 'openrouter/free';
  const fallback = String(fallbackModel || '').trim() || 'google/gemma-4-26b-a4b-it:free';
  // Include the live account catalogue: free routes first, then lowest-input-cost
  // text-capable routes. The API key/account decides which models are usable.
  const catalog = (Array.isArray(availableModels) ? availableModels : [])
    .map(item => typeof item === 'string' ? { id: item } : item)
    .filter(item => typeof item?.id === 'string' && item.id.trim() &&
      (!item.architecture?.modality || String(item.architecture.modality).includes('->text')) &&
      !/(embedding|moderation|whisper|tts|speech|audio|image|video)/i.test(item.id))
    .sort((a, b) => {
      const af = /:free$/.test(a.id) ? 0 : 1, bf = /:free$/.test(b.id) ? 0 : 1;
      if (af !== bf) return af - bf;
      const ap = Number(a.pricing?.prompt ?? Infinity), bp = Number(b.pricing?.prompt ?? Infinity);
      return ap - bp;
    }).map(item => item.id);
  return [...new Set([primary, fallback, 'openrouter/free', ...catalog].filter(Boolean))].slice(0, 20);
}

export function shouldContinueOpenRouterPreflight(status, message = '', validRepair = false) {
  if (status === 200) return !validRepair;
  if (status === 402) return false;
  if (status === 429) {
    const text = String(message || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const modelSpecific = /per[\s-]?model|model[\s-]?specific|provider returned error model/.test(text);
    const accountWideLimit = /insufficient credits|credits exhausted|account.?wide.*(?:quota|limit)|organization.?wide.*(?:quota|limit)|payment required|billing|spend.?cap|free daily (?:quota|limit).*exhausted|daily (?:quota|limit).*exhausted|rate limit exceeded/.test(text);
    if (accountWideLimit) return false;
    return modelSpecific;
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
