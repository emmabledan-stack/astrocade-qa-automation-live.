import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BatchQueueState, GameQaReport, GameScreenshotRef } from '../types/astrocade.ts';

const QA_DATA_DIR = path.resolve(process.cwd(), '.qa-data');
const SCREENSHOTS_DIR = path.join(QA_DATA_DIR, 'screenshots');
const STATE_FILE = path.join(QA_DATA_DIR, 'qa-progress.json');

interface PersistedQaData {
  reports: Record<string, GameQaReport>;
  batchState: BatchQueueState | null;
  updatedAt: string;
}

function ensureDirectories(): void {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
}

export function saveScreenshotBuffer(
  gameId: string,
  label: string,
  pngBuffer: Buffer
): GameScreenshotRef {
  ensureDirectories();
  const safeId = gameId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  const id = `${safeId}-${crypto.randomBytes(6).toString('hex')}`;
  const filePath = path.join(SCREENSHOTS_DIR, `${id}.png`);
  fs.writeFileSync(filePath, pngBuffer);

  return {
    id,
    label,
    url: `/api/qa/screenshots/${encodeURIComponent(id)}.png`,
    capturedAt: new Date().toISOString(),
  };
}

export function readScreenshotBuffer(screenshotId: string): Buffer | null {
  const cleanId = screenshotId.replace(/\.png$/i, '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanId) return null;
  const filePath = path.join(SCREENSHOTS_DIR, `${cleanId}.png`);
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath);
}

export function loadPersistedQaData(): PersistedQaData {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      return { reports: {}, batchState: null, updatedAt: new Date().toISOString() };
    }
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedQaData>;
    return {
      reports: parsed.reports && typeof parsed.reports === 'object' ? parsed.reports : {},
      batchState: parsed.batchState ?? null,
      updatedAt: parsed.updatedAt || new Date().toISOString(),
    };
  } catch {
    return { reports: {}, batchState: null, updatedAt: new Date().toISOString() };
  }
}

export function persistQaData(data: {
  reports: Record<string, GameQaReport>;
  batchState: BatchQueueState;
}): void {
  ensureDirectories();
  const payload: PersistedQaData = {
    reports: data.reports,
    batchState: data.batchState,
    updatedAt: new Date().toISOString(),
  };
  const tmpFile = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpFile, STATE_FILE);
}

export function clearPersistedQaData(): void {
  try {
    if (fs.existsSync(STATE_FILE)) {
      fs.unlinkSync(STATE_FILE);
    }
    if (fs.existsSync(SCREENSHOTS_DIR)) {
      for (const file of fs.readdirSync(SCREENSHOTS_DIR)) {
        fs.unlinkSync(path.join(SCREENSHOTS_DIR, file));
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}
