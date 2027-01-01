import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeAgentChromeMcpEndpoint, createAgentChromeActionCall, hasAgentChromeInteractiveControls, hasVerifiedGameplayEvidence, isAgentChromeCircuitOpen, runAgentChromeVisualPreflight, selectAgentChromeGameplayKeys, shouldUsePlaywrightFallback } from './agentChromeBrowser.ts';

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

test('Agent Chrome accepts either the agent computer tool or the chat directory controls', () => {
  assert.equal(hasAgentChromeInteractiveControls(['list_browsers', 'computer']), true);
  assert.equal(hasAgentChromeInteractiveControls(['click', 'press_key', 'wait']), true);
  assert.equal(hasAgentChromeInteractiveControls(['list_browsers', 'tabs_create', 'navigate']), false);
  assert.equal(hasAgentChromeInteractiveControls(['click', 'press_key']), false);
});

test('Agent Chrome maps gameplay interactions onto the computer tool for agent-profile sessions', () => {
  const names = ['computer'];
  assert.deepEqual(
    createAgentChromeActionCall(names, 'click', { ref: 'ref_12', tabId: 7, button: 'left', browser: 'Emmab' }),
    { name: 'computer', arguments: { action: 'left_click', ref: 'ref_12', tabId: 7, browser: 'Emmab' } },
  );
  assert.deepEqual(
    createAgentChromeActionCall(names, 'press_key', { keys: 'ArrowLeft', tabId: 7, browser: 'Emmab' }),
    { name: 'computer', arguments: { action: 'key', text: 'ArrowLeft', tabId: 7, browser: 'Emmab' } },
  );
  assert.deepEqual(
    createAgentChromeActionCall(names, 'wait', { seconds: 1, tabId: 7, browser: 'Emmab' }),
    { name: 'computer', arguments: { action: 'wait', duration: 1, tabId: 7, browser: 'Emmab' } },
  );
});

test('Agent Chrome preserves the directory action calls when the chat tool set is advertised', () => {
  assert.deepEqual(
    createAgentChromeActionCall(['click', 'press_key', 'wait'], 'press_key', { keys: 'Space', tabId: 3, browser: 'Emmab' }),
    { name: 'press_key', arguments: { keys: 'Space', tabId: 3, browser: 'Emmab' } },
  );
});


test('Agent Chrome normalizes a Worker base URL to its MCP endpoint', () => {
  assert.equal(normalizeAgentChromeMcpEndpoint('https://retroforge-agentchrome.emmabledan.workers.dev'), 'https://retroforge-agentchrome.emmabledan.workers.dev/mcp');
  assert.equal(normalizeAgentChromeMcpEndpoint('https://retroforge-agentchrome.emmabledan.workers.dev/mcp/'), 'https://retroforge-agentchrome.emmabledan.workers.dev/mcp');
  assert.equal(normalizeAgentChromeMcpEndpoint(undefined), 'https://agentchrome.dev/mcp');
});
