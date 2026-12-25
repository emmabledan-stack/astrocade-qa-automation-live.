import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const serverSource = fs.readFileSync(
  fileURLToPath(new URL('../../server.ts', import.meta.url)),
  'utf8',
);

const protectedRoutes = [
  "app.post('/api/mcp/connect'",
  "app.post('/api/mcp/games'",
  "app.post('/api/mcp/games/:gameId/pull'",
  "app.post('/api/qa/direct-inventory/run'",
  "app.post('/api/qa/games/:gameId/test'",
  "app.post('/api/qa/games/:gameId/repair'",
  "app.post('/api/qa/reports'",
  "app.post('/api/qa/reports/:reportId/verify-and-repair'",
  "app.post('/api/qa/batch/start'",
  "app.post('/api/automation/scheduler/trigger'",
  "app.post('/api/automation/resume'",
  "app.get('/api/ai/brain/controlled-candidate'",
  "app.post('/api/ai/brain/analyze/:gameId'",
  "app.post('/api/ai/brain/run-autonomous'",
  "app.post('/api/ai/brain/chat/message'",
];

test('the shared Firestore game-access guard enforces GitHub workflow authorization', () => {
  const guardStart = serverSource.indexOf('async function guardFirestoreGameAccess(');
  assert.notEqual(guardStart, -1, 'guardFirestoreGameAccess must exist');
  const guardEnd = serverSource.indexOf('\n}', guardStart);
  const guardSource = serverSource.slice(guardStart, guardEnd);
  assert.match(guardSource, /guardGitHubWorkflowGameAccess\(res\)/);
});

test('every game, MCP, inventory, repair, scheduler and game-grounded AI route uses the shared guard', () => {
  for (const route of protectedRoutes) {
    const routeStart = serverSource.indexOf(route);
    assert.notEqual(routeStart, -1, `missing protected route: ${route}`);
    const nextRoute = serverSource.indexOf('\n  app.', routeStart + route.length);
    const routeSource = serverSource.slice(routeStart, nextRoute === -1 ? undefined : nextRoute);
    assert.match(routeSource, /guardFirestoreGameAccess\(res,\s*true\)/, `${route} must call guardFirestoreGameAccess`);
  }
});
