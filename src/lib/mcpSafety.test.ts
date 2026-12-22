import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertReadOnlyTool,
  assertQaToolAllowed,
  classifyDiscoveredTool,
  evaluateAcceptanceCriteria,
  getForbiddenGameThemeReason,
  extractPullGameFileDownloads,
  isReadOnlyToolAllowed,
  parseGamesInventoryResponse,
  parsePullGameResponse,
  extractPullGameDownloadUrls,
  pickGameIdArgKey,
  sanitizeDiagnosticText,
} from './mcpSafety';

test('forbidden occult-theme filter blocks explicit themes in titles, inventory metadata and pulled descriptions', () => {
  const cases = [
    { title: 'Witchcraft Cauldron Challenge', rawMetadata: {} },
    { title: 'Puzzle Garden', rawMetadata: { description: 'A sorceress casts spells to solve each level.' } },
    { title: 'Night Market', rawMetadata: { tags: ['family puzzle', 'spell casting'] } },
    { title: 'Mystery Manor', rawMetadata: { metadata: { themes: ['occult mystery'] } } },
  ];
  for (const game of cases) {
    assert.match(getForbiddenGameThemeReason(game) || '', /prohibited witchcraft\/occult\/spell-casting\/sorcery theme/i);
  }
  assert.match(
    getForbiddenGameThemeReason({ title: 'Quiet Garden', rawMetadata: {} }, 'An occult-themed adventure.') || '',
    /pulled game description/
  );
});

test('forbidden occult-theme filter does not scan opaque code/assets or generic wizard wording', () => {
  assert.equal(getForbiddenGameThemeReason({
    title: "Wizard's Logic Garden",
    rawMetadata: {
      description: 'A bright logic puzzle about astronomy.',
      sourceCode: 'const spellCasting = false;',
      assets: ['witchcraft-background.png'],
    },
  }), null);
  assert.equal(getForbiddenGameThemeReason({ title: 'Sorcerer', rawMetadata: {} }), 'Skipped: prohibited witchcraft/occult/spell-casting/sorcery theme detected in title (Sorcerer).');
});

test('read-only safety allowlist permits only list_my_games and pull_game', () => {
  assert.equal(isReadOnlyToolAllowed('list_my_games'), true);
  assert.equal(isReadOnlyToolAllowed('pull_game'), true);
  assert.doesNotThrow(() => assertReadOnlyTool('list_my_games'));
  assert.doesNotThrow(() => assertReadOnlyTool('pull_game'));

  const forbidden = [
    'save_draft',
    'publish_game',
    'create_game',
    'remix_game',
    'restore_version',
    'set_thumbnail',
    'unknown_tool',
  ];
  for (const tool of forbidden) {
    assert.equal(isReadOnlyToolAllowed(tool), false);
    assert.throws(() => assertReadOnlyTool(tool), /Read-only safety violation/);
  }
});

test('classifyDiscoveredTool marks write tools as blocked', () => {
  const allowed = classifyDiscoveredTool('list_my_games', 'List games');
  assert.equal(allowed.allowed, true);
  assert.match(allowed.guardReason, /Allowed/);

  const blocked = classifyDiscoveredTool('publish_game', 'Publish game');
  assert.equal(blocked.allowed, false);
  assert.match(blocked.guardReason, /blocked/i);
});

test('extractPullGameFileDownloads finds large files returned separately by pull_game', () => {
  const downloads = extractPullGameFileDownloads({
    structuredContent: {
      id: 'large-game',
      files: { 'game.js': '// small placeholder' },
      file_downloads: {
        'index.html': { url: 'https://astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com/index.html?signature=hidden', size_bytes: 123744 },
      },
    },
  });
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].path, 'index.html');
  assert.equal(downloads[0].sizeBytes, 123744);
  assert.equal(downloads[0].url.startsWith('https://'), true);
});

test('extractPullGameFileDownloads supports nested game metadata and ignores malformed entries', () => {
  const downloads = extractPullGameFileDownloads({
    structuredContent: {
      game: {
        file_downloads: {
          'index.html': 'https://astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com/index.html',
          'broken.js': { size_bytes: 20 },
        },
      },
    },
  });
  assert.deepEqual(downloads, [{
    path: 'index.html',
    url: 'https://astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com/index.html',
    sizeBytes: undefined,
  }]);
});

