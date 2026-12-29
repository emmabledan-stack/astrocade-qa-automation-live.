import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertQaToolAllowed,
  isPrivateDraftEligible,
} from './mcpSafety';
import {
  buildAdaptiveTestPlan,
  CANVAS_START_LABEL_PATTERN,
  classifyGameFromSource,
  createInitialBatchState,
  createPullFailureReviewReport,
  discoverControlsFromSource,
  discoverCanvasActionRegions,
  resolveAdaptiveCanvasInputPoint,
  discoverDomActionSelectors,
  evaluateGameQaOutcome,
  extractNumericMetricsFromText,
  extractNumericMetricsFromProbeText,
  hasObservedScoreIncrease,
  isOwnerOnlyDraftPreviewAuthGate,
  isPrivateDraftPreviewUnavailableToIsolatedCi,
  sourceDeclaresContinuousAnimationLoop,
  formatQaStatusLabel,
  generateStructuredQaReportExport,
  getNextPendingGameIndex,
  isVerifiedRepairRetestPass,
  reclassifyLegacyQaReport,
  summarizeQaReports,
} from './qaEngine';
import type { GameInventoryItem, GameQaReport } from '../types/astrocade';

test('assertQaToolAllowed enforces publishing safety and private-draft-only save_draft', () => {
  assert.doesNotThrow(() => assertQaToolAllowed('list_my_games'));
  assert.doesNotThrow(() => assertQaToolAllowed('pull_game'));

  // publish_game is ALWAYS blocked
  assert.throws(
    () => assertQaToolAllowed('publish_game', { isPrivateDraftEligible: true, hasConfirmedBug: true }),
    /permanently forbidden/i
  );

  // save_draft blocked on published originals
  assert.throws(
    () => assertQaToolAllowed('save_draft', { isPrivateDraftEligible: false, hasConfirmedBug: true }),
    /published originals/i
  );

  // save_draft blocked without confirmed bug
  assert.throws(
    () => assertQaToolAllowed('save_draft', { isPrivateDraftEligible: true, hasConfirmedBug: false }),
    /confirmed bug/i
  );

  // save_draft allowed ONLY for eligible private draft with confirmed bug
  assert.doesNotThrow(() =>
    assertQaToolAllowed('save_draft', { isPrivateDraftEligible: true, hasConfirmedBug: true })
  );
});

test('isPrivateDraftEligible protects published originals and permits unpublished private drafts', () => {
  assert.equal(
    isPrivateDraftEligible({ publishedStatus: 'Published', draftStatus: 'No Draft' }),
    false
  );
  assert.equal(
    isPrivateDraftEligible({ publishedStatus: 'Published', draftStatus: 'Has Draft' }),
    false
  );
  // Eligibility now requires independent positive evidence for private visibility,
  // unpublished status, and an actual draft; labels alone are insufficient.
  assert.equal(
    isPrivateDraftEligible({
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      rawMetadata: { visibility: 'private', published: false, has_draft: true },
    }),
    true
  );
  assert.equal(
    isPrivateDraftEligible({
      publishedStatus: 'Private Draft',
      draftStatus: 'Draft',
      isPrivateDraft: true,
      rawMetadata: { visibility: 'private', published: false, is_draft: true },
    }),
    true
  );
});

test('discoverControlsFromSource identifies actual controls without assuming pause or restart shortcuts', () => {
  const minimalGame = discoverControlsFromSource('Minimal Clicker', {
    'game.js': 'canvas.addEventListener("pointerdown", () => { dropBlock(); });',
  });
  assert.equal(minimalGame.pointerSupported, true);
  assert.deepEqual(minimalGame.pauseControls, []);
  assert.deepEqual(minimalGame.restartControls, []);
  assert.deepEqual(minimalGame.actionKeys, []);

  const plan = buildAdaptiveTestPlan('Minimal Clicker', {
    'game.js': 'canvas.addEventListener("pointerdown", () => { dropBlock(); });',
  });
  assert.deepEqual(plan.pauseKeys, []);
  assert.deepEqual(plan.restartKeys, []);

  const seaside = buildAdaptiveTestPlan('Seaside Sandcastle Architect', {
    'game.js': 'const kingTide = 50; window.addEventListener("keydown", e => { if (e.code === "Space") drop(); });',
  });
  assert.equal(seaside.isSeasideSandcastle, true);
  assert.equal(seaside.gameCategory, 'timing_arcade');
  assert.ok(seaside.gameplayInputs.some((i) => i.type === 'tap'));
  assert.ok(seaside.gameplayInputs.some((i) => i.key === 'Space'));

  const shooter = classifyGameFromSource('Astro Blaster', {
    'main.js': 'function fireLaser() { bullet.y -= 10; }',
  });
  assert.equal(shooter.category, 'shooter');

  const puzzle = classifyGameFromSource('Grid Logic', {
    'board.js': 'const grid = [[0,1]];',
  });
  assert.equal(puzzle.category, 'puzzle_turn');
});

