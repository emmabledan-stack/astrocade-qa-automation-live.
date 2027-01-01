import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export function normalizeAgentChromeMcpEndpoint(value?: string): string {
  let endpoint = (value || 'https://agentchrome.dev/mcp').trim();
  while (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1);
  if (!endpoint) return 'https://agentchrome.dev/mcp';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const ENDPOINT = normalizeAgentChromeMcpEndpoint(process.env.AGENT_CHROME_MCP_URL);

// Avoid repeated handshakes after a disconnect, but retry on a later QA run so a
// recovered Agent Chrome session is not disabled for the lifetime of a warm server.
const AGENT_CHROME_CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000;
let agentChromeCircuitOpenUntil = 0;

export type AgentChromeVisualResult = {
  status: 'gameplay_verified' | 'inspected' | 'unavailable' | 'not_configured';
  detail: string;
  screenshotCaptured: boolean;
  interactiveControlsAvailable: boolean;
  startControlClicked?: boolean;
  gameplayInputSent?: boolean;
  gameplayVisualChanged?: boolean;
  gameplayVerified?: boolean;
  gameplayInputsSent?: string[];
};

function parsedCandidates(result: any): any[] {
  const candidates: any[] = [];
  if (result?.structuredContent !== undefined) candidates.push(result.structuredContent);
  const text = (result?.content ?? [])
    .filter((item: any) => item?.type === 'text' && typeof item.text === 'string')
    .map((item: any) => item.text)
    .join('\n')
    .trim();
  if (text) {
    try { candidates.push(JSON.parse(text)); } catch { /* non-JSON tool text is not used as data */ }
  }
  return candidates;
}

function browserRecords(result: any): any[] {
  if (result?.isError) throw new Error('browser_list_failed');
  for (const candidate of parsedCandidates(result)) {
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === 'object') {
      for (const key of ['browsers', 'items', 'result', 'data']) {
        if (Array.isArray(candidate[key])) return candidate[key];
        if (candidate[key] && typeof candidate[key] === 'object') {
          for (const nested of ['browsers', 'items']) {
            if (Array.isArray(candidate[key][nested])) return candidate[key][nested];
          }
        }
      }
    }
  }
  throw new Error('browser_list_shape_invalid');
}

