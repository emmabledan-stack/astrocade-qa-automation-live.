import crypto from 'node:crypto';
import type {
  AutomationScheduleInfo,
  AutomationWorkerStatus,
} from '../types/astrocade.ts';

export const LONDON_TIMEZONE = 'Europe/London' as const;
export const DAILY_RUN_HOUR_LONDON = 5;
export const DAILY_RUN_MINUTE_LONDON = 0;

export interface LondonZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  offsetMinutes: number;
  offsetLabel: string;
  isDstBst: boolean;
}

const londonPartsFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: LONDON_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

const londonZoneNameFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: LONDON_TIMEZONE,
  timeZoneName: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function getLondonZonedParts(date: Date = new Date()): LondonZonedParts {
  const parts = londonPartsFormatter.formatToParts(date);
  const getNum = (type: Intl.DateTimeFormatPartTypes): number => {
    const raw = parts.find((p) => p.type === type)?.value ?? '0';
    return Number(raw);
  };

  const year = getNum('year');
  const month = getNum('month');
  const day = getNum('day');
  let hour = getNum('hour');
  if (hour === 24) hour = 0;
  const minute = getNum('minute');
  const second = getNum('second');

  const utcRendered = Date.UTC(year, month - 1, day, hour, minute, second);
  const utcActual = Math.floor(date.getTime() / 1000) * 1000;
  const offsetMinutes = Math.round((utcRendered - utcActual) / 60000);

  const tzPart = londonZoneNameFormatter
    .formatToParts(date)
    .find((p) => p.type === 'timeZoneName')?.value;
  const isDstBst = offsetMinutes === 60 || tzPart === 'BST';
  const offsetLabel = offsetMinutes === 60 ? 'UTC+1 (BST)' : 'UTC+0 (GMT)';

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    offsetMinutes,
    offsetLabel,
    isDstBst,
  };
}

/**
 * Resolves a wall-clock date/time in Europe/London to its exact UTC Date,
 * accounting cleanly for GMT/BST daylight-saving transitions.
 */
export function londonLocalToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number = 0,
  second: number = 0
): Date {
  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const firstGuess = new Date(naiveUtcMs);
  const firstOffsetMin = getLondonZonedParts(firstGuess).offsetMinutes;
  const refined = new Date(naiveUtcMs - firstOffsetMin * 60000);
  const secondOffsetMin = getLondonZonedParts(refined).offsetMinutes;
  if (secondOffsetMin !== firstOffsetMin) {
    return new Date(naiveUtcMs - secondOffsetMin * 60000);
  }
  return refined;
}

export function formatLondonWallTime(date: Date): string {
  const p = getLondonZonedParts(date);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)} ${p.isDstBst ? 'BST' : 'GMT'}`;
}

export function getLondonDateSlotKey(date: Date = new Date()): string {
  const p = getLondonZonedParts(date);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}@05:00-Europe/London`;
}

export function getNextLondonRunUtc(
  now: Date = new Date(),
  targetHour: number = DAILY_RUN_HOUR_LONDON,
  targetMinute: number = DAILY_RUN_MINUTE_LONDON
): Date {
  const parts = getLondonZonedParts(now);
  const todayTargetUtc = londonLocalToUtc(
    parts.year,
    parts.month,
    parts.day,
    targetHour,
    targetMinute,
    0
  );

  if (now.getTime() < todayTargetUtc.getTime()) {
    return todayTargetUtc;
  }

  // Advance calendar day by 1 using UTC calendar math, then resolve London 05:00 on that date
  const nextCal = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
  return londonLocalToUtc(
    nextCal.getUTCFullYear(),
    nextCal.getUTCMonth() + 1,
    nextCal.getUTCDate(),
    targetHour,
    targetMinute,
    0
  );
}

export function getLondonScheduleInfo(params: {
  now?: Date;
  lastScheduledSlotKey: string | null;
  schedulerSecretConfigured: boolean;
  externalSchedulerConfigured: boolean;
  schedulerDisabled?: boolean;
}): AutomationScheduleInfo {
  const now = params.now ?? new Date();
  const londonNow = getLondonZonedParts(now);
  const nextRunUtc = getNextLondonRunUtc(now);
  const disabled = Boolean(params.schedulerDisabled);
  const effectiveExternalConfigured = !disabled && params.externalSchedulerConfigured;

  return {
    frequency: 'daily',
    targetTime: '05:00',
    timezone: LONDON_TIMEZONE,
    currentLondonTime: formatLondonWallTime(now),
    isDstBst: londonNow.isDstBst,
    utcOffset: londonNow.offsetLabel,
    nextRunAtUtc: nextRunUtc.toISOString(),
    nextRunAtLondon: formatLondonWallTime(nextRunUtc),
    lastScheduledSlotKey: params.lastScheduledSlotKey,
    schedulerEndpoint: '/api/automation/scheduler/trigger',
    schedulerSecretConfigured: params.schedulerSecretConfigured,
    externalSchedulerConfigured: effectiveExternalConfigured,
    externalSchedulerNote: disabled
      ? 'Daily QA scheduler trigger is paused/disabled by operator hold; the queue cannot restart automatically.'
      : effectiveExternalConfigured
        ? 'External scheduler (cron-job.org -> GitHub Actions, 05:00 Europe/London GMT/BST) configured.'
        : 'External scheduler not yet activated; configure cron-job.org (05:00 Europe/London) -> GitHub Actions workflow_dispatch (or /api/automation/scheduler/trigger) once Neon & GitHub secrets are ready.',
  };
}

