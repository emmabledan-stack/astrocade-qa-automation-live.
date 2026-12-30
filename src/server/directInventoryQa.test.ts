import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeterministicCanvasHudRepair, selectCompleteRepairSourceFiles } from './repairService';
import {
  DIRECT_INVENTORY_REPAIR_TARGET,
  DIRECT_INVENTORY_MAX_GAMES,
  DIRECT_INVENTORY_MAX_REPAIR_ATTEMPTS,
  filterSafePrivateDraftCandidates,
  canStartDirectInventoryRepairPhase,
  DIRECT_INVENTORY_WORKER_LEASE_TTL_MS,
  fileMapsExactlyMatch,
  hasMetDirectInventoryRepairTarget,
  calculateDirectInventoryRepairTarget,
  shouldRetrySavedRepair,
  mergeRetestDiagnostics,
  selectUnresolvedBugPriorityGameIds,
  mergeDirectInventoryPriorityGameIds,
  summarizeDirectInventoryReports,
  createSourceDiagnosticReport,
  createRepairDiagnosisFailureReport,
  inspectSourceDeterministically,
  withDirectInventoryWorkerLease,
} from './directInventoryQa';

test('repair phase waits for the entire read-only batch and skips after any inspection error', () => {
  assert.equal(canStartDirectInventoryRepairPhase(true, 30, 30, []), true);
  assert.equal(canStartDirectInventoryRepairPhase(true, 28, 30, []), false);
  assert.equal(canStartDirectInventoryRepairPhase(true, 30, 30, ['one game failed to inspect']), false);
  assert.equal(canStartDirectInventoryRepairPhase(false, 30, 30, []), false);
});

test('repair context prioritises the game entrypoint when helper modules exceed the file-count budget', () => {
  const files = {
    'helpers/one.js': 'const one = 1;',
    'helpers/two.js': 'const two = 2;',
    'helpers/three.js': 'const three = 3;',
    'helpers/four.js': 'const four = 4;',
    'helpers/five.js': 'const five = 5;',
    'helpers/six.js': 'const six = 6;',
    'helpers/seven.js': 'const seven = 7;',
    'helpers/eight.js': 'const eight = 8;',
    'game.js': 'function updateScore(){ score += 1; }',
  };
  const selected = selectCompleteRepairSourceFiles(files, 9000, 8);
  assert.equal(selected.included[0]?.[0], 'game.js');
  assert.equal(selected.included.some(([name]) => name === 'game.js'), true);
  assert.equal(selected.excluded.includes('helpers/eight.js'), true);
});

test('post-repair retest diagnostics preserve newly discovered bugs and failed steps', () => {
  const originalBug = { id: 'bug-original', message: 'Original HUD collision', evidence: 'Before repair' };
  const retestBug = { id: 'bug-retest', message: 'Remaining HUD collision', evidence: 'After repair' };
  const diagnostics = mergeRetestDiagnostics(
    { bugsDiscovered: [originalBug] } as any,
    {
      bugsDiscovered: [originalBug, retestBug],
      reviewReasons: ['Retest still reports a HUD collision.'],
      featuresTested: [
        { id: 'hud_layout', name: 'HUD layout', status: 'failed', detail: 'HUD labels still overlap.' },
        { id: 'mobile_controls', name: 'Mobile controls', status: 'passed', detail: 'Touch controls respond.' },
      ],
    } as any
  );
  assert.deepEqual(diagnostics.bugsDiscovered, [originalBug, retestBug]);
  assert.deepEqual(diagnostics.reviewReasons, ['Retest still reports a HUD collision.']);
  assert.equal(diagnostics.failedSteps.length, 1);
  assert.equal(diagnostics.failedSteps[0].id, 'hud_layout');
});

test('direct inventory reports distinct retrieval, gameplay, bug, patch, persistence and retest counts', () => {
  const report = (overrides: Record<string, unknown> = {}) => ({
    gameId: 'game-1',
    title: 'Test Game',
    isPrivateDraft: true,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    gameCategory: 'arcade',
    executionMode: 'genuine_browser_bundle',
    realGameplayExecuted: true,
    loadingResult: 'loaded',
    controlsTested: [],
    featuresTested: [],
    screenshots: [],
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
    bugsDiscovered: [],
    repairRecord: null,
    retestReport: null,
    finalStatus: 'PASS',
    testedAt: new Date(0).toISOString(),
    durationMs: 1,
    ...overrides,
  }) as unknown as import('../types/astrocade.ts').GameQaReport;

  const reports = [
    report({
      bugsDiscovered: [{ category: 'hud', message: 'Score overlaps HUD' }, { category: 'controls', message: 'Tap misses target' }],
      repairRecord: { attempted: true, applied: true, savedToAstrocade: true },
      retestReport: { ran: true, passed: true, summary: 'Passed', testedAt: new Date(0).toISOString() },
      finalStatus: 'REPAIRED_RETEST_PASSED',
    }),
    report({
      realGameplayExecuted: false,
      bugsDiscovered: [{ category: 'runtime', message: 'Confirmed exception' }],
      repairRecord: { attempted: true, applied: true, savedToAstrocade: false },
      finalStatus: 'NEEDS_REVIEW',
    }),
    report({
      bugsDiscovered: [],
      retestReport: { ran: true, passed: false, summary: 'Retest failed', testedAt: new Date(0).toISOString() },
      finalStatus: 'FAIL',
    }),
  ];

  assert.deepEqual(summarizeDirectInventoryReports(reports), {
    retrievedCount: 3,
    inspectedCount: 3,
    testedCount: 2,
    confirmedBugCount: 3,
    repairAttemptedCount: 2,
    patchAppliedCount: 2,
    savedVerifiedCount: 1,
    retestedCount: 2,
    successfulRetestCount: 1,
  });
});

test('repair context includes only complete files and never silently truncates a large source file', () => {
  const large = 'x'.repeat(9001);
  const files = {
    'notes.txt': 'small notes',
    'game.js': 'const start = true;',
    'index.html': '<main>complete</main>',
    'large-game.js': large,
  };
  const selected = selectCompleteRepairSourceFiles(files, 9000, 8);
  assert.deepEqual(selected.included.map(([name]) => name), ['game.js', 'index.html', 'notes.txt']);
  assert.deepEqual(selected.excluded, ['large-game.js']);
  assert.equal(selected.included.find(([name]) => name === 'game.js')?.[1], files['game.js']);
  assert.equal(selected.included.some(([name]) => name === 'large-game.js'), false);
});

test('repair context respects aggregate character and file-count limits without partial file contents', () => {
  const files = {
    'one.js': 'a'.repeat(4000),
    'two.js': 'b'.repeat(4000),
    'three.js': 'c'.repeat(4000),
    'four.js': 'd'.repeat(100),
  };
  const selected = selectCompleteRepairSourceFiles(files, 8100, 2);
  assert.deepEqual(selected.included.map(([name]) => name), ['one.js', 'two.js']);
  assert.deepEqual(selected.excluded, ['three.js', 'four.js']);
  assert.equal(selected.included.reduce((sum, [, source]) => sum + source.length, 0), 8000);
});