test('gameplay probes exclude pause, mute, and restart utility shortcuts', () => {
  const source = {
    'game.js': `
      const keys = ['ArrowLeft', 'ArrowRight', 'KeyA', 'KeyD', 'KeyP', 'KeyM', 'KeyR'];
      window.addEventListener('keydown', event => {
        if (event.code === 'KeyP') togglePause();
        if (event.code === 'KeyM') toggleMute();
        if (event.code === 'KeyR') restartGame();
        if (event.code === 'ArrowLeft' || event.code === 'ArrowRight' ||
            event.code === 'KeyA' || event.code === 'KeyD') movePlayer(event.code);
      });
      // Pause, mute, and restart controls are separate from gameplay.
      const labels = 'PAUSE MUTE SOUND RESTART';
    `,
  };
  const discovered = discoverControlsFromSource('Utility Shortcut Test', source);
  assert.deepEqual(discovered.actionKeys, ['ArrowLeft', 'ArrowRight', 'KeyA', 'KeyD']);
  assert.ok(discovered.pauseControls.includes('KeyP'));
  assert.ok(discovered.restartControls.includes('KeyR'));

  const plan = buildAdaptiveTestPlan('Utility Shortcut Test', source);
  const gameplayKeys = plan.gameplayInputs.filter((action) => action.type === 'key').map((action) => action.key);
  assert.deepEqual(gameplayKeys, ['ArrowLeft', 'ArrowRight', 'KeyA', 'KeyD']);
  assert.ok(plan.pauseKeys.includes('KeyP'));
  assert.ok(plan.restartKeys.includes('KeyR'));
});

test('adaptive plans target source-declared start and DOM gameplay buttons', () => {
  const source = {
    'game.js': `
      const $ = (selector) => root.querySelector(selector);
      root.innerHTML = '<button id="start">START MISSION</button><button id="left">LEFT</button><button id="right">RIGHT</button><button id="act">ACTION</button><button id="pause">PAUSE</button>';
      $('#start').onclick = start;
      $('#left').onclick = () => move(-1);
      $('#right').onclick = () => move(1);
      $('#act').onclick = action;
      $('#pause').onclick = pause;
    `,
  };
  const plan = buildAdaptiveTestPlan('Planetary Slingshot Pilot', source);
  assert.equal(plan.startSelectors[0], '#start');
  assert.deepEqual(discoverDomActionSelectors(source), ['#left', '#right', '#act']);
  assert.deepEqual(plan.domActionSelectors, ['#left', '#right', '#act']);

  const dataActionPlan = buildAdaptiveTestPlan('Mission Control', {
    'game.js': `root.querySelectorAll('[data-a]').forEach(button => button.onclick = () => act(button.dataset.a));`,
  });
  assert.deepEqual(dataActionPlan.domActionSelectors, ['[data-a]']);
});

test('source discovery extracts custom keyboard bindings and schedules only source-supported pointer actions', () => {
  const source = { 'index.html': `<canvas id="board"></canvas><script>
    const canvas = document.querySelector('canvas');
    window.addEventListener('keydown', event => { if (event.code === 'KeyZ') moveTile(); });
    canvas.addEventListener('pointerdown', event => selectTile(event.offsetX, event.offsetY));
  </script>` };
  const discovered = discoverControlsFromSource('Canvas Tile Puzzle', source);
  assert.deepEqual(discovered.actionKeys, ['KeyZ']);
  assert.equal(discovered.pointerSupported, true);
  assert.equal(discovered.touchSupported, true);
  const plan = buildAdaptiveTestPlan('Canvas Tile Puzzle', source);
  assert.ok(plan.gameplayInputs.some((action) => action.type === 'key' && action.key === 'KeyZ'));
  assert.ok(plan.gameplayInputs.some((action) => action.type === 'tap'));
  assert.ok(plan.gameplayInputs.some((action) => action.type === 'click'));
  const keyStatePlan = buildAdaptiveTestPlan('Fragile Cargo', { 'game.js': "let keys={}; onkeydown=e=>keys[e.key]=true; const move=(keys.ArrowRight||keys.d?1:0)-(keys.ArrowLeft||keys.a?1:0); c.onpointermove=e=>moveCargo(e.clientX);" });
  assert.ok(keyStatePlan.gameplayInputs.some((action) => action.type === 'key' && action.key === 'ArrowRight'));
  assert.ok(keyStatePlan.gameplayInputs.some((action) => action.type === 'key' && action.key === 'KeyD'));
  assert.ok(keyStatePlan.gameplayInputs.some((action) => action.type === 'drag'));
  const noHandlers = buildAdaptiveTestPlan('Unknown Canvas', { 'index.html': '<canvas id="game"></canvas>' });
  assert.equal(noHandlers.gameplayInputs.some((action) => action.type === 'tap' || action.type === 'click'), false);
});


test('canvas action regions are extracted from the active source type and mapped to touch and pointer coordinates', () => {
  const source = {
    'game.js': [
      'const G={"title":"Tidal Lockmaster","type":"gate","desc":"Operate sluice gates."};',
      'function run(){',
      "const c=document.createElement('canvas');c.width=720;c.height=1280;",
      "c.addEventListener('pointerdown', e => hit(e.offsetX,e.offsetY));",
      "const ranges={",
      "gate:[['in',63,1080,144],['eq',288,1080,144],['out',513,1080,144]],",
      "wind:[['less',90,1050,150],['more',480,1050,150]]",
      "}[G.type];",
      'for(const [name,x,y,width] of ranges){if(px>=x&&px<=x+width&&py>=y&&py<=y+80)action(name);}',
      '}',
    ].join('\n'),
  };
  const regions = discoverCanvasActionRegions(source);
  assert.deepEqual(regions.map((region) => region.name), ['in', 'eq', 'out']);
  assert.ok(Math.abs(regions[0].xRatio - 135 / 720) < 0.0001);
  assert.ok(Math.abs(regions[0].yRatio - 1120 / 1280) < 0.0001);

  const plan = buildAdaptiveTestPlan('Tidal Lockmaster', source);
  const pointerActions = plan.gameplayInputs.filter((action) => action.xRatio !== undefined);
  assert.equal(pointerActions.length, 3);
  assert.equal(pointerActions[0].type, 'tap');
  assert.equal(pointerActions[1].type, 'click');
  assert.equal(pointerActions[2].type, 'click');
  assert.deepEqual(pointerActions.map((action) => action.label), [
    'Source-derived canvas control (in)',
    'Source-derived canvas control (eq)',
    'Source-derived canvas control (out)',
  ]);
});


