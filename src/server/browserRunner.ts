import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Frame, type Page } from 'playwright-core';
import { runAgentChromeVisualPreflight, shouldUsePlaywrightFallback } from './agentChromeBrowser.ts';
import {
  buildAdaptiveTestPlan,
  CANVAS_START_LABEL_PATTERN,
  resolveAdaptiveCanvasInputPoint,
  evaluateGameQaOutcome,
  extractNumericMetricsFromProbeText,
  hasObservedScoreIncrease,
  isOwnerOnlyDraftPreviewAuthGate,
  isPrivateDraftPreviewUnavailableToIsolatedCi,
  sourceDeclaresContinuousAnimationLoop,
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
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.ico': 'image/x-icon',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.ogv': 'video/ogg',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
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

export function createSingleFlight<T>(operation: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    if (pending) return pending;
    const current = Promise.resolve().then(operation);
    pending = current.finally(() => {
      pending = null;
    });
    return pending;
  };
}

const launchSharedBrowser = createSingleFlight(async (): Promise<Browser> => {
  const executablePath = findChromiumExecutable();
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  sharedBrowser = browser;

  lastRunnerStatus = {
    connected: true,
    engine: 'Playwright Headless Chromium',
    browserVersion: browser.version(),
    executablePath: executablePath ?? 'playwright-default',
    touchSupported: true,
    checkedAt: new Date().toISOString(),
  };

  browser.on('disconnected', () => {
    if (sharedBrowser === browser) sharedBrowser = null;
    lastRunnerStatus = {
      ...lastRunnerStatus,
      connected: false,
      checkedAt: new Date().toISOString(),
    };
  });

  return browser;
});

async function getOrLaunchBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }
  return launchSharedBrowser();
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
  canvasHasVisuals: boolean;
  canvasCount: number;
  interactiveCount: number;
  visibleVisualCount: number;
  domText: string;
  scoreText: string;
  canvasText: string;
  canvasOverlaps: string[];
  canvasSignature: string;
  canvasCenter: { x: number; y: number } | null;
  canvasRect: { left: number; top: number; width: number; height: number } | null;
}

function hashPngBuffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function getFramePageOffset(frame: Frame): Promise<{ x: number; y: number }> {
  if (!frame.parentFrame()) return { x: 0, y: 0 };
  try {
    const frameElement = await frame.frameElement();
    const bounds = await frameElement.boundingBox();
    return bounds ? { x: bounds.x, y: bounds.y } : { x: 0, y: 0 };
  } catch {
    return { x: 0, y: 0 };
  }
}

export function addFrameOffsetToPoint(
  point: { x: number; y: number },
  offset: { x: number; y: number }
): { x: number; y: number } {
  return { x: point.x + offset.x, y: point.y + offset.y };
}