test('deterministic canvas HUD repair rounds fractional score and harvest labels only with confirmed overlap evidence', () => {
  const source = [
    "function ui(){",
    "text('SCORE '+score,35,110,22,'#fff','left');",
    "text('FINAL SCORE  '+score,360,560,30);",
    "text('HARVEST '+s.harvest+'/4',360,900,26);",
    "}",
  ].join('\n');
  const bug = {
    id: 'hud-overlap',
    severity: 'major',
    category: 'feature_failure',
    message: 'Canvas HUD text overlap',
    evidence: '"SCORE 5.0668" overlaps "LEVEL 1"',
  } as any;

  const repair = createDeterministicCanvasHudRepair(
    { 'game.js': source, 'asset_map.json': '{}' },
    [bug]
  );

  assert.equal(repair?.canSafelyRepair, true);
  assert.equal(repair?.method, 'deterministic');
  assert.match(repair?.patchedFilesMap['game.js'] || '', /SCORE '\+Math\.round\(score\)/);
  assert.match(repair?.patchedFilesMap['game.js'] || '', /FINAL SCORE  '\+Math\.round\(score\)/);
  assert.match(repair?.patchedFilesMap['game.js'] || '', /HARVEST '\+Math\.round\(s\.harvest\)\+'\/4'/);
  assert.equal(repair?.patchedFilesMap['asset_map.json'], '{}', 'unrelated assets remain byte-for-byte unchanged');
});

test('deterministic canvas HUD repair makes the exact terminal overlay opaque when text collisions are confirmed', () => {
  const source = "function draw(){x.fillStyle='#000b';x.fillRect(60,450,600,370);}";
  const bug = {
    id: 'overlay-overlap',
    severity: 'major',
    category: 'feature_failure',
    message: 'Canvas text labels overlap',
    evidence: '"GREENHOUSE" overlaps "SAVE THE STATION"; "RADIO ROOM" is occluded by foreground overlay',
  } as any;
  const repair = createDeterministicCanvasHudRepair({ 'game.js': source }, [bug]);
  assert.equal(repair?.canSafelyRepair, true);
  assert.equal(repair?.patchedFilesMap['game.js'], "function draw(){x.fillStyle='#071321';x.fillRect(60,450,600,370);}");
});


test('deterministic HUD repairs recognise the exact confirmed overlap evidence from manual run 50586845744', () => {
  const scoreSource = [
    "function ui(){",
    "text('SCORE '+score,35,110,22,'#fff','left');",
    "text('FINAL SCORE  '+score,360,560,30);",
    "text('HARVEST '+s.harvest+'/4',360,900,26);",
    "}",
  ].join('\n');
  const windFarmBug = {
    id: 'wind-farm-hud',
    severity: 'major',
    category: 'hud',
    message: 'HUD & canvas text layout overlap check: Detected overlapping canvas text labels: "SCORE 5.066800000000005" overlaps "LEVEL 1" by 68px at y=110',
    evidence: '"SCORE 5.066800000000005" overlaps "LEVEL 1" by 68px at y=110',
  } as any;
  const greenhouseBug = {
    id: 'four-season-hud',
    severity: 'major',
    category: 'hud',
    message: 'HUD & canvas text layout overlap check: Detected overlapping canvas text labels: "SCORE 1.4000999999999995" overlaps "LEVEL 1" by 83px at y=110; "SCORE 9.249600000000019" overlaps "LEVEL 1" by 68px at y=110',
    evidence: '"SCORE 1.4000999999999995" overlaps "LEVEL 1" by 83px at y=110; "SCORE 9.249600000000019" overlaps "LEVEL 1" by 68px at y=110',
  } as any;
  const windFarmRepair = createDeterministicCanvasHudRepair({ 'game.js': scoreSource }, [windFarmBug]);
  const greenhouseRepair = createDeterministicCanvasHudRepair({ 'game.js': scoreSource }, [greenhouseBug]);
  assert.equal(windFarmRepair?.canSafelyRepair, true);
  assert.equal(greenhouseRepair?.canSafelyRepair, true);
  assert.match(windFarmRepair?.patchedFilesMap['game.js'] || '', /Math\.round\(score\)/);
  assert.match(greenhouseRepair?.patchedFilesMap['game.js'] || '', /Math\.round\(score\)/);

  const tundraBug = {
    id: 'tundra-overlay',
    severity: 'major',
    category: 'hud',
    message: 'HUD & canvas text layout overlap check: Detected overlapping canvas text labels: "GREENHOUSE" overlaps "SAVE THE STATION" by 131px at y=548; "RADIO ROOM" collides with / is occluded by foreground sprite/rect at y=718; "GREENHOUSE" overlaps "FAILED" by 7px at y=548',
    evidence: '"GREENHOUSE" overlaps "SAVE THE STATION" by 131px at y=548; "RADIO ROOM" collides with / is occluded by foreground sprite/rect at y=718; "GREENHOUSE" overlaps "FAILED" by 7px at y=548',
  } as any;
  const tundraRepair = createDeterministicCanvasHudRepair(
    { 'game.js': "function draw(){x.fillStyle='#000b';x.fillRect(60,450,600,370);}" },
    [tundraBug]
  );
  assert.equal(tundraRepair?.canSafelyRepair, true);
  assert.match(tundraRepair?.patchedFilesMap['game.js'] || '', /#071321/);
});

test('deterministic canvas HUD repair ignores unrelated canvas overlaps', () => {
  const source = "function draw(){x.fillStyle='#000b';x.fillRect(60,450,600,370);}";
  const bug = {
    id: 'different-overlap',
    severity: 'major',
    category: 'feature_failure',
    message: 'Canvas text labels overlap',
    evidence: '"INVENTORY" overlaps "MAP KEY"; unrelated to the terminal modal',
  } as any;
  assert.equal(createDeterministicCanvasHudRepair({ 'game.js': source }, [bug]), null);
});

test('deterministic canvas HUD repair never changes source for inconclusive or unrelated findings', () => {
  const source = "function ui(){text('SCORE '+score,35,110,22,'#fff','left');}";
  const inconclusive = {
    id: 'score-review',
    severity: 'minor',
    category: 'feature_failure',
    message: 'Scoring progression',
    evidence: 'Score was not observable; canvas HUD may be present.',
  } as any;
  const unrelated = {
    id: 'other',
    severity: 'major',
    category: 'feature_failure',
    message: 'A gameplay input failed',
    evidence: 'Player movement did not change.',
  } as any;
  assert.equal(createDeterministicCanvasHudRepair({ 'game.js': source }, [inconclusive]), null);
  assert.equal(createDeterministicCanvasHudRepair({ 'game.js': source }, [unrelated]), null);
});

test('direct inventory persistence verification accepts identical file maps regardless of key order', () => {
  assert.equal(fileMapsExactlyMatch({ 'index.html': '<main/>', 'game.js': 'start()' }, { 'game.js': 'start()', 'index.html': '<main/>' }), true);
});

test('direct inventory persistence verification rejects missing, extra, or changed files', () => {
  const expected = { 'index.html': '<main/>', 'game.js': 'start()' };
  assert.equal(fileMapsExactlyMatch(expected, { 'index.html': '<main/> ' , 'game.js': 'start()' }), false);
  assert.equal(fileMapsExactlyMatch(expected, { 'index.html': '<main/>' }), false);
  assert.equal(fileMapsExactlyMatch(expected, { 'index.html': '<main/>', 'game.js': 'start()', 'extra.js': 'x' }), false);
});

test('empty source maps cannot be treated as proof of a persisted repair', () => {
  assert.equal(fileMapsExactlyMatch({ 'index.html': 'app' }, {}), false);
});


test('direct inventory verifies exact private-draft identity, sync token and persisted files', async () => {
  const { verifyDirectInventorySnapshot } = await import('./directInventoryQa');
  const game = {
    id: 'requested-game',
    title: 'Private draft',
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  };
  const expected = { 'index.html': '<main>fixed</main>', 'game.js': 'start()' };
  const exactPull = {
    id: 'requested-game',
    title: 'Private draft',
    retrievalStatus: 'retrieved' as const,
    fileNames: ['index.html', 'game.js'],
    filesPreview: [],
    filesMap: expected,
    syncToken: 'fresh-token',
  };
  assert.equal(verifyDirectInventorySnapshot(game, exactPull, expected).verified, true);
  assert.equal(verifyDirectInventorySnapshot(game, { ...exactPull, id: 'other-game' }, expected).verified, false);
  assert.equal(verifyDirectInventorySnapshot(game, { ...exactPull, syncToken: undefined }, expected).verified, false);
  assert.equal(verifyDirectInventorySnapshot(game, { ...exactPull, filesMap: { ...expected, 'game.js': 'old()' } }, expected).verified, false);
  assert.equal(verifyDirectInventorySnapshot(game, { ...exactPull, filesMap: { 'index.html': expected['index.html'] } }, expected).verified, false);
});


test('deterministic source diagnostics catch malformed JavaScript, JSON and inline HTML scripts', async () => {
  const { inspectSourceDeterministically } = await import('./directInventoryQa');
  const result = inspectSourceDeterministically({
    'game.js': 'function broken( {',
    'game_config.json': '{ invalid json',
    'index.html': '<main>ok</main><script>function brokenInline( {</script><script type="application/json">{"ok":true}</script><script src="external.js"></script>',
  });
  assert.equal(result.passed, false);
  assert.equal(result.issues.length, 3);
  assert.match(result.issues[0], /^JavaScript syntax validation failed for game\.js: .+ at line 1, column \d+$/);
  assert.equal(result.issues[1], 'JSON parsing failed for game_config.json.');
  assert.match(result.issues[2], /^Inline JavaScript syntax validation failed for index\.html \(script 1\): .+ at line 1, column \d+$/);
});

test('inline HTML diagnostics ignore external scripts and non-JavaScript data blocks', async () => {
  const { inspectSourceDeterministically } = await import('./directInventoryQa');
  const result = inspectSourceDeterministically({
    'index.html': '<script src="game.js"></script><script type="application/json">{"score":0}</script><script type="module">const score = 1;</script>',
  });
  assert.deepEqual(result, { passed: true, issues: [] });
});

test('direct inventory selection rotates across the eligible private-draft catalogue', async () => {
  const { selectRotatingEligibleGames } = await import('./directInventoryQa');
  const games = Array.from({ length: 26 }, (_, index) => ({
    id: `game-${String(index).padStart(2, '0')}`,
    title: `Game ${index}`,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  })).reverse();
  const twoHourMs = 2 * 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;
  const scheduledStageMs = (stageIndex: number) =>
    Math.floor(stageIndex / 2) * dayMs + (stageIndex % 2) * twoHourMs;
  const first = selectRotatingEligibleGames(games, 10, scheduledStageMs(0)).map((game) => game.id);
  const second = selectRotatingEligibleGames(games, 10, scheduledStageMs(1)).map((game) => game.id);
  const third = selectRotatingEligibleGames(games, 10, scheduledStageMs(2)).map((game) => game.id);
  const fourth = selectRotatingEligibleGames(games, 10, scheduledStageMs(3)).map((game) => game.id);
  assert.deepEqual(first, Array.from({ length: 10 }, (_, i) => `game-${String(i).padStart(2, '0')}`));
  assert.deepEqual(second, Array.from({ length: 10 }, (_, i) => `game-${String(i + 10).padStart(2, '0')}`));
  assert.deepEqual(third, ['game-20','game-21','game-22','game-23','game-24','game-25']);
  assert.deepEqual(fourth, first, 'rotation only restarts after every eligible draft has been inspected');
  assert.equal(new Set([...first, ...second, ...third]).size, 26, 'the first three windows cover all 26 drafts without overlap');
  const largeCatalogue = Array.from({ length: 426 }, (_, index) => ({
    id: `catalogue-${String(index).padStart(3, '0')}`,
    title: `Catalogue ${index}`,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  }));
  const covered = new Set<string>();
  for (let slot = 0; slot < 43; slot++) {
    for (const game of selectRotatingEligibleGames(largeCatalogue, 10, scheduledStageMs(slot))) {
      covered.add(game.id);
    }
  }
  assert.equal(covered.size, 426, '43 scheduled midnight/02:00 stages should cover the full 426-draft catalogue');
  assert.deepEqual(selectRotatingEligibleGames(games.slice(0, 3), 10, 0).map((game) => game.id), ['game-23','game-24','game-25']);
  assert.equal(selectRotatingEligibleGames(games, Number.NaN, 0).length, games.length, 'non-finite limits default to the full eligible catalogue');
  assert.equal(selectRotatingEligibleGames(games, Number.POSITIVE_INFINITY, 0).length, games.length, 'infinite limits default to the full eligible catalogue');
  assert.equal(selectRotatingEligibleGames(games, 100, 0).length, games.length, 'large explicit limits are clamped to the actual catalogue size, not an arbitrary 30-game cap');
  assert.equal(selectRotatingEligibleGames(games, 0, 0).length, games.length, 'zero means inspect every eligible draft');
  assert.equal(selectRotatingEligibleGames(largeCatalogue, 1000, 0).length, 30, 'a single dispatch never selects more than 30 eligible drafts');
});

test('auto-repair full-inventory scans start at the rotating window instead of repeating the oldest IDs', async () => {
  const { rotateEligibleGamesForRepair, selectRotatingEligibleGames } = await import('./directInventoryQa');
  const games = Array.from({ length: 26 }, (_, index) => ({
    id: `repair-${String(index).padStart(2, '0')}`,
    title: `Repair Game ${index}`,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  })).reverse();
  const twoHourMs = 2 * 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;
  const scheduledStageMs = (stageIndex: number) =>
    Math.floor(stageIndex / 2) * dayMs + (stageIndex % 2) * twoHourMs;
  const first = rotateEligibleGamesForRepair(games, 10, scheduledStageMs(0)).map((game) => game.id);
  const second = rotateEligibleGamesForRepair(games, 10, scheduledStageMs(1)).map((game) => game.id);
  const third = rotateEligibleGamesForRepair(games, 10, scheduledStageMs(2)).map((game) => game.id);
  assert.equal(first.length, 26);
  assert.equal(second.length, 26);
  assert.equal(third.length, 26);
  assert.equal(new Set(first).size, 26, 'each full scan contains every eligible draft exactly once');
  assert.deepEqual(first.slice(0, 10), selectRotatingEligibleGames(games, 10, scheduledStageMs(0)).map((game) => game.id));
  assert.deepEqual(second.slice(0, 10), selectRotatingEligibleGames(games, 10, scheduledStageMs(1)).map((game) => game.id));
  assert.deepEqual(third.slice(0, 6), selectRotatingEligibleGames(games, 10, scheduledStageMs(2)).map((game) => game.id));
  assert.equal(second[0], 'repair-10', 'second scheduled stage starts at the second catalogue window');
  assert.equal(third[0], 'repair-20', 'third scheduled stage starts at the final short catalogue window');
});

test('rotation windows cover each catalogue exactly once before restarting across supported limits', async () => {
  const { selectRotatingEligibleGames } = await import('./directInventoryQa');
  const twoHourMs = 2 * 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;
  const scheduledStageMs = (stageIndex: number) =>
    Math.floor(stageIndex / 2) * dayMs + (stageIndex % 2) * twoHourMs;
  for (let catalogueSize = 1; catalogueSize <= 80; catalogueSize++) {
    const games = Array.from({ length: catalogueSize }, (_, index) => ({
      id: `property-${String(index).padStart(3, '0')}`,
      title: `Property ${index}`,
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      playCount: 0,
      isPrivateDraft: true,
    }));
    for (let limit = 1; limit <= 10; limit++) {
      const windows = Math.ceil(catalogueSize / limit);
      const visited = Array.from({ length: windows }, (_, slot) =>
        selectRotatingEligibleGames(games, limit, scheduledStageMs(slot)).map((game) => game.id)
      ).flat();
      assert.equal(visited.length, catalogueSize, `catalogue size ${catalogueSize}, window ${limit}`);
      assert.equal(new Set(visited).size, catalogueSize, `no overlap for catalogue size ${catalogueSize}, window ${limit}`);
      assert.deepEqual(
        selectRotatingEligibleGames(games, limit, scheduledStageMs(windows)).map((game) => game.id),
        selectRotatingEligibleGames(games, limit, 0).map((game) => game.id),
        `rotation restarts only after full coverage for catalogue size ${catalogueSize}, window ${limit}`
      );
    }
  }
});

test('midnight and 02:00 London stages select different windows across daylight-saving changes', async () => {
  const { selectRotatingEligibleGames } = await import('./directInventoryQa');
  const games = Array.from({ length: 26 }, (_, index) => ({
    id: `dst-${String(index).padStart(2, '0')}`,
    title: `DST Game ${index}`,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  }));

  // The actual scheduled start offsets also select distinct windows.
  const winterMidnight = Date.UTC(2026, 11, 20, 0, 11);
  const winterTwoAm = Date.UTC(2026, 11, 20, 2, 19);
  assert.notDeepEqual(
    selectRotatingEligibleGames(games, 10, winterMidnight).map((game) => game.id),
    selectRotatingEligibleGames(games, 10, winterTwoAm).map((game) => game.id)
  );

  // UK spring transition: midnight is 00:00 UTC and 02:00 London is 01:00 UTC.
  const springMidnight = Date.UTC(2026, 2, 29, 0, 0);
  const springTwoAm = Date.UTC(2026, 2, 29, 1, 0);
  assert.notDeepEqual(
    selectRotatingEligibleGames(games, 10, springMidnight).map((game) => game.id),
    selectRotatingEligibleGames(games, 10, springTwoAm).map((game) => game.id)
  );

  // UK autumn transition: midnight is 23:00 UTC on the previous date; 02:00 GMT is 02:00 UTC.
  const autumnMidnight = Date.UTC(2026, 9, 24, 23, 0);
  const autumnTwoAm = Date.UTC(2026, 9, 25, 2, 0);
  assert.notDeepEqual(
    selectRotatingEligibleGames(games, 10, autumnMidnight).map((game) => game.id),
    selectRotatingEligibleGames(games, 10, autumnTwoAm).map((game) => game.id)
  );
});

test('quota-deferred reports are counted separately so the run cannot be marked fully complete', async () => {
  const { countQuotaDeferredReports } = await import('./directInventoryQa');
  const deferred = {
    repairRecord: {
      rootCause: 'Gemini repair service unavailable (project_quota_exhausted).',
      summary: 'Stopped safely without saving.',
      reasonIfSkipped: 'Gemini quota/rate-limit reached; diagnosis deferred.',
    },
  } as any;
  const noDeferral = { repairRecord: null } as any;
  assert.equal(countQuotaDeferredReports([deferred, noDeferral]), 1);
  assert.equal(countQuotaDeferredReports([noDeferral]), 0);
});

test('provider quota exhaustion is recorded for reporting without pausing later repair attempts', async () => {
  const { getRepairProviderQuotaDeferralReason, countQuotaDeferredReports } = await import('./directInventoryQa');
  const report = {
    repairRecord: {
      rootCause: 'All configured secondary AI providers quota/rate-limit exhaustion.',
      summary: 'Checked configured repair providers; no usable provider completed this request.',
      reasonIfSkipped: 'All configured secondary AI providers quota/rate-limit exhausted after checking configured alternatives; stopped safely.',
    },
  } as any;
  assert.match(getRepairProviderQuotaDeferralReason(report) || '', /quota\/rate-limit/i);
  assert.equal(getRepairProviderQuotaDeferralReason({ repairRecord: null } as any), null);
  assert.equal(countQuotaDeferredReports([report]), 1);
  assert.equal(countQuotaDeferredReports([{ repairRecord: null } as any]), 0);
});

test('proposed repair source validation failure is recorded and never marked saved', async () => {
  const { createRepairPreSaveValidationFailureReport } = await import('./directInventoryQa');
  const original = {
    gameId: 'draft-pre-save', title: 'Draft Pre Save', finalStatus: 'FAIL',
    featuresTested: [], repairRecord: null, repairAttempts: [],
  } as any;
  const proposal = {
    canSafelyRepair: true, method: 'ai_assisted', providerUsed: 'cloudflare',
    rootCause: 'Broken event handler syntax.', summary: 'Restore the handler.',
    patchedFilesMap: { 'game.js': 'function broken( {' },
    patchedFileRecords: [{ name: 'game.js', summary: 'Restore handler', originalBytes: 40, patchedBytes: 18 }],
  } as any;
  const checked = createRepairPreSaveValidationFailureReport(original, proposal, ['JavaScript syntax validation failed for game.js']);
  assert.equal(checked.finalStatus, 'NEEDS_REVIEW');
  assert.equal(checked.repairRecord?.attempted, true);
  assert.equal(checked.repairRecord?.applied, false);
  assert.equal(checked.repairRecord?.savedToAstrocade, false);
  assert.equal(checked.repairRecord?.provider, 'cloudflare');
  assert.match(checked.repairRecord?.reasonIfSkipped || '', /syntax validation failed/);
  assert.equal(checked.featuresTested.at(-1)?.id, 'repair_pre_save_validation');
  assert.equal(original.repairRecord, null, 'the original report must not be mutated');
});

test('failed Astrocade draft saves are retained as explicit unverified repair records', async () => {
  const { createRepairSaveFailureReport } = await import('./directInventoryQa');
  const original = {
    gameId: 'draft-a',
    title: 'Draft A',
    finalStatus: 'FAIL',
    repairRecord: null,
    bugsDiscovered: [{ id: 'bug-a', severity: 'major', category: 'feature_failure', message: 'Confirmed bug', evidence: 'Reproducible state failure' }],
  } as any;
  const proposal = {
    canSafelyRepair: true,
    method: 'ai_assisted',
    providerUsed: 'groq',
    rootCause: 'A missing state update.',
    summary: 'Restore the state update.',
    patchedFilesMap: { 'game.js': 'fixed()' },
    patchedFileRecords: [{ name: 'game.js', summary: 'Restore state update', originalBytes: 20, patchedBytes: 28 }],
  } as any;
  const failed = createRepairSaveFailureReport(original, proposal, new Error('Astrocade save_draft rejected the sync token'));
  assert.equal(failed.finalStatus, 'NEEDS_REVIEW');
  assert.equal(failed.repairRecord?.attempted, true);
  assert.equal(failed.repairRecord?.applied, false);
  assert.equal(failed.repairRecord?.savedToAstrocade, false);
  assert.equal(failed.repairRecord?.provider, 'groq');
  assert.match(failed.repairRecord?.reasonIfSkipped || '', /sync token/);
  assert.equal(failed.repairRecord?.patchedFiles.length, 1);
  assert.equal(original.repairRecord, null, 'the original report must not be mutated');
});

test('canvas coordinates are translated from iframe space into page space', async () => {
  const { addFrameOffsetToPoint } = await import('./browserRunner');
  assert.deepEqual(
    addFrameOffsetToPoint({ x: 120, y: 240 }, { x: 35, y: 80 }),
    { x: 155, y: 320 }
  );
  assert.deepEqual(
    addFrameOffsetToPoint({ x: 120, y: 240 }, { x: 0, y: 0 }),
    { x: 120, y: 240 }
  );
});

test('title-screen passive animation does not block a retest after verified gameplay input', async () => {
  const { normalizeTitleScreenMotionRetest } = await import('./directInventoryQa');
  const detail = 'No passive frame change detected across repeated captures prior to input (may wait on title screen or specific gesture).';
  const report = {
    realGameplayExecuted: true, finalStatus: 'NEEDS_REVIEW', bugsDiscovered: [],
    consoleErrors: [], pageErrors: [], networkErrors: [],
    reviewReasons: [`Active game loop / animation: ${detail}`],
    featuresTested: [
      { id: 'motion_animation', name: 'Active game loop / animation', passed: false, status: 'inconclusive', detail },
      { id: 'pointer_controls', name: 'Pointer & touch controls', passed: true, status: 'passed', detail: 'Verified input change.' },
      { id: 'scoring', name: 'Scoring progression', passed: true, status: 'passed', detail: 'Score advanced.' },
    ],
  } as any;
  const normalized = normalizeTitleScreenMotionRetest(report);
  assert.equal(normalized.finalStatus, 'PASS');
  assert.equal(normalized.reviewReasons?.length ?? 0, 0);
  assert.equal(normalized.featuresTested[0].status, 'passed');
});

test('passive animation remains review-required if active gameplay was not confirmed', async () => {
  const { normalizeTitleScreenMotionRetest } = await import('./directInventoryQa');
  const detail = 'No passive frame change detected across repeated captures prior to input.';
  const report = {
    realGameplayExecuted: false, finalStatus: 'NEEDS_REVIEW', bugsDiscovered: [],
    consoleErrors: [], pageErrors: [], networkErrors: [],
    reviewReasons: [`Active game loop / animation: ${detail}`],
    featuresTested: [{ id: 'motion_animation', name: 'Active game loop / animation', passed: false, status: 'inconclusive', detail }],
  } as any;
  assert.equal(normalizeTitleScreenMotionRetest(report).finalStatus, 'NEEDS_REVIEW');
});


test('deterministic source syntax failures can trigger repair even when gameplay cannot start', async () => {
  const { needsDiagnosticRepairAttempt } = await import('./directInventoryQa');
  const report = {
    realGameplayExecuted: false,
    finalStatus: 'NEEDS_REVIEW',
    bugsDiscovered: [],
    reviewReasons: ['JavaScript syntax validation failed for game.js.'],
    featuresTested: [
      { id: 'load', name: 'Game load', status: 'failed', passed: false, detail: 'Script could not parse.' },
      { id: 'source_diagnostics', name: 'Deterministic source / configuration diagnostics', status: 'failed', passed: false, detail: 'Unexpected token at line 4.' },
    ],
  } as any;
  assert.equal(needsDiagnosticRepairAttempt(report), true);
});

test('confirmed load failures trigger repair even when Chromium gameplay never started', async () => {
  const { needsDiagnosticRepairAttempt } = await import('./directInventoryQa');
  const report = {
    realGameplayExecuted: false,
    finalStatus: 'FAIL',
    bugsDiscovered: [{
      id: 'bug-load',
      severity: 'critical',
      category: 'load_failure',
      message: 'Game failed to load a valid interactive surface in Chromium.',
      evidence: 'HTTP navigation or playable stage initialization failed.',
    }],
    reviewReasons: [],
    featuresTested: [
      { id: 'load', name: 'Game loads', status: 'failed', passed: false, detail: 'No playable stage launched.' },
    ],
  } as any;
  assert.equal(needsDiagnosticRepairAttempt(report), true);
});

test('confirmed runtime errors before active gameplay trigger repair', async () => {
  const { needsDiagnosticRepairAttempt } = await import('./directInventoryQa');
  const report = {
    realGameplayExecuted: false,
    finalStatus: 'FAIL',
    bugsDiscovered: [{
      id: 'bug-pageerr-0',
      severity: 'critical',
      category: 'runtime_error',
      message: 'Uncaught page error: Cannot read properties of undefined.',
      evidence: 'Cannot read properties of undefined.',
    }],
    reviewReasons: [],
    featuresTested: [],
  } as any;
  assert.equal(needsDiagnosticRepairAttempt(report), true);
});

test('inconclusive-only gameplay observations never trigger an AI repair attempt', async () => {
  const { needsDiagnosticRepairAttempt } = await import('./directInventoryQa');
  const report = {
    realGameplayExecuted: true,
    finalStatus: 'NEEDS_REVIEW',
    bugsDiscovered: [],
    reviewReasons: ['Scoring progression: score was not observed to change.'],
    featuresTested: [
      { id: 'scoring', name: 'Scoring progression', status: 'inconclusive', passed: false, detail: 'Score did not change during automated actions.' },
    ],
  } as any;
  assert.equal(needsDiagnosticRepairAttempt(report), false);
});

test('confirmed bug or failed gameplay step can still trigger a targeted repair attempt', async () => {
  const { needsDiagnosticRepairAttempt } = await import('./directInventoryQa');
  const base = {
    realGameplayExecuted: true,
    finalStatus: 'FAIL',
    bugsDiscovered: [],
    reviewReasons: [],
    featuresTested: [
      { id: 'hud_layout', name: 'HUD layout', status: 'failed', passed: false, detail: 'Confirmed overlapping HUD labels.' },
    ],
  } as any;
  assert.equal(needsDiagnosticRepairAttempt(base), true);
  assert.equal(needsDiagnosticRepairAttempt({
    ...base,
    bugsDiscovered: [{ id: 'bug-runtime', severity: 'major', category: 'runtime_error', message: 'Confirmed runtime failure', evidence: 'stack trace' }],
    featuresTested: [],
  }), true);
});


test('unresolved failed and manual-review outcomes cannot be reported as green', async () => {
  const { hasUnresolvedDirectInventoryOutcomes } = await import('./directInventoryQa');
  assert.equal(hasUnresolvedDirectInventoryOutcomes([{ finalStatus: 'PASS' } as any]), false);
  assert.equal(hasUnresolvedDirectInventoryOutcomes([{ finalStatus: 'REPAIRED_RETEST_PASSED' } as any]), false);
  assert.equal(hasUnresolvedDirectInventoryOutcomes([{ finalStatus: 'FAIL' } as any]), true);
  assert.equal(hasUnresolvedDirectInventoryOutcomes([{ finalStatus: 'NEEDS_REVIEW' } as any]), true);
  assert.equal(hasUnresolvedDirectInventoryOutcomes([
    { finalStatus: 'REPAIRED_RETEST_PASSED' } as any,
    { finalStatus: 'NEEDS_REVIEW' } as any,
  ]), true);
});

test('auto-repair keeps a fixed five-game verified target and reports actionable shortfalls', () => {
  assert.equal(DIRECT_INVENTORY_REPAIR_TARGET, 5);
  assert.deepEqual(calculateDirectInventoryRepairTarget(0), { repairTargetRequested: 5, actionableRepairGameCount: 0, repairTargetCount: 5, repairTargetShortfall: 5 });
  assert.deepEqual(calculateDirectInventoryRepairTarget(2), { repairTargetRequested: 5, actionableRepairGameCount: 2, repairTargetCount: 5, repairTargetShortfall: 5 });
  assert.deepEqual(calculateDirectInventoryRepairTarget(2, 2), { repairTargetRequested: 5, actionableRepairGameCount: 2, repairTargetCount: 5, repairTargetShortfall: 3 });
  assert.deepEqual(calculateDirectInventoryRepairTarget(5), { repairTargetRequested: 5, actionableRepairGameCount: 5, repairTargetCount: 5, repairTargetShortfall: 5 });
  assert.deepEqual(calculateDirectInventoryRepairTarget(5, 5), { repairTargetRequested: 5, actionableRepairGameCount: 5, repairTargetCount: 5, repairTargetShortfall: 0 });
  assert.deepEqual(calculateDirectInventoryRepairTarget(7, 7), { repairTargetRequested: 5, actionableRepairGameCount: 7, repairTargetCount: 5, repairTargetShortfall: 0 });
  assert.deepEqual(calculateDirectInventoryRepairTarget(Number.NaN), { repairTargetRequested: 5, actionableRepairGameCount: 0, repairTargetCount: 5, repairTargetShortfall: 5 });
  assert.equal(hasMetDirectInventoryRepairTarget(true, 0, 5), false, 'zero verified repairs cannot satisfy the fixed five-game target');
  assert.equal(hasMetDirectInventoryRepairTarget(false, 0, 5), false, 'read-only runs cannot satisfy a repair target');
  assert.equal(hasMetDirectInventoryRepairTarget(true, 2, 5), false, 'two verified repairs cannot shrink or satisfy the five-game target');
  assert.equal(hasMetDirectInventoryRepairTarget(true, 4, 5), false, 'four verified repairs cannot satisfy a five-game target');
  assert.equal(hasMetDirectInventoryRepairTarget(true, 5, 5), true);
  assert.equal(hasMetDirectInventoryRepairTarget(false, 5, 5), false);
  assert.equal(hasMetDirectInventoryRepairTarget(true, Number.NaN, 5), false);
});


test('Direct Inventory atomically acquires the shared worker lease and releases it after the batch', async () => {
  const events: string[] = [];
  const result = await withDirectInventoryWorkerLease({
    acquireLock: async (holderId, ttlMs) => {
      events.push(`acquire:${holderId}:${ttlMs}`);
      return true;
    },
    renewLock: async (holderId, ttlMs) => { events.push(`renew:${holderId}:${ttlMs}`); return true; },
    releaseLock: async (holderId) => { events.push(`release:${holderId}`); },
  }, 'direct-inventory:test-run', async () => {
    events.push('batch-started');
    return 'completed';
  });

  assert.deepEqual(result, { acquired: true, value: 'completed' });
  assert.deepEqual(events, [
    `acquire:direct-inventory:test-run:${DIRECT_INVENTORY_WORKER_LEASE_TTL_MS}`,
    'batch-started',
    'release:direct-inventory:test-run',
  ]);
  assert.equal(DIRECT_INVENTORY_WORKER_LEASE_TTL_MS, 3 * 60 * 1000);
});


test('Direct Inventory renews its short lease during long batches and releases it afterwards', async () => {
  let renewCount = 0;
  let releaseCalled = false;
  const result = await withDirectInventoryWorkerLease({
    acquireLock: async () => true,
    renewLock: async (_holderId, ttlMs) => {
      assert.equal(ttlMs, 90);
      renewCount++;
      return true;
    },
    releaseLock: async () => { releaseCalled = true; },
  }, 'direct-inventory-heartbeat-test', async () => {
    await new Promise((resolve) => setTimeout(resolve, 115));
    return 'completed';
  }, 90);

  assert.deepEqual(result, { acquired: true, value: 'completed' });
  assert.ok(renewCount >= 2, `Expected multiple lease renewals, got ${renewCount}`);
  assert.equal(releaseCalled, true);
});

test('Direct Inventory stops at the next safe boundary when lease renewal is lost', async () => {
  let renewCount = 0;
  let continuedPastBoundary = false;
  await assert.rejects(
    withDirectInventoryWorkerLease({
      acquireLock: async () => true,
      renewLock: async () => { renewCount++; return false; },
      releaseLock: async () => undefined,
    }, 'direct-inventory-lost-lease-test', async (assertLease) => {
      await new Promise((resolve) => setTimeout(resolve, 55));
      assertLease();
      continuedPastBoundary = true;
    }, 90),
    /lease could not be renewed/
  );
  assert.ok(renewCount >= 1, 'Expected at least one lease renewal attempt');
  assert.equal(continuedPastBoundary, false);
});

test('Direct Inventory does not start or release a lease held by another worker', async () => {
  let runCalled = false;
  let releaseCalled = false;
  const result = await withDirectInventoryWorkerLease({
    acquireLock: async () => false,
    renewLock: async () => { throw new Error('Must not renew an unacquired lease'); },
    releaseLock: async () => { releaseCalled = true; },
  }, 'direct-inventory:blocked-run', async () => {
    runCalled = true;
    return 'should-not-run';
  });

  assert.deepEqual(result, { acquired: false });
  assert.equal(runCalled, false);
  assert.equal(releaseCalled, false);
});

test('Direct Inventory releases its shared worker lease when the batch throws', async () => {
  let releaseCalled = false;
  await assert.rejects(
    withDirectInventoryWorkerLease({
      acquireLock: async () => true,
      renewLock: async () => true,
      releaseLock: async (holderId) => {
        assert.equal(holderId, 'direct-inventory:error-run');
        releaseCalled = true;
      },
    }, 'direct-inventory:error-run', async () => {
      throw new Error('injected batch failure');
    }),
    /injected batch failure/
  );
  assert.equal(releaseCalled, true);
});

test('unresolved confirmed bug reports are prioritised while recent attempts and verified fixes cool down', () => {
  const now = Date.parse('2026-12-20T12:00:00.000Z');
  const priorityIds = selectUnresolvedBugPriorityGameIds({
    'old-bug': {
      gameId: 'old-bug',
      bugsDiscovered: [{ message: 'Confirmed HUD overlap' }],
      finalStatus: 'NEEDS_REVIEW',
      testedAt: '2026-12-20T05:30:00.000Z',
      repairRecord: { attempted: true, savedToAstrocade: false, timestamp: '2026-12-20T05:35:00.000Z' },
    },
    'recent-bug': {
      gameId: 'recent-bug',
      bugsDiscovered: [{ message: 'Confirmed control failure' }],
      finalStatus: 'NEEDS_REVIEW',
      testedAt: '2026-12-20T10:00:00.000Z',
    },
    'fixed-bug': {
      gameId: 'fixed-bug',
      bugsDiscovered: [{ message: 'Previously confirmed defect' }],
      finalStatus: 'REPAIRED_RETEST_PASSED',
      testedAt: '2026-12-20T05:00:00.000Z',
      repairRecord: { savedToAstrocade: true },
      retestReport: { ran: true, passed: true },
    },
    'runtime-fail': {
      gameId: 'runtime-fail',
      bugsDiscovered: [],
      finalStatus: 'FAIL',
      testedAt: '2026-12-20T05:00:00.000Z',
    },
    healthy: {
      gameId: 'healthy',
      bugsDiscovered: [],
      finalStatus: 'PASS',
      testedAt: '2026-12-20T05:00:00.000Z',
    },
  }, now);

  assert.deepEqual(priorityIds, ['runtime-fail', 'old-bug']);
});

test('explicit game IDs are prioritized before unresolved reports and deduplicated', () => {
  assert.deepEqual(
    mergeDirectInventoryPriorityGameIds([' game-a ', 'game-b', 'game-a', '', 42], ['old-bug', 'game-b']),
    ['game-a', 'game-b', 'old-bug']
  );
});

test('explicit game ID priorities are capped to the 30-game safety limit', () => {
  const ids = Array.from({ length: 40 }, (_, index) => 'game-' + index);
  assert.equal(mergeDirectInventoryPriorityGameIds(ids, []).length, DIRECT_INVENTORY_MAX_GAMES);
});

test('unresolved bug priority is bounded and ordered oldest first', () => {
  const reports = Object.fromEntries(
    ['bug-a', 'bug-b', 'bug-c'].map((gameId, index) => [gameId, {
      gameId,
      bugsDiscovered: [{ message: 'Confirmed defect' }],
      finalStatus: 'NEEDS_REVIEW',
      testedAt: new Date(Date.UTC(2026, 11, 20, 1 + index, 0)).toISOString(),
    }])
  );
  assert.deepEqual(
    selectUnresolvedBugPriorityGameIds(reports, Date.parse('2026-12-20T12:00:00.000Z'), 2, 0),
    ['bug-a', 'bug-b']
  );
});

test('Direct Inventory places eligible unresolved bug IDs first without touching ineligible drafts', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const games = ['draft-a', 'draft-b', 'draft-c', 'published-x'].map((id) => ({
    id,
    title: id,
    publishedStatus: id === 'published-x' ? 'Published' : 'Unpublished',
    draftStatus: id === 'published-x' ? 'Published' : 'Has Draft',
    playCount: 0,
    isPrivateDraft: id !== 'published-x',
  }));
  const testedIds: string[] = [];
  const result = await runDirectInventoryTestAndRepair({
    games,
    bridge: {
      pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); },
      saveDraftForQa: async () => { throw new Error('Injected runner should not save games.'); },
    },
    localBaseUrl: 'http://127.0.0.1:3000',
    autoRepair: false,
    maxGames: 2,
    priorityGameIds: ['draft-c', 'published-x', 'draft-a'],
    runTestOne: async ({ game }) => {
      testedIds.push(game.id);
      return {
        gameId: game.id,
        title: game.title,
        realGameplayExecuted: true,
        bugsDiscovered: [],
        finalStatus: 'PASS',
        featuresTested: [],
      } as any;
    },
  });

  assert.deepEqual(testedIds, ['draft-c', 'draft-a']);
  assert.equal(result.priorityDraftCount, 2);
  assert.deepEqual(result.priorityGameIds, ['draft-c', 'draft-a']);
  assert.equal(result.reports.length, 2);
});

test('test-only Direct Inventory run honors an explicit focused batch limit', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const games = Array.from({ length: 60 }, (_, index) => ({
    id: `draft-${String(index).padStart(2, '0')}`,
    title: `Draft ${index}`,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  }));
  let testedCount = 0;
  const result = await runDirectInventoryTestAndRepair({
    games,
    bridge: {
      pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); },
      saveDraftForQa: async () => { throw new Error('Injected runner should not save games.'); },
    },
    localBaseUrl: 'http://127.0.0.1:3000',
    autoRepair: false,
    maxGames: 30,
    runTestOne: async ({ game }) => {
      testedCount++;
      return {
        gameId: game.id,
        title: game.title,
        realGameplayExecuted: true,
        bugsDiscovered: [],
        finalStatus: 'PASS',
        featuresTested: [],
      } as any;
    },
  });

  assert.equal(testedCount, 30);
  assert.equal(result.testedCount, 30);
  assert.equal(result.reports.length, 30);
  assert.equal(result.skippedCount, 30);
  assert.equal(result.skippedGames.length, 30);
  assert.ok(result.skippedGames.every((item: { reason: string }) => /bounded rotating candidate window/i.test(item.reason)));
});