function findTabId(value: any, depth = 0): number | undefined {
  if (depth > 5 || value == null) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTabId(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof value !== 'object') return undefined;
  for (const key of ['tabId', 'tab_id']) {
    const candidate = value[key];
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  }
  if (typeof value.id === 'number' && Number.isFinite(value.id) && ('url' in value || 'title' in value || 'active' in value)) {
    return value.id;
  }
  for (const key of ['structuredContent', 'tabs', 'items', 'result', 'data', 'content']) {
    const found = findTabId(value[key], depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function resultFailed(result: any): boolean {
  return result?.isError === true;
}

function hasImageContent(result: any): boolean {
  return Array.isArray(result?.content) && result.content.some((item: any) =>
    item?.type === 'image' || (typeof item?.mimeType === 'string' && item.mimeType.startsWith('image/'))
  );
}

function textContent(result: any): string {
  return (result?.content ?? [])
    .filter((item: any) => item?.type === 'text' && typeof item.text === 'string')
    .map((item: any) => item.text)
    .join('\n');
}

function screenshotFingerprint(result: any): string | undefined {
  const image = (result?.content ?? []).find((item: any) =>
    item?.type === 'image' || (typeof item?.mimeType === 'string' && item.mimeType.startsWith('image/'))
  );
  if (!image) return undefined;
  const data = typeof image.data === 'string' ? image.data : '';
  return data || JSON.stringify(image).slice(0, 500);
}

export function isAgentChromeCircuitOpen(until: number, now = Date.now()): boolean {
  return now < until;
}

export function shouldUsePlaywrightFallback(result: AgentChromeVisualResult | undefined): boolean {
  return !(result?.status === 'gameplay_verified' && result.gameplayVerified === true);
}

export function selectAgentChromeGameplayKeys(gameplayKeys: string[]): string[] {
  const available = gameplayKeys
    .filter((key) => typeof key === 'string' && key.trim())
    .slice(0, 5);
  if (available.length === 0) return [];

  // Repeat only source-identified actions when a game exposes fewer than three
  // distinct keys. A single supported action can still be exercised repeatedly.
  const selected = [...available];
  while (selected.length < 3) {
    selected.push(available[selected.length % available.length]);
  }
  return selected.slice(0, 5);
}

export function hasVerifiedGameplayEvidence(input: {
  startControlClicked: boolean;
  gameplayInputsSent: string[];
  gameplayVisualChanged: boolean;
}): boolean {
  return input.startControlClicked &&
    input.gameplayInputsSent.length >= 3 &&
    input.gameplayVisualChanged;
}

export type AgentChromeInteractionAction = 'click' | 'press_key' | 'wait';

export function hasAgentChromeInteractiveControls(toolNames: string[]): boolean {
  const available = new Set(toolNames);
  const directoryControls = ['click', 'press_key', 'wait'].every((name) => available.has(name));
  return directoryControls || available.has('computer');
}

export function createAgentChromeActionCall(
  toolNames: string[],
  action: AgentChromeInteractionAction,
  args: Record<string, unknown>,
): { name: string; arguments: Record<string, unknown> } {
  const available = new Set(toolNames);
  if (['click', 'press_key', 'wait'].every((name) => available.has(name))) {
    return { name: action, arguments: args };
  }
  if (!available.has('computer')) throw new Error('interactive_tool_not_available');

  const common = {
    ...(typeof args.tabId === 'number' ? { tabId: args.tabId } : {}),
    ...(typeof args.browser === 'string' ? { browser: args.browser } : {}),
  };
  if (action === 'click') {
    return {
      name: 'computer',
      arguments: {
        action: 'left_click',
        ...(typeof args.ref === 'string' ? { ref: args.ref } : {}),
        ...(Array.isArray(args.coordinate) ? { coordinate: args.coordinate } : {}),
        ...common,
      },
    };
  }
  if (action === 'press_key') {
    return {
      name: 'computer',
      arguments: { action: 'key', text: String(args.keys ?? ''), ...common },
    };
  }
  return {
    name: 'computer',
    arguments: { action: 'wait', duration: Number(args.seconds ?? 0), ...common },
  };
}

function findStartControlRef(page: string): string | undefined {
  const line = page.split(/\r?\n/).find((entry) =>
    /\b(button|link)\b/i.test(entry) &&
    /\b(play|start|begin|launch|continue)\b/i.test(entry) &&
    /ref_\d+/.test(entry)
  );
  return line?.match(/ref_\d+/)?.[0];
}

/**
 * Agent Chrome gets first access to the authenticated owner-only draft preview.
 * If the authenticated MCP endpoint advertises either the agent `computer` tool
 * or the chat directory click/keyboard tools, this adapter starts the game and
 * sends gameplay inputs. Playwright remains the independent
 * telemetry runner and immediate fallback when Agent Chrome is unavailable.
 */
export async function runAgentChromeVisualPreflight(
  draftPlayUrl: string | undefined,
  gameplayKeys: string[] = [],
): Promise<AgentChromeVisualResult> {
  const key = process.env.AGENT_CHROME_MCP_KEY?.trim();
  if (isAgentChromeCircuitOpen(agentChromeCircuitOpenUntil)) {
    return {
      status: 'unavailable',
      detail: 'Agent Chrome connection is unavailable for this QA run; Playwright gameplay fallback is continuing.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }
  if (!key || !draftPlayUrl) {
    return {
      status: 'not_configured',
      detail: !key
        ? 'Agent Chrome is not configured in this runner; Playwright gameplay fallback will run.'
        : 'No owner-only draft preview URL was supplied; Playwright gameplay will run from its supported source.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }
  if (!draftPlayUrl.startsWith('https://')) {
    return {
      status: 'unavailable',
      detail: 'Agent Chrome skipped an owner preview URL that was not HTTPS; Playwright gameplay fallback will run.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }

  const client = new Client({ name: 'astrocade-agent-chrome-visual-qa', version: '1.0.0' });
  let tabId: number | undefined;
  let browserId: string | undefined;
  let stage = 'connecting';
  try {
    const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    await client.connect(transport);
    stage = 'listing_tools';
    const { tools } = await client.listTools();
    const toolNames = new Set(tools.map((tool) => tool.name));
    const required = [
      'list_browsers', 'select_browser', 'tabs_create', 'tabs_context',
      'wait_for', 'get_page_text', 'screenshot', 'tabs_close', 'read_page',
    ];
    if (required.some((name) => !toolNames.has(name)) || !hasAgentChromeInteractiveControls([...toolNames])) {
      // Fail before opening any tab: a visual-only session is not a game test.
      throw new Error('required_gameplay_tools_missing');
    }

    stage = 'listing_browsers';
    const browsersResult = await client.callTool({ name: 'list_browsers', arguments: {} });
    const online = browserRecords(browsersResult).find((item) =>
      item && item.online === true && (typeof item.id === 'string' || typeof item.name === 'string')
    );
    if (!online) throw new Error('no_online_browser_profile');
    browserId = typeof online.id === 'string' ? online.id : online.name;
    stage = 'selecting_browser';
    const selected = await client.callTool({ name: 'select_browser', arguments: { browser: browserId } });
    if (resultFailed(selected)) throw new Error('browser_select_failed');
    stage = 'opening_preview';

    const created = await client.callTool({
      name: 'tabs_create',
      arguments: { url: draftPlayUrl, active: false, task: 'Private game QA', browser: browserId },
    });
    if (resultFailed(created)) throw new Error('tab_create_failed');
    tabId = findTabId(created);
    if (tabId === undefined) {
      const context = await client.callTool({ name: 'tabs_context', arguments: { createIfEmpty: false, browser: browserId } });
      if (resultFailed(context)) throw new Error('tab_context_failed');
      tabId = findTabId(context);
    }
    if (tabId === undefined) throw new Error('tab_id_unavailable');

    const waited = await client.callTool({
      name: 'wait_for',
      arguments: { tabId, selector: 'body', timeoutMs: 25000, browser: browserId },
    });
    if (resultFailed(waited)) throw new Error('preview_document_not_ready');

    const pageText = await client.callTool({
      name: 'get_page_text',
      arguments: { tabId, max_chars: 4000, browser: browserId },
    });
    if (resultFailed(pageText)) throw new Error('preview_text_inspection_failed');

    const screenshot = await client.callTool({
      name: 'screenshot',
      arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
    });
    if (resultFailed(screenshot)) throw new Error('preview_screenshot_failed');
    if (!hasImageContent(screenshot)) throw new Error('preview_screenshot_missing');

    // Use the interactive Agent Chrome tools when they are actually advertised
    // by the authenticated MCP endpoint. Never report gameplay merely because
    // the preview rendered: require a real Start/Play click and a keyboard input.
    const interactiveControlsAvailable = true; // Enforced before opening the preview above.
    let startControlClicked = false;
    let gameplayInputSent = false;
    let gameplayVisualChanged = false;
    const gameplayInputsSent: string[] = [];
    if (interactiveControlsAvailable) {
      const page = await client.callTool({
        name: 'read_page',
        arguments: { tabId, filter: 'interactive', viewportOnly: true, max_chars: 12000, browser: browserId },
      });
      if (!resultFailed(page)) {
        const startRef = findStartControlRef(textContent(page));
        if (startRef) {
          const clickCall = createAgentChromeActionCall([...toolNames], 'click', { ref: startRef, tabId, button: 'left', browser: browserId });
          const clicked = await client.callTool(clickCall);
          if (!resultFailed(clicked)) {
            startControlClicked = true;
            await client.callTool(createAgentChromeActionCall([...toolNames], 'wait', { seconds: 1, tabId, browser: browserId }));
            // Take the baseline after Start/Play so a menu-to-game transition
            // cannot be mistaken for a response to gameplay controls.
            const beforeInput = await client.callTool({
              name: 'screenshot',
              arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
            });
            const beforeInputCaptured = !resultFailed(beforeInput) && hasImageContent(beforeInput);
            // Exercise more than one input so a page load or a single keypress
            // can never be mistaken for a gameplay session.
            const keysToTry = selectAgentChromeGameplayKeys(gameplayKeys);
            for (const keys of keysToTry) {
              const input = await client.callTool(createAgentChromeActionCall([...toolNames], 'press_key', { keys, tabId, browser: browserId }));
              if (!resultFailed(input)) gameplayInputsSent.push(keys);
              await client.callTool(createAgentChromeActionCall([...toolNames], 'wait', { seconds: 1, tabId, browser: browserId }));
            }
            gameplayInputSent = gameplayInputsSent.length >= 3;
            const afterInput = await client.callTool({
              name: 'screenshot',
              arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
            });
            if (beforeInputCaptured && !resultFailed(afterInput) && hasImageContent(afterInput)) {
              const before = screenshotFingerprint(beforeInput);
              const after = screenshotFingerprint(afterInput);
              gameplayVisualChanged = Boolean(before && after && before !== after);
            }
          }
        }
      }
    }

    const gameplayVerified = hasVerifiedGameplayEvidence({ startControlClicked, gameplayInputsSent, gameplayVisualChanged });
    return {
      status: gameplayVerified ? 'gameplay_verified' : 'inspected',
      detail: gameplayVerified
        ? 'Agent Chrome opened the owner-only draft preview, clicked Start/Play, sent three source-identified gameplay inputs, and confirmed a changed game frame.'
        : startControlClicked && gameplayInputSent
          ? 'Agent Chrome clicked Start/Play and sent source-identified gameplay inputs, but a changed game frame was not confirmed; this is inspection only and must not count as verified gameplay.'
        : startControlClicked
          ? 'Agent Chrome clicked Start/Play, but fewer than three source-identified gameplay keys were available; falling back to Playwright rather than claiming a gameplay test.'
        : interactiveControlsAvailable
          ? 'Agent Chrome opened and inspected the owner-only draft preview. Interactive controls are available, but no accessible Start/Play control was found and clicked; Playwright will perform the gameplay test.'
          : 'Agent Chrome opened the owner-only draft preview and captured a visual/page inspection. Interactive click/keyboard tools were not advertised by this MCP session, so Playwright will perform the gameplay test.',
      screenshotCaptured: true,
      interactiveControlsAvailable,
      startControlClicked,
      gameplayInputSent,
      gameplayVisualChanged,
      gameplayVerified,
      gameplayInputsSent,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const transportLost = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|fetch failed|connection closed|transport closed|not connected|session closed/i.test(message);
    if (transportLost || ['connecting', 'listing_tools', 'listing_browsers', 'selecting_browser'].includes(stage)) {
      agentChromeCircuitOpenUntil = Date.now() + AGENT_CHROME_CIRCUIT_COOLDOWN_MS;
    }
    const safeFailure = message
      .replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]')
      .replace(/[A-Za-z0-9_-]{48,}/g, '[redacted]')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 180);
    return {
      status: 'unavailable',
      detail: `Agent Chrome stage ${stage} failed (${safeFailure || 'unknown_error'}); Playwright gameplay fallback is required.`,
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  } finally {
    if (tabId !== undefined) {
      await client.callTool({
        name: 'tabs_close',
        arguments: { tabId, ...(browserId ? { browser: browserId } : {}) },
      }).catch(() => undefined);
    }
    await client.close().catch(() => undefined);
  }
}
), '');
  if (!endpoint) return 'https://agentchrome.dev/mcp';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const ENDPOINT = normalizeAgentChromeMcpEndpoint(process.env.AGENT_CHROME_MCP_URL);

// Avoid repeated handshakes after a disconnect, but retry on a later QA run so a
// recovered Agent Chrome session is not disabled for the lifetime of a warm server.
const AGENT_CHROME_CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000;
let agentChromeCircuitOpenUntil = 0;

export type AgentChromeVisualResult = {
  status: 'gameplay_verified' | 'inspected' | 'unavailable' | 'not_configured';
  detail: string;
  screenshotCaptured: boolean;
  interactiveControlsAvailable: boolean;
  startControlClicked?: boolean;
  gameplayInputSent?: boolean;
  gameplayVisualChanged?: boolean;
  gameplayVerified?: boolean;
  gameplayInputsSent?: string[];
};

function parsedCandidates(result: any): any[] {
  const candidates: any[] = [];
  if (result?.structuredContent !== undefined) candidates.push(result.structuredContent);
  const text = (result?.content ?? [])
    .filter((item: any) => item?.type === 'text' && typeof item.text === 'string')
    .map((item: any) => item.text)
    .join('\n')
    .trim();
  if (text) {
    try { candidates.push(JSON.parse(text)); } catch { /* non-JSON tool text is not used as data */ }
  }
  return candidates;
}

function browserRecords(result: any): any[] {
  if (result?.isError) throw new Error('browser_list_failed');
  for (const candidate of parsedCandidates(result)) {
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === 'object') {
      for (const key of ['browsers', 'items', 'result', 'data']) {
        if (Array.isArray(candidate[key])) return candidate[key];
        if (candidate[key] && typeof candidate[key] === 'object') {
          for (const nested of ['browsers', 'items']) {
            if (Array.isArray(candidate[key][nested])) return candidate[key][nested];
          }
        }
      }
    }
  }
  throw new Error('browser_list_shape_invalid');
}

function findTabId(value: any, depth = 0): number | undefined {
  if (depth > 5 || value == null) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTabId(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof value !== 'object') return undefined;
  for (const key of ['tabId', 'tab_id']) {
    const candidate = value[key];
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  }
  if (typeof value.id === 'number' && Number.isFinite(value.id) && ('url' in value || 'title' in value || 'active' in value)) {
    return value.id;
  }
  for (const key of ['structuredContent', 'tabs', 'items', 'result', 'data', 'content']) {
    const found = findTabId(value[key], depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function resultFailed(result: any): boolean {
  return result?.isError === true;
}

function hasImageContent(result: any): boolean {
  return Array.isArray(result?.content) && result.content.some((item: any) =>
    item?.type === 'image' || (typeof item?.mimeType === 'string' && item.mimeType.startsWith('image/'))
  );
}

function textContent(result: any): string {
  return (result?.content ?? [])
    .filter((item: any) => item?.type === 'text' && typeof item.text === 'string')
    .map((item: any) => item.text)
    .join('\n');
}

function screenshotFingerprint(result: any): string | undefined {
  const image = (result?.content ?? []).find((item: any) =>
    item?.type === 'image' || (typeof item?.mimeType === 'string' && item.mimeType.startsWith('image/'))
  );
  if (!image) return undefined;
  const data = typeof image.data === 'string' ? image.data : '';
  return data || JSON.stringify(image).slice(0, 500);
}

export function isAgentChromeCircuitOpen(until: number, now = Date.now()): boolean {
  return now < until;
}

export function shouldUsePlaywrightFallback(result: AgentChromeVisualResult | undefined): boolean {
  return !(result?.status === 'gameplay_verified' && result.gameplayVerified === true);
}

export function selectAgentChromeGameplayKeys(gameplayKeys: string[]): string[] {
  const available = gameplayKeys
    .filter((key) => typeof key === 'string' && key.trim())
    .slice(0, 5);
  if (available.length === 0) return [];

  // Repeat only source-identified actions when a game exposes fewer than three
  // distinct keys. A single supported action can still be exercised repeatedly.
  const selected = [...available];
  while (selected.length < 3) {
    selected.push(available[selected.length % available.length]);
  }
  return selected.slice(0, 5);
}

export function hasVerifiedGameplayEvidence(input: {
  startControlClicked: boolean;
  gameplayInputsSent: string[];
  gameplayVisualChanged: boolean;
}): boolean {
  return input.startControlClicked &&
    input.gameplayInputsSent.length >= 3 &&
    input.gameplayVisualChanged;
}

export type AgentChromeInteractionAction = 'click' | 'press_key' | 'wait';

export function hasAgentChromeInteractiveControls(toolNames: string[]): boolean {
  const available = new Set(toolNames);
  const directoryControls = ['click', 'press_key', 'wait'].every((name) => available.has(name));
  return directoryControls || available.has('computer');
}

export function createAgentChromeActionCall(
  toolNames: string[],
  action: AgentChromeInteractionAction,
  args: Record<string, unknown>,
): { name: string; arguments: Record<string, unknown> } {
  const available = new Set(toolNames);
  if (['click', 'press_key', 'wait'].every((name) => available.has(name))) {
    return { name: action, arguments: args };
  }
  if (!available.has('computer')) throw new Error('interactive_tool_not_available');

  const common = {
    ...(typeof args.tabId === 'number' ? { tabId: args.tabId } : {}),
    ...(typeof args.browser === 'string' ? { browser: args.browser } : {}),
  };
  if (action === 'click') {
    return {
      name: 'computer',
      arguments: {
        action: 'left_click',
        ...(typeof args.ref === 'string' ? { ref: args.ref } : {}),
        ...(Array.isArray(args.coordinate) ? { coordinate: args.coordinate } : {}),
        ...common,
      },
    };
  }
  if (action === 'press_key') {
    return {
      name: 'computer',
      arguments: { action: 'key', text: String(args.keys ?? ''), ...common },
    };
  }
  return {
    name: 'computer',
    arguments: { action: 'wait', duration: Number(args.seconds ?? 0), ...common },
  };
}

function findStartControlRef(page: string): string | undefined {
  const line = page.split(/\r?\n/).find((entry) =>
    /\b(button|link)\b/i.test(entry) &&
    /\b(play|start|begin|launch|continue)\b/i.test(entry) &&
    /ref_\d+/.test(entry)
  );
  return line?.match(/ref_\d+/)?.[0];
}

/**
 * Agent Chrome gets first access to the authenticated owner-only draft preview.
 * If the authenticated MCP endpoint advertises either the agent `computer` tool
 * or the chat directory click/keyboard tools, this adapter starts the game and
 * sends gameplay inputs. Playwright remains the independent
 * telemetry runner and immediate fallback when Agent Chrome is unavailable.
 */
export async function runAgentChromeVisualPreflight(
  draftPlayUrl: string | undefined,
  gameplayKeys: string[] = [],
): Promise<AgentChromeVisualResult> {
  const key = process.env.AGENT_CHROME_MCP_KEY?.trim();
  if (isAgentChromeCircuitOpen(agentChromeCircuitOpenUntil)) {
    return {
      status: 'unavailable',
      detail: 'Agent Chrome connection is unavailable for this QA run; Playwright gameplay fallback is continuing.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }
  if (!key || !draftPlayUrl) {
    return {
      status: 'not_configured',
      detail: !key
        ? 'Agent Chrome is not configured in this runner; Playwright gameplay fallback will run.'
        : 'No owner-only draft preview URL was supplied; Playwright gameplay will run from its supported source.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }
  if (!draftPlayUrl.startsWith('https://')) {
    return {
      status: 'unavailable',
      detail: 'Agent Chrome skipped an owner preview URL that was not HTTPS; Playwright gameplay fallback will run.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }

  const client = new Client({ name: 'astrocade-agent-chrome-visual-qa', version: '1.0.0' });
  let tabId: number | undefined;
  let browserId: string | undefined;
  let stage = 'connecting';
  try {
    const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    await client.connect(transport);
    stage = 'listing_tools';
    const { tools } = await client.listTools();
    const toolNames = new Set(tools.map((tool) => tool.name));
    const required = [
      'list_browsers', 'select_browser', 'tabs_create', 'tabs_context',
      'wait_for', 'get_page_text', 'screenshot', 'tabs_close', 'read_page',
    ];
    if (required.some((name) => !toolNames.has(name)) || !hasAgentChromeInteractiveControls([...toolNames])) {
      // Fail before opening any tab: a visual-only session is not a game test.
      throw new Error('required_gameplay_tools_missing');
    }

    stage = 'listing_browsers';
    const browsersResult = await client.callTool({ name: 'list_browsers', arguments: {} });
    const online = browserRecords(browsersResult).find((item) =>
      item && item.online === true && (typeof item.id === 'string' || typeof item.name === 'string')
    );
    if (!online) throw new Error('no_online_browser_profile');
    browserId = typeof online.id === 'string' ? online.id : online.name;
    stage = 'selecting_browser';
    const selected = await client.callTool({ name: 'select_browser', arguments: { browser: browserId } });
    if (resultFailed(selected)) throw new Error('browser_select_failed');
    stage = 'opening_preview';

    const created = await client.callTool({
      name: 'tabs_create',
      arguments: { url: draftPlayUrl, active: false, task: 'Private game QA', browser: browserId },
    });
    if (resultFailed(created)) throw new Error('tab_create_failed');
    tabId = findTabId(created);
    if (tabId === undefined) {
      const context = await client.callTool({ name: 'tabs_context', arguments: { createIfEmpty: false, browser: browserId } });
      if (resultFailed(context)) throw new Error('tab_context_failed');
      tabId = findTabId(context);
    }
    if (tabId === undefined) throw new Error('tab_id_unavailable');

    const waited = await client.callTool({
      name: 'wait_for',
      arguments: { tabId, selector: 'body', timeoutMs: 25000, browser: browserId },
    });
    if (resultFailed(waited)) throw new Error('preview_document_not_ready');

    const pageText = await client.callTool({
      name: 'get_page_text',
      arguments: { tabId, max_chars: 4000, browser: browserId },
    });
    if (resultFailed(pageText)) throw new Error('preview_text_inspection_failed');

    const screenshot = await client.callTool({
      name: 'screenshot',
      arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
    });
    if (resultFailed(screenshot)) throw new Error('preview_screenshot_failed');
    if (!hasImageContent(screenshot)) throw new Error('preview_screenshot_missing');

    // Use the interactive Agent Chrome tools when they are actually advertised
    // by the authenticated MCP endpoint. Never report gameplay merely because
    // the preview rendered: require a real Start/Play click and a keyboard input.
    const interactiveControlsAvailable = true; // Enforced before opening the preview above.
    let startControlClicked = false;
    let gameplayInputSent = false;
    let gameplayVisualChanged = false;
    const gameplayInputsSent: string[] = [];
    if (interactiveControlsAvailable) {
      const page = await client.callTool({
        name: 'read_page',
        arguments: { tabId, filter: 'interactive', viewportOnly: true, max_chars: 12000, browser: browserId },
      });
      if (!resultFailed(page)) {
        const startRef = findStartControlRef(textContent(page));
        if (startRef) {
          const clickCall = createAgentChromeActionCall([...toolNames], 'click', { ref: startRef, tabId, button: 'left', browser: browserId });
          const clicked = await client.callTool(clickCall);
          if (!resultFailed(clicked)) {
            startControlClicked = true;
            await client.callTool(createAgentChromeActionCall([...toolNames], 'wait', { seconds: 1, tabId, browser: browserId }));
            // Take the baseline after Start/Play so a menu-to-game transition
            // cannot be mistaken for a response to gameplay controls.
            const beforeInput = await client.callTool({
              name: 'screenshot',
              arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
            });
            const beforeInputCaptured = !resultFailed(beforeInput) && hasImageContent(beforeInput);
            // Exercise more than one input so a page load or a single keypress
            // can never be mistaken for a gameplay session.
            const keysToTry = selectAgentChromeGameplayKeys(gameplayKeys);
            for (const keys of keysToTry) {
              const input = await client.callTool(createAgentChromeActionCall([...toolNames], 'press_key', { keys, tabId, browser: browserId }));
              if (!resultFailed(input)) gameplayInputsSent.push(keys);
              await client.callTool(createAgentChromeActionCall([...toolNames], 'wait', { seconds: 1, tabId, browser: browserId }));
            }
            gameplayInputSent = gameplayInputsSent.length >= 3;
            const afterInput = await client.callTool({
              name: 'screenshot',
              arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
            });
            if (beforeInputCaptured && !resultFailed(afterInput) && hasImageContent(afterInput)) {
              const before = screenshotFingerprint(beforeInput);
              const after = screenshotFingerprint(afterInput);
              gameplayVisualChanged = Boolean(before && after && before !== after);
            }
          }
        }
      }
    }

    const gameplayVerified = hasVerifiedGameplayEvidence({ startControlClicked, gameplayInputsSent, gameplayVisualChanged });
    return {
      status: gameplayVerified ? 'gameplay_verified' : 'inspected',
      detail: gameplayVerified
        ? 'Agent Chrome opened the owner-only draft preview, clicked Start/Play, sent three source-identified gameplay inputs, and confirmed a changed game frame.'
        : startControlClicked && gameplayInputSent
          ? 'Agent Chrome clicked Start/Play and sent source-identified gameplay inputs, but a changed game frame was not confirmed; this is inspection only and must not count as verified gameplay.'
        : startControlClicked
          ? 'Agent Chrome clicked Start/Play, but fewer than three source-identified gameplay keys were available; falling back to Playwright rather than claiming a gameplay test.'
        : interactiveControlsAvailable
          ? 'Agent Chrome opened and inspected the owner-only draft preview. Interactive controls are available, but no accessible Start/Play control was found and clicked; Playwright will perform the gameplay test.'
          : 'Agent Chrome opened the owner-only draft preview and captured a visual/page inspection. Interactive click/keyboard tools were not advertised by this MCP session, so Playwright will perform the gameplay test.',
      screenshotCaptured: true,
      interactiveControlsAvailable,
      startControlClicked,
      gameplayInputSent,
      gameplayVisualChanged,
      gameplayVerified,
      gameplayInputsSent,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const transportLost = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|fetch failed|connection closed|transport closed|not connected|session closed/i.test(message);
    if (transportLost || ['connecting', 'listing_tools', 'listing_browsers', 'selecting_browser'].includes(stage)) {
      agentChromeCircuitOpenUntil = Date.now() + AGENT_CHROME_CIRCUIT_COOLDOWN_MS;
    }
    const safeFailure = message
      .replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]')
      .replace(/[A-Za-z0-9_-]{48,}/g, '[redacted]')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 180);
    return {
      status: 'unavailable',
      detail: `Agent Chrome stage ${stage} failed (${safeFailure || 'unknown_error'}); Playwright gameplay fallback is required.`,
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  } finally {
    if (tabId !== undefined) {
      await client.callTool({
        name: 'tabs_close',
        arguments: { tabId, ...(browserId ? { browser: browserId } : {}) },
      }).catch(() => undefined);
    }
    await client.close().catch(() => undefined);
  }
}
), '');
  if (!endpoint) return 'https://agentchrome.dev/mcp';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const ENDPOINT = normalizeAgentChromeMcpEndpoint(process.env.AGENT_CHROME_MCP_URL);

// Avoid repeated handshakes after a disconnect, but retry on a later QA run so a
// recovered Agent Chrome session is not disabled for the lifetime of a warm server.
const AGENT_CHROME_CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000;
let agentChromeCircuitOpenUntil = 0;

export type AgentChromeVisualResult = {
  status: 'gameplay_verified' | 'inspected' | 'unavailable' | 'not_configured';
  detail: string;
  screenshotCaptured: boolean;
  interactiveControlsAvailable: boolean;
  startControlClicked?: boolean;
  gameplayInputSent?: boolean;
  gameplayVisualChanged?: boolean;
  gameplayVerified?: boolean;
  gameplayInputsSent?: string[];
};

function parsedCandidates(result: any): any[] {
  const candidates: any[] = [];
  if (result?.structuredContent !== undefined) candidates.push(result.structuredContent);
  const text = (result?.content ?? [])
    .filter((item: any) => item?.type === 'text' && typeof item.text === 'string')
    .map((item: any) => item.text)
    .join('\n')
    .trim();
  if (text) {
    try { candidates.push(JSON.parse(text)); } catch { /* non-JSON tool text is not used as data */ }
  }
  return candidates;
}

function browserRecords(result: any): any[] {
  if (result?.isError) throw new Error('browser_list_failed');
  for (const candidate of parsedCandidates(result)) {
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === 'object') {
      for (const key of ['browsers', 'items', 'result', 'data']) {
        if (Array.isArray(candidate[key])) return candidate[key];
        if (candidate[key] && typeof candidate[key] === 'object') {
          for (const nested of ['browsers', 'items']) {
            if (Array.isArray(candidate[key][nested])) return candidate[key][nested];
          }
        }
      }
    }
  }
  throw new Error('browser_list_shape_invalid');
}

function findTabId(value: any, depth = 0): number | undefined {
  if (depth > 5 || value == null) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTabId(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof value !== 'object') return undefined;
  for (const key of ['tabId', 'tab_id']) {
    const candidate = value[key];
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  }
  if (typeof value.id === 'number' && Number.isFinite(value.id) && ('url' in value || 'title' in value || 'active' in value)) {
    return value.id;
  }
  for (const key of ['structuredContent', 'tabs', 'items', 'result', 'data', 'content']) {
    const found = findTabId(value[key], depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function resultFailed(result: any): boolean {
  return result?.isError === true;
}

function hasImageContent(result: any): boolean {
  return Array.isArray(result?.content) && result.content.some((item: any) =>
    item?.type === 'image' || (typeof item?.mimeType === 'string' && item.mimeType.startsWith('image/'))
  );
}

function textContent(result: any): string {
  return (result?.content ?? [])
    .filter((item: any) => item?.type === 'text' && typeof item.text === 'string')
    .map((item: any) => item.text)
    .join('\n');
}

function screenshotFingerprint(result: any): string | undefined {
  const image = (result?.content ?? []).find((item: any) =>
    item?.type === 'image' || (typeof item?.mimeType === 'string' && item.mimeType.startsWith('image/'))
  );
  if (!image) return undefined;
  const data = typeof image.data === 'string' ? image.data : '';
  return data || JSON.stringify(image).slice(0, 500);
}

export function isAgentChromeCircuitOpen(until: number, now = Date.now()): boolean {
  return now < until;
}

export function shouldUsePlaywrightFallback(result: AgentChromeVisualResult | undefined): boolean {
  return !(result?.status === 'gameplay_verified' && result.gameplayVerified === true);
}

export function selectAgentChromeGameplayKeys(gameplayKeys: string[]): string[] {
  const available = gameplayKeys
    .filter((key) => typeof key === 'string' && key.trim())
    .slice(0, 5);
  if (available.length === 0) return [];

  // Repeat only source-identified actions when a game exposes fewer than three
  // distinct keys. A single supported action can still be exercised repeatedly.
  const selected = [...available];
  while (selected.length < 3) {
    selected.push(available[selected.length % available.length]);
  }
  return selected.slice(0, 5);
}

export function hasVerifiedGameplayEvidence(input: {
  startControlClicked: boolean;
  gameplayInputsSent: string[];
  gameplayVisualChanged: boolean;
}): boolean {
  return input.startControlClicked &&
    input.gameplayInputsSent.length >= 3 &&
    input.gameplayVisualChanged;
}

export type AgentChromeInteractionAction = 'click' | 'press_key' | 'wait';

export function hasAgentChromeInteractiveControls(toolNames: string[]): boolean {
  const available = new Set(toolNames);
  const directoryControls = ['click', 'press_key', 'wait'].every((name) => available.has(name));
  return directoryControls || available.has('computer');
}

export function createAgentChromeActionCall(
  toolNames: string[],
  action: AgentChromeInteractionAction,
  args: Record<string, unknown>,
): { name: string; arguments: Record<string, unknown> } {
  const available = new Set(toolNames);
  if (['click', 'press_key', 'wait'].every((name) => available.has(name))) {
    return { name: action, arguments: args };
  }
  if (!available.has('computer')) throw new Error('interactive_tool_not_available');

  const common = {
    ...(typeof args.tabId === 'number' ? { tabId: args.tabId } : {}),
    ...(typeof args.browser === 'string' ? { browser: args.browser } : {}),
  };
  if (action === 'click') {
    return {
      name: 'computer',
      arguments: {
        action: 'left_click',
        ...(typeof args.ref === 'string' ? { ref: args.ref } : {}),
        ...(Array.isArray(args.coordinate) ? { coordinate: args.coordinate } : {}),
        ...common,
      },
    };
  }
  if (action === 'press_key') {
    return {
      name: 'computer',
      arguments: { action: 'key', text: String(args.keys ?? ''), ...common },
    };
  }
  return {
    name: 'computer',
    arguments: { action: 'wait', duration: Number(args.seconds ?? 0), ...common },
  };
}

function findStartControlRef(page: string): string | undefined {
  const line = page.split(/\r?\n/).find((entry) =>
    /\b(button|link)\b/i.test(entry) &&
    /\b(play|start|begin|launch|continue)\b/i.test(entry) &&
    /ref_\d+/.test(entry)
  );
  return line?.match(/ref_\d+/)?.[0];
}

/**
 * Agent Chrome gets first access to the authenticated owner-only draft preview.
 * If the authenticated MCP endpoint advertises either the agent `computer` tool
 * or the chat directory click/keyboard tools, this adapter starts the game and
 * sends gameplay inputs. Playwright remains the independent
 * telemetry runner and immediate fallback when Agent Chrome is unavailable.
 */
export async function runAgentChromeVisualPreflight(
  draftPlayUrl: string | undefined,
  gameplayKeys: string[] = [],
): Promise<AgentChromeVisualResult> {
  const key = process.env.AGENT_CHROME_MCP_KEY?.trim();
  if (isAgentChromeCircuitOpen(agentChromeCircuitOpenUntil)) {
    return {
      status: 'unavailable',
      detail: 'Agent Chrome connection is unavailable for this QA run; Playwright gameplay fallback is continuing.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }
  if (!key || !draftPlayUrl) {
    return {
      status: 'not_configured',
      detail: !key
        ? 'Agent Chrome is not configured in this runner; Playwright gameplay fallback will run.'
        : 'No owner-only draft preview URL was supplied; Playwright gameplay will run from its supported source.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }
  if (!draftPlayUrl.startsWith('https://')) {
    return {
      status: 'unavailable',
      detail: 'Agent Chrome skipped an owner preview URL that was not HTTPS; Playwright gameplay fallback will run.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }

  const client = new Client({ name: 'astrocade-agent-chrome-visual-qa', version: '1.0.0' });
  let tabId: number | undefined;
  let browserId: string | undefined;
  let stage = 'connecting';
  try {
    const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    await client.connect(transport);
    stage = 'listing_tools';
    const { tools } = await client.listTools();
    const toolNames = new Set(tools.map((tool) => tool.name));
    const required = [
      'list_browsers', 'select_browser', 'tabs_create', 'tabs_context',
      'wait_for', 'get_page_text', 'screenshot', 'tabs_close', 'read_page',
    ];
    if (required.some((name) => !toolNames.has(name)) || !hasAgentChromeInteractiveControls([...toolNames])) {
      // Fail before opening any tab: a visual-only session is not a game test.
      throw new Error('required_gameplay_tools_missing');
    }

    stage = 'listing_browsers';
    const browsersResult = await client.callTool({ name: 'list_browsers', arguments: {} });
    const online = browserRecords(browsersResult).find((item) =>
      item && item.online === true && (typeof item.id === 'string' || typeof item.name === 'string')
    );
    if (!online) throw new Error('no_online_browser_profile');
    browserId = typeof online.id === 'string' ? online.id : online.name;
    stage = 'selecting_browser';
    const selected = await client.callTool({ name: 'select_browser', arguments: { browser: browserId } });
    if (resultFailed(selected)) throw new Error('browser_select_failed');
    stage = 'opening_preview';

    const created = await client.callTool({
      name: 'tabs_create',
      arguments: { url: draftPlayUrl, active: false, task: 'Private game QA', browser: browserId },
    });
    if (resultFailed(created)) throw new Error('tab_create_failed');
    tabId = findTabId(created);
    if (tabId === undefined) {
      const context = await client.callTool({ name: 'tabs_context', arguments: { createIfEmpty: false, browser: browserId } });
      if (resultFailed(context)) throw new Error('tab_context_failed');
      tabId = findTabId(context);
    }
    if (tabId === undefined) throw new Error('tab_id_unavailable');

    const waited = await client.callTool({
      name: 'wait_for',
      arguments: { tabId, selector: 'body', timeoutMs: 25000, browser: browserId },
    });
    if (resultFailed(waited)) throw new Error('preview_document_not_ready');

    const pageText = await client.callTool({
      name: 'get_page_text',
      arguments: { tabId, max_chars: 4000, browser: browserId },
    });
    if (resultFailed(pageText)) throw new Error('preview_text_inspection_failed');

    const screenshot = await client.callTool({
      name: 'screenshot',
      arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
    });
    if (resultFailed(screenshot)) throw new Error('preview_screenshot_failed');
    if (!hasImageContent(screenshot)) throw new Error('preview_screenshot_missing');

    // Use the interactive Agent Chrome tools when they are actually advertised
    // by the authenticated MCP endpoint. Never report gameplay merely because
    // the preview rendered: require a real Start/Play click and a keyboard input.
    const interactiveControlsAvailable = true; // Enforced before opening the preview above.
    let startControlClicked = false;
    let gameplayInputSent = false;
    let gameplayVisualChanged = false;
    const gameplayInputsSent: string[] = [];
    if (interactiveControlsAvailable) {
      const page = await client.callTool({
        name: 'read_page',
        arguments: { tabId, filter: 'interactive', viewportOnly: true, max_chars: 12000, browser: browserId },
      });
      if (!resultFailed(page)) {
        const startRef = findStartControlRef(textContent(page));
        if (startRef) {
          const clickCall = createAgentChromeActionCall([...toolNames], 'click', { ref: startRef, tabId, button: 'left', browser: browserId });
          const clicked = await client.callTool(clickCall);
          if (!resultFailed(clicked)) {
            startControlClicked = true;
            await client.callTool(createAgentChromeActionCall([...toolNames], 'wait', { seconds: 1, tabId, browser: browserId }));
            // Take the baseline after Start/Play so a menu-to-game transition
            // cannot be mistaken for a response to gameplay controls.
            const beforeInput = await client.callTool({
              name: 'screenshot',
              arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
            });
            const beforeInputCaptured = !resultFailed(beforeInput) && hasImageContent(beforeInput);
            // Exercise more than one input so a page load or a single keypress
            // can never be mistaken for a gameplay session.
            const keysToTry = selectAgentChromeGameplayKeys(gameplayKeys);
            for (const keys of keysToTry) {
              const input = await client.callTool(createAgentChromeActionCall([...toolNames], 'press_key', { keys, tabId, browser: browserId }));
              if (!resultFailed(input)) gameplayInputsSent.push(keys);
              await client.callTool(createAgentChromeActionCall([...toolNames], 'wait', { seconds: 1, tabId, browser: browserId }));
            }
            gameplayInputSent = gameplayInputsSent.length >= 3;
            const afterInput = await client.callTool({
              name: 'screenshot',
              arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
            });
            if (beforeInputCaptured && !resultFailed(afterInput) && hasImageContent(afterInput)) {
              const before = screenshotFingerprint(beforeInput);
              const after = screenshotFingerprint(afterInput);
              gameplayVisualChanged = Boolean(before && after && before !== after);
            }
          }
        }
      }
    }

    const gameplayVerified = hasVerifiedGameplayEvidence({ startControlClicked, gameplayInputsSent, gameplayVisualChanged });
    return {
      status: gameplayVerified ? 'gameplay_verified' : 'inspected',
      detail: gameplayVerified
        ? 'Agent Chrome opened the owner-only draft preview, clicked Start/Play, sent three source-identified gameplay inputs, and confirmed a changed game frame.'
        : startControlClicked && gameplayInputSent
          ? 'Agent Chrome clicked Start/Play and sent source-identified gameplay inputs, but a changed game frame was not confirmed; this is inspection only and must not count as verified gameplay.'
        : startControlClicked
          ? 'Agent Chrome clicked Start/Play, but fewer than three source-identified gameplay keys were available; falling back to Playwright rather than claiming a gameplay test.'
        : interactiveControlsAvailable
          ? 'Agent Chrome opened and inspected the owner-only draft preview. Interactive controls are available, but no accessible Start/Play control was found and clicked; Playwright will perform the gameplay test.'
          : 'Agent Chrome opened the owner-only draft preview and captured a visual/page inspection. Interactive click/keyboard tools were not advertised by this MCP session, so Playwright will perform the gameplay test.',
      screenshotCaptured: true,
      interactiveControlsAvailable,
      startControlClicked,
      gameplayInputSent,
      gameplayVisualChanged,
      gameplayVerified,
      gameplayInputsSent,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const transportLost = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|fetch failed|connection closed|transport closed|not connected|session closed/i.test(message);
    if (transportLost || ['connecting', 'listing_tools', 'listing_browsers', 'selecting_browser'].includes(stage)) {
      agentChromeCircuitOpenUntil = Date.now() + AGENT_CHROME_CIRCUIT_COOLDOWN_MS;
    }
    const safeFailure = message
      .replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]')
      .replace(/[A-Za-z0-9_-]{48,}/g, '[redacted]')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 180);
    return {
      status: 'unavailable',
      detail: `Agent Chrome stage ${stage} failed (${safeFailure || 'unknown_error'}); Playwright gameplay fallback is required.`,
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  } finally {
    if (tabId !== undefined) {
      await client.callTool({
        name: 'tabs_close',
        arguments: { tabId, ...(browserId ? { browser: browserId } : {}) },
      }).catch(() => undefined);
    }
    await client.close().catch(() => undefined);
  }
}
), '');
  if (!endpoint) return 'https://agentchrome.dev/mcp';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const ENDPOINT = normalizeAgentChromeMcpEndpoint(process.env.AGENT_CHROME_MCP_URL);

// Avoid repeated handshakes after a disconnect, but retry on a later QA run so a
// recovered Agent Chrome session is not disabled for the lifetime of a warm server.
const AGENT_CHROME_CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000;
let agentChromeCircuitOpenUntil = 0;

export type AgentChromeVisualResult = {
  status: 'gameplay_verified' | 'inspected' | 'unavailable' | 'not_configured';
  detail: string;
  screenshotCaptured: boolean;
  interactiveControlsAvailable: boolean;
  startControlClicked?: boolean;
  gameplayInputSent?: boolean;
  gameplayVisualChanged?: boolean;
  gameplayVerified?: boolean;
  gameplayInputsSent?: string[];
};

function parsedCandidates(result: any): any[] {
  const candidates: any[] = [];
  if (result?.structuredContent !== undefined) candidates.push(result.structuredContent);
  const text = (result?.content ?? [])
    .filter((item: any) => item?.type === 'text' && typeof item.text === 'string')
    .map((item: any) => item.text)
    .join('\n')
    .trim();
  if (text) {
    try { candidates.push(JSON.parse(text)); } catch { /* non-JSON tool text is not used as data */ }
  }
  return candidates;
}

function browserRecords(result: any): any[] {
  if (result?.isError) throw new Error('browser_list_failed');
  for (const candidate of parsedCandidates(result)) {
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === 'object') {
      for (const key of ['browsers', 'items', 'result', 'data']) {
        if (Array.isArray(candidate[key])) return candidate[key];
        if (candidate[key] && typeof candidate[key] === 'object') {
          for (const nested of ['browsers', 'items']) {
            if (Array.isArray(candidate[key][nested])) return candidate[key][nested];
          }
        }
      }
    }
  }
  throw new Error('browser_list_shape_invalid');
}

function findTabId(value: any, depth = 0): number | undefined {
  if (depth > 5 || value == null) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTabId(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof value !== 'object') return undefined;
  for (const key of ['tabId', 'tab_id']) {
    const candidate = value[key];
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  }
  if (typeof value.id === 'number' && Number.isFinite(value.id) && ('url' in value || 'title' in value || 'active' in value)) {
    return value.id;
  }
  for (const key of ['structuredContent', 'tabs', 'items', 'result', 'data', 'content']) {
    const found = findTabId(value[key], depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function resultFailed(result: any): boolean {
  return result?.isError === true;
}

function hasImageContent(result: any): boolean {
  return Array.isArray(result?.content) && result.content.some((item: any) =>
    item?.type === 'image' || (typeof item?.mimeType === 'string' && item.mimeType.startsWith('image/'))
  );
}

function textContent(result: any): string {
  return (result?.content ?? [])
    .filter((item: any) => item?.type === 'text' && typeof item.text === 'string')
    .map((item: any) => item.text)
    .join('\n');
}

function screenshotFingerprint(result: any): string | undefined {
  const image = (result?.content ?? []).find((item: any) =>
    item?.type === 'image' || (typeof item?.mimeType === 'string' && item.mimeType.startsWith('image/'))
  );
  if (!image) return undefined;
  const data = typeof image.data === 'string' ? image.data : '';
  return data || JSON.stringify(image).slice(0, 500);
}

export function isAgentChromeCircuitOpen(until: number, now = Date.now()): boolean {
  return now < until;
}

export function shouldUsePlaywrightFallback(result: AgentChromeVisualResult | undefined): boolean {
  return !(result?.status === 'gameplay_verified' && result.gameplayVerified === true);
}

export function selectAgentChromeGameplayKeys(gameplayKeys: string[]): string[] {
  const available = gameplayKeys
    .filter((key) => typeof key === 'string' && key.trim())
    .slice(0, 5);
  if (available.length === 0) return [];

  // Repeat only source-identified actions when a game exposes fewer than three
  // distinct keys. A single supported action can still be exercised repeatedly.
  const selected = [...available];
  while (selected.length < 3) {
    selected.push(available[selected.length % available.length]);
  }
  return selected.slice(0, 5);
}

export function hasVerifiedGameplayEvidence(input: {
  startControlClicked: boolean;
  gameplayInputsSent: string[];
  gameplayVisualChanged: boolean;
}): boolean {
  return input.startControlClicked &&
    input.gameplayInputsSent.length >= 3 &&
    input.gameplayVisualChanged;
}

export type AgentChromeInteractionAction = 'click' | 'press_key' | 'wait';

export function hasAgentChromeInteractiveControls(toolNames: string[]): boolean {
  const available = new Set(toolNames);
  const directoryControls = ['click', 'press_key', 'wait'].every((name) => available.has(name));
  return directoryControls || available.has('computer');
}

export function createAgentChromeActionCall(
  toolNames: string[],
  action: AgentChromeInteractionAction,
  args: Record<string, unknown>,
): { name: string; arguments: Record<string, unknown> } {
  const available = new Set(toolNames);
  if (['click', 'press_key', 'wait'].every((name) => available.has(name))) {
    return { name: action, arguments: args };
  }
  if (!available.has('computer')) throw new Error('interactive_tool_not_available');

  const common = {
    ...(typeof args.tabId === 'number' ? { tabId: args.tabId } : {}),
    ...(typeof args.browser === 'string' ? { browser: args.browser } : {}),
  };
  if (action === 'click') {
    return {
      name: 'computer',
      arguments: {
        action: 'left_click',
        ...(typeof args.ref === 'string' ? { ref: args.ref } : {}),
        ...(Array.isArray(args.coordinate) ? { coordinate: args.coordinate } : {}),
        ...common,
      },
    };
  }
  if (action === 'press_key') {
    return {
      name: 'computer',
      arguments: { action: 'key', text: String(args.keys ?? ''), ...common },
    };
  }
  return {
    name: 'computer',
    arguments: { action: 'wait', duration: Number(args.seconds ?? 0), ...common },
  };
}

function findStartControlRef(page: string): string | undefined {
  const line = page.split(/\r?\n/).find((entry) =>
    /\b(button|link)\b/i.test(entry) &&
    /\b(play|start|begin|launch|continue)\b/i.test(entry) &&
    /ref_\d+/.test(entry)
  );
  return line?.match(/ref_\d+/)?.[0];
}

/**
 * Agent Chrome gets first access to the authenticated owner-only draft preview.
 * If the authenticated MCP endpoint advertises either the agent `computer` tool
 * or the chat directory click/keyboard tools, this adapter starts the game and
 * sends gameplay inputs. Playwright remains the independent
 * telemetry runner and immediate fallback when Agent Chrome is unavailable.
 */
export async function runAgentChromeVisualPreflight(
  draftPlayUrl: string | undefined,
  gameplayKeys: string[] = [],
): Promise<AgentChromeVisualResult> {
  const key = process.env.AGENT_CHROME_MCP_KEY?.trim();
  if (isAgentChromeCircuitOpen(agentChromeCircuitOpenUntil)) {
    return {
      status: 'unavailable',
      detail: 'Agent Chrome connection is unavailable for this QA run; Playwright gameplay fallback is continuing.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }
  if (!key || !draftPlayUrl) {
    return {
      status: 'not_configured',
      detail: !key
        ? 'Agent Chrome is not configured in this runner; Playwright gameplay fallback will run.'
        : 'No owner-only draft preview URL was supplied; Playwright gameplay will run from its supported source.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }
  if (!draftPlayUrl.startsWith('https://')) {
    return {
      status: 'unavailable',
      detail: 'Agent Chrome skipped an owner preview URL that was not HTTPS; Playwright gameplay fallback will run.',
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  }

  const client = new Client({ name: 'astrocade-agent-chrome-visual-qa', version: '1.0.0' });
  let tabId: number | undefined;
  let browserId: string | undefined;
  let stage = 'connecting';
  try {
    const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    await client.connect(transport);
    stage = 'listing_tools';
    const { tools } = await client.listTools();
    const toolNames = new Set(tools.map((tool) => tool.name));
    const required = [
      'list_browsers', 'select_browser', 'tabs_create', 'tabs_context',
      'wait_for', 'get_page_text', 'screenshot', 'tabs_close', 'read_page',
    ];
    if (required.some((name) => !toolNames.has(name)) || !hasAgentChromeInteractiveControls([...toolNames])) {
      // Fail before opening any tab: a visual-only session is not a game test.
      throw new Error('required_gameplay_tools_missing');
    }

    stage = 'listing_browsers';
    const browsersResult = await client.callTool({ name: 'list_browsers', arguments: {} });
    const online = browserRecords(browsersResult).find((item) =>
      item && item.online === true && (typeof item.id === 'string' || typeof item.name === 'string')
    );
    if (!online) throw new Error('no_online_browser_profile');
    browserId = typeof online.id === 'string' ? online.id : online.name;
    stage = 'selecting_browser';
    const selected = await client.callTool({ name: 'select_browser', arguments: { browser: browserId } });
    if (resultFailed(selected)) throw new Error('browser_select_failed');
    stage = 'opening_preview';

    const created = await client.callTool({
      name: 'tabs_create',
      arguments: { url: draftPlayUrl, active: false, task: 'Private game QA', browser: browserId },
    });
    if (resultFailed(created)) throw new Error('tab_create_failed');
    tabId = findTabId(created);
    if (tabId === undefined) {
      const context = await client.callTool({ name: 'tabs_context', arguments: { createIfEmpty: false, browser: browserId } });
      if (resultFailed(context)) throw new Error('tab_context_failed');
      tabId = findTabId(context);
    }
    if (tabId === undefined) throw new Error('tab_id_unavailable');

    const waited = await client.callTool({
      name: 'wait_for',
      arguments: { tabId, selector: 'body', timeoutMs: 25000, browser: browserId },
    });
    if (resultFailed(waited)) throw new Error('preview_document_not_ready');

    const pageText = await client.callTool({
      name: 'get_page_text',
      arguments: { tabId, max_chars: 4000, browser: browserId },
    });
    if (resultFailed(pageText)) throw new Error('preview_text_inspection_failed');

    const screenshot = await client.callTool({
      name: 'screenshot',
      arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
    });
    if (resultFailed(screenshot)) throw new Error('preview_screenshot_failed');
    if (!hasImageContent(screenshot)) throw new Error('preview_screenshot_missing');

    // Use the interactive Agent Chrome tools when they are actually advertised
    // by the authenticated MCP endpoint. Never report gameplay merely because
    // the preview rendered: require a real Start/Play click and a keyboard input.
    const interactiveControlsAvailable = true; // Enforced before opening the preview above.
    let startControlClicked = false;
    let gameplayInputSent = false;
    let gameplayVisualChanged = false;
    const gameplayInputsSent: string[] = [];
    if (interactiveControlsAvailable) {
      const page = await client.callTool({
        name: 'read_page',
        arguments: { tabId, filter: 'interactive', viewportOnly: true, max_chars: 12000, browser: browserId },
      });
      if (!resultFailed(page)) {
        const startRef = findStartControlRef(textContent(page));
        if (startRef) {
          const clickCall = createAgentChromeActionCall([...toolNames], 'click', { ref: startRef, tabId, button: 'left', browser: browserId });
          const clicked = await client.callTool(clickCall);
          if (!resultFailed(clicked)) {
            startControlClicked = true;
            await client.callTool(createAgentChromeActionCall([...toolNames], 'wait', { seconds: 1, tabId, browser: browserId }));
            // Take the baseline after Start/Play so a menu-to-game transition
            // cannot be mistaken for a response to gameplay controls.
            const beforeInput = await client.callTool({
              name: 'screenshot',
              arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
            });
            const beforeInputCaptured = !resultFailed(beforeInput) && hasImageContent(beforeInput);
            // Exercise more than one input so a page load or a single keypress
            // can never be mistaken for a gameplay session.
            const keysToTry = selectAgentChromeGameplayKeys(gameplayKeys);
            for (const keys of keysToTry) {
              const input = await client.callTool(createAgentChromeActionCall([...toolNames], 'press_key', { keys, tabId, browser: browserId }));
              if (!resultFailed(input)) gameplayInputsSent.push(keys);
              await client.callTool(createAgentChromeActionCall([...toolNames], 'wait', { seconds: 1, tabId, browser: browserId }));
            }
            gameplayInputSent = gameplayInputsSent.length >= 3;
            const afterInput = await client.callTool({
              name: 'screenshot',
              arguments: { tabId, fullPage: false, format: 'png', browser: browserId },
            });
            if (beforeInputCaptured && !resultFailed(afterInput) && hasImageContent(afterInput)) {
              const before = screenshotFingerprint(beforeInput);
              const after = screenshotFingerprint(afterInput);
              gameplayVisualChanged = Boolean(before && after && before !== after);
            }
          }
        }
      }
    }

    const gameplayVerified = hasVerifiedGameplayEvidence({ startControlClicked, gameplayInputsSent, gameplayVisualChanged });
    return {
      status: gameplayVerified ? 'gameplay_verified' : 'inspected',
      detail: gameplayVerified
        ? 'Agent Chrome opened the owner-only draft preview, clicked Start/Play, sent three source-identified gameplay inputs, and confirmed a changed game frame.'
        : startControlClicked && gameplayInputSent
          ? 'Agent Chrome clicked Start/Play and sent source-identified gameplay inputs, but a changed game frame was not confirmed; this is inspection only and must not count as verified gameplay.'
        : startControlClicked
          ? 'Agent Chrome clicked Start/Play, but fewer than three source-identified gameplay keys were available; falling back to Playwright rather than claiming a gameplay test.'
        : interactiveControlsAvailable
          ? 'Agent Chrome opened and inspected the owner-only draft preview. Interactive controls are available, but no accessible Start/Play control was found and clicked; Playwright will perform the gameplay test.'
          : 'Agent Chrome opened the owner-only draft preview and captured a visual/page inspection. Interactive click/keyboard tools were not advertised by this MCP session, so Playwright will perform the gameplay test.',
      screenshotCaptured: true,
      interactiveControlsAvailable,
      startControlClicked,
      gameplayInputSent,
      gameplayVisualChanged,
      gameplayVerified,
      gameplayInputsSent,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const transportLost = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|fetch failed|connection closed|transport closed|not connected|session closed/i.test(message);
    if (transportLost || ['connecting', 'listing_tools', 'listing_browsers', 'selecting_browser'].includes(stage)) {
      agentChromeCircuitOpenUntil = Date.now() + AGENT_CHROME_CIRCUIT_COOLDOWN_MS;
    }
    const safeFailure = message
      .replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]')
      .replace(/[A-Za-z0-9_-]{48,}/g, '[redacted]')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 180);
    return {
      status: 'unavailable',
      detail: `Agent Chrome stage ${stage} failed (${safeFailure || 'unknown_error'}); Playwright gameplay fallback is required.`,
      screenshotCaptured: false,
      interactiveControlsAvailable: false,
    };
  } finally {
    if (tabId !== undefined) {
      await client.callTool({
        name: 'tabs_close',
        arguments: { tabId, ...(browserId ? { browser: browserId } : {}) },
      }).catch(() => undefined);
    }
    await client.close().catch(() => undefined);
  }
}
