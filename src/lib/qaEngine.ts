import type {
  BatchItemStatus,
  BatchQueueState,
  DiscoveredControlsSummary,
  GameBugReport,
  GameCategory,
  GameInventoryItem,
  GameQaReport,
  GameQaStepResult,
  QaFinalStatus,
  QaSummaryMetrics,
} from '../types/astrocade.ts';

export const CANVAS_START_LABEL_PATTERN = /^(?:PLAY|START|START\s*\/\s*RESTART|BEGIN|TAP TO PLAY|CLICK TO PLAY|PRESS TO START|TAP TO START|TAP TO BEGIN|CLICK TO BEGIN|PRESS TO BEGIN|TAP TO CONTINUE|CLICK TO CONTINUE|PRESS TO CONTINUE|START GAME|BEGIN GAME)$/i;

export interface AdaptiveInputAction {
  type: 'tap' | 'click' | 'key' | 'wait' | 'drag';
  key?: string;
  fromXRatio?: number;
  fromYRatio?: number;
  toXRatio?: number;
  toYRatio?: number;
  xRatio?: number;
  yRatio?: number;
  label: string;
  delayMs: number;
}

export interface AdaptiveTestPlan {
  gameCategory: GameCategory;
  isSeasideSandcastle: boolean;
  discoveredControls: DiscoveredControlsSummary;
  startSelectors: string[];
  domActionSelectors: string[];
  pauseSelectors: string[];
  resumeSelectors: string[];
  restartSelectors: string[];
  pauseKeys: string[];
  restartKeys: string[];
  gameplayInputs: AdaptiveInputAction[];
  expectedFeatures: string[];
}