test('test-only Direct Inventory defaults to the full catalogue for a non-finite batch limit', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const games = Array.from({ length: 50 }, (_, index) => ({ id: `invalid-limit-${String(index).padStart(2, '0')}`, title: `Draft ${index}`, publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true }));
  let testedCount = 0;
  const result = await runDirectInventoryTestAndRepair({
    games,
    bridge: { pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); }, saveDraftForQa: async () => { throw new Error('Injected runner should not save games.'); } },
    localBaseUrl: 'http://127.0.0.1:3000', autoRepair: false, maxGames: Number.NaN,
    runTestOne: async ({ game }) => { testedCount++; return { gameId: game.id, title: game.title, realGameplayExecuted: true, bugsDiscovered: [], finalStatus: 'PASS', featuresTested: [] } as any; },
  });
  assert.ok(testedCount > 0 && testedCount <= 30);
  assert.equal(result.testedCount, testedCount);
  assert.equal(result.reports.length, testedCount);
});

test('forced auto-repair respects the hard 30-game maximum', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const games = Array.from({ length: 42 }, (_, index) => ({
    id: `repair-cap-${String(index).padStart(2, '0')}`,
    title: `Draft ${index}`,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  }));
  let testedCount = 0;
  const result = await runDirectInventoryTestAndRepair({
    games,
    bridge: {
      pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); },
      saveDraftForQa: async () => { throw new Error('Injected runner should not save games.'); },
    },
    localBaseUrl: 'http://127.0.0.1:3000',
    autoRepair: true,
    maxGames: 30,
    runTestOne: async ({ game }) => {
      testedCount++;
      return {
        gameId: game.id,
        title: game.title,
        realGameplayExecuted: true,
        bugsDiscovered: [],
        finalStatus: 'PASS',
        featuresTested: [],
      } as any;
    },
  });
  assert.equal(testedCount, 30);
  assert.equal(result.testedCount, 30);
  assert.equal(result.eligibleDraftCount, 42);
  assert.equal(result.batchEligibleDraftCount, 30);
  assert.equal(result.remainingEligibleDraftCount, 12);
  assert.equal(result.repairedCount, 0);
  assert.equal(result.repairTargetRequested, 5);
  assert.equal(result.actionableRepairGameCount, 0);
  assert.equal(result.repairTargetCount, 5);
  assert.equal(result.repairTargetShortfall, 5);
  assert.equal(result.repairTargetMet, false);
  assert.equal(result.status, 'partial');
  assert.match(result.errors.join(' '), /Verified repair target not met: 0\/5/);
  assert.equal(result.skippedCount, 12);
  assert.ok(result.skippedGames.every((item: { reason: string }) => /bounded rotating candidate window/i.test(item.reason)));
});