export function verifySchedulerSecret(
  providedSecret: string | undefined,
  expectedSecret: string | undefined
): boolean {
  if (!expectedSecret || expectedSecret.trim().length < 8) {
    return false;
  }
  if (!providedSecret || !providedSecret.trim()) {
    return false;
  }

  const a = crypto.createHash('sha256').update(providedSecret.trim()).digest();
  const b = crypto.createHash('sha256').update(expectedSecret.trim()).digest();
  return crypto.timingSafeEqual(a, b);
}

export function extractSchedulerSecretFromHeaders(headers: {
  'x-scheduler-token'?: string | string[];
  authorization?: string | string[];
}): string | undefined {
  const tokenHeader = headers['x-scheduler-token'];
  if (typeof tokenHeader === 'string' && tokenHeader.trim()) {
    return tokenHeader.trim();
  }
  const authHeader = headers.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return undefined;
}

export interface SchedulerTriggerEvaluation {
  accepted: boolean;
  httpStatus: 202 | 401 | 409 | 503;
  reason: string;
  slotKey: string;
}

export function evaluateSchedulerTriggerRequest(input: {
  providedSecret: string | undefined;
  expectedSecret: string | undefined;
  now?: Date;
  lastScheduledSlotKey: string | null;
  lockActive: boolean;
  workerStatus: AutomationWorkerStatus;
  forceSlot?: boolean;
  schedulerDisabled?: boolean;
  schedulerDisabledReason?: string;
}): SchedulerTriggerEvaluation {
  const now = input.now ?? new Date();
  const slotKey = getLondonDateSlotKey(now);

  if (!input.expectedSecret || input.expectedSecret.trim().length < 8) {
    return {
      accepted: false,
      httpStatus: 503,
      reason: 'SCHEDULER_SECRET is not configured on the server.',
      slotKey,
    };
  }

  if (!verifySchedulerSecret(input.providedSecret, input.expectedSecret)) {
    return {
      accepted: false,
      httpStatus: 401,
      reason: 'Unauthorized: invalid or missing scheduler authentication token.',
      slotKey,
    };
  }

  if (input.schedulerDisabled) {
    return {
      accepted: false,
      httpStatus: 409,
      reason:
        input.schedulerDisabledReason ??
        'Scheduler trigger disabled: queue is held/stopped and cannot restart automatically.',
      slotKey,
    };
  }

  if (input.lockActive || input.workerStatus === 'running') {
    return {
      accepted: false,
      httpStatus: 409,
      reason: 'Duplicate execution prevented: an automation worker run is already active (concurrency = 1).',
      slotKey,
    };
  }

  if (!input.forceSlot && input.lastScheduledSlotKey === slotKey) {
    return {
      accepted: false,
      httpStatus: 409,
      reason: `Duplicate scheduled run prevented: daily slot "${slotKey}" has already been executed.`,
      slotKey,
    };
  }

  return {
    accepted: true,
    httpStatus: 202,
    reason: `Scheduled daily QA run accepted for slot "${slotKey}".`,
    slotKey,
  };
}

export interface DbHealthAuthResult {
  authorized: boolean;
  method?: 'scheduler_secret' | 'local_dev_loopback';
  reason?: string;
}

function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  const trimmed = ip.trim().toLowerCase();
  return trimmed === '127.0.0.1' || trimmed === '::1' || trimmed === '::ffff:127.0.0.1';
}

function isLocalhostHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized.startsWith('localhost:') ||
    normalized === '127.0.0.1' ||
    normalized.startsWith('127.0.0.1:') ||
    normalized === '[::1]' ||
    normalized.startsWith('[::1]:')
  );
}

/**
 * Protects /api/automation/db-health from public exposure:
 * 1) Valid SCHEDULER_SECRET (x-scheduler-token or Authorization: Bearer ...) is always accepted.
 * 2) Direct local loopback connections (127.0.0.1 / ::1 with localhost Host header and no proxy forwarding headers)
 *    are accepted only when NODE_ENV !== 'production'.
 */
export function authorizeDbHealthRequest(input: {
  headers: {
    'x-scheduler-token'?: string | string[];
    authorization?: string | string[];
    'x-forwarded-for'?: string | string[];
    forwarded?: string | string[];
    host?: string;
  };
  expectedSecret: string | undefined;
  remoteAddress: string | undefined;
  nodeEnv: string | undefined;
}): DbHealthAuthResult {
  const providedSecret = extractSchedulerSecretFromHeaders(input.headers);
  if (verifySchedulerSecret(providedSecret, input.expectedSecret)) {
    return { authorized: true, method: 'scheduler_secret' };
  }

  const isNonProduction = input.nodeEnv !== 'production';
  const hasProxyForwarding =
    Boolean(input.headers['x-forwarded-for']) || Boolean(input.headers.forwarded);

  if (
    isNonProduction &&
    !hasProxyForwarding &&
    isLoopbackIp(input.remoteAddress) &&
    isLocalhostHostHeader(input.headers.host)
  ) {
    return { authorized: true, method: 'local_dev_loopback' };
  }

  return {
    authorized: false,
    reason:
      'Unauthorized: database health diagnostics require scheduler token authentication or direct local development loopback access.',
  };
}

