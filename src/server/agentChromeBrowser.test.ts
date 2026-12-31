import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasVerifiedGameplayEvidence, isAgentChromeCircuitOpen, runAgentChromeVisualPreflight, selectAgentChromeGameplayKeys, shouldUsePlaywrightFallback } from './agentChromeBrowser.ts';

test('Agent Chrome visual preflight skips cleanly when no preview URL or key is configured', async () => {
  const previous = process.env.AGENT_CHROME_MCP_KEY;
  delete process.env.AGENT_CHROME_MCP_KEY;
  try {
    const result = await runAgentChromeVisualPreflight(undefined);
    assert.equal(result.status, 'not_configured');
    assert.equal(result.screenshotCaptured, false);
    assert.equal(result.interactiveControlsAvailable, false);
    assert.match(result.detail, /Playwright gameplay fallback/);
  } finally {
    if (previous === undefined) delete process.env.AGENT_CHROME_MCP_KEY;
    else process.env.AGENT_CHROME_MCP_KEY = previous;
  }
});

test('Agent Chrome refuses non-HTTPS preview URLs without making a network request', async () => {
  const previous = process.env.AGENT_CHROME_MCP_KEY;
  process.env.AGENT_CHROME_MCP_KEY = 'offline-test-only';
  try {
    const result = await runAgentChromeVisualPreflight('http://example.invalid/private-preview');
    assert.equal(result.status, 'unavailable');
    assert.equal(result.screenshotCaptured, false);
    assert.equal(result.interactiveControlsAvailable, false);
    assert.match(result.detail, /not HTTPS/);
  } finally {
    if (previous === undefined) delete process.env.AGENT_CHROME_MCP_KEY;
    else process.env.AGENT_CHROME_MCP_KEY = previous;
  }
});

test('Agent Chrome repeats only source-identified controls when fewer than three keys are available', () => {
  assert.deepEqual(selectAgentChromeGameplayKeys([]), []);
  assert.deepEqual(selectAgentChromeGameplayKeys(['Space']), ['Space', 'Space', 'Space']);
  assert.deepEqual(selectAgentChromeGameplayKeys(['ArrowLeft', 'ArrowRight']), ['ArrowLeft', 'ArrowRight', 'ArrowLeft']);
  assert.deepEqual(selectAgentChromeGameplayKeys(['KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF']), ['KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE']);
});

test('Agent Chrome gameplay requires Start, three inputs, and an observed frame change', () => {
  assert.equal(hasVerifiedGameplayEvidence({
    startControlClicked: true,
    gameplayInputsSent: ['ArrowLeft', 'ArrowRight', 'Space'],
    gameplayVisualChanged: true,
  }), true);
  assert.equal(hasVerifiedGameplayEvidence({
    startControlClicked: true,
    gameplayInputsSent: ['Space'],
    gameplayVisualChanged: true,
  }), false);
  assert.equal(hasVerifiedGameplayEvidence({
    startControlClicked: true,
    gameplayInputsSent: ['ArrowLeft', 'ArrowRight', 'Space'],
    gameplayVisualChanged: false,
  }), false);
  assert.equal(hasVerifiedGameplayEvidence({
    startControlClicked: false,
    gameplayInputsSent: ['ArrowLeft', 'ArrowRight', 'Space'],
    gameplayVisualChanged: true,
  }), false);
});

test('Agent Chrome circuit breaker expires so later QA runs can retry a recovered session', () => {
  assert.equal(isAgentChromeCircuitOpen(20_000, 19_999), true);
  assert.equal(isAgentChromeCircuitOpen(20_000, 20_000), false);
  assert.equal(isAgentChromeCircuitOpen(20_000, 25_000), false);
});

test('Playwright runs only when Agent Chrome did not verify gameplay', () => {
  assert.equal(shouldUsePlaywrightFallback({
    status: 'gameplay_verified',
    detail: 'verified',
    screenshotCaptured: true,
    interactiveControlsAvailable: true,
    gameplayVerified: true,
  }), false);
  assert.equal(shouldUsePlaywrightFallback({
    status: 'inspected',
    detail: 'inspection only',
    screenshotCaptured: true,
    interactiveControlsAvailable: true,
    gameplayVerified: false,
  }), true);
  assert.equal(shouldUsePlaywrightFallback(undefined), true);
});