test('forced auto-repair processes sequential full-catalogue batches without gaps or overlaps', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const games = Array.from({ length: 75 }, (_, index) => ({ id: `draft-${String(index).padStart(3, '0')}`, title: `Draft ${index}`, publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true }));
  const visited: string[] = [];
  for (const batchIndex of [0, 1, 2]) {
    const expectedCount = Math.min(30, games.length - batchIndex * 30);
    const result = await runDirectInventoryTestAndRepair({
      games,
      bridge: { pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); }, saveDraftForQa: async () => { throw new Error('Injected runner should not save games.'); } },
      localBaseUrl: 'http://127.0.0.1:3000', autoRepair: true, maxGames: 30, batchIndex, batchSize: 30,
      runTestOne: async ({ game }) => ({ gameId: game.id, title: game.title, realGameplayExecuted: true, bugsDiscovered: [], finalStatus: 'PASS', featuresTested: [] } as any),
    });
    assert.equal(result.batchIndex, batchIndex);
    assert.equal(result.batchEligibleDraftCount, expectedCount);
    assert.equal(result.batchSkippedCount, 0);
    assert.equal(result.testedCount, expectedCount);
    assert.equal(result.remainingEligibleDraftCount, Math.max(0, games.length - (batchIndex + 1) * 30));
    assert.equal(result.batchComplete, batchIndex === 2);
    visited.push(...result.reports.map((report) => report.gameId));
  }
  assert.deepEqual(visited, games.map((game) => game.id));
});

