export function buildOpenRouterPreflightModels(primaryModel, fallbackModel) {
  const primary = String(primaryModel || '').trim() || 'openrouter/free';
  const fallback = String(fallbackModel || '').trim() || 'google/gemma-4-26b-a4b-it:free';
  return [...new Set([primary, fallback, 'openrouter/free'].filter(Boolean))];
}

export function shouldContinueOpenRouterPreflight(status, message = '', validRepair = false) {
  if (status === 200) return !validRepair;
  if (status === 402) return false;
  if (status === 429) {
    return /per[\\s-]?model|model[\\s-]?specific|model.{0,40}(?:rate.?limit|quota)|(?:rate.?limit|quota).{0,40}model/i.test(String(message));
  }
  if (status === 404 || status >= 500) return true;
  if (status === 400) {
    return /model|response.?format|json.?mode|unsupported parameter|not supported|no endpoints/i.test(String(message));
  }
  return false;
}