test('source canvas regions use touch-only and pointer-only events without inventing the other modality', () => {
  const base = [
    "const G={type:'gate'};",
    "const c=document.createElement('canvas');c.width=720;c.height=1280;",
    "const ranges={gate:[['in',63,1080,144],['out',513,1080,144]]}[G.type];",
    "for(const [name,bx,by,bw] of ranges){if(px>=bx&&px<=bx+bw&&py>=by&&py<=by+80)action(name);}",
  ];
  const touchOnly = buildAdaptiveTestPlan('Touch-only gate', {
    'game.js': [...base, "c.addEventListener('touchstart', hit);"].join('\n'),
  });
  const touchActions = touchOnly.gameplayInputs.filter((action) => action.xRatio !== undefined);
  assert.equal(touchActions.length, 2);
  assert.ok(touchActions.every((action) => action.type === 'tap'));

  const pointerOnly = buildAdaptiveTestPlan('Mouse-only gate', {
    'game.js': [...base, "c.addEventListener('mousedown', hit);"].join('\n'),
  });
  const pointerActions = pointerOnly.gameplayInputs.filter((action) => action.xRatio !== undefined);
  assert.equal(pointerActions.length, 2);
  assert.ok(pointerActions.every((action) => action.type === 'click'));
});

test('canvas action point resolves against the rendered canvas rectangle and falls back safely', () => {
  const action = { type: 'tap', xRatio: 0.25, yRatio: 0.75, label: 'test', delayMs: 1 } as const;
  assert.deepEqual(
    resolveAdaptiveCanvasInputPoint(action, { left: 10, top: 20, width: 400, height: 800 }, { x: 210, y: 420 }),
    { x: 110, y: 620 }
  );
  assert.deepEqual(
    resolveAdaptiveCanvasInputPoint(action, null, { x: 210, y: 420 }),
    { x: 210, y: 420 }
  );
});

test('canvas action region discovery refuses unknown game types and missing canvas dimensions', () => {
  assert.deepEqual(discoverCanvasActionRegions({
    'game.js': "const G={type:'unknown'};const ranges={gate:[['in',63,1080,144]]}[G.type];",
  }), []);
  assert.deepEqual(discoverCanvasActionRegions({
    'game.js': "const G={type:'gate'};const ranges={gate:[['in',63,1080,144]]}[G.type];",
  }), []);
});

test('source discovery probes numeric selection keys used by canvas tile games', () => {
  const source = {
    'game.js': "window.addEventListener('keydown', e => { const k=e.key.toLowerCase(); if (/^[1-9]$/.test(k)) choose(+k-1); });",
  };
  const discovered = discoverControlsFromSource('Number Tile Route', source);
  for (let digit = 1; digit <= 9; digit++) assert.ok(discovered.actionKeys.includes(`Digit${digit}`));
  const plan = buildAdaptiveTestPlan('Number Tile Route', source);
  for (let digit = 1; digit <= 9; digit++) {
    assert.ok(plan.gameplayInputs.some((action) => action.type === 'key' && action.key === `Digit${digit}`));
  }
});

test('source discovery extracts only declared digits from string.includes(event.key) handlers', () => {
  const source = {
    'game.js': "window.addEventListener('keydown', e => { if ('1234567'.includes(e.key)) choose(Number(e.key) - 1); });",
  };
  const discovered = discoverControlsFromSource('Honeycomb Heist', source);
  assert.deepEqual(
    discovered.actionKeys.filter((key) => /^Digit[1-9]$/.test(key)),
    ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7']
  );
  const plan = buildAdaptiveTestPlan('Honeycomb Heist', source);
  assert.deepEqual(
    plan.gameplayInputs.filter((action) => action.type === 'key' && /^Digit[1-9]$/.test(action.key || '')).map((action) => action.key),
    ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7']
  );
});

test('source discovery recognises explicit 1-9 tile instructions in canvas text', () => {
  const source = {
    'game.js': "ctx.fillText('Tap / click a tile or use 1-9 keys', 10, 20);",
  };
  const discovered = discoverControlsFromSource('Pollinator Flight Paths', source);
  for (let digit = 1; digit <= 9; digit++) {
    assert.ok(discovered.actionKeys.includes(`Digit${digit}`));
  }
  const plan = buildAdaptiveTestPlan('Pollinator Flight Paths', source);
  assert.equal(plan.gameplayInputs.filter((action) => action.type === 'key' && /^Digit[1-9]$/.test(action.key || '')).length, 9);
});

