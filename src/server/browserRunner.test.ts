import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  checkBrowserRunnerHealth,
  closeBrowserRunner,
  createSingleFlight,
  registerSandboxBundle,
  resolveSandboxAsset,
  runRealGameplayTest,
} from './browserRunner';
import type { GameInventoryItem, GameScreenshotRef } from '../types/astrocade';

const SEASIDE_FIXTURE_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Seaside Sandcastle Architect</title></head>
  <body style="margin:0;background:#1e293b;color:#fff;font-family:sans-serif;text-align:center;">
    <div id="hud">Score: <span id="score">0</span> | <span id="status">Title</span></div>
    <button id="start-btn" type="button">Play</button>
    <button id="pause-btn" type="button" style="display:none">Pause</button>
    <button id="resume-btn" type="button" style="display:none">Resume</button>
    <button id="restart-btn" type="button" style="display:none">Restart</button>
    <canvas id="stage" width="400" height="300" style="display:block;margin:10px auto;background:#0ea5e9"></canvas>
    <script>
      const canvas = document.getElementById('stage');
      const ctx = canvas.getContext('2d');
      const scoreEl = document.getElementById('score');
      const statusEl = document.getElementById('status');
      const startBtn = document.getElementById('start-btn');
      const pauseBtn = document.getElementById('pause-btn');
      const resumeBtn = document.getElementById('resume-btn');
      const restartBtn = document.getElementById('restart-btn');

      let running = false;
      let paused = false;
      let score = 0;
      let blockX = 40;
      let dir = 4;
      let blocks = [];

      function render() {
        ctx.fillStyle = '#0ea5e9';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#fde047';
        ctx.fillRect(0, 260, canvas.width, 40);
        for (const b of blocks) {
          ctx.fillStyle = '#eab308';
          ctx.fillRect(b.x, b.y, 70, 20);
        }
        if (running && !paused) {
          blockX += dir;
          if (blockX < 10 || blockX > 320) dir *= -1;
        }
        ctx.fillStyle = '#f97316';
        ctx.fillRect(blockX, 50, 70, 20);
        requestAnimationFrame(render);
      }

      function dropBlock() {
        if (!running || paused) return;
        score += 10;
        blocks.push({ x: blockX, y: 240 - blocks.length * 20 });
        scoreEl.textContent = String(score);
      }

      startBtn.addEventListener('click', () => {
        running = true;
        paused = false;
        statusEl.textContent = 'Playing';
        startBtn.style.display = 'none';
        pauseBtn.style.display = 'inline-block';
        restartBtn.style.display = 'inline-block';
      });
      pauseBtn.addEventListener('click', () => {
        paused = true;
        statusEl.textContent = 'Paused';
        pauseBtn.style.display = 'none';
        resumeBtn.style.display = 'inline-block';
      });
      resumeBtn.addEventListener('click', () => {
        paused = false;
        statusEl.textContent = 'Playing';
        resumeBtn.style.display = 'none';
        pauseBtn.style.display = 'inline-block';
      });
      restartBtn.addEventListener('click', () => {
        score = 0;
        blocks = [];
        paused = false;
        running = true;
        scoreEl.textContent = '0';
        statusEl.textContent = 'Playing';
      });
      canvas.addEventListener('pointerdown', dropBlock);
      window.addEventListener('keydown', (e) => {
        if (e.code === 'Space' || e.code === 'Enter' || e.code === 'ArrowDown') {
          dropBlock();
        }
      });
      render();
    </script>
  </body>
</html>`;

const BROKEN_DRAFT_HTML = `<!doctype html>
<html>
  <body>
    <canvas id="stage" width="300" height="200"></canvas>
    <script>
      // Intentional runtime crash to verify real bug detection
      const missing = document.getElementById('non-existent-node');
      missing.addEventListener('click', () => {});
    </script>
  </body>
</html>`;

const PRIVATE_DRAFT_NO_PAUSE_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Private Sandcastle Draft</title></head>
  <body style="margin:0;background:#0f172a;color:#fff;font-family:sans-serif;text-align:center;">
    <div id="hud">Score: <span id="score">0</span></div>
    <canvas id="stage" width="400" height="300" style="display:block;margin:10px auto;background:#0284c7"></canvas>
    <script>
      const canvas = document.getElementById('stage');
      const ctx = canvas.getContext('2d');
      const scoreEl = document.getElementById('score');
      let score = 0;
      let blockX = 40;
      let dir = 5;
      let blocks = [];

      function frame() {
        ctx.fillStyle = '#0284c7';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        blockX += dir;
        if (blockX < 10 || blockX > 310) dir *= -1;
        ctx.fillStyle = '#f59e0b';
        ctx.fillRect(blockX, 40, 70, 20);
        for (const b of blocks) {
          ctx.fillStyle = '#fde047';
          ctx.fillRect(b.x, b.y, 70, 20);
        }
        requestAnimationFrame(frame);
      }

      function drop() {
        score += 10;
        blocks.push({ x: blockX, y: 260 - blocks.length * 18 });
        scoreEl.textContent = String(score);
      }

      canvas.addEventListener('pointerdown', drop);
      window.addEventListener('keydown', (e) => {
        if (e.code === 'Space') drop();
      });
      frame();
    </script>
  </body>
</html>`;

