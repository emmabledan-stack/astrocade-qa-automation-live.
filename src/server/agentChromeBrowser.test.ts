import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAgentChromeVisualPreflight } from './agentChromeBrowser.ts';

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