test('touch discovery does not infer touch support from mouse or click handlers', () => {
  const clickOnly = discoverControlsFromSource('Click Menu', {
    'game.js': "canvas.addEventListener('click', () => selectItem());",
  });
  assert.equal(clickOnly.pointerSupported, true);
  assert.equal(clickOnly.touchSupported, false);
  const clickPlan = buildAdaptiveTestPlan('Click Menu', {
    'game.js': "canvas.addEventListener('click', () => selectItem());",
  });
  assert.ok(clickPlan.gameplayInputs.some((action) => action.type === 'click'));
  assert.equal(clickPlan.gameplayInputs.some((action) => action.type === 'tap'), false);

  const mouseOnly = discoverControlsFromSource('Mouse Drag Puzzle', {
    'game.js': "canvas.addEventListener('mousedown', startDrag); canvas.addEventListener('mousemove', drag);",
  });
  assert.equal(mouseOnly.pointerSupported, true);
  assert.equal(mouseOnly.touchSupported, false);
  const mouseDragPlan = buildAdaptiveTestPlan('Mouse Drag Puzzle', {
    'game.js': "canvas.addEventListener('mousedown', startDrag); canvas.addEventListener('mousemove', drag);",
  });
  assert.ok(mouseDragPlan.gameplayInputs.some((action) => action.type === 'drag'));

  const touchDragPlan = buildAdaptiveTestPlan('Touch Drag Puzzle', {
    'game.js': "canvas.addEventListener('touchstart', startDrag); canvas.addEventListener('touchmove', drag);",
  });
  assert.ok(touchDragPlan.gameplayInputs.some((action) => action.type === 'drag'));

  const pointerEvents = discoverControlsFromSource('Touch Ready Game', {
    'game.js': "canvas.addEventListener('pointerdown', startAction);",
  });
  assert.equal(pointerEvents.pointerSupported, true);
  assert.equal(pointerEvents.touchSupported, true);

  const touchEvents = discoverControlsFromSource('Legacy Touch Game', {
    'game.js': "canvas.addEventListener('touchstart', startAction);",
  });
  assert.equal(touchEvents.touchSupported, true);
});

test('extractNumericMetricsFromText reads canvas HUD labels and values emitted as separate draw calls', () => {
  assert.equal(extractNumericMetricsFromText('SCORE | 120').score, 120);
  assert.equal(extractNumericMetricsFromText('POINTS | 1,250').score, 1250);
  assert.equal(extractNumericMetricsFromText('Level: 4').score, 4);
  assert.equal(extractNumericMetricsFromText('HIGH SCORE: 900\nSCORE: 12').score, 12);
  assert.equal(extractNumericMetricsFromText('BEST SCORE 1500 | LEVEL 3').score, 3);
  assert.equal(extractNumericMetricsFromText('HIGH SCORE: 900').score, null);
  assert.equal(extractNumericMetricsFromText('No score shown').score, null);
});

test('score probe reads numeric-only DOM HUD values as the live score', () => {
  assert.equal(extractNumericMetricsFromProbeText('', '\u2605 0/20', '').score, 0);
  assert.equal(extractNumericMetricsFromProbeText('', '\u2605 7/20', '').score, 7);
  assert.equal(extractNumericMetricsFromProbeText('Lives: 3', '\u2605 12/20', '').score, 12);
  assert.equal(extractNumericMetricsFromProbeText('', '', 'SCORE | 9').score, 9);
});

test('score probe recognizes star-counter progression drawn directly on canvas', () => {
  assert.equal(extractNumericMetricsFromProbeText('', '', 'ROUTE CHALLENGE | \u2605 | 0/12').score, 0);
  assert.equal(extractNumericMetricsFromProbeText('', '', 'ROUTE CHALLENGE | \u2605 | 5/12').score, 5);
  assert.equal(extractNumericMetricsFromProbeText('', '', '\u2605 11/18 | STREAK 2').score, 11);
  assert.equal(extractNumericMetricsFromProbeText('', '', 'STREAK 2 | HIGH SCORE 90').score, null);
});

test('score progression retains intermediate gains even when the final capture resets', () => {
  assert.equal(hasObservedScoreIncrease(0, [0, 5, 10, 0]), true);
  assert.equal(hasObservedScoreIncrease(10, [10, 14, 8]), true);
  assert.equal(hasObservedScoreIncrease(null, [0]), false);
  assert.equal(hasObservedScoreIncrease(null, [0, 3, 0]), true);
  assert.equal(hasObservedScoreIncrease(4, [4, 3, 4]), false);
});

test('event-driven canvas puzzles do not require passive animation frames', () => {
  assert.equal(sourceDeclaresContinuousAnimationLoop({
    'game.js': "function draw() { renderBoard(); } canvas.addEventListener('pointerdown', choose);",
  }), false);
  assert.equal(sourceDeclaresContinuousAnimationLoop({
    'game.js': 'function frame() { draw(); requestAnimationFrame(frame); }',
  }), true);
  assert.equal(sourceDeclaresContinuousAnimationLoop({
    'game.js': 'setInterval(updateTimer, 1000);',
  }), true);
  assert.equal(sourceDeclaresContinuousAnimationLoop({
    'styles.css': '@keyframes pulse { from { opacity: 0; } to { opacity: 1; } }',
  }), false);
});

test('owner-only preview sign-in gates are non-blocking only for isolated CI source-bundle testing', () => {
  assert.equal(isOwnerOnlyDraftPreviewAuthGate(401, ''), true);
  assert.equal(isOwnerOnlyDraftPreviewAuthGate(403, 'Sign in to play'), true);
  assert.equal(isOwnerOnlyDraftPreviewAuthGate(200, 'Please sign in required to play'), true);
  assert.equal(isOwnerOnlyDraftPreviewAuthGate(200, 'Access denied by Cloudflare Access'), true);
  assert.equal(isOwnerOnlyDraftPreviewAuthGate(200, 'You are not authorized to view this private draft'), true);
  assert.equal(isOwnerOnlyDraftPreviewAuthGate(200, '', 'https://www.astrocade.com/login?next=%2Fgames%2Fprivate'), true);
  assert.equal(isOwnerOnlyDraftPreviewAuthGate(404, '404 not found'), false);
  assert.equal(isOwnerOnlyDraftPreviewAuthGate(404, 'Access denied'), false);
  assert.equal(isOwnerOnlyDraftPreviewAuthGate(200, 'Access denied'), false);
  assert.equal(isOwnerOnlyDraftPreviewAuthGate(200, 'The game is ready'), false);
});

