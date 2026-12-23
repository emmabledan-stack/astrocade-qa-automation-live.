const preferredGroqModels = [
  'llama-3.3-70b-versatile',
  'openai/gpt-oss-120b',
  'qwen/qwen3-32b',
  'llama-3.1-8b-instant',
];

export function isModelSpecificGroqRateLimit(status, message) {
  if (status !== 429) return false;
  const text = String(message || '').replace(/\\s+/g, ' ').trim();
  const accountWideQuota =
    /free-models-per-day|insufficient credits|credits exhausted|payment required|billing|spend.?cap|organization-wide.*(?:quota|limit)|account-wide.*(?:quota|limit)|organization daily quota|account daily quota/i.test(text);
  return !accountWideQuota &&
    /rate limit reached for model\b/i.test(text) &&
    /requests per day|\bRPD\b|tokens per day|\bTPD\b|tokens per minute|\bTPM\b|requests per minute|\bRPM\b/i.test(text);
}

export function buildGroqPreflightCandidates(configuredModel, availableModels = []) {
  const available = Array.isArray(availableModels)
    ? availableModels.filter((model) => typeof model === 'string' && model.trim())
    : [];
  const preferredAvailable = preferredGroqModels.filter((model) => available.includes(model));
  return [...new Set([
    typeof configuredModel === 'string' ? configuredModel.trim() : '',
    ...preferredAvailable,
    ...available,
    ...preferredGroqModels,
  ].filter(Boolean))].slice(0, 4);
}