async function inspectSurface(frame: Frame): Promise<VisualProbe> {
  try {
    const probe = await frame.evaluate(() => {
      const canvases = Array.from(document.querySelectorAll('canvas'));
      const win = window as unknown as {
        __qaCanvasContextTypes?: WeakMap<HTMLCanvasElement, string>;
        __qaCanvasTexts?: Map<
          string,
          { text: string; left: number; right: number; top: number; bottom: number; y: number; sizePx: number; canvasW: number; canvasH: number; ts: number }
        >;
        __qaCanvasOcclusions?: Map<string, { text: string; y: number; ts: number }>;
      };
      let sig = '';
      let canvasHasVisuals = false;
      let center: { x: number; y: number } | null = null;
      let box: { left: number; top: number; width: number; height: number } | null = null;

      for (const c of canvases) {
        const rect = c.getBoundingClientRect();
        if (rect.width > 20 && rect.height > 20 && !center) {
          box = {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
          center = {
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
          };
        }
        try {
          // Only read pixels from a 2D context the game itself already created.
          // Calling getContext('2d') on an unused canvas can permanently reserve
          // it and break a later THREE.WebGLRenderer on mobile viewport changes.
          const contextType = win.__qaCanvasContextTypes?.get(c);
          const ctx = contextType === '2d'
            ? c.getContext('2d', { willReadFrequently: true })
            : null;
          if (ctx && c.width > 0 && c.height > 0) {
            const sampleW = Math.min(32, c.width);
            const sampleH = Math.min(32, c.height);
            const pixels = ctx.getImageData(0, 0, c.width, c.height).data;
            const colors = new Set<string>();
            let visible = 0;
            const stepX = Math.max(1, Math.floor(c.width / sampleW));
            const stepY = Math.max(1, Math.floor(c.height / sampleH));
            for (let y = 0; y < c.height; y += stepY) {
              for (let x = 0; x < c.width; x += stepX) {
                const offset = (y * c.width + x) * 4;
                const alpha = pixels[offset + 3];
                if (alpha > 8) visible++;
                colors.add(`${pixels[offset]},${pixels[offset + 1]},${pixels[offset + 2]},${alpha}`);
                if (colors.size > 1 && visible > 3) {
                  canvasHasVisuals = true;
                  break;
                }
              }
              if (canvasHasVisuals) break;
            }
          }
          const dataUrl = c.toDataURL('image/png');
          // toDataURL is safe for both 2D and WebGL canvases. Compare against a
          // same-sized detached blank canvas instead of guessing from byte length;
          // an untouched large canvas can have a surprisingly large PNG payload.
          if (contextType !== '2d') {
            const blankCanvas = document.createElement('canvas');
            blankCanvas.width = c.width;
            blankCanvas.height = c.height;
            if (dataUrl !== blankCanvas.toDataURL('image/png')) canvasHasVisuals = true;
          }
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
        'button, [role="button"], a, input, select, textarea, [tabindex]:not([tabindex="-1"])'
      ).length;
      // Many creator games render their scene with DOM images/backgrounds and
      // leave a transparent canvas overlay. Count substantial visible media as
      // a real surface instead of treating the unused canvas as a blank game.
      let visibleVisualCount = 0;
      for (const node of Array.from(document.querySelectorAll('body, body *'))) {
        const el = node as HTMLElement;
        const rect = el.getBoundingClientRect();
        if (rect.width < 48 || rect.height < 48) continue;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity || '1') <= 0.02) continue;
        const tag = el.tagName.toLowerCase();
        const hasVisibleMedia = tag === 'img'
          ? (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0
          : tag === 'video'
            ? (el as HTMLVideoElement).readyState >= 2
            : tag === 'svg'
              ? el.querySelector('path, rect, circle, image, polygon') !== null
              : style.backgroundImage !== 'none';
        if (hasVisibleMedia) visibleVisualCount++;
        if (visibleVisualCount >= 1) break;
      }
      const domText = (document.body?.innerText || '').trim().slice(0, 1200);
      // Read score-related DOM nodes directly, including visually hidden HUD nodes
      // whose values are intentionally rendered on canvas and omitted by innerText.
      const scoreText = Array.from(document.querySelectorAll(
        '#sc, [id="sc" i], [class~="sc" i], [id*="score" i], [class*="score" i], [data-score], [aria-label*="score" i], [id*="points" i], [class*="points" i]'
      ))
        .filter((node) => !/(?:high|best|record)/i.test([
          (node as HTMLElement).id,
          (node as HTMLElement).className,
          node.getAttribute('aria-label') || '',
        ].join(' ')))
        .slice(0, 20)
        .map((node) => {
          const el = node as HTMLElement;
          return [
            el.innerText || '',
            el.textContent || '',
            el.getAttribute('aria-label') || '',
            el.getAttribute('data-score') || '',
            el.getAttribute('value') || '',
          ].join(' ');
        })
        .join(' | ')
        .slice(0, 1200);

      const now = Date.now();
      const recent = win.__qaCanvasTexts
        ? Array.from(win.__qaCanvasTexts.entries()).filter(([, e]) => now - e.ts < 1500)
        : [];
      const latestTs = recent.reduce((max, [, e]) => Math.max(max, e.ts), 0);
      const entries = recent
        .filter(([, e]) => latestTs - e.ts <= 90)
        .map(([key, e]) => ({ ...e, key }));
      const canvasText = entries.map((e) => e.text).join(' | ').slice(0, 1500);
      const canvasOverlaps: string[] = [];
      for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
          const a = entries[i];
          const b = entries[j];
          if (a.text === b.text) continue;
          const verticalOverlapPx = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (verticalOverlapPx > 0) {
            const overlapPx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            if (overlapPx > -1) {
              canvasOverlaps.push(
                `"${a.text}" overlaps "${b.text}" by ${Math.max(0, Math.round(overlapPx))}px at y=${Math.round(a.y)}`
              );
            }
          }
        }
      }

      if (win.__qaCanvasOcclusions) {
        const visibleTextKeys = new Set(entries.map((e) => e.key));
        for (const [key, occ] of win.__qaCanvasOcclusions.entries()) {
          if (visibleTextKeys.has(key) && now - occ.ts <= 600) {
            canvasOverlaps.push(`"${occ.text}" collides with / is occluded by foreground sprite/rect at y=${Math.round(occ.y)}`);
          }
        }
      }

      return {
        hasCanvas: canvases.length > 0,
        canvasHasVisuals,
        canvasCount: canvases.length,
        interactiveCount,
        visibleVisualCount,
        domText,
        scoreText,
        canvasText,
        canvasOverlaps: Array.from(new Set(canvasOverlaps)),
        canvasSignature: sig,
        canvasCenter: center,
        canvasRect: box,
      };
    });
    const offset = await getFramePageOffset(frame);
    return {
      ...probe,
      canvasCenter: probe.canvasCenter ? addFrameOffsetToPoint(probe.canvasCenter, offset) : null,
      canvasRect: probe.canvasRect
        ? { ...probe.canvasRect, left: probe.canvasRect.left + offset.x, top: probe.canvasRect.top + offset.y }
        : null,
    };
  } catch {
    return {
      hasCanvas: false,
      canvasHasVisuals: false,
      canvasCount: 0,
      interactiveCount: 0,
      visibleVisualCount: 0,
      domText: '',
      scoreText: '',
      canvasText: '',
      canvasOverlaps: [],
      canvasSignature: '',
      canvasCenter: null,
      canvasRect: null,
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

function hasSemanticStateChange(a: CapturedState, b: CapturedState): boolean {
  if (a.probe.domText !== b.probe.domText || a.probe.scoreText !== b.probe.scoreText || a.probe.canvasText !== b.probe.canvasText) {
    return true;
  }
  const before = extractNumericMetricsFromProbeText(a.probe.domText, a.probe.scoreText, a.probe.canvasText);
  const after = extractNumericMetricsFromProbeText(b.probe.domText, b.probe.scoreText, b.probe.canvasText);
  return before.score !== after.score ||
    before.hasPauseLabel !== after.hasPauseLabel ||
    before.hasRestartLabel !== after.hasRestartLabel ||
    before.hasGameOverLabel !== after.hasGameOverLabel;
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

async function findCanvasLabelPoint(
  frame: Frame,
  matcher: string | RegExp,
  options?: { minYRatio?: number; maxYRatio?: number; preferBottom?: boolean }
): Promise<{ text: string; x: number; y: number } | null> {
  try {
    const point = await frame.evaluate(
      ({ patternStr, isRegex, minYRatio, maxYRatio, preferBottom }) => {
        const canvases = Array.from(document.querySelectorAll('canvas'));
        const canvas = canvases.find((c) => {
          const r = c.getBoundingClientRect();
          return r.width > 20 && r.height > 20;
        });
        if (!canvas) return null;
        const rect = canvas.getBoundingClientRect();
        const win = window as unknown as {
          __qaCanvasTexts?: Map<
            string,
            { text: string; left: number; right: number; top: number; bottom: number; y: number; sizePx: number; canvasW: number; canvasH: number; ts: number }
          >;
        };
        if (!win.__qaCanvasTexts) return null;
        const now = Date.now();
        const re = isRegex ? new RegExp(patternStr, 'i') : null;
        const fresh = Array.from(win.__qaCanvasTexts.values()).filter(
          (e) => now - e.ts < 2000 && e.canvasW > 0 && e.canvasH > 0
        );
        const latestTs = fresh.reduce((max, e) => Math.max(max, e.ts), 0);
        const candidates = fresh
          .filter((e) => latestTs - e.ts <= 250)
          .filter((e) => {
            const ry = e.y / e.canvasH;
            if (minYRatio !== undefined && ry < minYRatio) return false;
            if (maxYRatio !== undefined && ry > maxYRatio) return false;
            return re ? re.test(e.text) : e.text.toUpperCase() === patternStr.toUpperCase();
          });
        if (candidates.length === 0) return null;
        candidates.sort((a, b) => (preferBottom ? b.y - a.y : b.ts - a.ts));
        const pick = candidates[0];
        const cx = (pick.left + pick.right) / 2;
        const cy = pick.y - pick.sizePx * 0.25;
        return {
          text: pick.text,
          x: Math.round(rect.left + (cx / pick.canvasW) * rect.width),
          y: Math.round(rect.top + (cy / pick.canvasH) * rect.height),
        };
      },
      {
        patternStr: matcher instanceof RegExp ? matcher.source : matcher,
        isRegex: matcher instanceof RegExp,
        minYRatio: options?.minYRatio,
        maxYRatio: options?.maxYRatio,
        preferBottom: Boolean(options?.preferBottom),
      }
    );
    if (!point) return null;
    const offset = await getFramePageOffset(frame);
    return addFrameOffsetToPoint(point, offset) as { text: string; x: number; y: number };
  } catch {
    return null;
  }
}

export interface RunGameplayTestInput {
  game: GameInventoryItem;
  filesMap: Record<string, string>;
  playableUrl?: string;
  /** Owner-only URL returned by pull_game for the exact unpublished draft. */
  draftPlayUrl?: string;
  localBaseUrl: string;
  saveScreenshot: (label: string, pngBuffer: Buffer) => GameScreenshotRef;
}

export async function runRealGameplayTest(input: RunGameplayTestInput): Promise<GameQaReport> {
  const startedAt = Date.now();
  const { game, filesMap, playableUrl, draftPlayUrl, localBaseUrl, saveScreenshot } = input;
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
  let infrastructureFailure: string | undefined;
  let privateDraftPreviewLoaded = false;
  let privateDraftPreviewAuthRequired = false;
  let agentChromeInspection: Awaited<ReturnType<typeof runAgentChromeVisualPreflight>> | undefined;

  const hasBundleHtmlOrJs = Object.keys(filesMap).some((f) =>
    /\.(html|htm|js|mjs)$/i.test(f)
  );
  const sandbox = hasBundleHtmlOrJs ? registerSandboxBundle(filesMap) : null;
  const parseBundleJson = (basename: string): Record<string, unknown> | undefined => {
    const entry = Object.entries(filesMap).find(
      ([name]) => name.split(/[\\/]/).pop()?.toLowerCase() === basename.toLowerCase()
    );
    if (!entry) return undefined;
    try {
      const parsed = JSON.parse(entry[1]);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : undefined;
    } catch {
      return undefined;
    }
  };
  const gameConfig = parseBundleJson('game_config.json');
  const assetMap = parseBundleJson('asset_map.json');

  let context: Awaited<ReturnType<Browser['newContext']>> | null = null;

  try {
    // Agent Chrome is the primary tester for the authenticated private-draft preview.
    // A verified session owns the gameplay test and skips Playwright entirely.
    // If it is unavailable or cannot prove gameplay, Playwright runs as the fallback.
    const agentChromeGameplayKeys = plan.gameplayInputs
      .filter((action) => action.type === 'key' && typeof action.key === 'string')
      .map((action) => action.key as string);
    agentChromeInspection = await runAgentChromeVisualPreflight(draftPlayUrl, agentChromeGameplayKeys);
    console.info('[AgentChrome] gameplay_preflight', JSON.stringify({
      status: agentChromeInspection.status,
      detail: agentChromeInspection.detail,
      screenshotCaptured: agentChromeInspection.screenshotCaptured,
      interactiveControlsAvailable: agentChromeInspection.interactiveControlsAvailable,
      startControlClicked: agentChromeInspection.startControlClicked === true,
      gameplayInputsSent: agentChromeInspection.gameplayInputsSent ?? [],
      gameplayVisualChanged: agentChromeInspection.gameplayVisualChanged === true,
      gameplayVerified: agentChromeInspection.gameplayVerified === true,
      privateDraftPreviewUrlAvailable: Boolean(draftPlayUrl),
      playwrightFallbackRequired: shouldUsePlaywrightFallback(agentChromeInspection),
    }));

    if (shouldUsePlaywrightFallback(agentChromeInspection)) {
    let browser: Browser;
    try {
      browser = await getOrLaunchBrowser();
    } catch (err) {
      infrastructureFailure = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
      throw err;
    }
    context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      hasTouch: true,
      isMobile: false,
    });
    // The creator runtime supplies these globals for real Astrocade games.
    // The local sandbox serves the raw bundle, so recreate the safe read-only
    // subset needed by legacy inline games before their scripts execute.
    await context.addInitScript(
      ({ config, assets }: {
        config?: Record<string, unknown>;
        assets?: Record<string, unknown>;
      }) => {
        const win = window as unknown as {
          gameConfig?: Record<string, unknown>;
          mode?: 'edit' | 'play';
          __qaGameParameters?: unknown;
          lib?: {
            getAsset?: (name: string) => unknown;
            log?: (...args: unknown[]) => void;
            showGameParameters?: (options: unknown) => void;
            shouldUseTouchControls?: () => boolean;
            [key: string]: unknown;
          };
        };
        if (!win.gameConfig && config) win.gameConfig = config;
        if (!win.gameConfig) win.gameConfig = {};
        if (!win.mode) win.mode = 'play';
        const lib = win.lib && typeof win.lib === 'object' ? win.lib : {};
        if (typeof lib.getAsset !== 'function') {
          lib.getAsset = (name: string) => assets?.[name] ?? null;
        }
        if (typeof lib.log !== 'function') {
          lib.log = (...args: unknown[]) => console.info('[Astrocade lib]', ...args);
        }
        // Match the documented Astrocade host API used by creator games.
        // The settings panel is UI-only in QA; keep its registration observable.
        if (typeof lib.showGameParameters !== 'function') {
          lib.showGameParameters = (options: unknown) => {
            win.__qaGameParameters = options;
          };
        }
        if (typeof lib.shouldUseTouchControls !== 'function') {
          lib.shouldUseTouchControls = () => {
            try {
              return window.matchMedia('(pointer: coarse)').matches ||
                !window.matchMedia('(hover: hover)').matches;
            } catch {
              return false;
            }
          };
        }
        win.lib = lib;
      },
      { config: gameConfig, assets: assetMap }
    );
    await context.addInitScript(() => {
      // Track which context a game itself creates. QA must never claim a 2D
      // context on an uninitialised canvas that may later be used for WebGL.
      const win = window as unknown as {
        __qaCanvasContextTypes?: WeakMap<HTMLCanvasElement, string>;
      };
      const contextTypes = new WeakMap<HTMLCanvasElement, string>();
      win.__qaCanvasContextTypes = contextTypes;
      const canvasProto = HTMLCanvasElement.prototype as unknown as {
        getContext: (type: string, ...args: unknown[]) => RenderingContext | null;
        __qaContextTrackingPatched?: boolean;
      };
      if (!canvasProto.__qaContextTrackingPatched) {
        const originalGetContext = canvasProto.getContext;
        canvasProto.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
          const context = originalGetContext.call(this, type, ...args);
          if (context) contextTypes.set(this as HTMLCanvasElement, String(type).toLowerCase());
          return context;
        };
        canvasProto.__qaContextTrackingPatched = true;
      }

      const proto = CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
      if (!proto || (proto as unknown as { __qaPatched?: boolean }).__qaPatched) return;
      const origFillText = proto.fillText;
      const origStrokeText = proto.strokeText;
      const origFillRect = proto.fillRect;
      const origClearRect = proto.clearRect;
      const store = new Map<
        string,
        { text: string; left: number; right: number; top: number; bottom: number; y: number; sizePx: number; canvasW: number; canvasH: number; ts: number }
      >();
      const frameTexts = new Map<
        string,
        { text: string; left: number; right: number; top: number; bottom: number; y: number; sizePx: number; canvasW: number; canvasH: number }
      >();
      const frameBoxes: Array<{ left: number; right: number; top: number; bottom: number; canvasW: number }> = [];
      const occlusions = new Map<string, { text: string; y: number; ts: number }>();
      let currentFrameOcclusions = new Map<string, { text: string; y: number; ts: number }>();
      (window as unknown as { __qaCanvasTexts?: typeof store }).__qaCanvasTexts = store;
      (window as unknown as { __qaCanvasOcclusions?: typeof occlusions }).__qaCanvasOcclusions = occlusions;
      (proto as unknown as { __qaPatched?: boolean }).__qaPatched = true;

      proto.clearRect = function (rx: number, ry: number, rw: number, rh: number) {
        try {
          const cw = this.canvas?.width || 0;
          const ch = this.canvas?.height || 0;
          if (cw > 0 && ch > 0 && rw >= cw * 0.5 && rh >= ch * 0.5) {
            occlusions.clear();
            for (const [k, v] of currentFrameOcclusions.entries()) {
              occlusions.set(k, v);
            }
            frameTexts.clear();
            frameBoxes.length = 0;
            currentFrameOcclusions = new Map();
          }
        } catch {
          // Ignore
        }
        return origClearRect.call(this, rx, ry, rw, rh);
      };

      proto.fillText = function (text: string, x: number, y: number, maxWidth?: number) {
        try {
          const str = String(text ?? '').trim();
          if (str) {
            const metrics = this.measureText(str);
            const width = maxWidth !== undefined ? Math.min(metrics.width, maxWidth) : metrics.width;
            const align = this.textAlign || 'start';
            let left = x;
            if (align === 'center') left = x - width / 2;
            else if (align === 'right' || align === 'end') left = x - width;
            const right = left + width;
            const sizeMatch = String(this.font || '').match(/(\d+(?:\.\d+)?)px/);
            const sizePx = sizeMatch ? Number(sizeMatch[1]) : 16;
            const cw = this.canvas?.width || 0;
            const ch = this.canvas?.height || 0;
            const key = `${Math.round(x / 8)}:${Math.round(y / 8)}`;
            const ascent = Number.isFinite(metrics.actualBoundingBoxAscent)
              ? metrics.actualBoundingBoxAscent
              : sizePx * 0.8;
            const descent = Number.isFinite(metrics.actualBoundingBoxDescent)
              ? metrics.actualBoundingBoxDescent
              : sizePx * 0.2;
            const top = y - ascent;
            const bottom = y + descent;
            const entry = { text: str, left, right, top, bottom, y, sizePx, canvasW: cw, canvasH: ch, ts: Date.now() };
            // A later text draw at the same position repaints over anything
            // that was drawn there earlier in painter order. Clear that prior
            // occlusion so a background/sprite drawn before the HUD is not
            // mistaken for a foreground object covering the freshly redrawn HUD.
            currentFrameOcclusions.delete(key);
            occlusions.delete(key);
            store.set(key, entry);
            frameTexts.set(key, entry);
            if (cw > 0 && ch > 0 && y < ch * 0.16 && /^(SCORE|LIVES|LEVEL)\b/i.test(str)) {
              for (const box of frameBoxes) {
                if (box.canvasW !== cw) continue;
                if (bottom >= box.top && top <= box.bottom) {
                  const ox = Math.min(right, box.right) - Math.max(left, box.left);
                  if (ox > -2) {
                    const hit = { text: str, y, ts: Date.now() };
                    currentFrameOcclusions.set(str, hit);
                    occlusions.set(str, hit);
                  }
                }
              }
            }
          }
        } catch {
          // Instrumentation must never interfere with game rendering.
        }
        return maxWidth !== undefined
          ? origFillText.call(this, text, x, y, maxWidth)
          : origFillText.call(this, text, x, y);
      };

      proto.strokeText = function (text: string, x: number, y: number, maxWidth?: number) {
        try {
          const str = String(text ?? '').trim();
          if (str) {
            const metrics = this.measureText(str);
            const width = maxWidth !== undefined ? Math.min(metrics.width, maxWidth) : metrics.width;
            const align = this.textAlign || 'start';
            let left = x;
            if (align === 'center') left = x - width / 2;
            else if (align === 'right' || align === 'end') left = x - width;
            const right = left + width;
            const sizeMatch = String(this.font || '').match(/(\d+(?:\.\d+)?)px/);
            const sizePx = sizeMatch ? Number(sizeMatch[1]) : 16;
            const cw = this.canvas?.width || 0;
            const ch = this.canvas?.height || 0;
            const key = `${Math.round(x / 8)}:${Math.round(y / 8)}`;
            const ascent = Number.isFinite(metrics.actualBoundingBoxAscent)
              ? metrics.actualBoundingBoxAscent
              : sizePx * 0.8;
            const descent = Number.isFinite(metrics.actualBoundingBoxDescent)
              ? metrics.actualBoundingBoxDescent
              : sizePx * 0.2;
            const top = y - ascent;
            const bottom = y + descent;
            const entry = { text: str, left, right, top, bottom, y, sizePx, canvasW: cw, canvasH: ch, ts: Date.now() };
            // A later text draw at the same position repaints over anything
            // that was drawn there earlier in painter order. Clear that prior
            // occlusion so a background/sprite drawn before the HUD is not
            // mistaken for a foreground object covering the freshly redrawn HUD.
            currentFrameOcclusions.delete(key);
            occlusions.delete(key);
            store.set(key, entry);
            frameTexts.set(key, entry);
            if (cw > 0 && ch > 0 && y < ch * 0.16 && /^(SCORE|LIVES|LEVEL)\b/i.test(str)) {
              for (const box of frameBoxes) {
                if (box.canvasW !== cw) continue;
                if (bottom >= box.top && top <= box.bottom) {
                  const ox = Math.min(right, box.right) - Math.max(left, box.left);
                  if (ox > -2) {
                    const hit = { text: str, y, ts: Date.now() };
                    currentFrameOcclusions.set(str, hit);
                    occlusions.set(str, hit);
                  }
                }
              }
            }
          }
        } catch {
          // Instrumentation must never interfere with game rendering.
        }
        return maxWidth !== undefined
          ? origStrokeText.call(this, text, x, y, maxWidth)
          : origStrokeText.call(this, text, x, y);
      };

      proto.fillRect = function (rx: number, ry: number, rw: number, rh: number) {
        try {
          const cw = this.canvas?.width || 0;
          const ch = this.canvas?.height || 0;
          if (cw > 0 && ch > 0) {
            if (rw >= cw * 0.65 && rh >= ch * 0.65) {
              occlusions.clear();
              for (const [k, v] of currentFrameOcclusions.entries()) {
                occlusions.set(k, v);
              }
              frameTexts.clear();
              frameBoxes.length = 0;
              currentFrameOcclusions = new Map();
            } else {
              if (ry < ch * 0.16 && rw >= 40 && rw <= cw * 0.25 && rh >= 40 && rh <= ch * 0.16) {
                frameBoxes.push({ left: rx, right: rx + rw, top: ry, bottom: ry + rh, canvasW: cw });
              }
              if (rw >= 12 && rh >= 12 && rw < cw * 0.5 && rh < ch * 0.5 && this.globalAlpha >= 0.45) {
                const now = Date.now();
                const fs = String(this.fillStyle || '');
                const isNearTransparent = /rgba\([^)]*,\s*0(?:\.[0-3]\d*)?\s*\)/i.test(fs);
                if (!isNearTransparent) {
                  for (const [key, t] of frameTexts.entries()) {
                    if (t.canvasW !== cw) continue;
                    if (t.right - t.left < 60) continue;
                    const tTop = t.y - t.sizePx * 0.85;
                    const tBottom = t.y + t.sizePx * 0.15;
                    const ox = Math.min(t.right, rx + rw) - Math.max(t.left, rx);
                    const oy = Math.min(tBottom, ry + rh) - Math.max(tTop, ry);
                    if (ox >= 12 && oy >= 6) {
                      const hit = { text: t.text, y: t.y, ts: now };
                      currentFrameOcclusions.set(key, hit);
                      occlusions.set(key, hit);
                    }
                  }
                }
              }
            }
          }
        } catch {
          // Never interfere with game rendering
        }
        return origFillRect.call(this, rx, ry, rw, rh);
      };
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

    // Private drafts must be tested at the owner-only preview URL returned by
    // pull_game. Never open the public playableUrl for a private draft.
    if (game.isPrivateDraft && draftPlayUrl) {
      try {
        const resp = await page.goto(draftPlayUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 15000,
        });
        await page.waitForTimeout(1500);
        const bodyText = await page.evaluate(() => (document.body?.innerText || '').toLowerCase());
        const statusOk = resp ? resp.status() < 400 : true;
        privateDraftPreviewAuthRequired = isOwnerOnlyDraftPreviewAuthGate(resp?.status(), bodyText, page.url());
        const looksBlocked =
          privateDraftPreviewAuthRequired ||
          bodyText.includes('404') ||
          bodyText.includes('black hole');
        if (statusOk && !looksBlocked) {
          await tryClickFirstSelector(page.mainFrame(), ['button:has-text("Play")']);
          await page.waitForTimeout(1200);
          const { probe } = await findGameTargetFrame(page);
          if (probe.hasCanvas || probe.interactiveCount > 0) {
            launched = true;
            privateDraftPreviewLoaded = true;
            executionMode = 'genuine_browser_draft_preview';
          }
        }
      } catch {
        const bodyText = await page.evaluate(() => (document.body?.innerText || '').toLowerCase()).catch(() => '');
        privateDraftPreviewAuthRequired = isOwnerOnlyDraftPreviewAuthGate(null, bodyText, page.url());
        // Do not substitute the published URL; use the pulled source bundle only as a limited fallback.
      }
    }

    if (!game.isPrivateDraft && playableUrl) {
      try {
        const resp = await page.goto(playableUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 10000,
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
        timeout: 8000,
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
      const harnessTriggered = await gameFrame
        .evaluate(() => {
          const win = window as unknown as { run?: (mode: string) => unknown };
          if (typeof win.run !== 'function') return false;
          try {
            // The Astrocade host harness may return a promise that remains pending
            // for the entire gameplay session. Trigger play, but never await that
            // session-lifetime promise or the inventory worker can hang forever.
            const result = win.run('play');
            if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
              void Promise.resolve(result).catch((error) => {
                const message = error instanceof Error ? error.message : String(error);
                console.error('[Astrocade host harness] run("play") rejected:', message);
              });
            }
            return true;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error('[Astrocade host harness] run("play") threw:', message);
            return false;
          }
        })
        .catch(() => false);
      if (harnessTriggered) {
        await page.waitForTimeout(700);
        const refreshed = await findGameTargetFrame(page);
        gameFrame = refreshed.frame;
        initialProbe = refreshed.probe;
      }

      const initialState = await captureSurfaceState(page, gameFrame);
      screenshots.push(saveScreenshot('01 Initial Load', initialState.screenshotBuf));

      const hasRenderSurface =
        initialProbe.canvasHasVisuals ||
        initialProbe.interactiveCount > 0 ||
        initialProbe.visibleVisualCount > 0 ||
        initialProbe.domText.length > 0;
      blankRender = !hasRenderSurface;
      if (!hasRenderSurface) loadingResult = 'failed';

      steps.push({
        id: 'load',
        name: 'Game loads in Chromium runtime',
        passed: hasRenderSurface,
        status: hasRenderSurface ? 'passed' : 'failed',
        detail: initialProbe.hasCanvas && initialProbe.canvasHasVisuals
          ? `Rendered ${initialProbe.canvasCount} canvas surface(s) (${executionMode === 'genuine_browser_draft_preview' ? 'Astrocade private-draft preview' : executionMode === 'genuine_browser_hosted' ? 'published hosted URL' : 'pulled game bundle'}).`
          : initialProbe.hasCanvas && !initialProbe.canvasHasVisuals && !hasRenderSurface
            ? 'Canvas element exists but sampled pixels are blank or uniform; refusing to count it as a rendered game.'
            : hasRenderSurface
            ? `Loaded DOM game surface with ${initialProbe.interactiveCount} interactive element(s).`
            : 'Viewport rendered blank with no canvas, DOM text, or interactive controls.',
        durationMs: Date.now() - tLoadStart,
      });

      // Step 2: Start interaction (only click a start control or canvas if present)
      const tStartClick = Date.now();
      const errsBeforeStart = pageErrors.length + consoleErrors.length;
      const clickedStart = await tryClickFirstSelector(gameFrame, plan.startSelectors);
      // Canvas-only games draw their start affordance instead of exposing a DOM button.
      // Use instrumented canvas-text coordinates when source hints at a start stage, even if static event analysis misses a dynamic handler.
      const canvasStartHint = plan.discoveredControls.startControls.includes('start_button_or_stage');
      const canProbeCanvasStart = plan.discoveredControls.pointerSupported ||
        plan.discoveredControls.touchSupported || canvasStartHint;
      const canvasStartPoint = !clickedStart && canProbeCanvasStart
        ? await findCanvasLabelPoint(gameFrame, CANVAS_START_LABEL_PATTERN, { minYRatio: 0.35, maxYRatio: 0.98, preferBottom: true })
        : null;
      if (!clickedStart && canvasStartPoint) {
        await page.mouse.click(canvasStartPoint.x, canvasStartPoint.y);
      } else if (!clickedStart && initialProbe.canvasCenter && canProbeCanvasStart) {
        await page.mouse.click(initialProbe.canvasCenter.x, initialProbe.canvasCenter.y);
      }
      await page.waitForTimeout(450);

      let postStartState = await captureSurfaceState(page, gameFrame);
      if (!clickedStart && !canvasStartPoint && !hasVisualDiff(initialState, postStartState) && initialProbe.canvasRect && canProbeCanvasStart) {
        const box = initialProbe.canvasRect;
        for (const ry of [0.69, 0.72, 0.62]) {
          await page.mouse.click(Math.round(box.left + box.width * 0.5), Math.round(box.top + box.height * ry));
          await page.waitForTimeout(350);
          const candidate = await captureSurfaceState(page, gameFrame);
          if (hasVisualDiff(initialState, candidate)) {
            postStartState = candidate;
            break;
          }
        }
      }
      if (hasVisualDiff(initialState, postStartState)) {
        hadVisualChange = true;
      }

      screenshots.push(saveScreenshot('02 After Start', postStartState.screenshotBuf));

      const errsDuringStart = pageErrors.length + consoleErrors.length > errsBeforeStart;
      const startTransitionObserved = hasSemanticStateChange(initialState, postStartState);
      steps.push({
        id: 'start',
        name: 'Start interaction',
        passed: !errsDuringStart && startTransitionObserved,
        status: errsDuringStart ? 'failed' : startTransitionObserved ? 'passed' : 'inconclusive',
        detail: errsDuringStart
          ? 'Start interaction triggered a runtime error.'
          : startTransitionObserved
            ? clickedStart
              ? `Triggered identified start control (${clickedStart}) and observed a rendered state transition.`
              : 'Canvas start input produced an observable rendered state transition.'
            : 'Start input was dispatched, but no observable state transition was isolated; manual review is required.',
        durationMs: Date.now() - tStartClick,
      });

      // Step 3: Observe animation / motion over repeated captures before manual inputs
      // For watch-and-repeat memory games, start recording per-pane brightness samples immediately so pane #1 is not missed.
      const tMotion = Date.now();
      const postStartWatching = /WATCH THE GLOWING PANES/i.test(postStartState.probe.canvasText);
      const paneTimeline: Array<Array<{ text: string; x: number; y: number; luma: number }>> = [];

      const sampleGlowingPanes = async () => {
        const sample = await gameFrame
          .evaluate(() => {
            const canvases = Array.from(document.querySelectorAll('canvas'));
            const canvas = canvases.find((c) => {
              const r = c.getBoundingClientRect();
              return r.width > 20 && r.height > 20;
            });
            if (!canvas) return { watching: false, repeatReady: false, panes: [] as Array<{ text: string; x: number; y: number; luma: number }> };
            const win = window as unknown as {
              __qaCanvasContextTypes?: WeakMap<HTMLCanvasElement, string>;
              __qaCanvasTexts?: Map<
                string,
                { text: string; left: number; right: number; top: number; bottom: number; y: number; sizePx: number; canvasW: number; canvasH: number; ts: number }
              >;
            };
            // The sequence-memory probe only reads pixels from a game-owned 2D
            // canvas; never create a 2D context on an unknown/WebGL canvas.
            const ctx = win.__qaCanvasContextTypes?.get(canvas) === '2d'
              ? canvas.getContext('2d')
              : null;
            const rect = canvas.getBoundingClientRect();
            if (!ctx || !win.__qaCanvasTexts) {
              return { watching: false, repeatReady: false, panes: [] };
            }
            const now = Date.now();
            const fresh = Array.from(win.__qaCanvasTexts.values()).filter((e) => now - e.ts < 800);
            const watching = fresh.some((e) => /WATCH THE GLOWING PANES/i.test(e.text));
            const repeatReady = fresh.some((e) => /REPEAT THE PATTERN/i.test(e.text));
            const paneEntries = fresh.filter((e) =>
              /^(Ruby|Sun|Jade|Sapphire|Amethyst|Rose|Sky|Pearl|Amber)$/i.test(e.text)
            );
            const cw = canvas.width;
            const ch = canvas.height;
            const boxW = Math.max(24, Math.round(cw * 0.195));
            const boxH = Math.max(24, Math.round(ch * 0.11));
            const panes: Array<{ text: string; x: number; y: number; luma: number }> = [];

            for (const pe of paneEntries) {
              const cx = Math.round((pe.left + pe.right) / 2);
              const sx = Math.max(0, Math.min(cw - boxW, Math.round(cx - boxW / 2)));
              const sy = Math.max(0, Math.min(ch - boxH, Math.round(pe.y - ch * 0.115)));
              const data = ctx.getImageData(sx, sy, boxW, boxH).data;
              let sum = 0;
              const pxCount = data.length / 4;
              for (let k = 0; k < data.length; k += 4) {
                sum += data[k] * 0.299 + data[k + 1] * 0.587 + data[k + 2] * 0.114;
              }
              panes.push({
                text: pe.text,
                x: Math.round(rect.left + (cx / cw) * rect.width),
                y: Math.round(rect.top + ((pe.y - pe.sizePx * 1.6) / ch) * rect.height),
                luma: pxCount > 0 ? sum / pxCount : 0,
              });
            }
            return { watching, repeatReady, panes };
          })
          .catch(() => ({ watching: false, repeatReady: false, panes: [] as Array<{ text: string; x: number; y: number; luma: number }> }));
        const offset = await getFramePageOffset(gameFrame);
        return {
          ...sample,
          panes: sample.panes.map((pane) => ({
            ...pane,
            ...addFrameOffsetToPoint(pane, offset),
          })),
        };
      };

      if (postStartWatching) {
        for (let t = 0; t < 6; t++) {
          const snap = await sampleGlowingPanes();
          if (snap.panes.length > 0) paneTimeline.push(snap.panes);
          await page.waitForTimeout(75);
        }
      } else {
        await page.waitForTimeout(450);
      }

      let motionState = await captureSurfaceState(page, gameFrame);
      let motionObserved = hasVisualDiff(postStartState, motionState);
      if (!motionObserved && initialProbe.hasCanvas) {
        await page.waitForTimeout(350);
        motionState = await captureSurfaceState(page, gameFrame);
        motionObserved = hasVisualDiff(postStartState, motionState);
      }
      if (motionObserved) {
        hadVisualChange = true;
      }
      // Some canvas games intentionally render no pixels until the player starts.
      // Do not leave a false critical load failure behind when the start action or
      // first active frame proves that the same canvas becomes a real game surface.
      const renderedAfterStart =
        postStartState.probe.canvasHasVisuals ||
        postStartState.probe.interactiveCount > 0 ||
        postStartState.probe.visibleVisualCount > 0 ||
        postStartState.probe.domText.length > 0 ||
        motionObserved;
      if (blankRender && renderedAfterStart) {
        blankRender = false;
        loadingResult = 'loaded';
        const loadStep = steps.find((step) => step.id === 'load');
        if (loadStep) {
          loadStep.passed = true;
          loadStep.status = 'passed';
          loadStep.detail = 'The initial canvas was blank before start, but a rendered game surface was verified after the start interaction.';
        }
      }
      const watchPhaseActive = postStartWatching || /WATCH THE GLOWING PANES/i.test(motionState.probe.canvasText);
      const motionLoopExpected = sourceDeclaresContinuousAnimationLoop(filesMap) || watchPhaseActive;
      const motionNotApplicable = !initialProbe.hasCanvas || !motionLoopExpected;
      steps.push({
        id: 'motion_animation',
        name: plan.isSeasideSandcastle ? 'Moving sand block animation' : 'Active game loop / animation',
        passed: motionObserved || motionNotApplicable,
        status: motionNotApplicable
          ? 'not_applicable'
          : motionObserved
            ? 'passed'
            : 'inconclusive',
        detail: !initialProbe.hasCanvas
          ? 'DOM/turn-based game without a canvas animation loop.'
          : !motionLoopExpected
            ? 'No continuous animation loop or watch phase is declared; passive frame-change testing is not applicable to this event-driven game.'
            : motionObserved
              ? 'Repeated screenshot/canvas captures verified active rendering changes over time.'
              : 'No passive frame change detected across repeated captures prior to input (may wait on title screen or specific gesture).',
        durationMs: Date.now() - tMotion,
      });

      // Step 4: Execute adaptive pointer, touch, and keyboard inputs based on discovered controls
      const initialMetrics = extractNumericMetricsFromProbeText(postStartState.probe.domText, postStartState.probe.scoreText, postStartState.probe.canvasText);
      const scoreObservations: number[] = [];
      const recordScoreObservation = (state: CapturedState) => {
        const metrics = extractNumericMetricsFromProbeText(state.probe.domText, state.probe.scoreText, state.probe.canvasText);
        if (metrics.score !== null) scoreObservations.push(metrics.score);
      };
      if (initialMetrics.score !== null) scoreObservations.push(initialMetrics.score);
      let pointerChanged = false;
      let keyboardChanged = false;
      let pointerErrored = false;
      let keyboardErrored = false;
      let pointerDispatched = 0;
      let keyboardDispatched = 0;
      let lastState = motionState;

      const targetPoint = lastState.probe.canvasCenter ?? { x: 640, y: 360 };
      const tInputs = Date.now();

      if (watchPhaseActive) {
        // Finish observing the glowing pane sequence until REPEAT THE PATTERN becomes active
        for (let tick = 0; tick < 60; tick++) {
          const snap = await sampleGlowingPanes();
          if (snap.panes.length > 0) paneTimeline.push(snap.panes);
          if (snap.repeatReady || (!snap.watching && tick > 6)) {
            break;
          }
          await page.waitForTimeout(75);
        }

        // Compute each pane's resting minimum luma across the timeline and detect sequence peaks
        const minLuma = new Map<string, number>();
        for (const frame of paneTimeline) {
          for (const p of frame) {
            const prev = minLuma.get(p.text);
            if (prev === undefined || p.luma < prev) {
              minLuma.set(p.text, p.luma);
            }
          }
        }

        const observedPanes: Array<{ text: string; x: number; y: number }> = [];
        let lastActiveLabel: string | null = null;
        for (const frame of paneTimeline) {
          const ranked = frame
            .map((p) => ({
              ...p,
              delta: p.luma - (minLuma.get(p.text) ?? p.luma),
            }))
            .sort((a, b) => b.delta - a.delta);
          if (ranked.length >= 2 && ranked[0].delta > 8 && ranked[0].delta > ranked[1].delta + 4) {
            if (ranked[0].text !== lastActiveLabel) {
              observedPanes.push({ text: ranked[0].text, x: ranked[0].x, y: ranked[0].y });
              lastActiveLabel = ranked[0].text;
            }
          } else {
            lastActiveLabel = null;
          }
        }

        await page.waitForTimeout(160);
        for (const pane of observedPanes) {
          controlsTested.add('pointer');
          controlsTested.add('touch');
          pointerDispatched++;
          await page.mouse.click(pane.x, pane.y);
          await page.waitForTimeout(260);
          const nextState = await captureSurfaceState(page, gameFrame);
          recordScoreObservation(nextState);
          if (hasSemanticStateChange(lastState, nextState) || (!motionObserved && hasVisualDiff(lastState, nextState))) {
            pointerChanged = true;
            hadVisualChange = true;
          }
          lastState = nextState;
        }
        await page.waitForTimeout(350);
        lastState = await captureSurfaceState(page, gameFrame);
        recordScoreObservation(lastState);
      } else {
        for (const action of plan.gameplayInputs) {
          if (action.type === 'wait') {
            await page.waitForTimeout(action.delayMs);
          } else if (action.type === 'tap') {
            controlsTested.add('touch');
            pointerDispatched++;
            const errsBefore = pageErrors.length + consoleErrors.length;
            const actionPoint = resolveAdaptiveCanvasInputPoint(action, lastState.probe.canvasRect, targetPoint);
            await page.touchscreen.tap(actionPoint.x, actionPoint.y);
            await page.waitForTimeout(action.delayMs);
            const nextState = await captureSurfaceState(page, gameFrame);
            recordScoreObservation(nextState);
            if (pageErrors.length + consoleErrors.length > errsBefore) {
              pointerErrored = true;
              confirmedControlFailures.push({
                controlName: 'Touch tap',
                reason: 'Touch input triggered a runtime error in browser execution.',
                evidence: pageErrors[pageErrors.length - 1] || consoleErrors[consoleErrors.length - 1] || 'Runtime error',
              });
            }
            if (hasSemanticStateChange(lastState, nextState) || (!motionObserved && hasVisualDiff(lastState, nextState))) {
              pointerChanged = true;
              hadVisualChange = true;
            }
            lastState = nextState;
          } else if (action.type === 'click') {
            controlsTested.add('pointer');
            pointerDispatched++;
            const errsBefore = pageErrors.length + consoleErrors.length;
            const actionPoint = resolveAdaptiveCanvasInputPoint(action, lastState.probe.canvasRect, targetPoint);
            await page.mouse.click(actionPoint.x, actionPoint.y);
            await page.waitForTimeout(action.delayMs);
            const nextState = await captureSurfaceState(page, gameFrame);
            recordScoreObservation(nextState);
            if (pageErrors.length + consoleErrors.length > errsBefore) {
              pointerErrored = true;
              confirmedControlFailures.push({
                controlName: 'Pointer click',
                reason: 'Pointer click triggered a runtime error in browser execution.',
                evidence: pageErrors[pageErrors.length - 1] || consoleErrors[consoleErrors.length - 1] || 'Runtime error',
              });
            }
            if (hasSemanticStateChange(lastState, nextState) || (!motionObserved && hasVisualDiff(lastState, nextState))) {
              pointerChanged = true;
              hadVisualChange = true;
            }
            lastState = nextState;
          } else if (action.type === 'drag' && lastState.probe.canvasRect) {
            controlsTested.add('pointer');
            pointerDispatched++;
            const rect = lastState.probe.canvasRect;
            const fromX = Math.round(rect.left + rect.width * (action.fromXRatio ?? 0.4));
            const fromY = Math.round(rect.top + rect.height * (action.fromYRatio ?? 0.5));
            const toX = Math.round(rect.left + rect.width * (action.toXRatio ?? 0.65));
            const toY = Math.round(rect.top + rect.height * (action.toYRatio ?? 0.5));
            const errsBefore = pageErrors.length + consoleErrors.length;
            await page.mouse.move(fromX, fromY);
            await page.mouse.down();
            await page.mouse.move(toX, toY, { steps: 6 });
            await page.mouse.up();
            await page.waitForTimeout(action.delayMs);
            const nextState = await captureSurfaceState(page, gameFrame);
            recordScoreObservation(nextState);
            if (pageErrors.length + consoleErrors.length > errsBefore) {
              pointerErrored = true;
              confirmedControlFailures.push({ controlName: 'Pointer drag', reason: 'Source-identified drag input triggered a runtime error.', evidence: pageErrors[pageErrors.length - 1] || consoleErrors[consoleErrors.length - 1] || 'Runtime error' });
            }
            if (hasSemanticStateChange(lastState, nextState) || (!motionObserved && hasVisualDiff(lastState, nextState))) {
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
            recordScoreObservation(nextState);
            if (pageErrors.length + consoleErrors.length > errsBefore) {
              keyboardErrored = true;
              confirmedControlFailures.push({
                controlName: `Keyboard (${action.key})`,
                reason: `Pressing ${action.key} triggered a runtime error in browser execution.`,
                evidence: pageErrors[pageErrors.length - 1] || consoleErrors[consoleErrors.length - 1] || 'Runtime error',
              });
            }
            if (hasSemanticStateChange(lastState, nextState) || (!motionObserved && hasVisualDiff(lastState, nextState))) {
              keyboardChanged = true;
              hadVisualChange = true;
            }
            lastState = nextState;
          }
        }
      }

      // DOM-driven games often expose real action buttons outside the canvas.
      // Probe only buttons whose click handlers were found in the game's source;
      // clicking the viewport center is not evidence that these controls work.
      for (const selector of plan.domActionSelectors) {
        let matchingCount = 0;
        try {
          matchingCount = Math.min(await gameFrame.locator(selector).count(), 4);
        } catch {
          matchingCount = 0;
        }
        for (let index = 0; index < matchingCount; index++) {
          const control = gameFrame.locator(selector).nth(index);
          const errsBeforeDomAction = pageErrors.length + consoleErrors.length;
          try {
            if (!(await control.isVisible())) continue;
            await control.click({ timeout: 2000 });
          } catch {
            continue;
          }
          controlsTested.add('pointer');
          pointerDispatched++;
          await page.waitForTimeout(350);
          const nextState = await captureSurfaceState(page, gameFrame);
          recordScoreObservation(nextState);
          if (pageErrors.length + consoleErrors.length > errsBeforeDomAction) {
            pointerErrored = true;
            confirmedControlFailures.push({
              controlName: `DOM action control (${selector}, item ${index + 1})`,
              reason: 'Source-identified DOM action control triggered a runtime error.',
              evidence: pageErrors[pageErrors.length - 1] || consoleErrors[consoleErrors.length - 1] || 'Runtime error',
            });
          }
          if (hasSemanticStateChange(lastState, nextState) || (!motionObserved && hasVisualDiff(lastState, nextState))) {
            pointerChanged = true;
            hadVisualChange = true;
          }
          lastState = nextState;
        }
      }

      const autoRunningHudObserved = motionObserved && initialMetrics.score !== null && (
        plan.discoveredControls.pointerSupported ||
        plan.discoveredControls.touchSupported ||
        plan.discoveredControls.actionKeys.length > 0 ||
        plan.domActionSelectors.length > 0
      );
      realGameplayExecuted = startTransitionObserved || autoRunningHudObserved || ((pointerChanged || keyboardChanged) && (plan.discoveredControls.pointerSupported || plan.discoveredControls.touchSupported || plan.discoveredControls.actionKeys.length > 0));
      if (!pointerChanged && !pointerErrored && (plan.discoveredControls.pointerSupported || plan.discoveredControls.touchSupported) && lastState.probe.canvasRect) {
        const box = lastState.probe.canvasRect;
        const zoneProbes: Array<[number, number]> = [
          [0.32, 0.86],
          [0.68, 0.86],
          [0.28, 0.68],
          [0.72, 0.68],
          [0.5, 0.45],
        ];
        for (const [rx, ry] of zoneProbes) {
          const px = Math.round(box.left + box.width * rx);
          const py = Math.round(box.top + box.height * ry);
          await page.mouse.click(px, py);
          await page.waitForTimeout(250);
          const probedState = await captureSurfaceState(page, gameFrame);
          recordScoreObservation(probedState);
          if (hasSemanticStateChange(lastState, probedState) || (!motionObserved && hasVisualDiff(lastState, probedState))) {
            pointerChanged = true;
            hadVisualChange = true;
            lastState = probedState;
            break;
          }
          lastState = probedState;
        }
      }

      // Smart canvas-aware objective & scoring probe (read-only UI coordinate clicks)
      const beforeObjectiveMetrics = extractNumericMetricsFromProbeText(lastState.probe.domText, lastState.probe.scoreText, lastState.probe.canvasText);
      if (
        (beforeObjectiveMetrics.score === null || beforeObjectiveMetrics.score === initialMetrics.score) &&
        lastState.probe.canvasText
      ) {
        const ct = lastState.probe.canvasText;
        // Pattern A: "DECORATE WITH: | <ICON> | <TARGET>" -> click matching option button below
        const decorateMatch = ct.match(/DECORATE WITH:[\s\S]{0,80}?\b(SUN|FLOWER|RIBBON|STAR)\b/i);
        if (decorateMatch) {
          const targetWord = decorateMatch[1].toUpperCase();
          const btnPt = await findCanvasLabelPoint(gameFrame, targetWord, { minYRatio: 0.55, maxYRatio: 0.92 });
          if (btnPt) {
            await page.mouse.click(btnPt.x, btnPt.y);
            await page.waitForTimeout(400);
            lastState = await captureSurfaceState(page, gameFrame);
            recordScoreObservation(lastState);
            pointerChanged = true;
            hadVisualChange = true;
          }
        } else if (/SWING!/i.test(ct)) {
          // Pattern C: Timing court game -> move & swing across shuttle approach
          const swingPt = await findCanvasLabelPoint(gameFrame, /^SWING!$/i, { minYRatio: 0.7 });
          const leftPt = await findCanvasLabelPoint(gameFrame, /LEFT/i, { minYRatio: 0.7 });
          const rightPt = await findCanvasLabelPoint(gameFrame, /RIGHT/i, { minYRatio: 0.7 });
          if (leftPt) {
            await page.mouse.click(leftPt.x, leftPt.y);
            await page.waitForTimeout(250);
          }
          if (rightPt) {
            await page.mouse.click(rightPt.x, rightPt.y);
            await page.waitForTimeout(250);
          }
          if (swingPt) {
            for (let s = 0; s < 4; s++) {
              await page.mouse.click(swingPt.x, swingPt.y);
              await page.waitForTimeout(380);
              const swingState = await captureSurfaceState(page, gameFrame);
              recordScoreObservation(swingState);
            }
            lastState = await captureSurfaceState(page, gameFrame);
            pointerChanged = true;
            hadVisualChange = true;
          }
        }
      }

      screenshots.push(saveScreenshot('03 Active Gameplay', lastState.screenshotBuf));

      const postGameplayMetrics = extractNumericMetricsFromProbeText(lastState.probe.domText, lastState.probe.scoreText, lastState.probe.canvasText);
      if (postGameplayMetrics.score !== null) scoreObservations.push(postGameplayMetrics.score);
      const scoreHudDetected =
        initialMetrics.score !== null ||
        postGameplayMetrics.score !== null ||
        plan.discoveredControls.scoreIndicators.length > 0;

      scoreChanged = hasObservedScoreIncrease(initialMetrics.score, scoreObservations);
      const bestObservedScore = scoreObservations.length > 0
        ? Math.max(...scoreObservations)
        : postGameplayMetrics.score;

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
            : `Dispatched ${pointerDispatched} pointer/touch input(s) without runtime errors, but no isolated state delta was observed; this is inconclusive, not proof of a broken control.`,
        evidence: `pointer_inputs_dispatched=${pointerDispatched}; pointer_state_changed=${pointerChanged}; pointer_runtime_error=${pointerErrored}; visual_change_before_input=${motionObserved}`,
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
              : `Dispatched ${keyboardDispatched} keyboard input(s) without runtime errors, but no isolated state delta was observed; this is inconclusive, not proof of a broken control.`,
        evidence: `keyboard_inputs_dispatched=${keyboardDispatched}; keyboard_state_changed=${keyboardChanged}; keyboard_runtime_error=${keyboardErrored}; declared_keys=${plan.discoveredControls.actionKeys.join(',')}`,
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
            ? `Verified score progression from ${initialMetrics.score ?? 0} to ${bestObservedScore}.`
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

      // Step 5: Pause & Resume test - ONLY if a pause control exists in DOM, canvas, or source
      const tPause = Date.now();
      const pauseBtn = await tryClickFirstSelector(gameFrame, plan.pauseSelectors);
      const canvasPausePt = !pauseBtn ? await findCanvasLabelPoint(gameFrame, /^PAUSE$/i) : null;
      const hasDeclaredPauseKey = plan.pauseKeys.length > 0;

      if (!pauseBtn && !canvasPausePt && !hasDeclaredPauseKey) {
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
        let pauseMethod = pauseBtn || '';
        if (!pauseBtn) {
          if (canvasPausePt) {
            await page.mouse.click(canvasPausePt.x, canvasPausePt.y);
            pauseMethod = 'Canvas PAUSE button';
          } else if (hasDeclaredPauseKey) {
            await page.keyboard.press(plan.pauseKeys[0]);
            pauseMethod = plan.pauseKeys[0];
          }
        }
        await page.waitForTimeout(300);
        let pausedState = await captureSurfaceState(page, gameFrame);
        let pauseLabelSeen = extractNumericMetricsFromProbeText(pausedState.probe.domText, pausedState.probe.scoreText, pausedState.probe.canvasText).hasPauseLabel;

        // If canvas PAUSE click didn't show PAUSED, fallback to KeyP if declared
        if (!pauseBtn && !pauseLabelSeen && canvasPausePt && hasDeclaredPauseKey) {
          await page.keyboard.press(plan.pauseKeys[0]);
          await page.waitForTimeout(300);
          pausedState = await captureSurfaceState(page, gameFrame);
          pauseLabelSeen = extractNumericMetricsFromProbeText(pausedState.probe.domText, pausedState.probe.scoreText, pausedState.probe.canvasText).hasPauseLabel;
          if (pauseLabelSeen) pauseMethod = plan.pauseKeys[0];
        }

        const pauseDetected = pauseLabelSeen || hasVisualDiff(lastState, pausedState);

        const resumeBtn = await tryClickFirstSelector(gameFrame, plan.resumeSelectors);
        let resumeMethod = resumeBtn || '';
        if (!resumeBtn) {
          const canvasResumePt = await findCanvasLabelPoint(gameFrame, /^(RESUME|CONTINUE|UNPAUSE)$/i);
          if (canvasResumePt) {
            await page.mouse.click(canvasResumePt.x, canvasResumePt.y);
            resumeMethod = 'Canvas RESUME button';
          } else if (pauseMethod === 'Canvas PAUSE button' && canvasPausePt) {
            await page.mouse.click(canvasPausePt.x, canvasPausePt.y);
            resumeMethod = 'Canvas PAUSE toggle';
          } else if (hasDeclaredPauseKey) {
            await page.keyboard.press(plan.pauseKeys[0]);
            resumeMethod = plan.pauseKeys[0];
          }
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
              ? `Verified identified pause (${pauseMethod}) and resume (${resumeMethod || pauseMethod}) controls${pauseLabelSeen ? ' (PAUSED overlay confirmed)' : ''}.`
              : `Tested pause control (${pauseMethod}), but pause overlay state could not be isolated.`,
          durationMs: Date.now() - tPause,
        });
      }

      // Step 6: Restart test - ONLY if a restart control exists in DOM, canvas, or source
      const tRestart = Date.now();
      const preRestartState = await captureSurfaceState(page, gameFrame);
      const restartBtn = await tryClickFirstSelector(gameFrame, plan.restartSelectors);
      const canvasRestartPt = !restartBtn
        ? await findCanvasLabelPoint(gameFrame, /^(RESTART|PLAY AGAIN|RETRY)$/i)
        : null;
      const hasDeclaredRestartKey = plan.restartKeys.length > 0;

      if (!restartBtn && !canvasRestartPt && !hasDeclaredRestartKey) {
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
        let restartMethod = restartBtn || '';
        if (!restartBtn) {
          if (canvasRestartPt) {
            await page.mouse.click(canvasRestartPt.x, canvasRestartPt.y);
            restartMethod = 'Canvas RESTART button';
          } else if (hasDeclaredRestartKey) {
            await page.keyboard.press(plan.restartKeys[0]);
            restartMethod = plan.restartKeys[0];
          }
        }
        await page.waitForTimeout(350);
        const postRestartState = await captureSurfaceState(page, gameFrame);
        screenshots.push(saveScreenshot('04 Post Controls', postRestartState.screenshotBuf));

        const errsAfterRestart = pageErrors.length + consoleErrors.length > errsBeforeRestart;
        const restartObserved = hasVisualDiff(preRestartState, postRestartState);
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
              ? `Verified identified restart control (${restartMethod}).`
              : `Tested restart control (${restartMethod}), but reset delta could not be isolated.`,
          durationMs: Date.now() - tRestart,
        });
      }

      // Step 6b: Canvas HUD & title text overlap/occlusion check
      const hudOverlaps = Array.from(
        new Set([
          ...initialState.probe.canvasOverlaps,
          ...postStartState.probe.canvasOverlaps,
          ...lastState.probe.canvasOverlaps,
        ])
      );
      if (hudOverlaps.length > 0) {
        steps.push({
          id: 'hud_layout',
          name: 'HUD & canvas text layout overlap check',
          passed: false,
          status: 'failed',
          detail: `Detected overlapping canvas text labels: ${hudOverlaps.join('; ')}`,
          evidence: hudOverlaps.join('; '),
          durationMs: 25,
        });
      } else if (initialProbe.hasCanvas) {
        steps.push({
          id: 'hud_layout',
          name: 'HUD & canvas text layout overlap check',
          passed: true,
          status: 'passed',
          detail: 'No overlapping canvas HUD text labels detected.',
          durationMs: 25,
        });
      }

      // Step 7: Mobile portrait viewport check (390x844, touch enabled)
      const tMobile = Date.now();
      let mobileContext: Awaited<ReturnType<Browser['newContext']>> | null = null;
      try {
        const targetMobileUrl = executionMode === 'genuine_browser_draft_preview' && draftPlayUrl ? draftPlayUrl : executionMode === 'genuine_browser_hosted' && playableUrl ? playableUrl : sandboxUrl;
        if (targetMobileUrl) {
          mobileContext = await browser.newContext({
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            isMobile: true,
          });
          // Mobile runs use a separate BrowserContext, so install the same
          // Astrocade runtime globals and non-invasive canvas context tracker.
          await mobileContext.addInitScript(
            ({ config, assets }: {
              config?: Record<string, unknown>;
              assets?: Record<string, unknown>;
            }) => {
              const win = window as unknown as {
                gameConfig?: Record<string, unknown>;
                mode?: 'edit' | 'play';
                __qaGameParameters?: unknown;
                lib?: {
                  getAsset?: (name: string) => unknown;
                  log?: (...args: unknown[]) => void;
                  showGameParameters?: (options: unknown) => void;
                  shouldUseTouchControls?: () => boolean;
                  [key: string]: unknown;
                };
              };
              if (!win.gameConfig && config) win.gameConfig = config;
              if (!win.gameConfig) win.gameConfig = {};
              if (!win.mode) win.mode = 'play';
              const lib = win.lib && typeof win.lib === 'object' ? win.lib : {};
              if (typeof lib.getAsset !== 'function') lib.getAsset = (name: string) => assets?.[name] ?? null;
              if (typeof lib.log !== 'function') lib.log = (...args: unknown[]) => console.info('[Astrocade lib]', ...args);
              // Mirror the same documented host APIs in the mobile context.
              if (typeof lib.showGameParameters !== 'function') {
                lib.showGameParameters = (options: unknown) => {
                  win.__qaGameParameters = options;
                };
              }
              if (typeof lib.shouldUseTouchControls !== 'function') {
                lib.shouldUseTouchControls = () => {
                  try {
                    return window.matchMedia('(pointer: coarse)').matches ||
                      !window.matchMedia('(hover: hover)').matches;
                  } catch {
                    return false;
                  }
                };
              }
              win.lib = lib;
            },
            { config: gameConfig, assets: assetMap }
          );
          await mobileContext.addInitScript(() => {
            const win = window as unknown as { __qaCanvasContextTypes?: WeakMap<HTMLCanvasElement, string> };
            const contextTypes = new WeakMap<HTMLCanvasElement, string>();
            win.__qaCanvasContextTypes = contextTypes;
            const proto = HTMLCanvasElement.prototype as unknown as {
              getContext: (type: string, ...args: unknown[]) => RenderingContext | null;
              __qaContextTrackingPatched?: boolean;
            };
            if (!proto.__qaContextTrackingPatched) {
              const originalGetContext = proto.getContext;
              proto.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
                const context = originalGetContext.call(this, type, ...args);
                if (context) contextTypes.set(this, String(type).toLowerCase());
                return context;
              };
              proto.__qaContextTrackingPatched = true;
            }
          });
          // Use a plain script string so the bundler cannot inject helper references
          // (such as __name) into Playwright's serialized init script.
          await mobileContext.addInitScript(String.raw`(() => {
            const win = window;
            const textMap = new Map();
            win.__qaCanvasTexts = textMap;
            const proto = CanvasRenderingContext2D.prototype;
            const record = (context, text, x, y) => {
              try {
                const value = String(text ?? '').trim();
                if (!value) return;
                const metrics = context.measureText(value);
                const width = metrics.width;
                const align = context.textAlign || 'start';
                const left = align === 'center' ? x - width / 2 : align === 'right' || align === 'end' ? x - width : x;
                const fontSize = Number.parseFloat(context.font.match(/(\d+(?:\.\d+)?)px/)?.[1] || '16');
                const ascent = metrics.actualBoundingBoxAscent || fontSize * 0.8;
                const descent = metrics.actualBoundingBoxDescent || fontSize * 0.2;
                const key = Math.round(x / 8) + ':' + Math.round(y / 8) + ':' + value;
                textMap.set(key, { text: value, left, right: left + width, top: y - ascent, bottom: y + descent, y, sizePx: fontSize, canvasW: context.canvas.width, canvasH: context.canvas.height, ts: Date.now() });
              } catch {}
            };
            if (!proto.__qaCanvasTextProbePatched) {
              const originalFillText = proto.fillText;
              const originalStrokeText = proto.strokeText;
              proto.fillText = function(text, x, y, maxWidth) {
                record(this, text, x, y);
                if (maxWidth === undefined) return originalFillText.call(this, text, x, y);
                return originalFillText.call(this, text, x, y, maxWidth);
              };
              proto.strokeText = function(text, x, y, maxWidth) {
                record(this, text, x, y);
                if (maxWidth === undefined) return originalStrokeText.call(this, text, x, y);
                return originalStrokeText.call(this, text, x, y, maxWidth);
              };
              proto.__qaCanvasTextProbePatched = true;
            }
          })();`);

          const mobilePage = await mobileContext.newPage();
          const mobileErrors: string[] = [];
          mobilePage.on('pageerror', (err) => {
            mobileErrors.push(sanitizeDiagnosticText(err.message || String(err)));
          });
          mobilePage.on('console', (msg) => {
            if (msg.type() === 'error') {
              const text = sanitizeDiagnosticText(msg.text());
              if (!isNonGameConsoleNoise(text)) {
                mobileErrors.push(text);
              }
            }
          });
          await mobilePage.goto(targetMobileUrl, { waitUntil: 'domcontentloaded', timeout: 8000 });
          await mobilePage.waitForTimeout(500);
          await mobilePage
            .evaluate(() => {
              const win = window as unknown as { run?: (mode: string) => unknown };
              if (typeof win.run !== 'function') return false;
              try {
                const result = win.run('play');
                if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
                  void Promise.resolve(result).catch((error) => {
                    const message = error instanceof Error ? error.message : String(error);
                    console.error('[Astrocade host harness] run("play") rejected:', message);
                  });
                }
                return true;
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                console.error('[Astrocade host harness] run("play") threw:', message);
                return false;
              }
            })
            .catch(() => false);
          await mobilePage.waitForTimeout(500);

          let mobileTarget = await findGameTargetFrame(mobilePage);
          const mobileClickedStart = await tryClickFirstSelector(mobileTarget.frame, plan.startSelectors);
          const mobileCanvasStartPoint = !mobileClickedStart
            ? await findCanvasLabelPoint(mobileTarget.frame, CANVAS_START_LABEL_PATTERN, { minYRatio: 0.35, maxYRatio: 0.98, preferBottom: true })
            : null;
          if (!mobileClickedStart && mobileCanvasStartPoint) {
            await mobilePage.touchscreen.tap(mobileCanvasStartPoint.x, mobileCanvasStartPoint.y);
          }
          await mobilePage.waitForTimeout(300);
          mobileTarget = await findGameTargetFrame(mobilePage);
          const mobileBaselineState = await captureSurfaceState(mobilePage, mobileTarget.frame);
          await mobilePage.waitForTimeout(250);
          const mobileBeforeState = await captureSurfaceState(mobilePage, mobileTarget.frame);
          const mobileMotionObserved = hasVisualDiff(mobileBaselineState, mobileBeforeState);
          let mobileInputObserved = false;
          let mobileLastState = mobileBeforeState;

          // Prefer actual visible controls on mobile. A fixed pair of canvas taps
          // can miss a game's hit regions and incorrectly label working controls inconclusive.
          const mobileButtons = await mobileTarget.frame.locator('button:visible, [role="button"]:visible').all().catch(() => []);
          for (const control of mobileButtons.slice(0, 4)) {
            const bounds = await control.boundingBox().catch(() => null);
            if (!bounds || bounds.width < 2 || bounds.height < 2) continue;
            await mobilePage.touchscreen.tap(
              Math.round(bounds.x + bounds.width / 2),
              Math.round(bounds.y + bounds.height / 2)
            ).catch(() => undefined);
            await mobilePage.waitForTimeout(300);
            const nextState = await captureSurfaceState(mobilePage, mobileTarget.frame);
            if (hasSemanticStateChange(mobileLastState, nextState) || (!mobileMotionObserved && hasVisualDiff(mobileLastState, nextState))) {
              mobileInputObserved = true;
              hadVisualChange = true;
            }
            mobileLastState = nextState;
            if (mobileInputObserved) break;
          }

          // Only probe canvas touch when source inspection found pointer/touch support.
          if (!mobileInputObserved && mobileTarget.probe.canvasRect && plan.discoveredControls.touchSupported) {
            const mb = mobileTarget.probe.canvasRect;
            const candidates = [
              [0.5, 0.5],
              [0.5, 0.69],
              [0.68, 0.86],
              [0.32, 0.72],
            ];
            for (const [xRatio, yRatio] of candidates) {
              await mobilePage.touchscreen.tap(
                Math.round(mb.left + mb.width * xRatio),
                Math.round(mb.top + mb.height * yRatio)
              );
              await mobilePage.waitForTimeout(350);
              const nextState = await captureSurfaceState(mobilePage, mobileTarget.frame);
              if (hasSemanticStateChange(mobileLastState, nextState) || (!mobileMotionObserved && hasVisualDiff(mobileLastState, nextState))) {
                mobileInputObserved = true;
                hadVisualChange = true;
                mobileLastState = nextState;
                break;
              }
              mobileLastState = nextState;
            }
          }
          const mobileAfterState = await captureSurfaceState(mobilePage, mobileTarget.frame);
          mobileInputObserved = mobileInputObserved || hasSemanticStateChange(mobileBeforeState, mobileAfterState) || (!mobileMotionObserved && hasVisualDiff(mobileBeforeState, mobileAfterState));
          const mobileAfterShot = await mobilePage.screenshot({ type: 'png' });
          screenshots.push(saveScreenshot('05 Mobile Portrait', mobileAfterShot));
          const mobileOverflow = await mobilePage
            .evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 4)
            .catch(() => false);

          for (const me of mobileErrors) {
            pageErrors.push(`Mobile viewport error: ${me}`);
          }
          const mobileHasSurface = mobileTarget.probe.hasCanvas || mobileTarget.probe.interactiveCount > 0 || mobileTarget.probe.visibleVisualCount > 0;
          const mobileOk = mobileErrors.length === 0 && mobileHasSurface && mobileInputObserved;
          // A successful touch interaction in the mobile viewport is direct
          // evidence of real gameplay, even if the desktop probe missed it.
          if (mobileOk) realGameplayExecuted = true;
          steps.push({
            id: 'mobile_controls',
            name: 'Mobile portrait viewport & touch controls',
            passed: mobileOk,
            status: mobileErrors.length > 0 || !mobileHasSurface ? 'failed' : mobileInputObserved ? 'passed' : 'inconclusive',
            detail: mobileErrors.length > 0
              ? `Mobile viewport runtime errors: ${mobileErrors.join('; ')}.`
              : !mobileHasSurface
                ? 'Mobile viewport has no rendered game surface.'
                : mobileInputObserved
                  ? `390x844 touch input produced an observable game-state/render change${mobileOverflow ? ' (minor horizontal overflow noted)' : ' with no horizontal overflow'}.`
                  : 'Touch taps were dispatched, but no observable game-state/render change was isolated; manual review is required.',
            durationMs: Date.now() - tMobile,
          });
        }
      } catch (mobileErr) {
        const mMsg = sanitizeDiagnosticText(mobileErr instanceof Error ? mobileErr.message : String(mobileErr));
        steps.push({
          id: 'mobile_controls',
          name: 'Mobile portrait viewport & touch controls',
          passed: false,
          status: 'inconclusive',
          detail: `Mobile viewport check could not complete: ${mMsg}`,
          durationMs: Date.now() - tMobile,
        });
      } finally {
        if (mobileContext) {
          await mobileContext.close().catch(() => undefined);
        }
      }

      // Step 8: Runtime error summary step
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
    } else {
      // Agent Chrome already played the exact owner-only preview. Do not launch a second browser.
      loadingResult = 'loaded';
      realGameplayExecuted = true;
      privateDraftPreviewLoaded = true;
      executionMode = 'agent_chrome_live_gameplay';
      hadVisualChange = true;
      steps.push({
        id: 'agent_chrome_live_gameplay',
        name: 'Agent Chrome live private-preview gameplay',
        passed: true,
        status: 'passed',
        detail: 'Agent Chrome clicked Start/Play, sent three gameplay inputs, and observed a changed game frame in the owner-only private preview.',
        evidence: (agentChromeInspection?.gameplayInputsSent || []).join(', '),
        durationMs: 0,
      });
    }

  } catch (err) {
    const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
    if (!infrastructureFailure) {
      pageErrors.push(`Browser runner exception: ${msg}`);
    }
    loadingResult = 'failed';
  } finally {
    if (context) {
      await context.close().catch(() => undefined);
    }
    if (sandbox) {
      sandbox.cleanup();
    }
  }

  // Isolated source-bundle checks are not live gameplay of the private preview.
  if (executionMode === 'genuine_browser_bundle') {
    realGameplayExecuted = false;
  }

  const evaluated = evaluateGameQaOutcome({
    loaded: loadingResult === 'loaded',
    infrastructureFailure,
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
  const bugs = evaluated.bugs;
  const reviewReasons = [...evaluated.reviewReasons];
  let finalStatus = evaluated.finalStatus;
  const privatePreviewUnavailableToCi = isPrivateDraftPreviewUnavailableToIsolatedCi(
    Boolean(game.isPrivateDraft),
    privateDraftPreviewLoaded,
    executionMode,
    loadingResult === 'loaded' && executionMode === 'genuine_browser_bundle'
  );
  if (game.isPrivateDraft && !privateDraftPreviewLoaded && !privatePreviewUnavailableToCi) {
    reviewReasons.push(
      draftPlayUrl
        ? 'The owner-only private-draft preview could not be opened and the source-bundle browser test did not complete. The published game URL was not used.'
        : 'pull_game did not provide an owner-only draft_play_url and the source-bundle browser test did not complete. The published game URL was not used.'
    );
    if (finalStatus === 'PASS') finalStatus = 'NEEDS_REVIEW';
  } else if (privatePreviewUnavailableToCi) {
    steps.push({
      id: 'private_draft_preview_access',
      name: 'Owner-only private-draft preview access',
      passed: true,
      status: 'not_applicable',
      detail: 'The private preview was unavailable to isolated CI. The pulled private-draft source bundle received limited Chromium diagnostics only; this is not live-preview gameplay evidence, and no published URL was used.',
      durationMs: 0,
    });
  }

  return {
    gameId: game.id,
    title: game.title,
    isPrivateDraft: Boolean(game.isPrivateDraft),
    publishedStatus: game.publishedStatus,
    draftStatus: game.draftStatus,
    playableUrl,
    gameCategory: plan.gameCategory,
    executionMode,
    agentChromeInspection,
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