test('private preview absence is not applicable only after real gameplay completes on the exact private source bundle', () => {
  assert.equal(isPrivateDraftPreviewUnavailableToIsolatedCi(true, false, 'genuine_browser_bundle', true), true);
  assert.equal(isPrivateDraftPreviewUnavailableToIsolatedCi(true, false, 'genuine_browser_bundle', false), false);
  assert.equal(isPrivateDraftPreviewUnavailableToIsolatedCi(true, true, 'live_preview', true), false);
  assert.equal(isPrivateDraftPreviewUnavailableToIsolatedCi(true, false, 'preview_unavailable', true), false);
  assert.equal(isPrivateDraftPreviewUnavailableToIsolatedCi(false, false, 'genuine_browser_bundle', true), false);
});

test('evaluateGameQaOutcome classifies unverified/inconclusive zero-error games as NEEDS_REVIEW, never FAIL', () => {
  const inconclusive = evaluateGameQaOutcome({
    loaded: true,
    realGameplayExecuted: true,
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
    steps: [
      { id: 'load', name: 'Game loads', passed: true, status: 'passed', detail: 'Loaded', durationMs: 100 },
      {
        id: 'pointer_controls',
        name: 'Pointer & touch controls',
        passed: false,
        status: 'inconclusive',
        detail: 'Touch/pointer events were dispatched without runtime errors, but no isolated state delta could be verified automatically.',
        durationMs: 200,
      },
      {
        id: 'scoring',
        name: 'Scoring progression',
        passed: false,
        status: 'inconclusive',
        detail: 'Score appears canvas-rendered; could not verify automatically.',
        durationMs: 100,
      },
    ],
    hadVisualChange: false,
    scoreChanged: false,
  });

  assert.equal(inconclusive.finalStatus, 'NEEDS_REVIEW');
  assert.equal(inconclusive.bugs.length, 0);
  assert.ok(inconclusive.reviewReasons.length >= 2);
});

test('auto-start games do not require a separate start transition after gameplay controls are verified', () => {
  const steps = [
    { id: 'load', name: 'Game loads', passed: true, status: 'passed', detail: 'Loaded', durationMs: 100 },
    { id: 'start', name: 'Start interaction', passed: false, status: 'inconclusive', detail: 'No separate start transition was isolated.', durationMs: 100 },
    { id: 'pointer_controls', name: 'Pointer & touch controls', passed: true, status: 'passed', detail: 'Pointer input changed game state.', durationMs: 100 },
    { id: 'scoring', name: 'Scoring progression', passed: true, status: 'passed', detail: 'Score increased.', durationMs: 100 },
  ];
  const result = evaluateGameQaOutcome({
    loaded: true,
    realGameplayExecuted: true,
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
    steps,
    hadVisualChange: true,
    scoreChanged: true,
    hasExplicitStartControl: false,
  });

  assert.equal(steps.find((step) => step.id === 'start')?.status, 'not_applicable');
  assert.equal(result.finalStatus, 'PASS');
  assert.equal(result.bugs.length, 0);
  assert.equal(result.reviewReasons.length, 0);
});

test('an explicit or unverified start control remains a review blocker', () => {
  const base = [
    { id: 'load', name: 'Game loads', passed: true, status: 'passed', detail: 'Loaded', durationMs: 100 },
    { id: 'start', name: 'Start interaction', passed: false, status: 'inconclusive', detail: 'Start control did not transition.', durationMs: 100 },
    { id: 'pointer_controls', name: 'Pointer & touch controls', passed: true, status: 'passed', detail: 'Pointer input changed game state.', durationMs: 100 },
  ];
  const explicit = evaluateGameQaOutcome({
    loaded: true, realGameplayExecuted: true, consoleErrors: [], pageErrors: [], networkErrors: [],
    steps: base.map((step) => ({ ...step })), hadVisualChange: true, scoreChanged: false,
    hasExplicitStartControl: true,
  });
  assert.equal(explicit.finalStatus, 'NEEDS_REVIEW');

  const noGameplayEvidence = evaluateGameQaOutcome({
    loaded: true, realGameplayExecuted: true, consoleErrors: [], pageErrors: [], networkErrors: [],
    steps: [
      ...base.slice(0, 2).map((step) => ({ ...step })),
      { id: 'pointer_controls', name: 'Pointer & touch controls', passed: false, status: 'inconclusive', detail: 'No state change.', durationMs: 100 },
    ],
    hadVisualChange: false, scoreChanged: false, hasExplicitStartControl: false,
  });
  assert.equal(noGameplayEvidence.finalStatus, 'NEEDS_REVIEW');
});

