import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Frame, type Page } from 'playwright-core';
import {
  buildAdaptiveTestPlan,
  evaluateGameQaOutcome,
  extractNumericMetricsFromText,
  isNonGameConsoleNoise,
  isNonGameNetworkNoise,
} from '../lib/qaEngine.ts';
import { sanitizeDiagnosticText } from '../lib/mcpSafety.ts';
import type {
  BrowserRunnerStatus,
  GameInventoryItem,
  GameQaReport,
  GameQaStepResult,
  GameScreenshotRef,
} from '../types/astrocade.ts';

interface SandboxBundle {
  files: Record<string, string>;
  createdAt: number;
}

const sandboxBundles = new Map<string, SandboxBundle>();

export function registerSandboxBundle(files: Record<string, string>): {
  sandboxId: string;
  cleanup: () => void;
} {
  const sandboxId = crypto.randomBytes(12).toString('hex');
  sandboxBundles.set(sandboxId, { files, createdAt: Date.now() });
  return {
    sandboxId,
    cleanup: () => {
      sandboxBundles.delete(sandboxId);
    },
  };
}

export function resolveSandboxAsset(
  sandboxId: string,
  requestedPath: string
): { content: string; contentType: string } | null {
  const bundle = sandboxBundles.get(sandboxId);
  if (!bundle) return null;

  const cleanPath = requestedPath.replace(/^\/+/, '') || 'index.html';
  const entries = Object.entries(bundle.files);

  let matched = bundle.files[cleanPath] ?? bundle.files[`/${cleanPath}`];
  let matchedName = cleanPath;

  if (matched === undefined && cleanPath === 'index.html') {
    const htmlEntry = entries.find(([k]) => k.toLowerCase().endsWith('.html'));
    if (htmlEntry) {
      matchedName = htmlEntry[0];
      matched = htmlEntry[1];
    } else {
      // Synthesize a minimal HTML shell if pulled files only contain JS/CSS
      const jsFiles = entries.filter(([k]) => k.toLowerCase().endsWith('.js')).map(([k]) => k);
      const cssFiles = entries.filter(([k]) => k.toLowerCase().endsWith('.css')).map(([k]) => k);
      const syntheticHtml = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    ${cssFiles.map((c) => `<link rel="stylesheet" href="./${c}" />`).join('\n    ')}
  </head>
  <body>
    <canvas id="game-canvas" width="480" height="720"></canvas>
    ${jsFiles.map((j) => `<script src="./${j}"></script>`).join('\n    ')}
  </body>
</html>`;
      return { content: syntheticHtml, contentType: 'text/html; charset=utf-8' };
    }
  }

  if (matched === undefined) {
    const lowerClean = cleanPath.toLowerCase();
    const fuzzy = entries.find(([k]) => k.toLowerCase().endsWith(`/${lowerClean}`) || k.toLowerCase() === lowerClean);
    if (fuzzy) {
      matchedName = fuzzy[0];
      matched = fuzzy[1];
    }
  }

  if (matched === undefined) return null;

  const ext = path.extname(matchedName).toLowerCase();
  const mimeMap: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.txt': 'text/plain; charset=utf-8',
  };

  return {
    content: matched,
    contentType: mimeMap[ext] ?? 'application/octet-stream',
  };
}

let sharedBrowser: Browser | null = null;
let lastRunnerStatus: BrowserRunnerStatus = {
  connected: false,
  engine: 'Playwright Headless Chromium',
  touchSupported: true,
};

export function findChromiumExecutable(): string | undefined {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }

  // Prefer Playwright's version-matched Chromium binary (e.g., ~/.cache/ms-playwright on GitHub Actions)
  try {
    const playwrightManagedPath = chromium.executablePath();
    if (playwrightManagedPath && fs.existsSync(playwrightManagedPath)) {
      return playwrightManagedPath;
    }
  } catch {
    // Fallback to container / system binary scan below
  }

  try {
    const baseDir = '/ms-playwright';
    if (fs.existsSync(baseDir)) {
      for (const entry of fs.readdirSync(baseDir)) {
        if (entry.startsWith('chromium')) {
          const shellBin = path.join(baseDir, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
          if (fs.existsSync(shellBin)) return shellBin;
          const chromeBin = path.join(baseDir, entry, 'chrome-linux', 'chrome');
          if (fs.existsSync(chromeBin)) return chromeBin;
        }
      }
    }
  } catch {
    // Ignore fs scan errors
  }

  const systemCandidates = [
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ];

  for (const candidate of systemCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

async function getOrLaunchBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }

  const executablePath = findChromiumExecutable();
  sharedBrowser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });

  lastRunnerStatus = {
    connected: true,
    engine: 'Playwright Headless Chromium',
    browserVersion: sharedBrowser.version(),
    executablePath: executablePath ?? 'playwright-default',
    touchSupported: true,
    checkedAt: new Date().toISOString(),
  };

  sharedBrowser.on('disconnected', () => {
    sharedBrowser = null;
    lastRunnerStatus = {
      ...lastRunnerStatus,
      connected: false,
      checkedAt: new Date().toISOString(),
    };
  });

  return sharedBrowser;
}

export async function checkBrowserRunnerHealth(): Promise<BrowserRunnerStatus> {
  try {
    const browser = await getOrLaunchBrowser();
    lastRunnerStatus = {
      connected: browser.isConnected(),
      engine: 'Playwright Headless Chromium',
      browserVersion: browser.version(),
      executablePath: findChromiumExecutable() ?? 'playwright-default',
      touchSupported: true,
      checkedAt: new Date().toISOString(),
    };
    return lastRunnerStatus;
  } catch (err) {
    const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
    lastRunnerStatus = {
      connected: false,
      engine: 'Playwright Headless Chromium',
      touchSupported: false,
      error: msg,
      checkedAt: new Date().toISOString(),
    };
    return lastRunnerStatus;
  }
}

export function getCachedBrowserRunnerStatus(): BrowserRunnerStatus {
  if (sharedBrowser && !sharedBrowser.isConnected()) {
    lastRunnerStatus = { ...lastRunnerStatus, connected: false };
  }
  return lastRunnerStatus;
}

export async function closeBrowserRunner(): Promise<void> {
  if (sharedBrowser) {
    try {
      await sharedBrowser.close();
    } catch {
      // Ignore close error
    } finally {
      sharedBrowser = null;
    }
  }
}

interface VisualProbe {
  hasCanvas: boolean;
  canvasCount: number;
  interactiveCount: number;
  domText: string;
  canvasSignature: string;
  canvasCenter: { x: number; y: number } | null;
}

function hashPngBuffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function inspectSurface(frame: Frame | Page): Promise<VisualProbe> {
  try {
    return await frame.evaluate(() => {
      const canvases = Array.from(document.querySelectorAll('canvas'));
      let sig = '';
      let center: { x: number; y: number } | null = null;

      for (const c of canvases) {
        const rect = c.getBoundingClientRect();
        if (rect.width > 20 && rect.height > 20 && !center) {
          center = {
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
          };
        }
        try {
          const dataUrl = c.toDataURL('image/png');
          let h = 0x811c9dc5;
          for (let i = 0; i < dataUrl.length; i++) {
            h ^= dataUrl.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
          }
          sig += `${c.width}x${c.height}:${dataUrl.length}:${(h >>> 0).toString(16)};`;
        } catch {
          sig += `${c.width}x${c.height}:tainted;`;
        }
      }

      const interactiveCount = document.querySelectorAll(
        'button, [role="button"], a, input, canvas, svg'
      ).length;
      const domText = (document.body?.innerText || '').trim().slice(0, 1200);

      return {
        hasCanvas: canvases.length > 0,
        canvasCount: canvases.length,
        interactiveCount,
        domText,
        canvasSignature: sig,
        canvasCenter: center,
      };
    });
  } catch {
    return {
      hasCanvas: false,
      canvasCount: 0,
      interactiveCount: 0,
      domText: '',
      canvasSignature: '',
      canvasCenter: null,
    };
  }
}

interface CapturedState {
  probe: VisualProbe;
  screenshotBuf: Buffer;
  screenshotHash: string;
}

async function captureSurfaceState(page: Page, frame: Frame): Promise<CapturedState> {
  const probe = await inspectSurface(frame);
  const screenshotBuf = await page.screenshot({ type: 'png' });
  return {
    probe,
    screenshotBuf,
    screenshotHash: hashPngBuffer(screenshotBuf),
  };
}

function hasVisualDiff(a: CapturedState, b: CapturedState): boolean {
  return (
    a.screenshotHash !== b.screenshotHash ||
    a.probe.canvasSignature !== b.probe.canvasSignature ||
    a.probe.domText !== b.probe.domText
  );
}

async function findGameTargetFrame(page: Page): Promise<{ frame: Frame; probe: VisualProbe }> {
  const mainFrame = page.mainFrame();
  let bestFrame = mainFrame;
  let bestProbe = await inspectSurface(mainFrame);

  for (const frame of page.frames()) {
    if (frame === mainFrame) continue;
    const probe = await inspectSurface(frame);
    if (probe.hasCanvas && !bestProbe.hasCanvas) {
      bestFrame = frame;
      bestProbe = probe;
    } else if (probe.hasCanvas && probe.canvasCount >= bestProbe.canvasCount && probe.domText.length >= 0) {
      bestFrame = frame;
      bestProbe = probe;
    }
  }

  return { frame: bestFrame, probe: bestProbe };
}

async function tryClickFirstSelector(
  frame: Frame,
  selectors: string[]
): Promise<string | null> {
  for (const selector of selectors) {
    try {
      const locator = frame.locator(selector).first();
      if ((await locator.count()) > 0 && (await locator.isVisible())) {
        await locator.click({ timeout: 2000 });
        return selector;
      }
    } catch {
      // Try next selector
    }
  }
  return null;
}

export interface RunGameplayTestInput {
  game: GameInventoryItem;
  filesMap: Record<string, string>;
  playableUrl?: string;
  localBaseUrl: string;
  saveScreenshot: (label: string, pngBuffer: Buffer) => GameScreenshotRef;
}

export async function runRealGameplayTest(input: RunGameplayTestInput): Promise<GameQaReport> {
  const startedAt = Date.now();
  const { game, filesMap, playableUrl, localBaseUrl, saveScreenshot } = input;
  const plan = buildAdaptiveTestPlan(game.title, filesMap);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const networkErrors: string[] = [];
  const screenshots: GameScreenshotRef[] = [];
  const controlsTested = new Set<string>();
  const steps: GameQaStepResult[] = [];
  const confirmedControlFailures: Array<{ controlName: string; reason: string; evidence: string }> = [];

  let executionMode: GameQaReport['executionMode'] = 'failed_to_launch';
  let loadingResult: GameQaReport['loadingResult'] = 'failed';
  let blankRender = false;
  let realGameplayExecuted = false;
  let hadVisualChange = false;
  let scoreChanged = false;

  const hasBundleHtmlOrJs = Object.keys(filesMap).some((f) =>
    /\.(html|htm|js|mjs)$/i.test(f)
  );
  const sandbox = hasBundleHtmlOrJs ? registerSandboxBundle(filesMap) : null;

  let context: Awaited<ReturnType<Browser['newContext']>> | null = null;

  try {
    const browser = await getOrLaunchBrowser();
    context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      hasTouch: true,
      isMobile: false,
    });
    const page = await context.newPage();

    page.on('pageerror', (err) => {
      pageErrors.push(sanitizeDiagnosticText(err.message || String(err)));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = sanitizeDiagnosticText(msg.text());
        if (!isNonGameConsoleNoise(text)) {
          consoleErrors.push(text);
        }
      }
    });
    page.on('requestfailed', (req) => {
      const url = req.url();
      const failureText = req.failure()?.errorText || 'failed';
      const entry = `${req.method()} ${url}: ${failureText}`;
      if (!isNonGameNetworkNoise(entry)) {
        networkErrors.push(entry);
      }
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        const entry = `HTTP ${res.status()} on ${res.url()}`;
        if (!isNonGameNetworkNoise(entry)) {
          networkErrors.push(entry);
        }
      }
    });

    const sandboxUrl = sandbox
      ? `${localBaseUrl.replace(/\/+$/, '')}/qa-sandbox/${sandbox.sandboxId}/index.html`
      : undefined;

    let launched = false;
    const tLoadStart = Date.now();

    if (!game.isPrivateDraft && playableUrl) {
      try {
        const resp = await page.goto(playableUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 18000,
        });
        await page.waitForTimeout(1500);
        const bodyText = await page.evaluate(() => (document.body?.innerText || '').toLowerCase());
        const statusOk = resp ? resp.status() < 400 : true;
        const looksBlocked =
          bodyText.includes('sign in to play') ||
          bodyText.includes('404') ||
          bodyText.includes('black hole');

        if (statusOk && !looksBlocked) {
          await tryClickFirstSelector(page.mainFrame(), ['button:has-text("Play")']);
          await page.waitForTimeout(1200);
          const { probe } = await findGameTargetFrame(page);
          if (probe.hasCanvas || probe.interactiveCount > 0) {
            launched = true;
            executionMode = 'genuine_browser_hosted';
          }
        }
      } catch {
        // Fallback to pulled bundle below
      }
    }

    if (!launched && sandboxUrl) {
      networkErrors.length = 0;
      consoleErrors.length = 0;
      pageErrors.length = 0;

      const resp = await page.goto(sandboxUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
      });
      await page.waitForTimeout(900);
      if (resp && resp.status() < 400) {
        launched = true;
        executionMode = 'genuine_browser_bundle';
      }
    }

    if (!launched) {
      loadingResult = 'failed';
      steps.push({
        id: 'load',
        name: 'Game loads in Chromium runtime',
        passed: false,
        status: 'failed',
        detail: playableUrl
          ? 'Neither the hosted game URL nor a pulled playable bundle could be launched.'
          : 'No playable URL or runnable HTML/JS bundle was returned by pull_game.',
        durationMs: Date.now() - tLoadStart,
      });
    } else {
      loadingResult = 'loaded';
      let { frame: gameFrame, probe: initialProbe } = await findGameTargetFrame(page);

      // Astrocade host-harness games expose window.run(mode) and wait for window.run('play') before rendering
      if (!initialProbe.hasCanvas && initialProbe.interactiveCount === 0 && initialProbe.domText.length === 0) {
        const harnessTriggered = await gameFrame
          .evaluate(async () => {
            const win = window as unknown as { run?: (mode: string) => unknown };
            if (typeof win.run === 'function') {
              await win.run('play');
              return true;
            }
            return false;
          })
          .catch(() => false);
        if (harnessTriggered) {
          await page.waitForTimeout(700);
          const refreshed = await findGameTargetFrame(page);
          gameFrame = refreshed.frame;
          initialProbe = refreshed.probe;
        }
      }

      const initialState = await captureSurfaceState(page, gameFrame);
      screenshots.push(saveScreenshot('01 Initial Load', initialState.screenshotBuf));

      const hasRenderSurface =
        initialProbe.hasCanvas ||
        initialProbe.interactiveCount > 0 ||
        initialProbe.domText.length > 0;
      blankRender = !hasRenderSurface;

      steps.push({
        id: 'load',
        name: 'Game loads in Chromium runtime',
        passed: hasRenderSurface,
        status: hasRenderSurface ? 'passed' : 'failed',
        detail: initialProbe.hasCanvas
          ? `Loaded ${initialProbe.canvasCount} canvas surface(s) (${executionMode === 'genuine_browser_hosted' ? 'hosted URL' : 'pulled game bundle'}).`
          : hasRenderSurface
            ? `Loaded DOM game surface with ${initialProbe.interactiveCount} interactive element(s).`
            : 'Viewport rendered blank with no canvas, DOM text, or interactive controls.',
        durationMs: Date.now() - tLoadStart,
      });

      // Step 2: Start interaction (only click a start control or canvas if present)
      const tStartClick = Date.now();
      const errsBeforeStart = pageErrors.length + consoleErrors.length;
      const clickedStart = await tryClickFirstSelector(gameFrame, plan.startSelectors);
      if (!clickedStart && initialProbe.canvasCenter) {
        await page.mouse.click(initialProbe.canvasCenter.x, initialProbe.canvasCenter.y);
      }
      await page.waitForTimeout(450);

      const postStartState = await captureSurfaceState(page, gameFrame);
      if (hasVisualDiff(initialState, postStartState)) {
        hadVisualChange = true;
      }

      screenshots.push(saveScreenshot('02 After Start', postStartState.screenshotBuf));

      const errsDuringStart = pageErrors.length + consoleErrors.length > errsBeforeStart;
      steps.push({
        id: 'start',
        name: 'Start interaction',
        passed: !errsDuringStart,
        status: errsDuringStart ? 'failed' : 'passed',
        detail: clickedStart
          ? `Triggered identified start control (${clickedStart}).`
          : 'Dispatched initial stage/canvas click.',
        durationMs: Date.now() - tStartClick,
      });

      // Step 3: Observe animation / motion over repeated captures before manual inputs
      const tMotion = Date.now();
      await page.waitForTimeout(450);
      let motionState = await captureSurfaceState(page, gameFrame);
      let motionObserved = hasVisualDiff(postStartState, motionState);
      if (!motionObserved && initialProbe.hasCanvas) {
        // Repeated observation before classifying inconclusive
        await page.waitForTimeout(350);
        motionState = await captureSurfaceState(page, gameFrame);
        motionObserved = hasVisualDiff(postStartState, motionState);
      }
      if (motionObserved) {
        hadVisualChange = true;
      }
      steps.push({
        id: 'motion_animation',
        name: plan.isSeasideSandcastle ? 'Moving sand block animation' : 'Active game loop / animation',
        passed: motionObserved || !initialProbe.hasCanvas,
        status: !initialProbe.hasCanvas
          ? 'not_applicable'
          : motionObserved
            ? 'passed'
            : 'inconclusive',
        detail: !initialProbe.hasCanvas
          ? 'DOM/turn-based game without continuous canvas animation loop.'
          : motionObserved
            ? 'Repeated screenshot/canvas captures verified active rendering changes over time.'
            : 'No passive frame change detected across repeated captures prior to input (may wait on title screen or specific gesture).',
        durationMs: Date.now() - tMotion,
      });

      // Step 4: Execute adaptive pointer, touch, and keyboard inputs based on discovered controls
      const initialMetrics = extractNumericMetricsFromText(postStartState.probe.domText);
      let pointerChanged = false;
      let keyboardChanged = false;
      let pointerErrored = false;
      let keyboardErrored = false;
      let pointerDispatched = 0;
      let keyboardDispatched = 0;
      let lastState = motionState;

      const targetPoint = lastState.probe.canvasCenter ?? { x: 640, y: 360 };
      const tInputs = Date.now();

      for (const action of plan.gameplayInputs) {
        if (action.type === 'wait') {
          await page.waitForTimeout(action.delayMs);
        } else if (action.type === 'tap') {
          controlsTested.add('touch');
          pointerDispatched++;
          const errsBefore = pageErrors.length + consoleErrors.length;
          await page.touchscreen.tap(targetPoint.x, targetPoint.y);
          await page.waitForTimeout(action.delayMs);
          const nextState = await captureSurfaceState(page, gameFrame);
          if (pageErrors.length + consoleErrors.length > errsBefore) {
            pointerErrored = true;
            confirmedControlFailures.push({
              controlName: 'Touch tap',
              reason: 'Touch input triggered a runtime error in browser execution.',
              evidence: pageErrors[pageErrors.length - 1] || consoleErrors[consoleErrors.length - 1] || 'Runtime error',
            });
          }
          if (hasVisualDiff(lastState, nextState)) {
            pointerChanged = true;
            hadVisualChange = true;
          }
          lastState = nextState;
        } else if (action.type === 'click') {
          controlsTested.add('pointer');
          pointerDispatched++;
          const errsBefore = pageErrors.length + consoleErrors.length;
          await page.mouse.click(targetPoint.x, targetPoint.y);
          await page.waitForTimeout(action.delayMs);
          const nextState = await captureSurfaceState(page, gameFrame);
          if (pageErrors.length + consoleErrors.length > errsBefore) {
            pointerErrored = true;
            confirmedControlFailures.push({
              controlName: 'Pointer click',
              reason: 'Pointer click triggered a runtime error in browser execution.',
              evidence: pageErrors[pageErrors.length - 1] || consoleErrors[consoleErrors.length - 1] || 'Runtime error',
            });
          }
          if (hasVisualDiff(lastState, nextState)) {
            pointerChanged = true;
            hadVisualChange = true;
          }
          lastState = nextState;
        } else if (action.type === 'key' && action.key) {
          controlsTested.add('keyboard');
          keyboardDispatched++;
          const errsBefore = pageErrors.length + consoleErrors.length;
          await page.keyboard.press(action.key);
          await page.waitForTimeout(action.delayMs);
          const nextState = await captureSurfaceState(page, gameFrame);
          if (pageErrors.length + consoleErrors.length > errsBefore) {
            keyboardErrored = true;
            confirmedControlFailures.push({
              controlName: `Keyboard (${action.key})`,
              reason: `Pressing ${action.key} triggered a runtime error in browser execution.`,
              evidence: pageErrors[pageErrors.length - 1] || consoleErrors[consoleErrors.length - 1] || 'Runtime error',
            });
          }
          if (hasVisualDiff(lastState, nextState)) {
            keyboardChanged = true;
            hadVisualChange = true;
          }
          lastState = nextState;
        }
      }

      realGameplayExecuted = hadVisualChange || controlsTested.size > 0;
      screenshots.push(saveScreenshot('03 Active Gameplay', lastState.screenshotBuf));

      const postGameplayMetrics = extractNumericMetricsFromText(lastState.probe.domText);
      const scoreHudDetected =
        initialMetrics.score !== null ||
        postGameplayMetrics.score !== null ||
        plan.discoveredControls.scoreIndicators.length > 0;

      if (
        initialMetrics.score !== null &&
        postGameplayMetrics.score !== null &&
        postGameplayMetrics.score !== initialMetrics.score
      ) {
        scoreChanged = true;
      } else if (initialMetrics.score === null && postGameplayMetrics.score !== null && postGameplayMetrics.score > 0) {
        scoreChanged = true;
      }

      steps.push({
        id: 'pointer_controls',
        name: 'Pointer & touch controls',
        passed: pointerErrored ? false : pointerChanged,
        status: pointerErrored
          ? 'failed'
          : pointerChanged
            ? 'passed'
            : pointerDispatched === 0
              ? 'not_applicable'
              : 'inconclusive',
        detail: pointerErrored
          ? 'Touch/pointer interaction threw a runtime error during execution.'
          : pointerChanged
            ? 'Touch tap and pointer click produced verified screenshot/canvas/DOM changes.'
            : 'Touch/pointer events were dispatched without runtime errors, but no isolated state delta could be verified automatically.',
        durationMs: Math.round((Date.now() - tInputs) / 2),
      });

      const keyboardDeclared = plan.discoveredControls.actionKeys.length > 0;
      steps.push({
        id: 'keyboard_controls',
        name: 'Keyboard controls',
        passed: keyboardErrored ? false : keyboardChanged || !keyboardDeclared,
        status: keyboardErrored
          ? 'failed'
          : keyboardChanged
            ? 'passed'
            : !keyboardDeclared && pointerChanged
              ? 'not_applicable'
              : keyboardDispatched === 0
                ? 'not_applicable'
                : 'inconclusive',
        detail: keyboardErrored
          ? 'Keyboard input threw a runtime error during execution.'
          : keyboardChanged
            ? `Identified keyboard input (${plan.discoveredControls.actionKeys.join(', ') || 'key'}) produced verified visual/DOM state changes.`
            : !keyboardDeclared && pointerChanged
              ? 'No keyboard gameplay bindings detected in source; pointer/touch controls verified instead.'
              : 'Keyboard events were dispatched without runtime errors, but no isolated state delta could be verified automatically.',
        durationMs: Math.round((Date.now() - tInputs) / 2),
      });

      if (scoreHudDetected || plan.isSeasideSandcastle) {
        const domScoreObserved = initialMetrics.score !== null || postGameplayMetrics.score !== null;
        steps.push({
          id: 'scoring',
          name: 'Scoring progression',
          passed: scoreChanged,
          status: scoreChanged ? 'passed' : 'inconclusive',
          detail: scoreChanged
            ? `Verified score progression from ${initialMetrics.score ?? 0} to ${postGameplayMetrics.score}.`
            : domScoreObserved
              ? 'Score HUD is visible, but automated actions did not increment score under timing/rule conditions (manual verification recommended).'
              : 'Score appears canvas-rendered or not exposed in DOM text; scoring could not be objectively verified automatically.',
          durationMs: 250,
        });
      } else {
        steps.push({
          id: 'scoring',
          name: 'Scoring progression',
          passed: true,
          status: 'not_applicable',
          detail: 'No DOM score indicator or scoring mechanic declared; skipped.',
          durationMs: 50,
        });
      }

      // Step 5: Pause & Resume test — ONLY if a pause control exists in DOM or source
      const tPause = Date.now();
      const pauseBtn = await tryClickFirstSelector(gameFrame, plan.pauseSelectors);
      const hasDeclaredPauseKey = plan.pauseKeys.length > 0;

      if (!pauseBtn && !hasDeclaredPauseKey) {
        steps.push({
          id: 'pause_resume',
          name: 'Pause & resume controls',
          passed: true,
          status: 'not_applicable',
          detail: 'No pause button or pause key binding detected in DOM or source; skipped.',
          durationMs: Date.now() - tPause,
        });
      } else {
        const errsBeforePause = pageErrors.length + consoleErrors.length;
        if (!pauseBtn && hasDeclaredPauseKey) {
          await page.keyboard.press(plan.pauseKeys[0]);
        }
        await page.waitForTimeout(300);
        const pausedState = await captureSurfaceState(page, gameFrame);
        const pauseLabelSeen = extractNumericMetricsFromText(pausedState.probe.domText).hasPauseLabel;
        const pauseDetected = Boolean(pauseBtn) || pauseLabelSeen || hasVisualDiff(lastState, pausedState);

        const resumeBtn = await tryClickFirstSelector(gameFrame, plan.resumeSelectors);
        if (!resumeBtn && hasDeclaredPauseKey) {
          await page.keyboard.press(plan.pauseKeys[0]);
        }
        await page.waitForTimeout(250);
        const errsAfterPause = pageErrors.length + consoleErrors.length > errsBeforePause;

        if (pauseDetected || resumeBtn) {
          controlsTested.add('pause_resume');
        }
        steps.push({
          id: 'pause_resume',
          name: 'Pause & resume controls',
          passed: !errsAfterPause && pauseDetected,
          status: errsAfterPause ? 'failed' : pauseDetected ? 'passed' : 'inconclusive',
          detail: errsAfterPause
            ? 'Pause/resume action triggered a runtime error.'
            : pauseDetected
              ? `Verified identified pause (${pauseBtn || plan.pauseKeys[0]}) and resume (${resumeBtn || plan.pauseKeys[0]}) controls.`
              : `Tested declared pause shortcut (${plan.pauseKeys[0]}), but pause overlay state could not be isolated.`,
          durationMs: Date.now() - tPause,
        });
      }

      // Step 6: Restart test — ONLY if a restart control exists in DOM or source
      const tRestart = Date.now();
      const preRestartState = await captureSurfaceState(page, gameFrame);
      const restartBtn = await tryClickFirstSelector(gameFrame, plan.restartSelectors);
      const hasDeclaredRestartKey = plan.restartKeys.length > 0;

      if (!restartBtn && !hasDeclaredRestartKey) {
        screenshots.push(saveScreenshot('04 Post Controls', preRestartState.screenshotBuf));
        steps.push({
          id: 'restart',
          name: 'Restart / reset flow',
          passed: true,
          status: 'not_applicable',
          detail: 'No restart button or restart key binding detected in DOM or source; skipped.',
          durationMs: Date.now() - tRestart,
        });
      } else {
        const errsBeforeRestart = pageErrors.length + consoleErrors.length;
        if (!restartBtn && hasDeclaredRestartKey) {
          await page.keyboard.press(plan.restartKeys[0]);
        }
        await page.waitForTimeout(350);
        const postRestartState = await captureSurfaceState(page, gameFrame);
        screenshots.push(saveScreenshot('04 Post Controls', postRestartState.screenshotBuf));

        const errsAfterRestart = pageErrors.length + consoleErrors.length > errsBeforeRestart;
        const restartObserved = Boolean(restartBtn) || hasVisualDiff(preRestartState, postRestartState);
        if (restartObserved) {
          controlsTested.add('restart');
        }
        steps.push({
          id: 'restart',
          name: 'Restart / reset flow',
          passed: !errsAfterRestart && restartObserved,
          status: errsAfterRestart ? 'failed' : restartObserved ? 'passed' : 'inconclusive',
          detail: errsAfterRestart
            ? 'Restart control triggered a runtime error.'
            : restartObserved
              ? `Verified identified restart control (${restartBtn || plan.restartKeys[0]}).`
              : `Tested declared restart shortcut (${plan.restartKeys[0]}), but reset delta could not be isolated.`,
          durationMs: Date.now() - tRestart,
        });
      }

      // Step 7: Runtime error summary step
      const zeroErrors =
        pageErrors.length === 0 && consoleErrors.length === 0 && networkErrors.length === 0;
      steps.push({
        id: 'runtime_stability',
        name: 'Zero critical runtime or asset errors',
        passed: zeroErrors,
        status: zeroErrors ? 'passed' : 'failed',
        detail: zeroErrors
          ? 'No uncaught page errors, console errors, or failed asset loads.'
          : `${pageErrors.length} page error(s), ${consoleErrors.length} console error(s), ${networkErrors.length} failed asset/network request(s).`,
        durationMs: 50,
      });
    }
  } catch (err) {
    const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
    pageErrors.push(`Browser runner exception: ${msg}`);
    loadingResult = 'failed';
  } finally {
    if (context) {
      await context.close().catch(() => undefined);
    }
    if (sandbox) {
      sandbox.cleanup();
    }
  }

  const { bugs, reviewReasons, finalStatus } = evaluateGameQaOutcome({
    loaded: loadingResult === 'loaded',
    blankRender,
    realGameplayExecuted,
    consoleErrors,
    pageErrors,
    networkErrors,
    steps,
    hadVisualChange,
    scoreChanged,
    confirmedControlFailures,
  });

  return {
    gameId: game.id,
    title: game.title,
    isPrivateDraft: Boolean(game.isPrivateDraft),
    publishedStatus: game.publishedStatus,
    draftStatus: game.draftStatus,
    playableUrl,
    gameCategory: plan.gameCategory,
    executionMode,
    realGameplayExecuted,
    loadingResult,
    controlsTested: Array.from(controlsTested),
    discoveredControls: plan.discoveredControls,
    featuresTested: steps,
    screenshots,
    consoleErrors,
    pageErrors,
    networkErrors,
    bugsDiscovered: bugs,
    reviewReasons,
    repairRecord: null,
    retestReport: null,
    finalStatus,
    testedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
  };
}