test('parseGamesInventoryResponse handles JSON text content with games wrapper', () => {
  const mcpResult = {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          games: [
            {
              game_id: 'g_101',
              title: 'Star Hopper',
              is_published: true,
              has_draft: false,
              play_count: 312,
            },
            {
              id: 'g_102',
              name: 'Dungeon Loom',
              published: false,
              hasDraft: true,
              plays: '0',
            },
          ],
        }),
      },
    ],
  };

  const games = parseGamesInventoryResponse(mcpResult);
  assert.equal(games.length, 2);
  assert.equal(games[0].id, 'g_101');
  assert.equal(games[0].title, 'Star Hopper');
  assert.equal(games[0].publishedStatus, 'Published');
  assert.equal(games[0].draftStatus, 'No Draft');
  assert.equal(games[0].playCount, 312);

  assert.equal(games[1].id, 'g_102');
  assert.equal(games[1].title, 'Dungeon Loom');
  assert.equal(games[1].publishedStatus, 'Unpublished');
  assert.equal(games[1].draftStatus, 'Has Draft');
  assert.equal(games[1].playCount, 0);
});

test('inventory parser never classifies published private games or ambiguous visibility as private drafts', () => {
  const games = parseGamesInventoryResponse({
    structuredContent: {
      games: [
        { id: 'published-private', title: 'Published Private', visibility: 'private', published_at: '2026-11-01T00:00:00Z', has_draft: true },
        { id: 'private-only', title: 'Private Only', visibility: 'private', has_draft: true },
        { id: 'confirmed-draft', title: 'Confirmed Draft', visibility: 'private', unpublished_edits: true, review_status: 'not_ready' },
        { id: 'published-flag', title: 'Published Flag', visibility: 'private', published: true, has_draft: true },
        { id: 'no-draft', title: 'No Draft', visibility: 'private', published: false, has_draft: false, isPrivateDraft: true },
        { id: 'published-edits', title: 'Published With Edits', visibility: 'private', published: true, unpublished_edits: true, has_draft: true },
        { id: 'public-with-edits', title: 'Public With Edits', visibility: 'public', unpublished_edits: true, review_status: 'not_ready' },
        { id: 'approved-private', title: 'Approved Private Original', visibility: 'private', unpublished_edits: true, review_status: 'approved' },
      ],
    },
  });

  assert.equal(games.find((game) => game.id === 'published-private')?.publishedStatus, 'Published');
  assert.equal(games.find((game) => game.id === 'published-private')?.isPrivateDraft, false);
  assert.equal(games.find((game) => game.id === 'private-only')?.publishedStatus, 'Unknown');
  assert.equal(games.find((game) => game.id === 'private-only')?.isPrivateDraft, false);
  assert.equal(games.find((game) => game.id === 'confirmed-draft')?.publishedStatus, 'Unpublished');
  assert.equal(games.find((game) => game.id === 'confirmed-draft')?.draftStatus, 'Has Draft');
  assert.equal(games.find((game) => game.id === 'confirmed-draft')?.isPrivateDraft, true);
  assert.equal(games.find((game) => game.id === 'published-flag')?.isPrivateDraft, false);
  assert.equal(games.find((game) => game.id === 'no-draft')?.isPrivateDraft, false);
  assert.equal(games.find((game) => game.id === 'published-edits')?.isPrivateDraft, false);
  assert.equal(games.find((game) => game.id === 'public-with-edits')?.publishedStatus, 'Published');
  assert.equal(games.find((game) => game.id === 'public-with-edits')?.isPrivateDraft, false);
  assert.equal(games.find((game) => game.id === 'approved-private')?.isPrivateDraft, false);
});

test('parseGamesInventoryResponse handles structuredContent array and rejects error tool output', () => {
  const games = parseGamesInventoryResponse({
    structuredContent: {
      items: [{ id: 'abc', title: 'Moon Lander', status: 'Published', playCount: 42 }],
    },
  });
  assert.equal(games.length, 1);
  assert.equal(games[0].id, 'abc');
  assert.equal(games[0].playCount, 42);

  assert.throws(
    () =>
      parseGamesInventoryResponse({
        isError: true,
        content: [{ type: 'text', text: 'Unauthorized scope' }],
      }),
    /Unauthorized scope/
  );
});