test('evaluateGameQaOutcome separates runtime_error, asset_failure, broken_controls, frozen_gameplay, and PASS outcomes', () => {
  // Genuine PASS with required checks succeeded (even when optional pause/restart were N/A)
  const working = evaluateGameQaOutcome({
    loaded: true,
    realGameplayExecuted: true,
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
    steps: [
      { id: 'load', name: 'Game loads', passed: true, status: 'passed', detail: 'Loaded', durationMs: 100 },
      { id: 'pause_resume', name: 'Pause & resume', passed: true, status: 'not_applicable', detail: 'Skipped', durationMs: 10 },
    ],
    hadVisualChange: true,
    scoreChanged: true,
  });
  assert.equal(working.finalStatus, 'PASS');
  assert.equal(working.bugs.length, 0);
  assert.equal(working.reviewReasons.length, 0);

  // Genuine FAIL with separate asset_failure + runtime_error + confirmed control failure
  const failed = evaluateGameQaOutcome({
    loaded: true,
    realGameplayExecuted: true,
    consoleErrors: ['AudioWorklet error'],
    pageErrors: ['TypeError: Cannot read properties of null'],
    networkErrors: ['HTTP 404 on http://127.0.0.1/game.js'],
    steps: [],
    hadVisualChange: false,
    scoreChanged: false,
    confirmedControlFailures: [
      {
        controlName: 'Keyboard (Space)',
        reason: 'Pressing Space threw TypeError',
        evidence: 'TypeError in handleDrop',
      },
    ],
  });
  assert.equal(failed.finalStatus, 'FAIL');
  assert.ok(failed.bugs.some((b) => b.category === 'runtime_error' && b.severity === 'critical'));
  assert.ok(failed.bugs.some((b) => b.category === 'asset_failure' && b.severity === 'critical'));
  assert.ok(failed.bugs.some((b) => b.category === 'broken_controls' && b.severity === 'major'));

  // A confirmed control failure and its failed step must not create duplicate bug records.
  const duplicateControl = evaluateGameQaOutcome({
    loaded: true,
    realGameplayExecuted: true,
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
    steps: [{
      id: 'pointer_controls',
      name: 'Pointer & touch controls',
      passed: false,
      status: 'failed',
      detail: 'Pointer input threw TypeError.',
      evidence: 'TypeError in handlePointer',
      durationMs: 100,
    }],
    hadVisualChange: true,
    scoreChanged: false,
    confirmedControlFailures: [{
      controlName: 'Pointer input',
      reason: 'Pointer input threw TypeError.',
      evidence: 'TypeError in handlePointer',
    }],
  });
  assert.equal(duplicateControl.bugs.length, 1);
  assert.equal(duplicateControl.bugs[0].category, 'broken_controls');
});

test('reclassifyLegacyQaReport converts unsupported FAILs to NEEDS_REVIEW while preserving history, screenshots, and genuine FAILs', () => {
  const legacyUnsupported: GameQaReport = {
    gameId: 'g-legacy',
    title: 'Antique Radio Repair',
    isPrivateDraft: false,
    publishedStatus: 'public',
    draftStatus: 'Unknown',
    gameCategory: 'timing_arcade',
    executionMode: 'genuine_browser_hosted',
    realGameplayExecuted: true,
    loadingResult: 'loaded',
    controlsTested: ['touch', 'pointer', 'keyboard'],
    featuresTested: [
      { id: 'load', name: 'Game loads', passed: true, detail: 'Loaded', durationMs: 100 },
      {
        id: 'pointer_controls',
        name: 'Pointer & touch controls',
        passed: false,
        detail: 'Touch/pointer events dispatched; no distinct state delta isolated.',
        durationMs: 200,
      },
      {
        id: 'pause_resume',
        name: 'Pause & resume controls',
        passed: false,
        detail: 'No dedicated pause/resume control detected on stage.',
        durationMs: 100,
      },
      {
        id: 'runtime_stability',
        name: 'Zero critical runtime errors',
        passed: false,
        detail: '1 console error(s)',
        durationMs: 50,
      },
    ],
    screenshots: [
      {
        id: 'shot-keep',
        label: '01 Initial Load',
        url: '/api/qa/screenshots/shot-keep.png',
        capturedAt: '2026-11-15T12:00:00Z',
      },
    ],
    consoleErrors: ["Provider's accounts list is empty."],
    pageErrors: [],
    networkErrors: ['POST https://www.google.com/ccm/collect?foo=1: net::ERR_ABORTED'],
    bugsDiscovered: [
      { id: 'bug-console-0', severity: 'major', category: 'runtime_error', message: "Console error: Provider's accounts list is empty." },
      { id: 'bug-net-0', severity: 'major', category: 'load_failure', message: 'Failed asset/network request: POST https://www.google.com/ccm/collect?foo=1: net::ERR_ABORTED' },
      { id: 'bug-frozen', severity: 'critical', category: 'frozen_gameplay', message: 'Canvas/DOM showed zero visual or score changes across animation frames and simulated inputs.' },
      { id: 'bug-pointer_controls', severity: 'major', category: 'broken_controls', message: 'Pointer & touch controls: Touch/pointer events dispatched; no distinct state delta isolated.' },
      { id: 'bug-pause_resume', severity: 'minor', category: 'feature_failure', message: 'Pause & resume controls: No dedicated pause/resume control detected on stage.' },
    ],
    repairRecord: null,
    retestReport: null,
    finalStatus: 'FAIL',
    testedAt: '2026-11-15T12:00:00Z',
    durationMs: 3000,
  };

  const cleaned = reclassifyLegacyQaReport(legacyUnsupported);
  assert.equal(cleaned.changed, true);
  // Strictly NEEDS_REVIEW - never auto-promoted to PASS
  assert.equal(cleaned.report.finalStatus, 'NEEDS_REVIEW');
  assert.equal(cleaned.report.bugsDiscovered.length, 0);
  assert.equal(cleaned.report.screenshots.length, 1);
  assert.equal(cleaned.report.screenshots[0].id, 'shot-keep');
  assert.equal(
    cleaned.report.featuresTested.find((s) => s.id === 'pause_resume')?.status,
    'not_applicable'
  );
  assert.ok((cleaned.report.reviewReasons ?? []).length > 0);

  // Genuine crash report MUST stay FAIL
  const realCrash: GameQaReport = {
    ...legacyUnsupported,
    gameId: 'g-crash',
    consoleErrors: [],
    networkErrors: [],
    pageErrors: ['ReferenceError: drawBoard is not defined'],
    bugsDiscovered: [
      {
        id: 'bug-pageerr-0',
        severity: 'critical',
        category: 'runtime_error',
        message: 'Uncaught page error: ReferenceError: drawBoard is not defined',
      },
    ],
  };
  const keptCrash = reclassifyLegacyQaReport(realCrash);
  assert.equal(keptCrash.report.finalStatus, 'FAIL');
  assert.equal(keptCrash.report.bugsDiscovered.length, 1);
});