test('auto-repair continues through the full candidate window after ten verified repairs', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const games = Array.from({ length: 12 }, (_, index) => ({
    id: `verified-repair-${index}`,
    title: `Verified Repair ${index}`,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  }));
  let calls = 0;
  const result = await runDirectInventoryTestAndRepair({
    games,
    bridge: {
      pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); },
      saveDraftForQa: async () => { throw new Error('Injected runner should not save games.'); },
    },
    localBaseUrl: 'http://127.0.0.1:3000',
    autoRepair: true,
    maxGames: 12,
    runTestOne: async ({ game }) => {
      calls++;
      return {
        gameId: game.id,
        title: game.title,
        realGameplayExecuted: true,
        bugsDiscovered: [{ id: 'confirmed-bug', severity: 'major', category: 'runtime_error', message: 'Confirmed gameplay defect', evidence: 'Failed gameplay assertion.' }],
        finalStatus: 'REPAIRED_RETEST_PASSED',
        repairRecord: { attempted: true, applied: true, savedToAstrocade: true },
        retestReport: { ran: true, passed: true, summary: 'Persisted draft retest passed.' },
        featuresTested: [],
      } as any;
    },
  });
  assert.equal(calls, 12);
  assert.equal(result.testedCount, 12);
  assert.equal(result.repairedCount, 12);
  assert.equal(result.repairTargetRequested, 5);
  assert.equal(result.actionableRepairGameCount, 12);
  assert.equal(result.repairTargetCount, 5);
  assert.equal(result.repairTargetShortfall, 0);
  assert.equal(result.repairTargetMet, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.skippedCount, 0);
});