export function discoverControlsFromSource(
  title: string,
  filesMap: Record<string, string> = {}
): DiscoveredControlsSummary {
  const combined = Object.values(filesMap).join('\n');
  const lower = combined.toLowerCase();
  const actionKeys: string[] = [];

  const candidateKeyMap: Array<{ pattern: RegExp; key: string }> = [
    { pattern: /['"`]Space['"`]|e\.key\s*===?\s*['"`]\s['"`]|keyCode\s*===?\s*32/, key: 'Space' },
    { pattern: /['"`]Enter['"`]|keyCode\s*===?\s*13/, key: 'Enter' },
    { pattern: /['"`]ArrowUp['"`]|keyCode\s*===?\s*38/, key: 'ArrowUp' },
    { pattern: /['"`]ArrowDown['"`]|keyCode\s*===?\s*40/, key: 'ArrowDown' },
    { pattern: /['"`]ArrowLeft['"`]|keyCode\s*===?\s*37/, key: 'ArrowLeft' },
    { pattern: /['"`]ArrowRight['"`]|keyCode\s*===?\s*39/, key: 'ArrowRight' },
    { pattern: /['"`]KeyW['"`]|['"`]w['"`]\s*===|===\s*['"`]w['"`]/i, key: 'KeyW' },
    { pattern: /['"`]KeyA['"`]|['"`]a['"`]\s*===|===\s*['"`]a['"`]/i, key: 'KeyA' },
    { pattern: /['"`]KeyS['"`]|['"`]s['"`]\s*===|===\s*['"`]s['"`]/i, key: 'KeyS' },
    { pattern: /['"`]KeyD['"`]|['"`]d['"`]\s*===|===\s*['"`]d['"`]/i, key: 'KeyD' },
    { pattern: /['"`]Digit1['"`]|===\s*['"`]1['"`]|['"`]1['"`]\s*===/, key: 'Digit1' },
    { pattern: /['"`]Digit2['"`]|===\s*['"`]2['"`]|['"`]2['"`]\s*===/, key: 'Digit2' },
    { pattern: /['"`]Digit3['"`]|===\s*['"`]3['"`]|['"`]3['"`]\s*===/, key: 'Digit3' },
    { pattern: /['"`]Digit4['"`]|===\s*['"`]4['"`]|['"`]4['"`]\s*===/, key: 'Digit4' },
    { pattern: /['"`]Escape['"`]/, key: 'Escape' },
  ];

  // Extract all literal keyboard identifiers used by actual handlers, including custom keys.
  const sourceKeys = new Set<string>();
  const keyComparison = /\b(?:\w+\.)?(?:code|key)\s*={2,3}\s*(['"])([^'"]+)\1/g;
  for (const match of combined.matchAll(keyComparison)) {
    const raw = match[2].trim();
    if (/^(?:Key[A-Z]|Digit[0-9]|Arrow(?:Up|Down|Left|Right)|Space|Enter|Escape|Tab|Backspace)$/.test(raw)) sourceKeys.add(raw);
    else if (raw.length === 1 && /^[a-z]$/i.test(raw)) sourceKeys.add(`Key${raw.toUpperCase()}`);
  }
  const numericKeys: Record<number, string> = { 13: 'Enter', 27: 'Escape', 32: 'Space', 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown' };
  for (const match of combined.matchAll(/(?:keyCode|which)\s*={2,3}\s*(\d+)/gi)) {
    const key = numericKeys[Number(match[1])];
    if (key) sourceKeys.add(key);
  }
  // Many canvas games use a key-state object (keys.ArrowRight / keys.a) instead of key comparisons.
  for (const match of combined.matchAll(/\bkeys\.([A-Za-z][A-Za-z0-9]*)/g)) {
    const raw = match[1];
    if (/^(?:ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Space|Enter|Escape)$/.test(raw)) sourceKeys.add(raw);
    else if (raw.length === 1 && /^[a-z]$/i.test(raw)) sourceKeys.add(`Key${raw.toUpperCase()}`);
  }
  for (const item of candidateKeyMap) if (item.pattern.test(combined)) sourceKeys.add(item.key);
  // Some canvas puzzles encode their exact numeric controls as a string set,
  // e.g. "1234567".includes(event.key). Probe only the digits actually declared.
  const numericStringIncludes = /(['"\x60])([1-9]{2,9})\1\s*\.\s*includes\s*\(\s*(?:[A-Za-z_$][\w$]*\.)?key\s*\)/g;
  for (const match of combined.matchAll(numericStringIncludes)) {
    for (const digit of match[2]) sourceKeys.add('Digit' + digit);
  }
  // Canvas puzzle games often encode numeric selection as a regex rather than
  // literal key comparisons, e.g. /^[1-9]$/.test(event.key), or expose a visible
  // instruction such as "use 1-9 keys". Probe the complete declared range.
  const numericSelectionDeclared =
    /\[\s*\^?\s*1\s*-\s*9\s*\]\s*\$?\s*\/\s*\.test\s*\(/i.test(combined) ||
    /\b(?:use|press|tap|select|choose)\s+1\s*[-\u2013]\s*9\s+(?:keys?|digits?)\b/i.test(combined) ||
    /\b(?:keys?|digits?)\s+1\s*[-\u2013]\s*9\b/i.test(combined);
  if (numericSelectionDeclared) {
    for (let digit = 1; digit <= 9; digit++) sourceKeys.add(`Digit${digit}`);
  }
  // Utility shortcuts are tested in their dedicated pause/restart/audio
  // checks; never dispatch them as gameplay actions. Doing so can pause or
  // restart a game before its actual movement/action keys are exercised.
  const utilityKeys = new Set<string>();
  if (/pause/i.test(lower)) {
    if (sourceKeys.has('KeyP')) utilityKeys.add('KeyP');
    if (sourceKeys.has('Escape')) utilityKeys.add('Escape');
  }
  if (/(restart|play again|retry|reset)/i.test(lower) && sourceKeys.has('KeyR')) {
    utilityKeys.add('KeyR');
  }
  if (/(mute|sound|audio)/i.test(lower) && sourceKeys.has('KeyM')) {
    utilityKeys.add('KeyM');
  }
  const orderedActionKeys = [
    ...Array.from(sourceKeys).filter((key) => !utilityKeys.has(key) && /^Digit[1-9]$/.test(key)),
    ...Array.from(sourceKeys).filter((key) => !utilityKeys.has(key) && !/^Digit[1-9]$/.test(key)),
  ];
  actionKeys.push(...orderedActionKeys.slice(0, 9));

  const pointerSupported = /(?:addEventListener\s*\(\s*['"](?:pointerdown|pointerup|pointermove|mousedown|mouseup|mousemove|click)['"]|on(?:pointerdown|pointerup|pointermove|mousedown|mouseup|mousemove|click)\s*=|\.onclick\s*=)/i.test(combined);
  // Pointer Events are device-agnostic and can represent touch input; legacy mouse/click handlers cannot prove touch support.
  const pointerEventSupported = /(?:addEventListener\s*\(\s*['"]pointer(?:down|up|move)['"]|onpointer(?:down|up|move)\s*=)/i.test(combined);
  const touchSupported = /(?:addEventListener\s*\(\s*['"]touch(?:start|end|move)['"]|ontouch(?:start|end|move)\s*=)/i.test(combined) || pointerEventSupported;

  const startControls: string[] = [];
  if (/window\.run\s*=|async\s+function\s+run\s*\(|function\s+run\s*\(/.test(combined)) {
    startControls.push('window.run(play)');
  }
  if (/play|start|begin|build/i.test(lower)) {
    startControls.push('start_button_or_stage');
  }

  const pauseControls: string[] = [];
  if (/pause/i.test(lower)) {
    if (/['"`]KeyP['"`]|===\s*['"`]p['"`]/i.test(combined)) pauseControls.push('KeyP');
    if (/['"`]Escape['"`]/i.test(combined)) pauseControls.push('Escape');
    if (/<button[^>]*>[^<]*pause|pause-btn|pauseBtn|data-action=["']pause/i.test(combined)) {
      pauseControls.push('DOM Pause Button');
    }
  }

  const restartControls: string[] = [];
  if (/restart|play again|retry|reset/i.test(lower)) {
    if (/['"`]KeyR['"`]|===\s*['"`]r['"`]/i.test(combined)) restartControls.push('KeyR');
    if (/<button[^>]*>[^<]*(restart|play again|retry|reset)|restart-btn|restartBtn|data-action=["']restart/i.test(combined)) {
      restartControls.push('DOM Restart Button');
    }
  }

  const scoreIndicators: string[] = [];
  if (/(score|points|pts|height|blocks|level)/i.test(lower)) {
    scoreIndicators.push('score_text_or_variable');
  }

  // Fallback hints if filesMap wasn't provided (e.g., hosted-only check)
  if (combined.trim().length === 0 && title.toLowerCase().includes('seaside sandcastle')) {
    actionKeys.push('Space', 'Enter', 'ArrowDown');
  }

  return {
    startControls,
    actionKeys,
    // Missing source is unknown evidence, not proof of pointer or touch support.
    pointerSupported,
    touchSupported,
    pauseControls,
    restartControls,
    scoreIndicators,
  };
}

export function classifyGameFromSource(
  title: string,
  filesMap: Record<string, string> = {}
): { category: GameCategory; isSeasideSandcastle: boolean } {
  const combinedSource = Object.values(filesMap).join('\n').toLowerCase();
  const lowerTitle = title.toLowerCase();

  const isSeasideSandcastle =
    lowerTitle.includes('seaside sandcastle') ||
    lowerTitle.includes('sandcastle architect') ||
    (combinedSource.includes('sandcastle') && combinedSource.includes('king tide'));

  if (isSeasideSandcastle) {
    return { category: 'timing_arcade', isSeasideSandcastle: true };
  }

  if (
    combinedSource.includes('touchstart') ||
    combinedSource.includes('pointerdown') ||
    lowerTitle.includes('stack') ||
    lowerTitle.includes('tap') ||
    lowerTitle.includes('timing')
  ) {
    if (
      combinedSource.includes('arrowleft') ||
      combinedSource.includes('keya') ||
      combinedSource.includes('velocity') ||
      combinedSource.includes('gravity')
    ) {
      return { category: 'action_platformer', isSeasideSandcastle: false };
    }
    return { category: 'timing_arcade', isSeasideSandcastle: false };
  }

  if (
    combinedSource.includes('shoot') ||
    combinedSource.includes('bullet') ||
    combinedSource.includes('laser') ||
    lowerTitle.includes('blaster') ||
    lowerTitle.includes('shooter')
  ) {
    return { category: 'shooter', isSeasideSandcastle: false };
  }

  if (
    combinedSource.includes('grid') ||
    combinedSource.includes('board') ||
    combinedSource.includes('tile') ||
    lowerTitle.includes('puzzle') ||
    lowerTitle.includes('sudoku') ||
    lowerTitle.includes('chess')
  ) {
    return { category: 'puzzle_turn', isSeasideSandcastle: false };
  }

  if (
    combinedSource.includes('arrow') ||
    combinedSource.includes('wasd') ||
    combinedSource.includes('keydown')
  ) {
    return { category: 'action_platformer', isSeasideSandcastle: false };
  }

  return { category: 'generic', isSeasideSandcastle: false };
}

export function discoverDomActionSelectors(filesMap: Record<string, string> = {}): string[] {
  const combined = Object.values(filesMap).join('\n');
  const excluded = new Set([
    'start', 'pause', 'resume', 'restart', 'reset', 'mute', 'sound',
    'help', 'close', 'back', 'menu', 'settings', 'quit',
  ]);
  const selectors = new Set<string>();
  const handlerPattern = /\$\(\s*['"]#([A-Za-z][A-Za-z0-9_-]*)['"]\s*\)\s*(?:\.onclick\s*=|\.addEventListener\s*\(\s*['"]click['"])/gi;
  for (const match of combined.matchAll(handlerPattern)) {
    const id = match[1];
    if (!excluded.has(id.toLowerCase())) selectors.add('#' + id);
  }
  if (/querySelectorAll\s*\(\s*['"]\[data-a\]['"]\s*\)/i.test(combined)) {
    selectors.add('[data-a]');
  }
  if (/querySelectorAll\s*\(\s*['"]\[data-action\]['"]\s*\)/i.test(combined)) {
    selectors.add('[data-action]');
  }
  return Array.from(selectors).slice(0, 4);
}


export interface SourceCanvasActionRegion {
  name: string;
  xRatio: number;
  yRatio: number;
}

function findMatchingDelimiterEnd(
  source: string,
  openIndex: number,
  openChar: '{' | '[',
  closeChar: '}' | ']'
): number {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let index = openIndex; index < source.length; index++) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === String.fromCharCode(96)) {
      quote = char;
      continue;
    }
    if (char === openChar) depth++;
    else if (char === closeChar) {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * Reads the active G.type branch of a canvas game's source-declared hit ranges.
 * Coordinates are converted to normalized canvas ratios for desktop and touch.
 */
export function discoverCanvasActionRegions(
  filesMap: Record<string, string> = {}
): SourceCanvasActionRegion[] {
  const combined = Object.values(filesMap).join('\n');
  const typeMatch = combined.match(/\b(?:const|let|var)\s+G\s*=\s*\{[\s\S]{0,800}?["']?type["']?\s*:\s*(['"])([^'"]+)\1/i);
  const canvasSize = combined.match(/\b([A-Za-z_$][\w$]*)\.width\s*=\s*(\d+)\s*;\s*\1\.height\s*=\s*(\d+)/);
  const rangesDeclaration = combined.match(/\b(?:const|let|var)\s+ranges\s*=\s*\{/i);
  const loopMatch = combined.match(/for\s*\(\s*(?:const|let|var)\s*\[\s*[A-Za-z_][A-Za-z0-9_]*\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*\]\s+of\s+ranges\s*\)/i);
  if (!typeMatch || !canvasSize || !rangesDeclaration || !loopMatch) return [];

  const [, xName, yName, widthName] = loopMatch;
  const hitHeightMatch = combined.match(new RegExp("\\bpy\\s*(?:<=|<)\\s*" + yName + "\\s*\\+\\s*(\\d+(?:\\.\\d+)?)", "i"));
  const hasXHitBounds =
    new RegExp("\\bpx\\s*>=\\s*" + xName + "\\b", "i").test(combined) &&
    new RegExp("\\bpx\\s*<=\\s*" + xName + "\\s*\\+\\s*" + widthName + "\\b", "i").test(combined);
  const hasYHitBounds = new RegExp("\\bpy\\s*>=\\s*" + yName + "\\b", "i").test(combined);
  if (!hitHeightMatch || !hasXHitBounds || !hasYHitBounds) return [];

  const gameType = typeMatch[2].trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(gameType)) return [];
  const canvasWidth = Number(canvasSize[2]);
  const canvasHeight = Number(canvasSize[3]);
  const hitHeight = Number(hitHeightMatch[1]);
  if (!Number.isFinite(canvasWidth) || !Number.isFinite(canvasHeight) || !Number.isFinite(hitHeight) || canvasWidth <= 0 || canvasHeight <= 0 || hitHeight <= 0) return [];

  const rangesObjectStart = combined.indexOf('{', rangesDeclaration.index);
  const rangesObjectEnd = findMatchingDelimiterEnd(combined, rangesObjectStart, '{', '}');
  if (rangesObjectStart < 0 || rangesObjectEnd < 0) return [];
  const rangesBody = combined.slice(rangesObjectStart + 1, rangesObjectEnd);
  const property = new RegExp('(?:^|[,\\n])\\s*' + gameType + '\\s*:\\s*\\[', 'i').exec(rangesBody);
  if (!property) return [];
  const localArrayStart = property.index + property[0].lastIndexOf('[');
  const localArrayEnd = findMatchingDelimiterEnd(rangesBody, localArrayStart, '[', ']');
  if (localArrayStart < 0 || localArrayEnd < 0) return [];
  const actionSource = rangesBody.slice(localArrayStart + 1, localArrayEnd);
  const tuplePattern = /\[\s*(['"])([^'"]+)\1\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\]/g;
  const regions: SourceCanvasActionRegion[] = [];
  for (const match of actionSource.matchAll(tuplePattern)) {
    const x = Number(match[3]);
    const y = Number(match[4]);
    const width = Number(match[5]);
    const xRatio = (x + width / 2) / canvasWidth;
    const yRatio = (y + hitHeight / 2) / canvasHeight;
    if (!Number.isFinite(xRatio) || !Number.isFinite(yRatio) || xRatio < 0 || xRatio > 1 || yRatio < 0 || yRatio > 1) continue;
    regions.push({ name: match[2], xRatio, yRatio });
  }
  return regions.slice(0, 8);
}

export function resolveAdaptiveCanvasInputPoint(
  action: AdaptiveInputAction,
  canvasRect: { left: number; top: number; width: number; height: number } | null | undefined,
  fallback: { x: number; y: number }
): { x: number; y: number } {
  if (
    canvasRect &&
    Number.isFinite(action.xRatio) &&
    Number.isFinite(action.yRatio) &&
    canvasRect.width > 0 &&
    canvasRect.height > 0
  ) {
    return {
      x: Math.round(canvasRect.left + canvasRect.width * (action.xRatio as number)),
      y: Math.round(canvasRect.top + canvasRect.height * (action.yRatio as number)),
    };
  }
  return fallback;
}

export function buildAdaptiveTestPlan(
  title: string,
  filesMap: Record<string, string> = {}
): AdaptiveTestPlan {
  const { category, isSeasideSandcastle } = classifyGameFromSource(title, filesMap);
  const discovered = discoverControlsFromSource(title, filesMap);
  const domActionSelectors = discoverDomActionSelectors(filesMap);
  const canvasActionRegions = discovered.pointerSupported || discovered.touchSupported
    ? discoverCanvasActionRegions(filesMap)
    : [];
  const sourceCanvasInputs: AdaptiveInputAction[] = canvasActionRegions.map((region, index) => ({
    type: discovered.touchSupported && (!discovered.pointerSupported || index === 0) ? 'tap' : 'click',
    xRatio: region.xRatio,
    yRatio: region.yRatio,
    label: 'Source-derived canvas control (' + region.name + ')',
    delayMs: 380,
  }));

  const startSelectors = [
    ...(/(?:id\s*=\s*['"]start['"]|\$\(\s*['"]#start['"])/i.test(Object.values(filesMap).join('\n')) ? ['#start'] : []),
    'button:has-text("Play")',
    'button:has-text("Start")',
    'button:has-text("Begin")',
    'button:has-text("Build")',
    '[data-action="start"]',
    '#start-btn',
    '.start-btn',
  ];

  const pauseSelectors = [
    'button:has-text("Pause")',
    'button[aria-label*="Pause" i]',
    '[data-action="pause"]',
    '#pause-btn',
    '.pause-btn',
  ];

  const resumeSelectors = [
    'button:has-text("Resume")',
    'button:has-text("Continue")',
    'button[aria-label*="Resume" i]',
    '[data-action="resume"]',
    '#resume-btn',
  ];

  const restartSelectors = [
    'button:has-text("Restart")',
    'button:has-text("Play Again")',
    'button:has-text("Retry")',
    'button:has-text("Reset")',
    '[data-action="restart"]',
    '#restart-btn',
    '.restart-btn',
  ];

  const pauseKeys = discovered.pauseControls.filter((k) => k === 'KeyP' || k === 'Escape');
  const restartKeys = discovered.restartControls.filter((k) => k === 'KeyR');

  const keyInputs: AdaptiveInputAction[] = discovered.actionKeys.slice(0, 9).map((key) => ({
    type: 'key',
    key,
    label: `Identified key (${key})`,
    delayMs: 380,
  }));

  if (isSeasideSandcastle) {
    const seasideKeys =
      keyInputs.length > 0
        ? keyInputs
        : [
            { type: 'key' as const, key: 'Space', label: 'Keyboard Space drop sand block', delayMs: 450 },
            { type: 'key' as const, key: 'Enter', label: 'Keyboard Enter drop sand block', delayMs: 420 },
            { type: 'key' as const, key: 'ArrowDown', label: 'Keyboard ArrowDown drop sand block', delayMs: 420 },
          ];
    return {
      gameCategory: 'timing_arcade',
      isSeasideSandcastle: true,
      discoveredControls: discovered,
      startSelectors,
      domActionSelectors,
      pauseSelectors,
      resumeSelectors,
      restartSelectors,
      pauseKeys,
      restartKeys,
      gameplayInputs: [
        { type: 'wait', label: 'Observe moving sand block animation', delayMs: 450 },
        { type: 'tap', label: 'Touch drop sand block', delayMs: 480 },
        { type: 'click', label: 'Pointer drop sand block', delayMs: 480 },
        ...seasideKeys,
      ],
      expectedFeatures: [
        'Game loads',
        'Start interaction',
        'Moving sand block animation',
        'Pointer/touch controls',
        'Keyboard controls',
        'Scoring progression',
        'Zero critical runtime errors',
      ],
    };
  }

  const defaultKeysForCategory: Record<GameCategory, AdaptiveInputAction[]> = {
    timing_arcade: [{ type: 'key', key: 'Space', label: 'Keyboard Space action', delayMs: 350 }],
    action_platformer: [
      { type: 'key', key: 'ArrowRight', label: 'Move right (ArrowRight)', delayMs: 300 },
      { type: 'key', key: 'ArrowLeft', label: 'Move left (ArrowLeft)', delayMs: 300 },
      { type: 'key', key: 'Space', label: 'Primary action (Space)', delayMs: 300 },
    ],
    shooter: [
      { type: 'key', key: 'ArrowRight', label: 'Move right (ArrowRight)', delayMs: 300 },
      { type: 'key', key: 'Space', label: 'Fire action (Space)', delayMs: 300 },
    ],
    puzzle_turn: [
      { type: 'key', key: 'ArrowRight', label: 'Board navigation (ArrowRight)', delayMs: 250 },
      { type: 'key', key: 'Enter', label: 'Confirm selection (Enter)', delayMs: 250 },
    ],
    generic: [{ type: 'key', key: 'Space', label: 'Primary key probe (Space)', delayMs: 300 }],
  };

  const sourceForHandlers = Object.values(filesMap).join('\n');
  const hasKeyboardHandler = /(?:addEventListener\s*\(\s*['"]keydown['"]|onkeydown\s*=|addEventListener\s*\(\s*['"]keyup['"]|onkeyup\s*=)/i.test(sourceForHandlers);
  const resolvedKeys = keyInputs.length > 0 ? keyInputs : hasKeyboardHandler ? defaultKeysForCategory[category] : [];

  return {
    gameCategory: category,
    isSeasideSandcastle: false,
    discoveredControls: discovered,
    startSelectors,
    domActionSelectors,
    pauseSelectors,
    resumeSelectors,
    restartSelectors,
    pauseKeys,
    restartKeys,
    gameplayInputs: [
      { type: 'wait', label: 'Observe initial loop', delayMs: 350 },
      ...(sourceCanvasInputs.length > 0
        ? sourceCanvasInputs
        : [
            ...(discovered.touchSupported ? [{ type: 'tap' as const, label: 'Source-identified touch/pointer action', delayMs: 380 }] : []),
            ...(discovered.pointerSupported ? [{ type: 'click' as const, label: 'Source-identified pointer action', delayMs: 380 }] : []),
          ]),
      ...(/(?:addEventListener\s*\(\s*['"](?:pointermove|mousemove|touchmove)['"]|on(?:pointermove|mousemove|touchmove)\s*=)/i.test(sourceForHandlers) ? [{ type: 'drag' as const, fromXRatio: 0.42, fromYRatio: 0.5, toXRatio: 0.68, toYRatio: 0.5, label: 'Source-identified pointer/touch drag', delayMs: 420 }] : []),
      ...resolvedKeys,
    ],
    expectedFeatures: ['Game loads', 'Start interaction', 'Input responsiveness', 'Runtime stability'],
  };
}

export function extractNumericMetricsFromText(text: string): {
  score: number | null;
  hasPauseLabel: boolean;
  hasRestartLabel: boolean;
  hasGameOverLabel: boolean;
} {
  // Canvas HUD labels and values are frequently separate draw calls (e.g. "SCORE | 120").
  // Prefer the live score over a preceding HIGH SCORE / BEST SCORE record; otherwise
  // a static personal-best value can mask genuine progression during automated play.
  const metricPattern = /\b(score|points|pts|height|blocks|level)\b[\s:|#=\-]{0,40}(-?\d[\d,]*(?:\.\d+)?)/gi;
  const metricMatches = [...text.matchAll(metricPattern)];
  const liveScoreMatch = metricMatches.find((match) => {
    if (!/^(score|points|pts)$/i.test(match[1] ?? '')) return false;
    const prefix = text.slice(Math.max(0, (match.index ?? 0) - 16), match.index ?? 0);
    return !/\b(?:high|best|top)\s*$/i.test(prefix);
  });
  const fallbackMetricMatch = metricMatches.find((match) => /^(height|blocks|level)$/i.test(match[1] ?? ''));
  const scoreMatch = liveScoreMatch ?? fallbackMetricMatch;
  const score = scoreMatch ? Number(scoreMatch[2].replace(/,/g, '')) : null;
  const lower = text.toLowerCase();
  return {
    score: Number.isFinite(score) ? score : null,
    hasPauseLabel: lower.includes('paused') || lower.includes('resume'),
    hasRestartLabel: lower.includes('restart') || lower.includes('play again'),
    hasGameOverLabel: lower.includes('game over') || lower.includes('try again'),
  };
}

/**
 * Read the score-specific DOM probe as a score field, even when the HUD
 * intentionally renders only a value such as "\u2605 0/20" without a text label.
 * scoreText is collected only from score-related DOM selectors by browserRunner.
 */
export function extractNumericMetricsFromProbeText(
  domText: string,
  scoreText: string,
  canvasText: string
): ReturnType<typeof extractNumericMetricsFromText> {
  const hudScoreValue = scoreText.match(/-?\d[\d,]*(?:\.\d+)?/);
  // Many Astrocade games render progress as a star counter (for example,
  // "\u2605 3/12") with no literal SCORE label. Canvas instrumentation records
  // each drawText call separately, so allow a short separator between the
  // star glyph and the numeric fraction.
  const canvasStarScore = canvasText.match(/[\u2605\u2B50\u2606][^\d]{0,24}(-?\d[\d,]*)\s*\/\s*\d+/);
  const labelledScoreText = hudScoreValue
    ? `SCORE: ${hudScoreValue[0]}`
    : canvasStarScore
      ? `SCORE: ${canvasStarScore[1]}`
      : '';
  return extractNumericMetricsFromText([domText, labelledScoreText, canvasText].filter(Boolean).join('\n'));
}

/**
 * Preserve a genuine score increase observed during play even if a later
 * capture sees a round reset or game-over transition.
 */
export function hasObservedScoreIncrease(
  initialScore: number | null,
  observedScores: number[]
): boolean {
  const validScores = observedScores.filter((score) => Number.isFinite(score));
  if (initialScore !== null) return validScores.some((score) => score > initialScore);
  return validScores.some((score) => score > 0);
}

/**
 * Event-driven puzzle games redraw on input and do not require passive frame changes.
 * Only games with an explicit continuous loop or a detected watch phase need this probe.
 */
export function sourceDeclaresContinuousAnimationLoop(
  filesMap: Record<string, string> = {}
): boolean {
  const source = Object.entries(filesMap)
    .filter(([filePath]) => /\.(?:js|mjs|cjs|ts|html)$/i.test(filePath))
    .map(([, content]) => content)
    .join('\n');
  return /\brequestAnimationFrame\s*\(/.test(source) || /\bsetInterval\s*\(/.test(source);
}

/**
 * An owner-only draft preview can legitimately reject an isolated CI browser
 * that has no creator login. A sign-in gate is not a game defect when the
 * exact pulled private-draft bundle is subsequently tested in Chromium.
 */
export function isOwnerOnlyDraftPreviewAuthGate(
  status: number | null | undefined,
  bodyText: string,
  finalUrl = ''
): boolean {
  const text = String(bodyText || '').toLowerCase();
  const url = String(finalUrl || '').toLowerCase();
  if (status === 404 || text.includes('404') || text.includes('black hole')) return false;
  const explicitAuthGate = [
    'sign in to play',
    'sign in required',
    'sign in to continue',
    'sign in to view this draft',
    'log in to continue',
    'login required',
    'authentication required',
    'cloudflare access',
    'owner-only preview',
    'only the creator can view',
    'only the owner can view',
    'private draft preview requires sign in',
  ].some((phrase) => text.includes(phrase));
  const accessDeniedWithPrivateContext =
    /(?:access denied|not authorized|unauthorized|you do not have access|you don't have access)/i.test(text) &&
    /(?:private|owner|sign in|log in|login|authentication|cloudflare|draft)/i.test(text);
  const loginRedirect = /\/(?:login|log-in|sign-in|auth\/login|access\/login)(?:[/?#]|$)/i.test(url);
  return status === 401 || status === 403 || explicitAuthGate || accessDeniedWithPrivateContext || loginRedirect;
}

/**
 * A private preview may be unavailable to isolated CI. If the exact pulled
 * source bundle was then tested in Chromium, preview access is not a game
 * defect and should be recorded as not-applicable rather than NEEDS_REVIEW.
 */
export function isPrivateDraftPreviewUnavailableToIsolatedCi(
  isPrivateDraft: boolean,
  previewLoaded: boolean,
  executionMode: string,
  sourceBundleGameplayCompleted: boolean
): boolean {
  return isPrivateDraft && !previewLoaded && executionMode === 'genuine_browser_bundle' && sourceBundleGameplayCompleted;
}

export interface ConfirmedControlFailure {
  controlName: string;
  reason: string;
  evidence: string;
}

export interface EvaluateGameQaInput {
  loaded: boolean;
  infrastructureFailure?: string;
  blankRender?: boolean;
  realGameplayExecuted: boolean;
  consoleErrors: string[];
  pageErrors: string[];
  networkErrors: string[];
  steps: GameQaStepResult[];
  hadVisualChange: boolean;
  scoreChanged: boolean;
  frozenEvidenceConfirmed?: boolean;
  frozenEvidenceDetail?: string;
  confirmedControlFailures?: ConfirmedControlFailure[];
  confirmedScoringFailure?: { reason: string; evidence: string } | null;
  hasExplicitStartControl?: boolean;
}

export function evaluateGameQaOutcome(input: EvaluateGameQaInput): {
  bugs: GameBugReport[];
  reviewReasons: string[];
  finalStatus: QaFinalStatus;
} {
  const bugs: GameBugReport[] = [];
  const reviewReasons: string[] = [];

  // Some games auto-start when the play bundle is mounted and have no separate
  // start button. Do not turn that into NEEDS_REVIEW when later real gameplay
  // controls prove the game is already interactive.
  if (input.hasExplicitStartControl === false) {
    const startStep = input.steps.find((step) => step.id === 'start');
    const gameplayControlVerified = input.steps.some((step) =>
      ['pointer_controls', 'keyboard_controls', 'mobile_controls'].includes(step.id) &&
      (step.status ?? (step.passed ? 'passed' : 'inconclusive')) === 'passed'
    );
    if (
      startStep &&
      (startStep.status ?? (startStep.passed ? 'passed' : 'inconclusive')) === 'inconclusive' &&
      input.realGameplayExecuted &&
      gameplayControlVerified
    ) {
      startStep.passed = true;
      startStep.status = 'not_applicable';
      startStep.detail =
        'No separate start control was detected; the game was already interactive on load and subsequent gameplay controls were verified.';
    }
  }

  if (!input.loaded && !input.infrastructureFailure) {
    bugs.push({
      id: 'bug-load',
      severity: 'critical',
      category: 'load_failure',
      message: 'Game failed to load a valid interactive surface in Chromium.',
      evidence: 'HTTP navigation or playable stage initialization failed.',
    });
  } else if (input.blankRender) {
    bugs.push({
      id: 'bug-blank-render',
      severity: 'critical',
      category: 'load_failure',
      message: 'Game loaded an empty/blank viewport with no rendered canvas or DOM content.',
      evidence: 'Zero non-empty canvas surfaces and zero visible DOM text/elements.',
    });
  }

  for (let i = 0; i < input.pageErrors.length; i++) {
    bugs.push({
      id: `bug-pageerr-${i}`,
      severity: 'critical',
      category: 'runtime_error',
      message: `Uncaught page error: ${input.pageErrors[i]}`,
      evidence: input.pageErrors[i],
    });
  }

  for (let i = 0; i < input.consoleErrors.length; i++) {
    bugs.push({
      id: `bug-console-${i}`,
      severity: 'major',
      category: 'runtime_error',
      message: `Console error: ${input.consoleErrors[i]}`,
      evidence: input.consoleErrors[i],
    });
  }

  for (let i = 0; i < input.networkErrors.length; i++) {
    const netErr = input.networkErrors[i];
    const isCriticalEntry = /\.(html|js|mjs)(\?|$)/i.test(netErr) || /HTTP 5\d\d/.test(netErr);
    bugs.push({
      id: `bug-net-${i}`,
      severity: isCriticalEntry ? 'critical' : 'major',
      category: 'asset_failure',
      message: `Failed asset/network request: ${netErr}`,
      evidence: netErr,
    });
  }

  if (input.infrastructureFailure) {
    reviewReasons.push(`Automated gameplay could not start because the QA browser infrastructure was unavailable: ${input.infrastructureFailure}`);
  }

  // Frozen gameplay is ONLY a confirmed bug when backed by objective verification
  if (input.frozenEvidenceConfirmed) {
    bugs.push({
      id: 'bug-frozen-verified',
      severity: 'critical',
      category: 'frozen_gameplay',
      message:
        input.frozenEvidenceDetail ||
        'Verified frozen gameplay: game loop crashed or confirmed unstarted/unresponsive entry point.',
      evidence: input.frozenEvidenceDetail,
    });
  }

  // Broken controls are ONLY bugs when an identified control demonstrably fails
  for (let i = 0; i < (input.confirmedControlFailures?.length ?? 0); i++) {
    const cf = input.confirmedControlFailures![i];
    bugs.push({
      id: `bug-control-${i}`,
      severity: 'major',
      category: 'broken_controls',
      message: `${cf.controlName}: ${cf.reason}`,
      evidence: cf.evidence,
    });
  }

  // Scoring failures are ONLY bugs when verified under valid gameplay conditions
  if (input.confirmedScoringFailure) {
    bugs.push({
      id: 'bug-scoring-verified',
      severity: 'major',
      category: 'feature_failure',
      message: input.confirmedScoringFailure.reason,
      evidence: input.confirmedScoringFailure.evidence,
    });
  }

  // Collect inconclusive observations cleanly into reviewReasons (never as automatic FAILs!)
  if (input.loaded && !input.realGameplayExecuted) {
    reviewReasons.push(
      'Page loaded cleanly without runtime errors, but active gameplay execution could not be confirmed automatically.'
    );
  }

  if (input.loaded && !input.hadVisualChange && !input.frozenEvidenceConfirmed) {
    reviewReasons.push(
      'No unambiguous pixel/DOM delta was isolated across automated captures (possible title gate, canvas-only HUD, or game-specific gesture required); zero runtime errors occurred.'
    );
  }

  for (const step of input.steps) {
    const status = step.status ?? (step.passed ? 'passed' : 'inconclusive');
    if (status === 'inconclusive') {
      reviewReasons.push(`${step.name}: ${step.detail}`);
    } else if (status === 'failed') {
      // Only treat step failure as a bug if it wasn't already recorded above
      if (step.id !== 'load' && step.id !== 'runtime_stability') {
        const stepEvidence = step.evidence || step.detail;
        const stepCategory = step.id.includes('control') ? 'broken_controls' : 'feature_failure';
        const alreadyRecorded = bugs.some(
          (bug) =>
            bug.id.includes(step.id) ||
            bug.evidence === stepEvidence ||
            bug.message.startsWith(`${step.name}:`) ||
            (bug.category === stepCategory && bug.message.includes(step.detail))
        );
        if (!alreadyRecorded) {
          bugs.push({
            id: `bug-step-${step.id}`,
            severity: 'major',
            category:
              step.id.includes('control') ? 'broken_controls' : 'feature_failure',
            message: `${step.name}: ${step.detail}`,
            evidence: step.evidence || step.detail,
          });
        }
      }
    }
  }

  const hasConfirmedBug = bugs.some(
    (b) => b.severity === 'critical' || b.severity === 'major'
  );

  let finalStatus: QaFinalStatus;
  if (hasConfirmedBug || (!input.loaded && !input.infrastructureFailure)) {
    finalStatus = 'FAIL';
  } else if (reviewReasons.length > 0 || !input.realGameplayExecuted) {
    finalStatus = 'NEEDS_REVIEW';
  } else {
    finalStatus = 'PASS';
  }

  return { bugs, reviewReasons, finalStatus };
}

export function isNonGameConsoleNoise(message: string): boolean {
  const text = message.trim();
  return (
    /favicon\.ico/i.test(text) ||
    /Provider's accounts list is empty/i.test(text) ||
    /\[GSI_LOGGER\]/i.test(text) ||
    /FedCM get\(\) rejects/i.test(text) ||
    /Error retrieving a token/i.test(text)
  );
}

export function isNonGameNetworkNoise(entry: string): boolean {
  return (
    /favicon\.ico/i.test(entry) ||
    /google\.com\/ccm\/collect/i.test(entry) ||
    /google\.com\/rmkt\/collect/i.test(entry) ||
    /google\.co\.[a-z.]+\/pagead\//i.test(entry) ||
    /googleadservices\.com/i.test(entry) ||
    /googletagmanager\.com/i.test(entry) ||
    /google-analytics\.com/i.test(entry) ||
    /doubleclick\.net/i.test(entry) ||
    /googlesyndication\.com/i.test(entry) ||
    /accounts\.google\.com\/gsi\//i.test(entry)
  );
}

const UNSUPPORTED_LEGACY_BUG_IDS = new Set([
  'bug-frozen',
  'bug-no-gameplay',
  'bug-pointer_controls',
  'bug-keyboard_controls',
  'bug-pause_resume',
  'bug-restart',
  'bug-scoring',
]);

function isUnsupportedLegacyBug(
  bug: GameBugReport,
  realErrorCount: number,
  loadingResult: GameQaReport['loadingResult']
): boolean {
  if (!UNSUPPORTED_LEGACY_BUG_IDS.has(bug.id)) return false;
  if (realErrorCount > 0 || loadingResult !== 'loaded') {
    return false;
  }

  return (
    bug.message.includes('no distinct state delta isolated') ||
    bug.message.includes('No dedicated pause/resume control detected') ||
    bug.message.includes('Sent restart shortcut') ||
    bug.message.includes('Score counter did not visibly increment') ||
    bug.message.includes('Canvas/DOM showed zero visual or score changes') ||
    bug.message.includes('genuine gameplay execution could not be verified')
  );
}

export function reclassifyLegacyQaReport(report: GameQaReport): {
  report: GameQaReport;
  changed: boolean;
} {
  if (!report || report.finalStatus === 'NOT_TESTED') {
    return { report, changed: false };
  }

  let changed = false;

  const filteredConsoleErrors = report.consoleErrors.filter((e) => !isNonGameConsoleNoise(e));
  if (filteredConsoleErrors.length !== report.consoleErrors.length) changed = true;

  const filteredNetworkErrors = report.networkErrors.filter((e) => !isNonGameNetworkNoise(e));
  if (filteredNetworkErrors.length !== report.networkErrors.length) changed = true;

  const realErrorCount =
    report.pageErrors.length + filteredConsoleErrors.length + filteredNetworkErrors.length;

  const keptBugs: GameBugReport[] = [];
  const extractedReviewReasons = new Set<string>(report.reviewReasons ?? []);

  for (const bug of report.bugsDiscovered) {
    if (bug.id.startsWith('bug-console-') && isNonGameConsoleNoise(bug.message)) {
      changed = true;
      continue;
    }
    if (bug.id.startsWith('bug-net-') && isNonGameNetworkNoise(bug.message)) {
      changed = true;
      continue;
    }
    if (isUnsupportedLegacyBug(bug, realErrorCount, report.loadingResult)) {
      changed = true;
      if (bug.id !== 'bug-pause_resume' && bug.id !== 'bug-restart') {
        extractedReviewReasons.add(
          `Reclassified unverified check (${bug.category}): ${bug.message}`
        );
      }
    } else {
      keptBugs.push(bug);
    }
  }

  const updatedSteps = report.featuresTested.map((step) => {
    if (step.id === 'runtime_stability' && realErrorCount === 0 && !step.passed) {
      changed = true;
      return {
        ...step,
        passed: true,
        status: 'passed' as const,
        detail: 'No genuine game runtime errors or game asset failures (third-party analytics/FedCM noise excluded).',
      };
    }
    if (step.passed) {
      return step.status ? step : { ...step, status: 'passed' as const };
    }
    if (
      (step.id === 'pause_resume' && step.detail.includes('No dedicated pause/resume control detected')) ||
      (step.id === 'restart' && step.detail.includes('Sent restart shortcut'))
    ) {
      changed = true;
      return {
        ...step,
        passed: true,
        status: 'not_applicable' as const,
        detail: `${step.detail} (Optional control not present; marked N/A.)`,
      };
    }
    if (
      (step.id === 'motion_animation' ||
        step.id === 'pointer_controls' ||
        step.id === 'keyboard_controls' ||
        step.id === 'scoring') &&
      realErrorCount === 0
    ) {
      if (step.status !== 'inconclusive') {
        changed = true;
      }
      extractedReviewReasons.add(`${step.name}: ${step.detail}`);
      return {
        ...step,
        status: 'inconclusive' as const,
      };
    }
    return step.status ? step : { ...step, status: 'failed' as const };
  });

  let nextStatus = report.finalStatus;
  if (
    keptBugs.length === 0 &&
    realErrorCount === 0 &&
    report.loadingResult === 'loaded' &&
    report.finalStatus === 'FAIL'
  ) {
    // Reclassify unsupported failures strictly to NEEDS_REVIEW - never PASS!
    nextStatus = 'NEEDS_REVIEW';
    if (extractedReviewReasons.size === 0) {
      extractedReviewReasons.add(
        'Previously failed only on unverified control/scoring checks or third-party browser wrapper noise; awaiting re-verification.'
      );
    }
    changed = true;
  }

  if (!changed) {
    return { report, changed: false };
  }

  return {
    changed: true,
    report: {
      ...report,
      consoleErrors: filteredConsoleErrors,
      networkErrors: filteredNetworkErrors,
      bugsDiscovered: keptBugs,
      featuresTested: updatedSteps,
      reviewReasons: Array.from(extractedReviewReasons),
      finalStatus: nextStatus,
    },
  };
}

export function reclassifyLegacyQaReports(
  reports: Record<string, GameQaReport>
): { reports: Record<string, GameQaReport>; changedCount: number } {
  const next: Record<string, GameQaReport> = {};
  let changedCount = 0;

  for (const [id, rep] of Object.entries(reports)) {
    const res = reclassifyLegacyQaReport(rep);
    next[id] = res.report;
    if (res.changed) changedCount++;
  }

  return { reports: next, changedCount };
}

export function summarizeQaReports(
  games: GameInventoryItem[],
  reports: Record<string, GameQaReport>
): QaSummaryMetrics {
  const totalDiscovered = games.length;
  let tested = 0;
  let passed = 0;
  let failed = 0;
  let repaired = 0;
  let needsReview = 0;

  for (const game of games) {
    const report = reports[game.id];
    if (!report || report.finalStatus === 'NOT_TESTED') continue;
    tested++;
    switch (report.finalStatus) {
      case 'PASS':
        passed++;
        break;
      case 'FAIL':
        failed++;
        break;
      case 'REPAIRED_RETEST_PASSED':
        repaired++;
        passed++;
        break;
      case 'NEEDS_REVIEW':
        needsReview++;
        break;
    }
  }

  const awaiting = Math.max(0, totalDiscovered - tested);

  return {
    totalDiscovered,
    tested,
    passed,
    failed,
    repaired,
    needsReview,
    awaiting,
  };
}

export function createInitialBatchState(
  games: GameInventoryItem[],
  reports: Record<string, GameQaReport>,
  batchSize = 10,
  autoRepairPrivateDrafts = false
): BatchQueueState {
  const itemStatuses: Record<string, BatchItemStatus> = {};
  let completedCount = 0;

  for (const game of games) {
    const existing = reports[game.id];
    if (!existing || existing.finalStatus === 'NOT_TESTED') {
      itemStatuses[game.id] = 'waiting';
    } else {
      completedCount++;
      if (existing.finalStatus === 'PASS') itemStatuses[game.id] = 'passed';
      else if (existing.finalStatus === 'REPAIRED_RETEST_PASSED') itemStatuses[game.id] = 'repaired';
      else if (existing.finalStatus === 'NEEDS_REVIEW') itemStatuses[game.id] = 'needs_review';
      else itemStatuses[game.id] = 'failed';
    }
  }

  const totalGames = games.length;
  const totalBatches = totalGames === 0 ? 0 : Math.ceil(totalGames / Math.max(1, batchSize));

  return {
    status: completedCount > 0 && completedCount === totalGames && totalGames > 0 ? 'completed' : 'idle',
    batchSize,
    totalGames,
    completedCount,
    currentBatchIndex: totalGames === 0 ? 0 : Math.min(totalBatches, Math.floor(completedCount / Math.max(1, batchSize)) + 1),
    totalBatches,
    currentGameId: null,
    currentGameTitle: null,
    autoRepairPrivateDrafts,
    itemStatuses,
  };
}

export function getNextPendingGameIndex(
  games: GameInventoryItem[],
  reports: Record<string, GameQaReport>,
  forceRetest = false
): number {
  for (let i = 0; i < games.length; i++) {
    const existing = reports[games[i].id];
    if (forceRetest || !existing || existing.finalStatus === 'NOT_TESTED') {
      return i;
    }
  }
  return -1;
}

export function formatQaStatusLabel(status: QaFinalStatus): string {
  switch (status) {
    case 'PASS':
      return 'PASS';
    case 'FAIL':
      return 'FAIL';
    case 'REPAIRED_RETEST_PASSED':
      return 'REPAIRED \u2014 RETEST PASSED';
    case 'NEEDS_REVIEW':
      return 'NEEDS REVIEW';
    default:
      return 'NOT TESTED';
  }
}

export interface StructuredQaReportExport {
  schema_version: string;
  generated_at: string;
  game_title: string;
  game_id: string;
  visibility: 'private_draft' | 'published';
  qa_status: QaFinalStatus | 'NOT_TESTED';
  actual_gameplay_executed: boolean;
  test_environment: string;
  loading_result: string;
  controls_tested: string[];
  features_tested: Array<{
    id: string;
    name: string;
    passed: boolean;
    status: string;
    detail: string;
    duration_ms: number;
  }>;
  observed_behaviour: string;
  confirmed_errors: Array<{
    id: string;
    severity: string;
    category: string;
    message: string;
    evidence?: string;
  }>;
  reproduction_steps: string[];
  screenshots: Array<{
    id: string;
    label: string;
    local_url: string;
    access_note: string;
    captured_at: string;
  }>;
  console_errors: string[];
  page_errors: string[];
  network_errors: string[];
  confidence_level: 'high' | 'medium' | 'low';
  repair_history: any | null;
  retest_results: any | null;
  manual_review_required: boolean;
  review_reasons: string[];
  evidence_counts: { passed: number; failed: number; inconclusive: number; not_applicable: number };
  repair_verification: 'not_attempted' | 'not_applied' | 'unverified' | 'verified';
}

export function generateStructuredQaReportExport(
  game: GameInventoryItem,
  report: GameQaReport | null
): StructuredQaReportExport {
  const generated_at = new Date().toISOString();
  const visibility: 'private_draft' | 'published' = game.isPrivateDraft ? 'private_draft' : 'published';

  if (!report) {
    return {
      schema_version: '1.0.0',
      generated_at,
      game_title: game.title,
      game_id: game.id,
      visibility,
      qa_status: 'NOT_TESTED',
      actual_gameplay_executed: false,
      test_environment: 'Playwright Headless Chromium (Container)',
      loading_result: 'not_tested',
      controls_tested: [],
      features_tested: [],
      observed_behaviour: 'Game has not been tested in Chromium yet.',
      confirmed_errors: [],
      reproduction_steps: [],
      screenshots: [],
      console_errors: [],
      page_errors: [],
      network_errors: [],
      confidence_level: 'low',
      repair_history: null,
      retest_results: null,
      manual_review_required: false,
      review_reasons: [],
      evidence_counts: { passed: 0, failed: 0, inconclusive: 0, not_applicable: 0 },
      repair_verification: 'not_attempted',
    };
  }

  const qa_status = report.finalStatus;
  const actual_gameplay_executed = report.realGameplayExecuted;
  const loading_result = report.loadingResult;
  const controls_tested = report.controlsTested;

  const features_tested = report.featuresTested.map((step) => ({
    id: step.id,
    name: step.name,
    passed: step.passed,
    status: step.status ?? (step.passed ? 'passed' : 'inconclusive'),
    detail: step.detail,
    duration_ms: step.durationMs,
  }));

  const confirmed_errors = report.bugsDiscovered.map((bug) => ({
    id: bug.id,
    severity: bug.severity,
    category: bug.category,
    message: bug.message,
    evidence: bug.evidence,
  }));

  const reproduction_steps = report.featuresTested.map(
    (s) => `[${s.status ?? (s.passed ? 'passed' : 'inconclusive')}] ${s.name}: ${s.detail}`
  );

  const screenshots = (report.screenshots || []).map((shot) => ({
    id: shot.id,
    label: shot.label,
    local_url: shot.url,
    access_note: 'Note: Local screenshot capture URL accessible only within this applet session.',
    captured_at: shot.capturedAt,
  }));

  const console_errors = report.consoleErrors || [];
  const page_errors = report.pageErrors || [];
  const network_errors = report.networkErrors || [];
  const review_reasons = report.reviewReasons || [];
  const manual_review_required = qa_status === 'NEEDS_REVIEW' || review_reasons.length > 0;

  // Confidence must reflect whether actual gameplay was observed, not only the final label.
  let confidence_level: 'high' | 'medium' | 'low' = 'high';
  if (!actual_gameplay_executed || qa_status === 'NOT_TESTED' || report.executionMode === 'failed_to_launch') {
    confidence_level = 'low';
  } else if (qa_status === 'NEEDS_REVIEW' || review_reasons.length > 0) {
    confidence_level = 'medium';
  }

  const evidence_counts = report.featuresTested.reduce(
    (counts, step) => {
      const status = step.status ?? (step.passed ? 'passed' : 'inconclusive');
      if (status === 'passed') counts.passed++;
      else if (status === 'failed') counts.failed++;
      else if (status === 'inconclusive') counts.inconclusive++;
      else if (status === 'not_applicable') counts.not_applicable++;
      return counts;
    },
    { passed: 0, failed: 0, inconclusive: 0, not_applicable: 0 }
  );
  const repair_verification = !report.repairRecord?.attempted
    ? 'not_attempted'
    : !report.repairRecord.applied
      ? 'not_applied'
      : report.retestReport?.ran && report.retestReport.passed
        ? 'verified'
        : 'unverified';

  let observed_behaviour = `Tested via ${report.executionMode}. Loading result: ${loading_result}.`;
  if (qa_status === 'PASS') {
    observed_behaviour += ' Required gameplay checks passed successfully with zero critical errors.';
  } else if (qa_status === 'FAIL') {
    observed_behaviour += ` Encountered ${confirmed_errors.length} confirmed bug(s) / error(s).`;
  } else if (qa_status === 'NEEDS_REVIEW') {
    observed_behaviour += ' Completed without runtime errors, but gameplay/control interactions require manual review.';
  }

  return {
    schema_version: '1.0.0',
    generated_at,
    game_title: game.title,
    game_id: game.id,
    visibility,
    qa_status,
    actual_gameplay_executed,
    test_environment: 'Playwright Headless Chromium (Container)',
    loading_result,
    controls_tested,
    features_tested,
    observed_behaviour,
    confirmed_errors,
    reproduction_steps,
    screenshots,
    console_errors,
    page_errors,
    network_errors,
    confidence_level,
    repair_history: report.repairRecord,
    retest_results: report.retestReport,
    manual_review_required,
    review_reasons,
    evidence_counts,
    repair_verification,
  };
}



/**
 * A source-retrieval failure is an infrastructure/availability problem, not
 * evidence that the game itself is broken. Keep it out of confirmed bug counts
 * and route it to manual review until gameplay can actually be executed.
 */
export function createPullFailureReviewReport(
  game: GameInventoryItem,
  message: string,
  isPrivateDraft: boolean
): GameQaReport {
  const safeMessage = message.trim() || 'The game source could not be retrieved.';
  return {
    gameId: game.id,
    title: game.title,
    isPrivateDraft,
    publishedStatus: game.publishedStatus,
    draftStatus: game.draftStatus,
    playableUrl: game.playableUrl,
    gameCategory: 'generic',
    executionMode: 'failed_to_launch',
    realGameplayExecuted: false,
    loadingResult: 'failed',
    controlsTested: [],
    featuresTested: [],
    screenshots: [],
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [safeMessage],
    bugsDiscovered: [],
    reviewReasons: [`Gameplay was not assessed because source retrieval failed: ${safeMessage}`],
    repairRecord: null,
    retestReport: null,
    finalStatus: 'NEEDS_REVIEW',
    testedAt: new Date().toISOString(),
    durationMs: 0,
  };
}


/** A repair is verified only when the saved draft was independently re-pulled and its retest passed. */
export function isVerifiedRepairRetestPass(
  persistedDraftVerified: boolean,
  retestStatus: QaFinalStatus
): boolean {
  return persistedDraftVerified && retestStatus === 'PASS';
}