const INCONCLUSIVE_ZERO_ERROR_HTML = `<!doctype html>
<html>
  <body style="margin:0;background:#1e1b4b;color:#e0e7ff;font-family:sans-serif;text-align:center;">
    <canvas id="board" width="360" height="240" style="display:block;margin:16px auto;background:#312e81"></canvas>
    <script>
      const ctx = document.getElementById('board').getContext('2d');
      ctx.fillStyle = '#312e81';
      ctx.fillRect(0, 0, 360, 240);
      ctx.fillStyle = '#818cf8';
      ctx.fillRect(80, 70, 200, 100);
      // Expects a very specific custom hotkey not generic click/Space
      window.addEventListener('keydown', (e) => {
        if (e.code === 'KeyZ') {
          ctx.fillStyle = '#34d399';
          ctx.fillRect(100, 90, 50, 50);
        }
      });
    </script>
  </body>
</html>`;




const PASSIVE_ANIMATION_NOOP_POINTER_HTML = `<!doctype html>
<html>
  <body style="margin:0;background:#111827;">
    <canvas id="board" width="360" height="240"></canvas>
    <script>
      const canvas = document.getElementById('board');
      const ctx = canvas.getContext('2d');
      let x = 10;
      function animate() {
        ctx.fillStyle = '#111827';
        ctx.fillRect(0, 0, 360, 240);
        ctx.fillStyle = '#38bdf8';
        ctx.fillRect(x, 80, 36, 36);
        x = (x + 3) % 320;
        requestAnimationFrame(animate);
      }
      // A pointer listener exists, but it deliberately has no gameplay effect.
      canvas.addEventListener('pointerdown', () => {});
      animate();
    </script>
  </body>
</html>`;

const STROKE_TEXT_SCORE_HTML = `<!doctype html>
<html>
  <body style="margin:0;background:#111827;color:#fff;text-align:center;">
    <button id="start-btn">Start</button>
    <canvas id="game" width="420" height="300"></canvas>
    <script>
      const canvas = document.getElementById('game');
      const ctx = canvas.getContext('2d');
      let score = 0;
      let started = false;
      function render() {
        ctx.fillStyle = '#111827';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.strokeStyle = '#facc15';
        ctx.font = '24px sans-serif';
        ctx.strokeText('SCORE: ' + score, 18, 34);
        ctx.fillStyle = started ? '#22c55e' : '#64748b';
        ctx.fillRect(70 + score, 110, 55, 55);
        requestAnimationFrame(render);
      }
      document.getElementById('start-btn').addEventListener('click', () => { started = true; });
      window.addEventListener('keydown', (event) => {
        if (started && event.code === 'Space') score += 5;
      });
      canvas.addEventListener('pointerdown', () => { if (started) score += 5; });
      render();
    </script>
  </body>
</html>`;

const STAR_COUNTER_SCORE_HTML = `<!doctype html>
<html>
  <body style="margin:0;background:#111827;color:#fff;">
    <canvas id="game" width="420" height="300"></canvas>
    <script>
      const canvas = document.getElementById('game');
      const ctx = canvas.getContext('2d');
      let score = 0;
      function render() {
        ctx.fillStyle = '#111827';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#facc15';
        ctx.font = '24px sans-serif';
        // Deliberately draw the star glyph and numeric fraction separately,
        // matching common Astrocade canvas HUDs such as "★ 3/12".
        ctx.fillText('★', 18, 34);
        ctx.fillText(score + '/12', 44, 34);
        ctx.fillStyle = '#22c55e';
        ctx.fillRect(60 + score * 8, 110, 45, 45);
        requestAnimationFrame(render);
      }
      canvas.addEventListener('pointerdown', () => { score = Math.min(12, score + 1); });
      window.addEventListener('keydown', (event) => {
        if (event.code === 'Space') score = Math.min(12, score + 1);
      });
      render();
    </script>
  </body>
</html>`;

const ABBREVIATED_SCORE_HUD_HTML = `<!doctype html>
<html>
  <body style="margin:0;background:#111827;color:#fff;">
    <div id="sc" aria-label="Score">★ 0/12</div>
    <canvas id="game" width="420" height="300"></canvas>
    <script>
      const canvas = document.getElementById('game');
      const ctx = canvas.getContext('2d');
      const scoreHud = document.getElementById('sc');
      let score = 0;
      function render() {
        ctx.fillStyle = '#111827';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#22c55e';
        ctx.fillRect(60 + score * 8, 110, 45, 45);
        requestAnimationFrame(render);
      }
      function advanceScore() {
        score = Math.min(12, score + 1);
        scoreHud.textContent = '★ ' + score + '/12';
      }
      canvas.addEventListener('pointerdown', advanceScore);
      window.addEventListener('keydown', (event) => {
        if (event.code === 'Space') advanceScore();
      });
      render();
    </script>
  </body>
</html>`;

const MISSING_ASSET_HTML = `<!doctype html>
<html>
  <body>
    <canvas id="stage" width="300" height="200"></canvas>
    <script src="./missing-engine.js"></script>
  </body>
</html>`;

test('sandbox serves common game image, audio, video, and font assets with browser-compatible MIME types', async () => {
  const bundle = registerSandboxBundle({
    'assets/sprite.png': 'png-data',
    'assets/music.mp3': 'mp3-data',
    'assets/effect.wav': 'wav-data',
    'assets/loop.ogg': 'ogg-data',
    'assets/cutscene.mp4': 'mp4-data',
    'assets/intro.webm': 'webm-data',
    'assets/game.woff2': 'font-data',
  });
  try {
    const expected: Record<string, string> = {
      'assets/sprite.png': 'image/png',
      'assets/music.mp3': 'audio/mpeg',
      'assets/effect.wav': 'audio/wav',
      'assets/loop.ogg': 'audio/ogg',
      'assets/cutscene.mp4': 'video/mp4',
      'assets/intro.webm': 'video/webm',
      'assets/game.woff2': 'font/woff2',
    };
    for (const [assetPath, contentType] of Object.entries(expected)) {
      const asset = resolveSandboxAsset(bundle.sandboxId, assetPath);
      assert.ok(asset, `Expected sandbox asset ${assetPath} to resolve`);
      assert.equal(asset.contentType.split(';')[0], contentType);
    }
  } finally {
    bundle.cleanup();
  }
});

