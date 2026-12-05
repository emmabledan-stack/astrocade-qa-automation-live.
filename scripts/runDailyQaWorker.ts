import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { sanitizeDiagnosticText } from '../src/lib/mcpSafety.ts';
import {
  flushPendingCredentialSaves,
  setCredentialPersistenceHooks,
} from '../src/server/astrocadeMcp.ts';
import {
  AutomationWorker,
  createDefaultAutomationDependencies,
} from '../src/server/automationWorker.ts';
import {
  closeBrowserRunner,
  resolveSandboxAsset,
} from '../src/server/browserRunner.ts';
import { isConfiguredDatabaseUrl, NeonPostgresDurableStore } from '../src/server/neonStore.ts';

function parseCliFlag(name: string): string | undefined {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === `--${name}` && i + 1 < args.length) {
      return args[i + 1];
    }
    if (arg.startsWith(`--${name}=`)) {
      return arg.slice(name.length + 3);
    }
  }
  return undefined;
}

function hasCliFlag(name: string): boolean {
  return process.argv.slice(2).includes(`--${name}`);
}

async function startLoopbackSandboxServer(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = express();
  app.get('/qa-sandbox/:sandboxId/*', (req, res) => {
    const sandboxId = req.params.sandboxId;
    const wildcardParams = req.params as Record<string, string | undefined>;
    const assetPath = wildcardParams['0'] || 'index.html';
    const asset = resolveSandboxAsset(sandboxId, assetPath);
    if (!asset) {
      res.status(404).send('Game bundle asset not found');
      return;
    }
    res.setHeader('Content-Type', asset.contentType);
    res.send(asset.content);
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function main(): Promise<void> {
  const rawMode = parseCliFlag('mode');
  if (rawMode !== undefined && rawMode !== 'scheduled' && rawMode !== 'resume') {
    throw new Error(`Invalid --mode value "${rawMode}". Expected "scheduled" or "resume".`);
  }
  const mode: 'scheduled' | 'resume' = rawMode === 'resume' ? 'resume' : 'scheduled';
  const forceSlot = hasCliFlag('force-slot');

  if (!isConfiguredDatabaseUrl(process.env.DATABASE_URL)) {
    throw new Error('DATABASE_URL (Neon Postgres connection string) is required for the unattended worker.');
  }

  const store = new NeonPostgresDurableStore({
    connectionString: process.env.DATABASE_URL,
    encryptionSecret: process.env.AUTOMATION_TOKEN_KEY,
  });

  const sandbox = await startLoopbackSandboxServer();

  setCredentialPersistenceHooks({
    onSave: async (snapshot) => {
      await store.saveEncryptedOAuthCredentials(snapshot);
    },
    onClear: async () => {
      await store.clearEncryptedOAuthCredentials();
    },
  });

  try {
    const baseDeps = createDefaultAutomationDependencies(store);
    const worker = new AutomationWorker({
      ...baseDeps,
      getLocalBaseUrl: () => sandbox.baseUrl,
    });

    // SIGTERM/SIGINT request a checkpoint; they never close the browser, sandbox,
    // or database while the active game operation is still running.
    let shutdownSignal: 'SIGTERM' | 'SIGINT' | null = null;
    const handleShutdown = (signal: 'SIGTERM' | 'SIGINT') => {
      if (shutdownSignal) return;
      shutdownSignal = signal;
      console.warn(`[DailyWorker] ${signal} received; pausing at the next safe queue boundary.`);
      void worker.requestGracefulShutdown().catch((err) => {
        process.exitCode = 1;
        console.error(
          '[DailyWorker] Unable to persist graceful-shutdown signal:',
          sanitizeDiagnosticText(err instanceof Error ? err.message : String(err))
        );
      });
    };
    process.once('SIGTERM', () => handleShutdown('SIGTERM'));
    process.once('SIGINT', () => handleShutdown('SIGINT'));

    await worker.recoverOnStartup();

    if (mode === 'resume') {
      const result = await worker.resumeWorker({ waitForCompletion: true });
      console.log(
        JSON.stringify({
          mode: 'resume',
          resumed: result.resumed,
          reason: result.reason,
          workerStatus: result.state.workerStatus,
          gamesTested: result.state.gamesTested,
          readyToPublishCount: result.state.readyToPublishCount,
          needsReviewCount: result.state.needsReviewCount,
          remainingQueueCount: result.state.remainingQueueCount,
          oauthReconnectRequired: result.state.oauthReconnectRequired,
          storageStatus: result.state.storageStatus,
          activeRunStatus: result.state.activeRun?.status ?? null,
          activeRunSummary: result.state.activeRun?.summary
            ? sanitizeDiagnosticText(result.state.activeRun.summary)
            : null,
          activeRunError: result.state.activeRun?.errorMessage
            ? sanitizeDiagnosticText(result.state.activeRun.errorMessage)
            : null,
          publishingBlocked: result.state.publishingBlocked,
        })
      );
    } else {
      const providedSecret = process.env.SCHEDULER_SECRET;
      const result = await worker.triggerScheduledRun({
        providedSecret,
        forceSlot,
        waitForCompletion: true,
      });
      console.log(
        JSON.stringify({
          mode: 'scheduled',
          accepted: result.accepted,
          httpStatus: result.httpStatus,
          reason: result.reason,
          slotKey: result.slotKey,
          workerStatus: result.state.workerStatus,
          gamesTested: result.state.gamesTested,
          readyToPublishCount: result.state.readyToPublishCount,
          needsReviewCount: result.state.needsReviewCount,
          publishingBlocked: result.state.publishingBlocked,
        })
      );
    }
  } catch (err) {
    console.error(
      '[DailyWorker] Fatal error:',
      sanitizeDiagnosticText(err instanceof Error ? err.message : String(err))
    );
    process.exitCode = 1;
  } finally {
    await flushPendingCredentialSaves();
    await closeBrowserRunner();
    await sandbox.close();
    await store.close();
  }
}

void main();
