export function buildOpenRouterPreflightModels(primaryModel, fallbackModel) {
  const primary = String(primaryModel || '').trim() || 'openrouter/free';
  const fallback = String(fallbackModel || '').trim() || 'google/gemma-4-26b-a4b-it:free';
  return [...new Set([primary, fallback, 'openrouter/free'].filter(Boolean))];
}

export function shouldContinueOpenRouterPreflight(status, message = '', validRepair = false) {
  if (status === 200) return !validRepair;
  if (status === 402) return false;
  if (status === 429) {
    return /per[\s-]?model|model[\s-]?specific/i.test(String(message));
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