test('Direct Inventory shares one repair-provider circuit state across candidates in a batch', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const games = Array.from({ length: 5 }, (_, index) => ({
    id: `provider-circuit-${index}`,
    title: `Provider Circuit Draft ${index}`,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  }));
  const observedStates: boolean[] = [];
  const stateObjects: object[] = [];
  const result = await runDirectInventoryTestAndRepair({
    games,
    bridge: {
      pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); },
      saveDraftForQa: async () => { throw new Error('Injected runner should not save games.'); },
    },
    localBaseUrl: 'http://127.0.0.1:3000',
    autoRepair: true,
    maxGames: 5,
    runTestOne: async ({ game, providerCircuitState }) => {
      assert.ok(providerCircuitState);
      observedStates.push(providerCircuitState.orcarouterUnavailable === true);
      stateObjects.push(providerCircuitState);
      if (game.id === 'provider-circuit-0') providerCircuitState.orcarouterUnavailable = true;
      return {
        gameId: game.id,
        title: game.title,
        realGameplayExecuted: true,
        bugsDiscovered: [],
        finalStatus: 'PASS',
        featuresTested: [],
      } as any;
    },
  });
  assert.deepEqual(observedStates, [false, true, true, true, true]);
  assert.ok(stateObjects.every((state) => state === stateObjects[0]));
  assert.equal(result.testedCount, 5);
  assert.equal(result.repairedCount, 0);
});

