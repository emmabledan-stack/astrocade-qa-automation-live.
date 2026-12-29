import fs from 'node:fs';

const key = process.env.OPENAI_API_KEY?.trim();
const model = process.env.OPENAI_MODEL?.trim() || 'gpt-4.1-mini';
const output = process.env.GITHUB_OUTPUT;
const summary = process.env.GITHUB_STEP_SUMMARY;
const writeOutput = (name, value) => {
  if (output) fs.appendFileSync(output, name + '=' + value + '\n');
};
const writeSummary = value => {
  if (summary) fs.appendFileSync(summary, value + '\n');
};
const fail = (reason, status = 'FAIL') => {
  console.log('OPENAI_PREFLIGHT_STATUS=' + status);
  console.log('OPENAI_PREFLIGHT_DETAIL=' + reason);
  console.log('OPENAI_REPAIR_PROVIDER_PROOF=FAIL');
  writeOutput('openai_healthy', 'false');
  writeOutput('openai_proof', 'FAIL');
  writeSummary('## OpenAI provider preflight\n\n- Status: **FAIL**\n- Detail: ' + reason);
  process.exitCode = 1;
};

if (!key) {
  fail('missing_vars_OPENAI_API_KEY');
} else {
  const probePrompt = [
    'Return exactly one JSON object for a safe source-code repair readiness test.',
    'Use exactly these properties: canSafelyRepair, rootCause, summary, patches.',
    'Set canSafelyRepair to true.',
    'Set rootCause to "score initialization is incorrect".',
    'Set summary to "Corrected the initial score".',
    'Set patches to an array containing exactly one object with fileName "game.js" and updatedContent "const score = 1;".',
    'Return JSON only. No Markdown or prose.'
  ].join(' ');

  try {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: 'Return valid JSON only, matching the requested schema exactly.' },
          { role: 'user', content: probePrompt }
        ],
        response_format: { type: 'json_object' },
        temperature: 0,
        max_completion_tokens: 512
      }),
      signal: AbortSignal.timeout(45000)
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = String(payload?.error?.message || 'provider_request_failed')
        .replace(/Bearer\\s+[^\\s]+/gi, 'Bearer [redacted]')
        .replace(/(?:api[_-]?key|token)\\s*[:=]\\s*[^\\s,;]+/gi, 'credential=[redacted]')
        .replace(/\\s+/g, ' ').slice(0, 180);
      fail('HTTP_' + response.status + (message ? '; ' + message : ''));
    } else {
      const content = payload?.choices?.[0]?.message?.content;
      let parsed;
      try { parsed = JSON.parse(typeof content === 'string' ? content : ''); } catch {}
      const patch = parsed?.patches?.[0];
      const valid =
        parsed?.canSafelyRepair === true &&
        typeof parsed?.rootCause === 'string' &&
        typeof parsed?.summary === 'string' &&
        Array.isArray(parsed?.patches) &&
        parsed.patches.length === 1 &&
        patch?.fileName === 'game.js' &&
        patch?.updatedContent === 'const score = 1;' &&
        typeof payload?.model === 'string';

      if (!valid) {
        fail('HTTP_200_invalid_repair_schema');
      } else {
        writeOutput('openai_healthy', 'true');
        writeOutput('openai_proof', 'PASS');
        writeOutput('validated_openai_model', payload.model);
        console.log('OPENAI_PREFLIGHT_STATUS=PASS');
        console.log('OPENAI_PREFLIGHT_MODEL=' + payload.model);
        console.log('OPENAI_REPAIR_PROVIDER_PROOF=PASS');
        writeSummary('## OpenAI provider preflight\n\n- Status: **PASS**\n- Model: `' + payload.model + '`\n- Live repair-schema validation: passed\n- API key source: repository variable `OPENAI_API_KEY` (value hidden)');
      }
    }
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? 'request_timeout' : 'network_or_runtime_error';
    fail(reason);
  }
}
