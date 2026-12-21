import test from 'node:test';
import assert from 'node:assert/strict';
import { isProviderPreflightHealthy } from './aiProviderFallback.ts';

test('provider preflight defaults to enabled outside workflow runs', () => {
  for (const provider of ['OPENROUTER', 'GROQ', 'THETA'] as const) {
    delete process.env['ASTROCADE_PROVIDER_PREFLIGHT_' + provider];
    assert.equal(isProviderPreflightHealthy(provider), true);
  }
});

test('provider preflight disables providers that failed their live health probe', () => {
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_OPENROUTER = 'false';
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_GROQ = 'true';
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_THETA = 'false';
  assert.equal(isProviderPreflightHealthy('OPENROUTER'), false);
  assert.equal(isProviderPreflightHealthy('GROQ'), true);
  assert.equal(isProviderPreflightHealthy('THETA'), false);
  for (const provider of ['OPENROUTER', 'GROQ', 'THETA'] as const) delete process.env['ASTROCADE_PROVIDER_PREFLIGHT_' + provider];
});
