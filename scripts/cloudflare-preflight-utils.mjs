export const CLOUDFLARE_JSON_MODE_MODELS = Object.freeze([
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/meta/llama-3-8b-instruct',
  '@cf/meta/llama-3.1-8b-instruct',
  '@hf/nousresearch/hermes-2-pro-mistral-7b',
  '@hf/thebloke/deepseek-coder-6.7b-instruct-awq',
  '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
]);

export function buildCloudflarePreflightModels(configuredModel, catalogModels = []) {
  const configured = String(configuredModel || '').trim();
  const catalog = new Set((Array.isArray(catalogModels) ? catalogModels : [])
    .map((model) => String(model || '').trim())
    .filter(Boolean));
  const candidates = [];
  if (CLOUDFLARE_JSON_MODE_MODELS.includes(configured)) candidates.push(configured);
  for (const model of CLOUDFLARE_JSON_MODE_MODELS) {
    if (catalog.has(model)) candidates.push(model);
  }
  return [...new Set(candidates)];
}