test('Direct Inventory shares the Cloudflare quota/auth circuit across candidates in a batch', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const games = Array.from({ length: 5 }, (_, index) => ({
    id: `cloudflare-circuit-${index}`,
    title: `Cloudflare Circuit Draft ${index}`,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  }));
  const observedStates: boolean[] = [];
  const stateObjects: object[] = [];
  const result = await runDirectInventoryTestAndRepair({
    games,
    bridge: {
      pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); },
      saveDraftForQa: async () => { throw new Error('Injected runner should not save games.'); },
    },
    localBaseUrl: 'http://127.0.0.1:3000',
    autoRepair: true,
    maxGames: 5,
    runTestOne: async ({ game, providerCircuitState }) => {
      assert.ok(providerCircuitState);
      observedStates.push(providerCircuitState.cloudflareUnavailable === true);
      stateObjects.push(providerCircuitState);
      if (game.id === 'cloudflare-circuit-0') providerCircuitState.cloudflareUnavailable = true;
      return {
        gameId: game.id,
        title: game.title,
        realGameplayExecuted: true,
        bugsDiscovered: [],
        finalStatus: 'PASS',
        featuresTested: [],
      } as any;
    },
  });
  assert.deepEqual(observedStates, [false, true, true, true, true]);
  assert.ok(stateObjects.every((state) => state === stateObjects[0]));
  assert.equal(result.testedCount, 5);
  assert.equal(result.repairedCount, 0);
});

test('Direct Inventory records exact per-game reasons when an eligible game throws', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const games = [
    { id: 'private-fails', title: 'Private Fails', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
    { id: 'public-skipped', title: 'Public Skipped', publishedStatus: 'Published', draftStatus: 'No Draft', playCount: 1, isPrivateDraft: false },
  ];
  const result = await runDirectInventoryTestAndRepair({
    games,
    bridge: {
      pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); },
      saveDraftForQa: async () => { throw new Error('Injected runner should not save games.'); },
    },
    localBaseUrl: 'http://127.0.0.1:3000',
    autoRepair: false,
    maxGames: 1,
    runTestOne: async () => { throw new Error('Chromium launch timed out'); },
  });
  assert.equal(result.skippedCount, result.skippedGames.length);
  assert.equal(result.skippedGames.length, 2);
  assert.match(result.skippedGames.find((item) => item.gameId === 'private-fails')?.reason || '', /Chromium launch timed out/);
  assert.match(result.skippedGames.find((item) => item.gameId === 'public-skipped')?.reason || '', /private|unpublished|eligible/i);
});

test('Direct Inventory persists only each newly completed report to the durable store', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const games = ['draft-a', 'draft-b'].map((id) => ({
    id,
    title: id,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  }));
  const persistedSnapshots: string[][] = [];
  const result = await runDirectInventoryTestAndRepair({
    games,
    bridge: {
      pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); },
      saveDraftForQa: async () => { throw new Error('Injected runner should not save games.'); },
    },
    localBaseUrl: 'http://127.0.0.1:3000',
    autoRepair: false,
    runTestOne: async ({ game }) => ({
      gameId: game.id,
      title: game.title,
      realGameplayExecuted: true,
      finalStatus: 'PASS',
      featuresTested: [],
    } as any),
    persistReports: async (reports) => {
      persistedSnapshots.push(Object.keys(reports).filter((id) => id === 'draft-a' || id === 'draft-b').sort());
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.reports.length, 2);
  assert.deepEqual(persistedSnapshots, [['draft-a'], ['draft-b']]);
});

test('Direct Inventory stops processing when durable report persistence fails', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const games = ['draft-a', 'draft-b'].map((id) => ({
    id,
    title: id,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  }));
  let runnerCalls = 0;
  const result = await runDirectInventoryTestAndRepair({
    games,
    bridge: {
      pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); },
      saveDraftForQa: async () => { throw new Error('Injected runner should not save games.'); },
    },
    localBaseUrl: 'http://127.0.0.1:3000',
    autoRepair: false,
    runTestOne: async ({ game }) => {
      runnerCalls++;
      return {
        gameId: game.id,
        title: game.title,
        realGameplayExecuted: true,
        finalStatus: 'PASS',
        featuresTested: [],
      } as any;
    },
    persistReports: async () => { throw new Error('Firestore write unavailable'); },
  });
  assert.equal(runnerCalls, 1);
  assert.equal(result.status, 'partial');
  assert.equal(result.reports.length, 1);
  assert.match(result.errors[0], /Durable Direct Inventory report persistence failed after draft-a: Firestore write unavailable/);
});


test('a saved repair that fails real gameplay gets four further evidence-led attempts before remaining incomplete', () => {
  const base = {
    gameId: 'retry-game', title: 'Retry Game', isPrivateDraft: true, publishedStatus: 'Unpublished', draftStatus: 'Has Draft',
    gameCategory: 'arcade', executionMode: 'genuine_browser_bundle', realGameplayExecuted: true, loadingResult: 'loaded',
    controlsTested: [], featuresTested: [{ id: 'pointer_controls', name: 'Pointer controls', passed: false, status: 'failed', detail: 'The control still misses the target.', durationMs: 1 }],
    screenshots: [], consoleErrors: [], pageErrors: [], networkErrors: [], bugsDiscovered: [{ id: 'bug-1', severity: 'major', category: 'broken_controls', message: 'Tap misses target', evidence: 'Tap at visible button did not trigger action.' }],
    repairRecord: { attempted: true, eligiblePrivateDraft: true, applied: true, savedToAstrocade: true, method: 'ai_assisted', provider: 'orcarouter', summary: 'Moved target hitbox.', patchedFiles: [], timestamp: new Date().toISOString() },
    retestReport: { ran: true, passed: false, summary: 'Still fails.', testedAt: new Date().toISOString() }, finalStatus: 'NEEDS_REVIEW', testedAt: new Date().toISOString(), durationMs: 1,
  } as unknown as import('../types/astrocade.ts').GameQaReport;
  assert.equal(DIRECT_INVENTORY_MAX_REPAIR_ATTEMPTS, 5);
  assert.equal(shouldRetrySavedRepair(base, 0), true);
  assert.equal(shouldRetrySavedRepair(base, 1), true);
  assert.equal(shouldRetrySavedRepair(base, 2), true);
  assert.equal(shouldRetrySavedRepair(base, 3), true);
  assert.equal(shouldRetrySavedRepair(base, 4), false);
  assert.equal(shouldRetrySavedRepair({ ...base, retestReport: { ...base.retestReport!, passed: true } }, 0), false);
  assert.equal(shouldRetrySavedRepair({ ...base, repairRecord: { ...base.repairRecord!, savedToAstrocade: false } }, 0), false);
});


test('direct inventory metrics retain every repair and retest attempt for a game', () => {
  const report = {
    gameId: 'history-game', title: 'History Game', isPrivateDraft: true, publishedStatus: 'Unpublished', draftStatus: 'Has Draft',
    gameCategory: 'arcade', executionMode: 'genuine_browser_bundle', realGameplayExecuted: true, loadingResult: 'loaded',
    controlsTested: [], featuresTested: [], screenshots: [], consoleErrors: [], pageErrors: [], networkErrors: [], bugsDiscovered: [
      { id: 'history-bug', severity: 'major', category: 'runtime_error', message: 'Confirmed input bug', evidence: 'Input action failed during gameplay.' },
    ],
    repairRecord: { attempted: true, eligiblePrivateDraft: true, applied: true, savedToAstrocade: true, method: 'ai_assisted', provider: 'theta', summary: 'Final repair.', patchedFiles: [], timestamp: new Date().toISOString(), retestRan: true, retestPassed: true },
    repairAttempts: [
      { attempted: true, eligiblePrivateDraft: true, applied: true, savedToAstrocade: true, method: 'ai_assisted', provider: 'orcarouter', summary: 'First saved patch.', patchedFiles: [], timestamp: new Date().toISOString(), retestRan: true, retestPassed: false },
      { attempted: true, eligiblePrivateDraft: true, applied: true, savedToAstrocade: true, method: 'ai_assisted', provider: 'groq', summary: 'Second saved patch.', patchedFiles: [], timestamp: new Date().toISOString(), retestRan: true, retestPassed: false },
      { attempted: true, eligiblePrivateDraft: true, applied: true, savedToAstrocade: true, method: 'ai_assisted', provider: 'theta', summary: 'Final saved patch.', patchedFiles: [], timestamp: new Date().toISOString(), retestRan: true, retestPassed: true },
    ],
    retestReport: { ran: true, passed: true, summary: 'Passed.', testedAt: new Date().toISOString() }, finalStatus: 'REPAIRED_RETEST_PASSED', testedAt: new Date().toISOString(), durationMs: 1,
  } as unknown as import('../types/astrocade.ts').GameQaReport;
  assert.deepEqual(summarizeDirectInventoryReports([report]), {
    retrievedCount: 1, inspectedCount: 1, testedCount: 1, confirmedBugCount: 1,
    repairAttemptedCount: 3, patchAppliedCount: 3, savedVerifiedCount: 3, retestedCount: 3, successfulRetestCount: 1,
  });
});