test('browser runner keeps isolated source bundles review-only without live-preview gameplay evidence', async () => {
  const health = await checkBrowserRunnerHealth();
  assert.equal(health.connected, true);
  assert.ok(health.browserVersion);

  let privateDraftPreviewRequests = 0;
  let publicGameRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/draft-preview/private-draft-pass') {
      privateDraftPreviewRequests++;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PRIVATE_DRAFT_NO_PAUSE_HTML);
      return;
    }
    if (req.url === '/public-game') {
      publicGameRequests++;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(SEASIDE_FIXTURE_HTML);
      return;
    }
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const match = (req.url || '').match(/^\/qa-sandbox\/([^/]+)\/(.*)$/);
    if (!match) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const asset = resolveSandboxAsset(match[1], match[2]);
    if (!asset) {
      res.writeHead(404);
      res.end('Asset missing');
      return;
    }
    res.writeHead(200, { 'Content-Type': asset.contentType });
    res.end(asset.content);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const localBaseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    let shotSeq = 0;
    const capturedBuffers: Buffer[] = [];
    const saveShot = (label: string, buf: Buffer): GameScreenshotRef => {
      shotSeq++;
      capturedBuffers.push(buf);
      return {
        id: `shot-${shotSeq}`,
        label,
        url: `/api/qa/screenshots/shot-${shotSeq}.png`,
        capturedAt: new Date().toISOString(),
      };
    };

    // A canvas node alone is not evidence of a rendered game.
    const blankCanvasGame: GameInventoryItem = {
      id: 'blank-canvas-test',
      title: 'Blank Canvas Regression',
      publishedStatus: 'Published',
      draftStatus: 'No Draft',
      playCount: 0,
      isPrivateDraft: false,
    };
    const blankCanvasReport = await runRealGameplayTest({
      game: blankCanvasGame,
      filesMap: { 'index.html': '<!doctype html><html><body style="margin:0"><canvas id="game" width="480" height="720"></canvas></body></html>' },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(blankCanvasReport.loadingResult, 'failed');
    assert.equal(blankCanvasReport.featuresTested.find((step) => step.id === 'load')?.status, 'failed');

    // DOM/image-based games can be visibly rendered even when a transparent canvas overlay is unused.
    const domImageGame = await runRealGameplayTest({
      game: { id: 'dom-image-game-surface', title: 'DOM Image Game Surface', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      filesMap: { 'index.html': '<!doctype html><html><body style="margin:0"><div style="width:480px;height:720px;background-image:linear-gradient(45deg,#102030,#facc15)"></div><canvas id="game" width="480" height="720"></canvas></body></html>' },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(domImageGame.loadingResult, 'loaded');
    assert.equal(domImageGame.featuresTested.find((step) => step.id === 'load')?.status, 'passed');

    // Canvas games that draw their first visible frame only after the start input
    // must not be misclassified as blank when active rendering is then observed.
    const startRenderedGame = await runRealGameplayTest({
      game: { id: 'canvas-renders-after-start', title: 'Canvas Renders After Start', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      filesMap: { 'index.html': `<!doctype html><html><body style="margin:0"><canvas id="game" width="480" height="720"></canvas><script>
        const canvas=document.querySelector('canvas');
        const ctx=canvas.getContext('2d');
        canvas.addEventListener('pointerdown',()=>{
          ctx.fillStyle='#102030';ctx.fillRect(0,0,canvas.width,canvas.height);
          ctx.fillStyle='#facc15';ctx.fillRect(80,120,160,90);
          ctx.fillStyle='#ffffff';ctx.font='28px sans-serif';ctx.fillText('GAME READY',90,270);
        });
      </script></body></html>` },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(startRenderedGame.loadingResult, 'loaded');
    assert.equal(startRenderedGame.featuresTested.find((step) => step.id === 'load')?.status, 'passed');
    assert.equal(startRenderedGame.bugsDiscovered.some((bug) => bug.id === 'bug-load'), false);

    // Canvas-only start labels must still be clickable when static source analysis
    // cannot identify the event listener as a pointer handler.
    const canvasStartRescueReport = await runRealGameplayTest({
      game: { id: 'canvas-start-rescue', title: 'Canvas Start Rescue Regression', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      filesMap: { 'index.html': "<!doctype html><html><body style='margin:0'><canvas id='game' width='480' height='720'></canvas><script>\nconst canvas=document.querySelector('canvas');\nconst ctx=canvas.getContext('2d');\nlet active=false;\nfunction render(){\nctx.fillStyle='#071b2d';ctx.fillRect(0,0,canvas.width,canvas.height);\nctx.fillStyle='#ffffff';ctx.font='28px sans-serif';\nctx.fillText(active?'RESCUE ACTIVE':'START RESCUE',120,520);\n}\nrender();\ncanvas['on' + 'click'] = () => { active=true; render(); };\n</script></body></html>" },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(canvasStartRescueReport.discoveredControls?.pointerSupported, false);
    assert.equal(canvasStartRescueReport.executionMode, 'genuine_browser_bundle');
    assert.equal(canvasStartRescueReport.realGameplayExecuted, false, 'Source-bundle execution must not be labelled live-preview gameplay.');
    assert.equal(canvasStartRescueReport.featuresTested.find((step) => step.id === 'start')?.status, 'passed');

    // 1. Working game with Pause & Restart controls
    const seasideGame: GameInventoryItem = {
      id: 'seaside-test-id',
      title: 'Seaside Sandcastle Architect',
      publishedStatus: 'Published',
      draftStatus: 'No Draft',
      playCount: 100,
      isPrivateDraft: false,
    };

    const passReport = await runRealGameplayTest({
      game: seasideGame,
      filesMap: { 'index.html': SEASIDE_FIXTURE_HTML },
      localBaseUrl,
      saveScreenshot: saveShot,
    });

    assert.equal(passReport.loadingResult, 'loaded');
    assert.equal(passReport.realGameplayExecuted, false, 'The isolated source-bundle runner is not live private-preview gameplay.');
    assert.equal(passReport.executionMode, 'genuine_browser_bundle');
    assert.equal(
      passReport.finalStatus,
      'NEEDS_REVIEW',
      `Expected isolated source-bundle fixture to remain review-only without live-preview gameplay evidence; diagnostics: ${JSON.stringify({
        pageErrors: passReport.pageErrors,
        consoleErrors: passReport.consoleErrors,
        networkErrors: passReport.networkErrors,
        executionMode: passReport.executionMode,
        loadingResult: passReport.loadingResult,
        gameplay: passReport.realGameplayExecuted,
        featuresTested: passReport.featuresTested.map(({ id, status, detail }) => ({ id, status, detail })),
        reviewReasons: passReport.reviewReasons,
      })}`
    );
    assert.ok(passReport.screenshots.length >= 3);
    assert.ok(capturedBuffers.every((b) => b.length > 500));
    assert.ok(passReport.controlsTested.includes('touch'));
    assert.ok(passReport.controlsTested.includes('pointer'));
    assert.ok(passReport.controlsTested.includes('keyboard'));
    assert.ok(passReport.featuresTested.some((s) => s.id === 'scoring' && s.passed));
    assert.ok(passReport.featuresTested.some((s) => s.id === 'pause_resume' && s.passed));
    assert.ok(passReport.featuresTested.some((s) => s.id === 'restart' && s.passed));

    // The local browser must supply the two documented lib APIs that real Astrocade
    // games call during startup. Missing them used to create false runtime failures.
    const runtimeLibApiHtml = `<!doctype html><html><body>
      <canvas id="game" width="360" height="240"></canvas>
      <script>
        window.run = (mode) => {
          if (mode !== 'play') return;
          lib.showGameParameters({ name: 'QA Runtime API', params: {} });
          const touch = lib.shouldUseTouchControls();
          if (!window.__qaGameParameters || typeof touch !== 'boolean') {
            throw new Error('Astrocade runtime API shim is incomplete');
          }
          const canvas = document.querySelector('canvas');
          const ctx = canvas.getContext('2d');
          let score = 0;
          function draw() {
            ctx.fillStyle = '#102030';
            ctx.fillRect(0, 0, 360, 240);
            ctx.fillStyle = '#facc15';
            ctx.fillRect(40 + score * 8, 80, 48, 48);
          }
          canvas.addEventListener('pointerdown', () => { score++; draw(); });
          draw();
        };
      </script>
    </body></html>`;
    const runtimeLibApiReport = await runRealGameplayTest({
      game: {
        id: 'astrocade-runtime-lib-api-shim',
        title: 'Astrocade Runtime Lib API Shim',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      filesMap: {
        'index.html': runtimeLibApiHtml,
        'game_config.json': JSON.stringify({ difficulty: 1 }),
      },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(runtimeLibApiReport.pageErrors.length, 0, JSON.stringify(runtimeLibApiReport.pageErrors));
    assert.equal(runtimeLibApiReport.consoleErrors.length, 0, JSON.stringify(runtimeLibApiReport.consoleErrors));
    assert.equal(runtimeLibApiReport.executionMode, 'genuine_browser_bundle');
    assert.equal(runtimeLibApiReport.realGameplayExecuted, false);
    assert.equal(runtimeLibApiReport.finalStatus, 'NEEDS_REVIEW');

    // The lazy WebGL fixture below also returns a never-resolving play promise.

    // QA must not create a 2D context on an unused canvas before a game lazily
    // creates WebGL after a mobile viewport resize.
    const lazyWebglHtml = `<!doctype html>
      <html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
      <body style="margin:0;background:#07111f;color:white">
        <button id="start">Start</button>
        <div id="status">Ready</div>
        <canvas id="game" width="480" height="320" style="width:100%;height:300px"></canvas>
        <script>
          let gl = null;
          const canvas = document.getElementById('game');
          const status = document.getElementById('status');
          const levels = window.gameConfig?.levels;
          const successAsset = lib.getAsset('success_sfx');
          if (!Array.isArray(levels) || !successAsset?.url) {
            throw new Error('Astrocade local runtime globals were not initialised');
          }
          document.body.dataset.runtime = 'ready';
          function initMobileRenderer() {
            if (gl) return;
            gl = canvas.getContext('webgl') || canvas.getContext('webgl2');
            if (!gl) {
              status.textContent = 'WebGL failed';
              console.error('WebGL context could not be created');
              return;
            }
            gl.clearColor(0.04, 0.25, 0.42, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            status.textContent = 'WebGL ready';
            document.body.dataset.webgl = 'ready';
          }
          document.getElementById('start').addEventListener('click', () => {
            status.textContent = 'Playing';
            document.body.dataset.started = 'yes';
            setTimeout(initMobileRenderer, 2200);
          });
          window.run = (mode) => {
            if (mode === 'play') {
              status.textContent = 'Playing';
              document.body.dataset.started = 'yes';
              setTimeout(initMobileRenderer, 2200);
            }
            return new Promise(() => {});
          };
          window.addEventListener('resize', () => {});
        </script>
      </body></html>`;
    const lazyWebglReport = await runRealGameplayTest({
      game: {
        id: 'lazy-webgl-context-regression',
        title: 'Lazy WebGL Context Regression',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      filesMap: {
        'index.html': lazyWebglHtml,
        'game_config.json': JSON.stringify({ levels: [{ topic: 'QA fixture' }] }),
        'asset_map.json': JSON.stringify({ success_sfx: { url: 'https://example.test/success.mp3', type: 'audio' } }),
      },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(lazyWebglReport.executionMode, 'genuine_browser_bundle');
    assert.equal(lazyWebglReport.realGameplayExecuted, false);
    assert.equal(lazyWebglReport.finalStatus, 'NEEDS_REVIEW');
    assert.equal(lazyWebglReport.pageErrors.length, 0, `Unexpected page errors: ${JSON.stringify(lazyWebglReport.pageErrors)}`);
    assert.equal(
      lazyWebglReport.consoleErrors.some((error) => /WebGL context could not be created/i.test(error)),
      false
    );
    assert.equal(
      lazyWebglReport.pageErrors.some((error) => /WebGL context could not be created/i.test(error)),
      false
    );

    // 2. Working Private Draft WITHOUT Pause or Restart controls -> must still PASS (Pause/Restart N/A)
    const privateDraftPass = await runRealGameplayTest({
      game: {
        id: 'private-draft-pass',
        title: 'Seaside Sandcastle Architect Private Draft',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
        playableUrl: `${localBaseUrl}/public-game`,
      },
      filesMap: { 'index.html': PRIVATE_DRAFT_NO_PAUSE_HTML },
      draftPlayUrl: `${localBaseUrl}/draft-preview/private-draft-pass`,
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(privateDraftPass.executionMode, 'genuine_browser_draft_preview');
    assert.equal(privateDraftPass.realGameplayExecuted, true, 'The owner-only preview path must exercise live gameplay before passing.');
    assert.ok(privateDraftPreviewRequests >= 1, 'the owner-only draft preview URL must be opened for desktop and mobile checks');
    assert.equal(publicGameRequests, 0, 'private-draft QA must never open the published public URL');
    assert.equal(
      privateDraftPass.finalStatus,
      'PASS',
      JSON.stringify({
        finalStatus: privateDraftPass.finalStatus,
        featuresTested: privateDraftPass.featuresTested.map(({ id, status, detail }) => ({ id, status, detail })),
        pageErrors: privateDraftPass.pageErrors,
        consoleErrors: privateDraftPass.consoleErrors,
        networkErrors: privateDraftPass.networkErrors,
        bugsDiscovered: privateDraftPass.bugsDiscovered,
        reviewReasons: privateDraftPass.reviewReasons,
      }, null, 2)
    );
    assert.equal(privateDraftPass.bugsDiscovered.length, 0);
    assert.equal(
      privateDraftPass.featuresTested.find((s) => s.id === 'pause_resume')?.status,
      'not_applicable'
    );
    assert.equal(
      privateDraftPass.featuresTested.find((s) => s.id === 'restart')?.status,
      'not_applicable'
    );
    assert.ok(privateDraftPass.featuresTested.some((s) => s.id === 'scoring' && s.passed));

    const bundleOnlyPrivateDraft = await runRealGameplayTest({
      game: {
        id: 'private-draft-bundle-only',
        title: 'Private Draft Without Preview URL',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
        playableUrl: `${localBaseUrl}/public-game`,
      },
      filesMap: { 'index.html': PRIVATE_DRAFT_NO_PAUSE_HTML },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(bundleOnlyPrivateDraft.executionMode, 'genuine_browser_bundle');
    assert.equal(bundleOnlyPrivateDraft.realGameplayExecuted, false);
    assert.equal(bundleOnlyPrivateDraft.finalStatus, 'NEEDS_REVIEW');
    assert.ok((bundleOnlyPrivateDraft.reviewReasons || []).length > 0);
    assert.equal(
      bundleOnlyPrivateDraft.featuresTested.find((step) => step.id === 'private_draft_preview_access')?.status,
      'not_applicable'
    );
    assert.equal(publicGameRequests, 0, 'missing draft preview URL must not trigger a public URL fallback');

    // 3. Canvas HUD rendered with strokeText: score progression must be read from canvas text, not DOM.
    const strokeTextScoreReport = await runRealGameplayTest({
      game: {
        id: 'stroke-text-score',
        title: 'Canvas Score Test',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      filesMap: { 'index.html': STROKE_TEXT_SCORE_HTML },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.ok(
      strokeTextScoreReport.featuresTested.some((step) => step.id === 'scoring' && step.passed),
      JSON.stringify(strokeTextScoreReport.featuresTested.filter((step) => step.id === 'scoring'), null, 2)
    );

    // Canvas star counters drawn as separate glyph/value calls must still
    // expose score progression to the QA engine.
    const starCounterScoreReport = await runRealGameplayTest({
      game: {
        id: 'canvas-star-counter-score',
        title: 'Canvas Star Counter Score',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      filesMap: { 'index.html': STAR_COUNTER_SCORE_HTML },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.ok(
      starCounterScoreReport.featuresTested.some((step) => step.id === 'scoring' && step.passed),
      JSON.stringify(starCounterScoreReport.featuresTested.filter((step) => step.id === 'scoring'), null, 2)
    );

    // Abbreviated #sc HUD selectors with fraction-style values must expose score progression.
    const abbreviatedHudScoreReport = await runRealGameplayTest({
      game: {
        id: 'abbreviated-score-hud',
        title: 'Abbreviated Score HUD',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      filesMap: { 'index.html': ABBREVIATED_SCORE_HUD_HTML },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.ok(
      abbreviatedHudScoreReport.featuresTested.some((step) => step.id === 'scoring' && step.passed),
      JSON.stringify(abbreviatedHudScoreReport.featuresTested.filter((step) => step.id === 'scoring'), null, 2)
    );

    // 3. Inconclusive / Zero-Error Game -> must be NEEDS_REVIEW (never FAIL)
    const reviewReport = await runRealGameplayTest({
      game: {
        id: 'inconclusive-id',
        title: 'Quiet Canvas Game',
        publishedStatus: 'Published',
        draftStatus: 'No Draft',
        playCount: 5,
        isPrivateDraft: false,
      },
      filesMap: { 'index.html': INCONCLUSIVE_ZERO_ERROR_HTML },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(reviewReport.executionMode, 'genuine_browser_bundle');
    assert.equal(reviewReport.realGameplayExecuted, false, 'A source-bundle input probe is not live-preview gameplay evidence.');
    assert.equal(reviewReport.featuresTested.find((step) => step.id === 'keyboard_controls')?.status, 'passed');
    assert.equal(reviewReport.finalStatus, 'NEEDS_REVIEW');
    assert.equal(reviewReport.bugsDiscovered.length, 0);
    assert.ok((reviewReport.reviewReasons ?? []).length > 0);

    // A static canvas with no input handlers must not be counted as gameplay merely because generic keys/events were dispatched.
    const noHandlerReport = await runRealGameplayTest({
      game: { id: 'no-source-action', title: 'Static Canvas Board', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      filesMap: { 'index.html': '<!doctype html><canvas id="board" width="360" height="240"></canvas><script>const c=document.querySelector("canvas").getContext("2d");c.fillStyle="#334155";c.fillRect(20,20,120,120);</script>' },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(noHandlerReport.realGameplayExecuted, false);
    assert.equal(noHandlerReport.finalStatus, 'NEEDS_REVIEW');

    // Passive canvas animation must not make a no-op pointer listener look responsive.
    const passiveAnimationReport = await runRealGameplayTest({
      game: { id: 'passive-animation-noop-pointer', title: 'Passive Animation No-op Pointer', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      filesMap: { 'index.html': PASSIVE_ANIMATION_NOOP_POINTER_HTML },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(passiveAnimationReport.realGameplayExecuted, false, 'Passive requestAnimationFrame changes are not proof that pointer input changed game state.');
    assert.equal(passiveAnimationReport.featuresTested.find((step) => step.id === 'pointer_controls')?.status, 'inconclusive');
    assert.equal(passiveAnimationReport.finalStatus, 'NEEDS_REVIEW');

    // An already-running idle/management game with a live HUD and discovered controls
    // is active gameplay even when it has no separate start transition.
    const autoRunningHudReport = await runRealGameplayTest({
      game: { id: 'auto-running-hud-game', title: 'Auto Running HUD Game', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      filesMap: { 'index.html': `<!doctype html><html><body><canvas id="game" width="360" height="240"></canvas><script>
        const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');let tick=0;
        function draw(){ctx.fillStyle='#102030';ctx.fillRect(0,0,360,240);ctx.fillStyle='#fff';ctx.font='20px sans-serif';ctx.fillText('Score: 0',12,24);ctx.fillStyle='#facc15';ctx.fillRect(30+(tick%100),90,40,40);tick++;requestAnimationFrame(draw)}
        canvas.addEventListener('pointerdown',()=>{});draw();
      </script></body></html>` },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(autoRunningHudReport.executionMode, 'genuine_browser_bundle');
    assert.equal(autoRunningHudReport.realGameplayExecuted, false, 'A source-bundle animation probe is not live-preview gameplay evidence.');
    assert.equal(autoRunningHudReport.finalStatus, 'NEEDS_REVIEW');

    const dragReport = await runRealGameplayTest({
      game: { id: 'canvas-drag-source', title: 'Canvas Drag Test', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      filesMap: { 'index.html': `<!doctype html><canvas id="g" width="360" height="240"></canvas><script>
        const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');let x=30,dragging=false;
        function draw(){ctx.fillStyle='#111827';ctx.fillRect(0,0,360,240);ctx.fillStyle='#22c55e';ctx.fillRect(x,90,45,45)}draw();
        canvas.addEventListener('pointerdown',()=>{dragging=true});
        canvas.addEventListener('pointermove',e=>{if(dragging&&e.buttons){x+=e.movementX;draw()}});
        canvas.addEventListener('pointerup',()=>{dragging=false});
      </script>` },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(dragReport.executionMode, 'genuine_browser_bundle');
    assert.equal(dragReport.realGameplayExecuted, false, 'A source-bundle drag probe is not live-preview gameplay evidence.');
    assert.equal(dragReport.featuresTested.find((step) => step.id === 'pointer_controls')?.status, 'passed');
    assert.equal(dragReport.finalStatus, 'NEEDS_REVIEW');
    // Source-derived canvas hit regions must produce a real state transition, not merely dispatched input.
    const sourceCanvasActionReport = await runRealGameplayTest({
      game: {
        id: 'source-derived-canvas-action',
        title: 'Tidal Lockmaster',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      filesMap: {
        'index.html': [
          '<!doctype html><html><body style="margin:0"><canvas id="game" style="width:360px;height:640px"></canvas><script>',
          "const G={type:'gate'};",
          "const c=document.querySelector('canvas');c.width=720;c.height=1280;",
          "const ctx=c.getContext('2d');let score=0;",
          "const ranges={gate:[['in',63,1080,144],['eq',288,1080,144],['out',513,1080,144]]}[G.type];",
          "function draw(){ctx.fillStyle='#0f172a';ctx.fillRect(0,0,720,1280);ctx.fillStyle='#fff';ctx.font='36px sans-serif';ctx.fillText('SCORE '+score,40,70);for(const [name,x,y,width] of ranges){ctx.fillStyle='#22c55e';ctx.fillRect(x,y,width,80);ctx.fillStyle='#000';ctx.fillText(name,x+20,y+50);}}",
          "draw();",
          "c.addEventListener('pointerdown',e=>{const rect=c.getBoundingClientRect();const px=(e.clientX-rect.left)*(c.width/rect.width);const py=(e.clientY-rect.top)*(c.height/rect.height);for(const [name,x,y,width] of ranges){if(px>=x&&px<=x+width&&py>=y&&py<=y+80){score++;draw();break;}}});",
          '</script></body></html>',
        ].join('\n'),
      },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(
      sourceCanvasActionReport.realGameplayExecuted,
      false,
      'A source-bundle canvas hit-region probe is not live-preview gameplay evidence.'
    );
    assert.equal(sourceCanvasActionReport.executionMode, 'genuine_browser_bundle');
    assert.equal(sourceCanvasActionReport.finalStatus, 'NEEDS_REVIEW');
    assert.equal(
      sourceCanvasActionReport.featuresTested.find((step) => step.id === 'pointer_controls')?.status,
      'passed',
      JSON.stringify(sourceCanvasActionReport.featuresTested, null, 2)
    );

    // A source-declared hit region with a no-op handler must remain untested.
    const sourceCanvasNoopReport = await runRealGameplayTest({
      game: {
        id: 'source-derived-canvas-noop',
        title: 'Tidal Lockmaster No-op',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      filesMap: {
        'index.html': [
          '<!doctype html><html><body style="margin:0"><canvas id="game" style="width:360px;height:640px"></canvas><script>',
          "const G={type:'gate'};",
          "const c=document.querySelector('canvas');c.width=720;c.height=1280;",
          "const ctx=c.getContext('2d');",
          "const ranges={gate:[['in',63,1080,144],['eq',288,1080,144],['out',513,1080,144]]}[G.type];",
          "function draw(){ctx.fillStyle='#0f172a';ctx.fillRect(0,0,720,1280);ctx.fillStyle='#fff';ctx.font='36px sans-serif';ctx.fillText('READY',40,70);for(const [name,x,y,width] of ranges){ctx.fillStyle='#22c55e';ctx.fillRect(x,y,width,80);ctx.fillText(name,x+20,y+50);}}",
          "draw();",
          "c.addEventListener('pointerdown',e=>{const rect=c.getBoundingClientRect();const px=(e.clientX-rect.left)*(c.width/rect.width);const py=(e.clientY-rect.top)*(c.height/rect.height);for(const [name,x,y,width] of ranges){if(px>=x&&px<=x+width&&py>=y&&py<=y+80){void name;}}});",
          '</script></body></html>',
        ].join('\n'),
      },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(
      sourceCanvasNoopReport.realGameplayExecuted,
      false,
      'Source-derived event dispatch without an observable state transition must not count as gameplay.'
    );
    assert.equal(sourceCanvasNoopReport.finalStatus, 'NEEDS_REVIEW');


    // 4. Genuine Runtime Error Private Draft -> FAIL with runtime_error
    const brokenDraft: GameInventoryItem = {
      id: 'broken-draft-id',
      title: 'Broken Private Draft',
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      playCount: 0,
      isPrivateDraft: true,
    };

    const failReport = await runRealGameplayTest({
      game: brokenDraft,
      filesMap: { 'index.html': BROKEN_DRAFT_HTML },
      localBaseUrl,
      saveScreenshot: saveShot,
    });

    assert.equal(failReport.finalStatus, 'FAIL');
    assert.ok(failReport.pageErrors.length >= 1);
    assert.ok(failReport.bugsDiscovered.some((b) => b.category === 'runtime_error'));

    // 5. Missing critical JS asset -> FAIL with asset_failure
    const missingAssetReport = await runRealGameplayTest({
      game: {
        id: 'missing-asset-id',
        title: 'Missing Script Draft',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      filesMap: { 'index.html': MISSING_ASSET_HTML },
      localBaseUrl,
      saveScreenshot: saveShot,
    });
    assert.equal(missingAssetReport.finalStatus, 'FAIL');
    assert.ok(missingAssetReport.networkErrors.some((e) => e.includes('404')));
    assert.ok(missingAssetReport.bugsDiscovered.some((b) => b.category === 'asset_failure'));
  } finally {
    server.close();
    await closeBrowserRunner();
  }
});


test('canvas HUD repaint clears a prior overlapping paint in canvas draw order', async () => {
  const health = await checkBrowserRunnerHealth();
  assert.equal(health.connected, true);

  const fixture = `<!doctype html><html><body style="margin:0">
    <canvas id="game" width="360" height="640"></canvas>
    <script>
      const canvas = document.querySelector('canvas');
      const ctx = canvas.getContext('2d');
      const background = document.createElement('canvas');
      background.width = 360;
      background.height = 640;
      const bg = background.getContext('2d');
      bg.fillStyle = '#101827';
      bg.fillRect(0, 0, 360, 640);
      let score = 0;
      function draw() {
        // Many Astrocade games redraw a full-canvas image instead of clearRect/fillRect.
        ctx.drawImage(background, 0, 0, 360, 640);
        ctx.font = 'bold 24px Arial';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = '#fff';
        ctx.fillText('SCORE ' + score, 12, 32);
        // A foreground rect temporarily paints over the previous frame's HUD position.
        ctx.fillStyle = '#f97316';
        ctx.fillRect(10, 10, 150, 30);
        // The game then redraws the HUD above it; the final visible text is not occluded.
        ctx.fillStyle = '#fff';
        ctx.fillText('SCORE ' + score, 12, 32);
        // These labels share an x-range and have baselines only 5px apart,
        // but their measured glyph boxes do not intersect (top vs bottom baseline).
        ctx.font = '20px Arial';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText('TOP LABEL', 120, 200);
        ctx.textBaseline = 'bottom';
        ctx.fillText('BOTTOM LABEL', 120, 195);
        ctx.textBaseline = 'alphabetic';
        ctx.fillText('REAL OVERLAP A', 120, 250);
        ctx.fillText('REAL OVERLAP B', 130, 250);
        ctx.fillStyle = '#22c55e';
        ctx.fillRect(40 + score * 5, 140, 36, 36);
      }
      canvas.addEventListener('pointerdown', () => { score += 1; draw(); });
      window.addEventListener('keydown', (event) => {
        if (event.code === 'Space') { score += 1; draw(); }
      });
      draw();
    </script>
  </body></html>`;

  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const match = (req.url || '').match(/^\/qa-sandbox\/([^/]+)\/(.*)$/);
    if (!match) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const asset = resolveSandboxAsset(match[1], match[2]);
    if (!asset) {
      res.writeHead(404);
      res.end('Asset missing');
      return;
    }
    res.writeHead(200, { 'Content-Type': asset.contentType });
    res.end(asset.content);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const localBaseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    let shotSeq = 0;
    const report = await runRealGameplayTest({
      game: {
        id: 'canvas-hud-repaint-regression',
        title: 'Canvas HUD Repaint Regression',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      filesMap: { 'index.html': fixture },
      localBaseUrl,
      saveScreenshot: (label, _buf) => ({
        id: `hud-shot-${++shotSeq}`,
        label,
        url: `/api/qa/screenshots/hud-shot-${shotSeq}.png`,
        capturedAt: new Date().toISOString(),
      }),
    });
    assert.equal(report.executionMode, 'genuine_browser_bundle');
    assert.equal(report.realGameplayExecuted, false, 'A source-bundle fallback is not live-preview gameplay evidence.');
    assert.equal(report.featuresTested.find((step) => step.id === 'pointer_controls')?.status, 'passed');
    assert.ok(
      !report.bugsDiscovered.some((bug) => /occluded by foreground sprite\/rect/i.test(bug.message)),
      JSON.stringify(report.bugsDiscovered, null, 2),
    );
    assert.ok(
      !report.bugsDiscovered.some((bug) => /TOP LABEL|BOTTOM LABEL/.test(bug.message)),
      'Vertically separated canvas text must not be reported as overlapping: ' + JSON.stringify(report.bugsDiscovered, null, 2),
    );
    assert.ok(
      report.bugsDiscovered.some((bug) => /REAL OVERLAP A/.test(bug.message) && /REAL OVERLAP B/.test(bug.message)),
      'A real same-line canvas text collision must still be detected: ' + JSON.stringify(report.bugsDiscovered, null, 2),
    );
  } finally {
    server.close();
    await closeBrowserRunner();
  }
});


test('createSingleFlight shares concurrent work and allows retry after rejection', async () => {
  let calls = 0;
  let release!: (value: string) => void;
  const singleFlight = createSingleFlight(() => {
    calls++;
    if (calls > 1) return Promise.resolve('browser-ready');
    return new Promise<string>((resolve) => { release = resolve; });
  });

  const first = singleFlight();
  const second = singleFlight();
  assert.equal(calls, 0);
  await Promise.resolve();
  assert.equal(calls, 1);
  release('browser-ready');
  assert.equal(await first, 'browser-ready');
  assert.equal(await second, 'browser-ready');
  assert.equal(await singleFlight(), 'browser-ready');
  assert.equal(calls, 2);
});

test('createSingleFlight clears a rejected launch so a later call can retry', async () => {
  let calls = 0;
  const singleFlight = createSingleFlight(async () => {
    calls++;
    if (calls === 1) throw new Error('launch failed');
    return 'browser-ready';
  });

  await assert.rejects(singleFlight(), /launch failed/);
  assert.equal(await singleFlight(), 'browser-ready');
  assert.equal(calls, 2);
});