test('batch queue skips already-tested games on resume and summarizes statuses including needsReview', () => {
  const games: GameInventoryItem[] = [
    { id: 'g1', title: 'Seaside Sandcastle Architect', publishedStatus: 'Published', draftStatus: 'No Draft', playCount: 10 },
    { id: 'g2', title: 'Broken Draft', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0 },
    { id: 'g3', title: 'Uncertain Game', publishedStatus: 'Published', draftStatus: 'No Draft', playCount: 5 },
    { id: 'g4', title: 'Pending Game', publishedStatus: 'Published', draftStatus: 'No Draft', playCount: 5 },
  ];

  const mockReportBase = {
    isPrivateDraft: false,
    publishedStatus: 'Published',
    draftStatus: 'No Draft',
    gameCategory: 'timing_arcade' as const,
    executionMode: 'genuine_browser_bundle' as const,
    realGameplayExecuted: true,
    loadingResult: 'loaded' as const,
    controlsTested: ['pointer/touch', 'keyboard'],
    featuresTested: [],
    screenshots: [],
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
    bugsDiscovered: [],
    repairRecord: null,
    retestReport: null,
    testedAt: '2026-11-15T10:00:00Z',
    durationMs: 2500,
  };

  const reports: Record<string, GameQaReport> = {
    g1: { ...mockReportBase, gameId: 'g1', title: 'Seaside Sandcastle Architect', finalStatus: 'PASS' },
    g2: { ...mockReportBase, gameId: 'g2', title: 'Broken Draft', isPrivateDraft: true, finalStatus: 'REPAIRED_RETEST_PASSED' },
    g3: { ...mockReportBase, gameId: 'g3', title: 'Uncertain Game', finalStatus: 'NEEDS_REVIEW' },
  };

  assert.equal(getNextPendingGameIndex(games, reports), 3);
  const summary = summarizeQaReports(games, reports);
  assert.equal(summary.totalDiscovered, 4);
  assert.equal(summary.tested, 3);
  assert.equal(summary.passed, 2);
  assert.equal(summary.needsReview, 1);
  assert.equal(summary.repaired, 1);
  assert.equal(summary.awaiting, 1);

  const batch = createInitialBatchState(games, reports, 2, true);
  assert.equal(batch.completedCount, 3);
  assert.equal(batch.itemStatuses.g1, 'passed');
  assert.equal(batch.itemStatuses.g2, 'repaired');
  assert.equal(batch.itemStatuses.g3, 'needs_review');
  assert.equal(batch.itemStatuses.g4, 'waiting');
  assert.equal(formatQaStatusLabel('NEEDS_REVIEW'), 'NEEDS REVIEW');
  assert.equal(formatQaStatusLabel('REPAIRED_RETEST_PASSED'), 'REPAIRED \u2014 RETEST PASSED');
});