test('a successful follow-up gameplay verification is not counted as a new repair', () => {
  const report = {
    gameId: 'follow-up-pass', title: 'Follow-up Pass', isPrivateDraft: true, publishedStatus: 'Unpublished', draftStatus: 'Has Draft',
    gameCategory: 'arcade', executionMode: 'genuine_browser_bundle', realGameplayExecuted: true, loadingResult: 'loaded',
    controlsTested: [], featuresTested: [], screenshots: [], consoleErrors: [], pageErrors: [], networkErrors: [], bugsDiscovered: [],
    repairRecord: { attempted: true, eligiblePrivateDraft: true, applied: true, savedToAstrocade: true, method: 'ai_assisted', provider: 'orcarouter', summary: 'Saved patch.', patchedFiles: [], timestamp: new Date().toISOString() },
    repairAttempts: [
      { attempted: true, eligiblePrivateDraft: true, applied: true, savedToAstrocade: true, method: 'ai_assisted', provider: 'orcarouter', summary: 'Saved patch.', patchedFiles: [], timestamp: new Date().toISOString(), retestRan: true, retestPassed: false },
      { attempted: false, eligiblePrivateDraft: true, applied: false, savedToAstrocade: false, method: 'none', provider: 'orcarouter', summary: 'Fresh independent gameplay verification passed.', patchedFiles: [], timestamp: new Date().toISOString(), retestRan: true, retestPassed: true },
    ],
    retestReport: { ran: true, passed: true, summary: 'Fresh gameplay passed.', testedAt: new Date().toISOString() }, finalStatus: 'REPAIRED_RETEST_PASSED', testedAt: new Date().toISOString(), durationMs: 1,
  } as unknown as import('../types/astrocade.ts').GameQaReport;
  assert.deepEqual(summarizeDirectInventoryReports([report]), {
    retrievedCount: 1, inspectedCount: 1, testedCount: 1, confirmedBugCount: 0,
    repairAttemptedCount: 1, patchAppliedCount: 1, savedVerifiedCount: 1, retestedCount: 2, successfulRetestCount: 0,
  });
});


test('successful retest metrics require a saved Astrocade repair', () => {
  const report = {
    gameId: 'unsaved-repair', title: 'Unsaved Repair', isPrivateDraft: true,
    publishedStatus: 'Unpublished', draftStatus: 'Has Draft',
    realGameplayExecuted: true, bugsDiscovered: [], repairAttempts: [
      { attempted: false, applied: false, savedToAstrocade: false, retestRan: true, retestPassed: true },
    ],
    repairRecord: { attempted: true, applied: true, savedToAstrocade: false },
    retestReport: { ran: true, passed: true },
    finalStatus: 'REPAIRED_RETEST_PASSED',
  } as any;
  assert.equal(summarizeDirectInventoryReports([report]).successfulRetestCount, 0);
});

test('fast source diagnostic report marks confirmed syntax faults as repairable failures without claiming browser gameplay ran', () => {
  const game = {
    id: 'private-draft-1',
    title: 'Broken Source Game',
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  };
  const report = createSourceDiagnosticReport(
    game,
    undefined,
    ['JavaScript syntax validation failed for game.js: Unexpected token.'],
    4,
    12
  );
  assert.equal(report.finalStatus, 'FAIL');
  assert.equal(report.realGameplayExecuted, false);
  assert.equal(report.featuresTested.find((step) => step.id === 'source_diagnostics')?.status, 'failed');
  assert.equal(report.featuresTested.find((step) => step.id === 'inventory_pull')?.durationMs, 12);
  assert.equal(report.bugsDiscovered.length, 1);
  assert.match(report.reviewReasons?.[0] ?? '', /gameplay was deferred/i);
  assert.equal(report.bugsDiscovered[0].severity, 'major');
});

test('fast source diagnostic report preserves all deterministic issues for repair context', () => {
  const game = {
    id: 'private-draft-2',
    title: 'Broken Config Game',
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  };
  const issues = ['Invalid JSON in package.json.', 'Syntax error in main.js.'];
  const report = createSourceDiagnosticReport(game, 'https://example.invalid/play', issues, 7, 15);
  assert.equal(report.finalStatus, 'FAIL');
  assert.equal(report.bugsDiscovered.length, 2);
  assert.deepEqual(report.bugsDiscovered.map((bug) => bug.message), issues);
  assert.equal(report.playableUrl, 'https://example.invalid/play');
  assert.equal(report.durationMs, 22);
});


test('fast source preflight flags a pulled draft with no runnable HTML or JavaScript entrypoint', () => {
  const result = inspectSourceDeterministically({
    'assets/theme.css': 'body { background: #000; }',
    'assets/icon.svg': '<svg></svg>',
  });
  assert.equal(result.passed, false);
  assert.deepEqual(result.issues, ['No runnable HTML or JavaScript entrypoint was returned by pull_game.']);
});

test('fast source preflight accepts an HTML entrypoint with inline gameplay source', () => {
  const result = inspectSourceDeterministically({
    'index.html': '<!doctype html><script>const score = 0;</script>',
    'style.css': 'body { margin: 0; }',
  });
  assert.equal(result.passed, true);
  assert.deepEqual(result.issues, []);
});


test('fast source preflight flags empty runnable source files', () => {
  const result = inspectSourceDeterministically({
    'index.html': '<main>Game</main>',
    'game.js': '   ' + String.fromCharCode(10, 9),
  });
  assert.equal(result.passed, false);
  assert.deepEqual(result.issues, ['Runnable source file game.js is empty.']);
});


test('Direct Inventory candidate selection enforces the hard 30-game maximum', () => {
  assert.equal(DIRECT_INVENTORY_MAX_GAMES, 30, 'no dispatch may select more than 30 candidates');
});

test('candidate selection excludes prohibited occult themes before the rotating window', () => {
  const games = [
    {
      id: 'safe-game',
      title: 'Solar Garden Puzzle',
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      playCount: 0,
      isPrivateDraft: true,
      rawMetadata: { description: 'A family-friendly solar-system logic game.' },
    },
    {
      id: 'witch-game',
      title: 'Witchcraft Cauldron Challenge',
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      playCount: 0,
      isPrivateDraft: true,
      rawMetadata: {},
    },
    {
      id: 'occult-game',
      title: 'Night Museum',
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      playCount: 0,
      isPrivateDraft: true,
      rawMetadata: { tags: ['occult', 'mystery'] },
    },
    {
      id: 'published-game',
      title: 'Public Platformer',
      publishedStatus: 'Published',
      draftStatus: 'Has Draft',
      playCount: 100,
      isPrivateDraft: false,
    },
  ];
  const selected = filterSafePrivateDraftCandidates(games);
  assert.deepEqual(selected.map((game) => game.id), ['safe-game']);
});



test('unexpected repair diagnosis errors are recorded as unverified per-game outcomes', () => {
  const report = createSourceDiagnosticReport({
    id: 'private-draft-1',
    title: 'Example Private Draft',
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  }, undefined, [], 100);

  const failed = createRepairDiagnosisFailureReport(
    report,
    new Error('Cloudflare repair request timed out'),
    75
  );

  assert.equal(failed.finalStatus, 'NEEDS_REVIEW');
  assert.equal(failed.repairRecord?.attempted, true);
  assert.equal(failed.repairRecord?.applied, false);
  assert.equal(failed.repairRecord?.savedToAstrocade, false);
  assert.match(failed.repairRecord?.reasonIfSkipped ?? '', /Cloudflare repair request timed out/);
  assert.equal(failed.repairAttempts?.length, 1);
  assert.equal(failed.featuresTested.at(-1)?.id, 'repair_diagnosis');
  assert.equal(failed.featuresTested.at(-1)?.status, 'inconclusive');
  assert.equal(failed.durationMs, report.durationMs + 75);
});
test('batch read-only inspections and durable reports all finish before any repair-phase invocation', async () => {
  const { runDirectInventoryTestAndRepair } = await import('./directInventoryQa');
  const gameIds = ['read-first-a', 'read-first-b', 'read-first-c', 'read-first-d', 'read-first-e'];
  const games = gameIds.map((id) => ({
    id, title: id, publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true,
  }));
  const events: string[] = [];
  const result = await runDirectInventoryTestAndRepair({
    games,
    bridge: {
      pullGameForQa: async () => { throw new Error('Injected runner should avoid external bridge calls.'); },
      saveDraftForQa: async () => { throw new Error('Injected runner should never save a game in this test.'); },
    },
    localBaseUrl: 'http://127.0.0.1:3000',
    autoRepair: true,
    maxGames: 5,
    runTestOne: async ({ game, autoRepair }) => {
      events.push((autoRepair ? 'repair:' : 'read:') + game.id);
      const confirmedBug = {
        id: 'confirmed-' + game.id,
        severity: 'major',
        category: 'runtime_error',
        message: 'Confirmed test defect',
        evidence: 'Injected deterministic test evidence.',
      };
      if (!autoRepair) {
        return {
          gameId: game.id, title: game.title, realGameplayExecuted: true,
          bugsDiscovered: [confirmedBug],
          finalStatus: 'FAIL', featuresTested: [],
        } as any;
      }
      return {
        gameId: game.id, title: game.title, realGameplayExecuted: true,
        bugsDiscovered: [confirmedBug], finalStatus: 'REPAIRED_RETEST_PASSED',
        repairRecord: { attempted: true, applied: true, savedToAstrocade: true },
        retestReport: { ran: true, passed: true, summary: 'Injected independent retest passed.' },
        featuresTested: [],
      } as any;
    },
    persistReports: async (reports) => {
      events.push('persist:' + Object.keys(reports)[0]);
    },
  });
  assert.deepEqual(events, [
    'read:read-first-a', 'persist:read-first-a',
    'read:read-first-b', 'persist:read-first-b',
    'read:read-first-c', 'persist:read-first-c',
    'read:read-first-d', 'persist:read-first-d',
    'read:read-first-e', 'persist:read-first-e',
    'repair:read-first-a', 'persist:read-first-a',
    'repair:read-first-b', 'persist:read-first-b',
    'repair:read-first-c', 'persist:read-first-c',
    'repair:read-first-d', 'persist:read-first-d',
    'repair:read-first-e', 'persist:read-first-e',
  ]);
  assert.equal(result.testedCount, 5);
  assert.equal(result.reports.length, 5);
  assert.equal(result.repairedCount, 5);
  assert.equal(result.errors.length, 0);
});