test('parsePullGameResponse extracts title, id, and file names from object map or array', () => {
  const detailsFromMap = parsePullGameResponse(
    {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            id: 'g_101',
            title: 'Star Hopper',
            files: {
              'index.html': '<html><body>Hello</body></html>',
              'game.js': 'console.log("ok");',
            },
          }),
        },
      ],
    },
    'g_101'
  );

  assert.equal(detailsFromMap.id, 'g_101');
  assert.equal(detailsFromMap.title, 'Star Hopper');
  assert.equal(detailsFromMap.retrievalStatus, 'retrieved');
  assert.deepEqual(detailsFromMap.fileNames, ['index.html', 'game.js']);
  assert.equal(detailsFromMap.filesPreview.length, 2);

  const detailsFromArray = parsePullGameResponse(
    {
      structuredContent: {
        game: { gameId: 'g_202', title: 'Void Runner' },
        files: [
          { path: 'main.ts', content: 'export const v = 1;' },
          'assets/ship.png',
        ],
      },
    },
    'g_202'
  );
  assert.equal(detailsFromArray.title, 'Void Runner');
  assert.deepEqual(detailsFromArray.fileNames, ['main.ts', 'assets/ship.png']);
});

test('extractPullGameDownloadUrls finds Astrocade file_downloads alongside placeholder files', () => {
  const urls = extractPullGameDownloadUrls({
    structuredContent: {
      files: { 'game.js': '// placeholder' },
      file_downloads: {
        'index.html': { url: 'https://astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com/signed/index.html?token=secret' },
      },
    },
  });
  assert.deepEqual(Object.keys(urls), ['index.html']);
  assert.equal(new URL(urls['index.html']).hostname, 'astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com');
});

test('evaluateAcceptanceCriteria requires real authentication, inventory, and pulled game and blocks simulated data', () => {
  const simResult = evaluateAcceptanceCriteria({
    isAuthenticated: true,
    hasRealInventory: true,
    hasRealPulledGame: true,
    isSimulated: true,
  });
  assert.equal(simResult.allPassed, false);
  assert.equal(simResult.passedCount, 0);

  const partial = evaluateAcceptanceCriteria({
    isAuthenticated: true,
    hasRealInventory: true,
    hasRealPulledGame: false,
  });
  assert.equal(partial.passedCount, 2);
  assert.equal(partial.allPassed, false);

  const full = evaluateAcceptanceCriteria({
    isAuthenticated: true,
    hasRealInventory: true,
    hasRealPulledGame: true,
  });
  assert.equal(full.passedCount, 3);
  assert.equal(full.allPassed, true);
});

test('pickGameIdArgKey chooses schema-matching property name', () => {
  assert.equal(pickGameIdArgKey(['gameId', 'includeFiles']), 'gameId');
  assert.equal(pickGameIdArgKey(['id']), 'id');
  assert.equal(pickGameIdArgKey(['game_id']), 'game_id');
  assert.equal(pickGameIdArgKey(undefined), 'game_id');
});

test('sanitizeDiagnosticText redacts bearer tokens and OAuth secrets', () => {
  const sanitized = sanitizeDiagnosticText(
    'Failed header Bearer eyJhbGciOi.abc.def and refresh_token=secret123&code_verifier=xyz'
  );
  assert.equal(sanitized.includes('eyJhbGciOi'), false);
  assert.equal(sanitized.includes('secret123'), false);
  assert.equal(sanitized.includes('xyz'), false);
  assert.match(sanitized, /Bearer \[REDACTED\]/);
});


test('save_draft requires explicit confirmed bug evidence in addition to private-draft eligibility', () => {
  assert.throws(
    () => assertQaToolAllowed('save_draft', { isPrivateDraftEligible: true, hasConfirmedBug: false }),
    /requires a confirmed bug/i
  );
  assert.doesNotThrow(() =>
    assertQaToolAllowed('save_draft', { isPrivateDraftEligible: true, hasConfirmedBug: true })
  );
});