test('generateStructuredQaReportExport produces valid versioned JSON schema with all required fields and local screenshot notes', () => {
  const game: GameInventoryItem = {
    id: 'game-123',
    title: 'Seaside Sandcastle Architect',
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 15,
    isPrivateDraft: true,
  };

  const report: GameQaReport = {
    gameId: 'game-123',
    title: 'Seaside Sandcastle Architect',
    isPrivateDraft: true,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    gameCategory: 'timing_arcade',
    executionMode: 'genuine_browser_bundle',
    realGameplayExecuted: true,
    loadingResult: 'loaded',
    controlsTested: ['touch', 'pointer', 'keyboard'],
    featuresTested: [
      { id: 'load', name: 'Game loads', passed: true, status: 'passed', detail: 'Loaded canvas', durationMs: 200 },
    ],
    screenshots: [
      { id: 'shot-1', label: 'Initial Load', url: '/api/qa/screenshots/shot-1.png', capturedAt: '2026-11-15T12:00:00Z' },
    ],
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
    bugsDiscovered: [],
    reviewReasons: ['Score indicator not found in DOM text.'],
    repairRecord: null,
    retestReport: null,
    finalStatus: 'NEEDS_REVIEW',
    testedAt: '2026-11-15T12:00:00Z',
    durationMs: 1500,
  };

  const exported = generateStructuredQaReportExport(game, report);
  const jsonString = JSON.stringify(exported, null, 2);
  const parsed = JSON.parse(jsonString);

  // Validate all required versioned fields exist
  assert.equal(parsed.schema_version, '1.0.0');
  assert.ok(parsed.generated_at);
  assert.equal(parsed.game_title, 'Seaside Sandcastle Architect');
  assert.equal(parsed.game_id, 'game-123');
  assert.equal(parsed.visibility, 'private_draft');
  assert.equal(parsed.qa_status, 'NEEDS_REVIEW');
  assert.equal(parsed.actual_gameplay_executed, true);
  assert.ok(parsed.test_environment);
  assert.equal(parsed.loading_result, 'loaded');
  assert.deepEqual(parsed.controls_tested, ['touch', 'pointer', 'keyboard']);
  assert.ok(Array.isArray(parsed.features_tested));
  assert.ok(parsed.observed_behaviour);
  assert.ok(Array.isArray(parsed.confirmed_errors));
  assert.ok(Array.isArray(parsed.reproduction_steps));
  assert.ok(Array.isArray(parsed.screenshots));
  assert.equal(parsed.screenshots[0].access_note, 'Note: Local screenshot capture URL accessible only within this applet session.');
  assert.ok(Array.isArray(parsed.console_errors));
  assert.ok(Array.isArray(parsed.page_errors));
  assert.ok(Array.isArray(parsed.network_errors));
  assert.equal(parsed.confidence_level, 'medium');
  assert.equal(parsed.manual_review_required, true);
  assert.ok(Array.isArray(parsed.review_reasons));
  assert.deepEqual(parsed.evidence_counts, { passed: 1, failed: 0, inconclusive: 0, not_applicable: 0 });
  assert.equal(parsed.repair_verification, 'not_attempted');

  const legacyInconclusiveExport = generateStructuredQaReportExport(game, {
    ...report,
    featuresTested: [
      { id: 'load', name: 'Game loads', passed: true, detail: 'Loaded', durationMs: 100 },
      { id: 'pointer_controls', name: 'Pointer controls', passed: false, detail: 'Input dispatched; no isolated state change.', durationMs: 120 },
    ],
  });
  assert.equal(legacyInconclusiveExport.features_tested[1].status, 'inconclusive');
  assert.deepEqual(legacyInconclusiveExport.evidence_counts, { passed: 1, failed: 0, inconclusive: 1, not_applicable: 0 });
  assert.ok(legacyInconclusiveExport.reproduction_steps[1].startsWith('[inconclusive]'));

  const unverifiedRepair = generateStructuredQaReportExport(game, {
    ...report,
    realGameplayExecuted: false,
    repairRecord: {
      attempted: true, eligiblePrivateDraft: true, applied: true, savedToAstrocade: false,
      method: 'ai_assisted', summary: 'Patch prepared but not retested.', patchedFiles: [], timestamp: '2026-11-15T12:00:00Z',
    },
    retestReport: null,
  });
  assert.equal(unverifiedRepair.confidence_level, 'low');
  assert.equal(unverifiedRepair.repair_verification, 'unverified');

  // Verify untested game handles missing evidence honestly
  const untestedExport = generateStructuredQaReportExport(game, null);
  assert.equal(untestedExport.qa_status, 'NOT_TESTED');
  assert.equal(untestedExport.actual_gameplay_executed, false);
  assert.equal(untestedExport.confidence_level, 'low');
  assert.equal(untestedExport.confirmed_errors.length, 0);

  // Verify export is pure side-effect-free (does not trigger repair or publishing)
  assert.equal(untestedExport.repair_history, null);
});


test('pull_game retrieval failures remain needs-review and never become confirmed game bugs', () => {
  const game: GameInventoryItem = {
    id: 'draft-123',
    title: 'Example Draft',
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
  };
  const report = createPullFailureReviewReport(
    game,
    'Astrocade API temporarily unavailable',
    true
  );

  assert.equal(report.finalStatus, 'NEEDS_REVIEW');
  assert.equal(report.realGameplayExecuted, false);
  assert.equal(report.executionMode, 'failed_to_launch');
  assert.deepEqual(report.bugsDiscovered, []);
  assert.deepEqual(report.pageErrors, []);
  assert.deepEqual(report.networkErrors, ['Astrocade API temporarily unavailable']);
  assert.match(report.reviewReasons?.[0] ?? '', /source retrieval failed/);
  assert.equal(report.repairRecord, null);
});


test('missing game source does not falsely claim pointer or touch support', () => {
  const discovered = discoverControlsFromSource('Hosted Only Game');
  assert.equal(discovered.pointerSupported, false);
  assert.equal(discovered.touchSupported, false);

  const plan = buildAdaptiveTestPlan('Hosted Only Game');
  assert.equal(plan.gameplayInputs.some((action) => action.type === 'tap'), false);
  assert.equal(plan.gameplayInputs.some((action) => action.type === 'click'), false);
});


test('repair retest passes only after the saved draft was independently re-pulled', () => {
  assert.equal(isVerifiedRepairRetestPass(true, 'PASS'), true);
  assert.equal(isVerifiedRepairRetestPass(false, 'PASS'), false);
  assert.equal(isVerifiedRepairRetestPass(true, 'NEEDS_REVIEW'), false);
  assert.equal(isVerifiedRepairRetestPass(true, 'FAIL'), false);
});


test('browser infrastructure startup failure is needs-review, not a confirmed game load bug', () => {
  const outcome = evaluateGameQaOutcome({
    loaded: false,
    infrastructureFailure: 'Chromium executable unavailable',
    realGameplayExecuted: false,
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
    steps: [],
    hadVisualChange: false,
    scoreChanged: false,
  });
  assert.equal(outcome.finalStatus, 'NEEDS_REVIEW');
  assert.deepEqual(outcome.bugs, []);
  assert.match(outcome.reviewReasons[0] ?? '', /browser infrastructure was unavailable/);
});


test('canvas start label matcher recognizes common start prompts without matching utility controls', () => {
  for (const label of ['PLAY', 'START', 'START / RESTART', 'TAP TO PLAY', 'TAP TO BEGIN', 'CLICK TO BEGIN', 'PRESS TO BEGIN', 'TAP TO CONTINUE', 'START GAME', 'BEGIN GAME']) {
    assert.match(label, CANVAS_START_LABEL_PATTERN);
  }
  for (const label of ['PAUSE', 'RESUME', 'RESTART', 'QUIT', 'BUY']) {
    assert.doesNotMatch(label, CANVAS_START_LABEL_PATTERN);
  }
});
