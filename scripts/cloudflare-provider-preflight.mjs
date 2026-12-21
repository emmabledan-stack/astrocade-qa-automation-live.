import fs from 'node:fs';

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
const model = process.env.CLOUDFLARE_MODEL?.trim() || '@cf/zai-org/glm-4.7-flash';
const summaryPath = process.env.GITHUB_STEP_SUMMARY;

function finish(ok, detail) {
  const status = ok ? 'PASS' : 'FAIL';
  console.log('CLOUDFLARE_PROVIDER_TEST=' + status + ' model=' + model + ' detail=' + detail);
  if (summaryPath) {
    fs.appendFileSync(
      summaryPath,
      [
        '## Cloudflare Workers AI provider test',
        '',
        '| Check | Result |',
        '|---|---|',
        '| Model | ' + model + ' |',
        '| Live JSON inference | ' + status + ' |',
        '| Detail | ' + detail + ' |',
        '',
        'This workflow tests Cloudflare only. It does not connect to Astrocade, inspect games, or change any game.',
        '',
      ].join('\n')
    );
  }
  if (!ok) process.exitCode = 1;
}

if (!accountId || !apiToken) {
  finish(false, 'missing_account_id_or_api_token');
} else {
  const prompt = 'Return exactly this JSON object and no other text: {"probe":"ok"}';
  try {
    const response = await fetch(
      'https://api.cloudflare.com/client/v4/accounts/' +
        encodeURIComponent(accountId) + '/ai/run/' + encodeURIComponent(model),
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + apiToken,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          messages: [
            { role: 'system', content: 'Return valid JSON only.' },
            { role: 'user', content: prompt },
          ],
          max_tokens: 64,
          temperature: 0,
        }),
        signal: AbortSignal.timeout(30_000),
      }
    );
    const payload = await response.json().catch(() => ({}));
    const result = typeof payload?.result?.response === 'string'
      ? payload.result.response.trim()
      : typeof payload?.result?.response?.choices?.[0]?.message?.content === 'string'
        ? payload.result.response.choices[0].message.content.trim()
        : '';
    let valid = false;
    try {
      valid = JSON.parse(result)?.probe === 'ok';
    } catch {
      valid = false;
    }
    if (!response.ok || payload?.success === false || !valid) {
      const firstError = Array.isArray(payload?.errors) ? payload.errors[0] : undefined;
      const rawMessage = typeof firstError?.message === 'string' ? firstError.message : 'http_' + response.status + '_or_invalid_json';
      const safeMessage = rawMessage.replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]').replace(/\s+/g, ' ').slice(0, 180);
      finish(false, 'http_' + response.status + ': ' + safeMessage);
    } else {
      finish(true, 'live_json_inference_passed');
    }
  } catch (error) {
    finish(false, error?.name === 'TimeoutError' ? 'timeout_after_30000ms' : 'network_or_provider_error');
  }
}
