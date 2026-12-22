import type {
  AcceptanceSummary,
  DiscoveredMcpTool,
  GameInventoryItem,
  PulledGameDetails,
  PulledGameFilePreview,
} from '../types/astrocade.ts';

export const ASTROCADE_MCP_ENDPOINT = 'https://mcp.astrocade.com/mcp';
export const PERMANENT_PUBLISHING_BANNER =
  'PUBLISHING PERMANENTLY BLOCKED — PRIVATE-DRAFT QA AND VERIFIED save_draft REPAIRS ONLY.';

const FORBIDDEN_GAME_THEME_PATTERN = /\b(?:witch(?:craft|es)?|occult(?:ism)?|sorcer(?:y|er|ess|ers|esses)|spell[\s-]?casting|spellcasters?|warlocks?|necromanc(?:y|er|ers))\b/i;
const GAME_THEME_TEXT_KEYS = new Set([
  'description', 'summary', 'genre', 'category', 'theme', 'themes',
  'tags', 'keywords', 'subject', 'setting', 'concept', 'game_type', 'gametype',
]);
const GAME_THEME_CONTAINER_KEYS = new Set(['metadata', 'details', 'game', 'settings', 'theme_metadata', 'thememetadata']);

function collectGameThemeText(value: unknown, key = '', depth = 0): string[] {
  if (depth > 4 || value === null || value === undefined) return [];
  const normalizedKey = key.toLowerCase();
  if (typeof value === 'string') {
    return GAME_THEME_TEXT_KEYS.has(normalizedKey) ? [value] : [];
  }
  if (Array.isArray(value)) {
    if (GAME_THEME_TEXT_KEYS.has(normalizedKey)) {
      return value.filter((item): item is string => typeof item === 'string');
    }
    return value.flatMap((item) => collectGameThemeText(item, key, depth + 1));
  }
  if (typeof value !== 'object') return [];
  const result: string[] = [];
  for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
    const childNormalized = childKey.toLowerCase();
    if (GAME_THEME_TEXT_KEYS.has(childNormalized) || GAME_THEME_CONTAINER_KEYS.has(childNormalized)) {
      result.push(...collectGameThemeText(childValue, childNormalized, depth + 1));
    }
  }
  return result;
}

/**
 * Excludes games whose inventory title or descriptive theme metadata clearly
 * identifies witchcraft, occult, spell-casting, or sorcery content. Opaque code,
 * file names, and asset metadata are deliberately not scanned for these words.
 */
export function getForbiddenGameThemeReason(
  game: Pick<GameInventoryItem, 'title' | 'rawMetadata'>,
  pulledSummary?: string,
): string | null {
  const candidates = [
    { field: 'title', value: game.title || '' },
    ...collectGameThemeText(game.rawMetadata ?? {}).map((value) => ({ field: 'inventory theme metadata', value })),
    ...(pulledSummary ? [{ field: 'pulled game description', value: pulledSummary }] : []),
  ];
  for (const candidate of candidates) {
    const match = candidate.value.match(FORBIDDEN_GAME_THEME_PATTERN);
    if (match) {
      return `Skipped: prohibited witchcraft/occult/spell-casting/sorcery theme detected in ${candidate.field} (${match[0]}).`;
    }
  }
  return null;
}

/**
 * Always-permitted read-only MCP inspection tools.
 */
export const ALLOWED_MCP_TOOLS: ReadonlySet<string> = new Set([
  'list_my_games',
  'pull_game',
]);

/**
 * Permanently forbidden MCP tools. Publishing or modifying published originals
 * is NEVER permitted under any circumstance.
 */
export const PERMANENTLY_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  'publish_game',
  'create_game',
  'remix_game',
  'restore_version',
  'set_thumbnail',
  'delete_game',
  'update_game',
  'upload_asset',
]);

/**
 * Known mutating tools shown in Phase 1 discovery & safety notices.
 */
export const BLOCKED_MCP_TOOLS: ReadonlySet<string> = new Set([
  'save_draft',
  ...PERMANENTLY_BLOCKED_TOOLS,
]);

export interface QaToolAuthorizationContext {
  isPrivateDraftEligible?: boolean;
  hasConfirmedBug?: boolean;
}

export function isReadOnlyToolAllowed(toolName: string): boolean {
  return ALLOWED_MCP_TOOLS.has(toolName);
}

export function assertReadOnlyTool(toolName: string): void {
  if (!ALLOWED_MCP_TOOLS.has(toolName)) {
    throw new Error(
      `Read-only safety violation: tool "${toolName}" is blocked. Only [${Array.from(ALLOWED_MCP_TOOLS).join(', ')}] are permitted.`
    );
  }
}

/**
 * Strict Phase 2 QA safety gate:
 * - list_my_games, pull_game: always permitted
 * - save_draft: permitted ONLY for eligible private drafts with a confirmed bug
 * - publish_game and all other write/publish tools: PERMANENTLY FORBIDDEN
 */
export function assertQaToolAllowed(
  toolName: string,
  context?: QaToolAuthorizationContext
): void {
  if (ALLOWED_MCP_TOOLS.has(toolName)) {
    return;
  }

  if (toolName === 'save_draft') {
    if (!context?.isPrivateDraftEligible) {
      throw new Error(
        'Safety violation: save_draft is forbidden on published originals or non-draft games.'
      );
    }
    if (!context?.hasConfirmedBug) {
      throw new Error(
        'Safety violation: save_draft requires a confirmed bug from gameplay testing.'
      );
    }
    return;
  }

  if (toolName === 'publish_game' || PERMANENTLY_BLOCKED_TOOLS.has(toolName)) {
    throw new Error(
      `Publishing safety violation: tool "${toolName}" is permanently forbidden in this QA application.`
    );
  }

  throw new Error(
    `Safety violation: unrecognized tool "${toolName}" is blocked by QA safety policy.`
  );
}

/**
 * Determines whether a game is an eligible private draft that may receive
 * automated bug repairs via save_draft. Published originals (even with
 * unpublished_edits) and missing/ambiguous visibility records must return false.
 */
export function isPrivateDraftEligible(
  game: Pick<GameInventoryItem, 'publishedStatus' | 'draftStatus' | 'isPrivateDraft' | 'rawMetadata'>
): boolean {
  const raw = game.rawMetadata && typeof game.rawMetadata === 'object' ? game.rawMetadata : {};
  const rawVis = typeof raw.visibility === 'string' ? raw.visibility.trim().toLowerCase() : '';
  const explicitlyPublished =
    raw.published === true ||
    raw.isPublished === true ||
    raw.is_published === true ||
    Boolean(raw.publishedAt || raw.published_at || raw.publishedVersion || raw.published_version) ||
    rawVis === 'public' ||
    rawVis === 'published' ||
    String(raw.review_status || raw.reviewStatus || '').trim().toLowerCase() === 'approved';
  if (explicitlyPublished) return false;

  const pub = (game.publishedStatus || '').trim().toLowerCase();
  const draft = (game.draftStatus || '').trim().toLowerCase();
  if (!pub || pub === 'unknown') return false;

  const isPublished =
    (pub === 'published' || pub === 'public' || pub.includes('published')) &&
    !pub.includes('unpublished');
  if (isPublished) return false;

  // Private visibility alone does not prove that a game is unpublished.
  // Require separate positive private, unpublished, and draft evidence.
  const isExplicitlyPrivate =
    rawVis === 'private' ||
    raw.private === true ||
    raw.isPrivate === true ||
    raw.is_private === true ||
    raw.isPrivateDraft === true ||
    raw.is_private_draft === true ||
    game.isPrivateDraft === true;

  const isExplicitlyUnpublished =
    raw.published === false ||
    raw.isPublished === false ||
    raw.is_published === false ||
    (rawVis === 'private' && (raw.unpublished_edits === true || raw.unpublishedEdits === true)) ||
    pub === 'unpublished' ||
    pub.includes('unpublished') ||
    pub === 'draft';

  const hasDraft =
    raw.hasDraft === true ||
    raw.has_draft === true ||
    raw.isDraft === true ||
    raw.is_draft === true ||
    (rawVis === 'private' && (raw.unpublished_edits === true || raw.unpublishedEdits === true)) ||
    Boolean(raw.draftVersion || raw.draft_version || raw.draftUpdatedAt || raw.draft_updated_at) ||
    draft.includes('has draft') ||
    draft === 'draft' ||
    draft.includes('draft available');

  if (game.isPrivateDraft === false || !isExplicitlyPrivate || !isExplicitlyUnpublished || !hasDraft) {
    return false;
  }
  return true;
}
export function verifyStrictPrivateUnpublishedDraft(
  game: GameInventoryItem,
  pulled?: PulledGameDetails
): { eligible: boolean; reason: string } {
  const pub = (game.publishedStatus || '').trim();
  const draft = (game.draftStatus || '').trim();

  if (!pub || pub.toLowerCase() === 'unknown') {
    return {
      eligible: false,
      reason: `Rejected "${game.id}": visibility / publishedStatus is missing or ambiguous ("${pub || 'empty'}").`,
    };
  }

  if (
    game.rawMetadata &&
    (game.rawMetadata.published === true ||
      game.rawMetadata.isPublished === true ||
      game.rawMetadata.is_published === true ||
      game.rawMetadata.visibility === 'public')
  ) {
    return {
      eligible: false,
      reason: `Rejected "${game.id}": game is published (including published originals with unpublished_edits).`,
    };
  }

  if (!isPrivateDraftEligible(game)) {
    return {
      eligible: false,
      reason: `Rejected "${game.id}": not an unpublished private draft (publishedStatus="${pub}", draftStatus="${draft}").`,
    };
  }

  if (pulled) {
    if (pulled.id !== game.id) {
      return {
        eligible: false,
        reason: `Rejected "${game.id}": pulled game ID "${pulled.id}" does not match expected ID.`,
      };
    }
    if (!pulled.syncToken || pulled.syncToken.trim().length === 0) {
      return {
        eligible: false,
        reason: `Rejected "${game.id}": missing fresh syncToken from pull_game.`,
      };
    }
    if (!pulled.filesMap || Object.keys(pulled.filesMap).length === 0) {
      return {
        eligible: false,
        reason: `Rejected "${game.id}": pull_game returned zero editable source files.`,
      };
    }
  }

  return { eligible: true, reason: 'Verified strict private unpublished draft.' };
}

export function classifyDiscoveredTool(
  name: string,
  description?: string,
  inputProperties?: string[]
): DiscoveredMcpTool {
  if (ALLOWED_MCP_TOOLS.has(name)) {
    return {
      name,
      description,
      allowed: true,
      guardReason: 'Allowed (read-only inspection)',
      inputProperties,
    };
  }
  if (name === 'save_draft') {
    return {
      name,
      description,
      allowed: false,
      guardReason: 'Restricted: Private-draft repair only (requires confirmed bug)',
      inputProperties,
    };
  }
  if (name === 'publish_game' || PERMANENTLY_BLOCKED_TOOLS.has(name)) {
    return {
      name,
      description,
      allowed: false,
      guardReason: 'Permanently blocked (publishing/mutating forbidden)',
      inputProperties,
    };
  }
  return {
    name,
    description,
    allowed: false,
    guardReason: 'Blocked by QA safety allowlist',
    inputProperties,
  };
}

export function extractMcpToolPayload(rawResult: unknown): unknown {
  if (!rawResult || typeof rawResult !== 'object') {
    return rawResult;
  }

  const record = rawResult as Record<string, unknown>;

  if (record.isError === true) {
    const errText = extractTextFromContent(record.content);
    throw new Error(errText || 'MCP tool returned an error response.');
  }

  if (record.structuredContent !== undefined && record.structuredContent !== null) {
    return record.structuredContent;
  }

  const text = extractTextFromContent(record.content);
  if (text !== null) {
    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return { text: trimmed };
      }
    }
    return { text: trimmed };
  }

  return rawResult;
}

export interface PullGameFileDownload {
  path: string;
  url: string;
  sizeBytes?: number;
}

/** Extract large-file download metadata without exposing signed URLs in UI state. */
export function extractPullGameFileDownloads(rawResult: unknown): PullGameFileDownload[] {
  const payload = extractMcpToolPayload(rawResult);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const obj = payload as Record<string, unknown>;
  const game = obj.game && typeof obj.game === 'object'
    ? obj.game as Record<string, unknown>
    : obj;
  const candidate = obj.file_downloads ?? obj.fileDownloads ?? game.file_downloads ?? game.fileDownloads;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return [];

  const downloads: PullGameFileDownload[] = [];
  for (const [filePath, raw] of Object.entries(candidate as Record<string, unknown>)) {
    const record = typeof raw === 'string' ? { url: raw } :
      raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
    if (!record) continue;
    const url = typeof record.url === 'string' ? record.url.trim() : '';
    if (!url) continue;
    const sizeRaw = record.size_bytes ?? record.sizeBytes;
    const sizeBytes = typeof sizeRaw === 'number' && Number.isFinite(sizeRaw) && sizeRaw >= 0
      ? sizeRaw
      : undefined;
    downloads.push({ path: filePath, url, sizeBytes });
  }
  return downloads;
}

function extractTextFromContent(content: unknown): string | null {
  if (!Array.isArray(content)) {
    return null;
  }
  const textParts: string[] = [];
  for (const part of content) {
    if (part && typeof part === 'object') {
      const p = part as Record<string, unknown>;
      if (p.type === 'text' && typeof p.text === 'string') {
        textParts.push(p.text);
      } else if (typeof p.text === 'string') {
        textParts.push(p.text);
      }
    }
  }
  return textParts.length > 0 ? textParts.join('\n') : null;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
  }
  return undefined;
}

function pickNumber(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
      return Number(value);
    }
  }
  return null;
}

function derivePublishedStatus(obj: Record<string, unknown>): string {
  // Positive publication evidence wins over private visibility or draft metadata.
  if (
    obj.published === true ||
    obj.isPublished === true ||
    obj.is_published === true ||
    obj.publishedAt ||
    obj.published_at ||
    obj.publishedVersion ||
    obj.published_version
  ) {
    return 'Published';
  }
  if (obj.published === false || obj.isPublished === false || obj.is_published === false) {
    return 'Unpublished';
  }
  const explicit = pickString(obj, ['publishedStatus', 'published_status']);
  if (explicit) return explicit;

  // Generic status/state is accepted only when it explicitly says published or unpublished.
  const status = pickString(obj, ['status', 'state']);
  if (status) {
    const normalized = status.trim().toLowerCase();
    if (normalized === 'published' || normalized === 'public' || normalized.includes('published')) return 'Published';
    if (normalized === 'unpublished' || normalized.includes('unpublished') || normalized === 'draft') return 'Unpublished';
  }
  const visibility = typeof obj.visibility === 'string' ? obj.visibility.trim().toLowerCase() : '';
  if (visibility === 'public' || visibility === 'published') return 'Published';
  if (visibility === 'private' && (obj.unpublished_edits === true || obj.unpublishedEdits === true)) return 'Unpublished';
  // A private visibility label alone describes access, not publication state.
  return 'Unknown';
}

function deriveDraftStatus(obj: Record<string, unknown>): string {
  if (typeof obj.hasDraft === 'boolean') {
    return obj.hasDraft ? 'Has Draft' : 'No Draft';
  }
  if (typeof obj.has_draft === 'boolean') {
    return obj.has_draft ? 'Has Draft' : 'No Draft';
  }
  if (typeof obj.unpublished_edits === 'boolean') {
    return obj.unpublished_edits ? 'Has Draft' : 'No Draft';
  }
  if (typeof obj.unpublishedEdits === 'boolean') {
    return obj.unpublishedEdits ? 'Has Draft' : 'No Draft';
  }
  if (typeof obj.isDraft === 'boolean') {
    return obj.isDraft ? 'Draft' : 'Published Only';
  }
  if (typeof obj.is_draft === 'boolean') {
    return obj.is_draft ? 'Draft' : 'Published Only';
  }
  const explicit = pickString(obj, ['draftStatus', 'draft_status', 'draftState', 'draft_state']);
  if (explicit) {
    return explicit;
  }
  if (obj.draftVersion || obj.draft_version || obj.draftUpdatedAt || obj.draft_updated_at) {
    return 'Draft Available';
  }
  return 'Unknown';
}

function slugifyTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function extractPlayableUrl(obj: Record<string, unknown>, id: string, title: string): string | undefined {
  const explicit = pickString(obj, [
    'playableUrl',
    'playable_url',
    'playUrl',
    'play_url',
    'draftUrl',
    'draft_url',
    'previewUrl',
    'preview_url',
    'gameUrl',
    'game_url',
    'embedUrl',
    'embed_url',
    'shareUrl',
    'share_url',
    'url',
  ]);
  if (explicit && (explicit.startsWith('http://') || explicit.startsWith('https://'))) {
    return explicit;
  }
  const slug = pickString(obj, ['slug']) ?? slugifyTitle(title);
  if (slug && id && !id.startsWith('unknown-')) {
    return `https://www.astrocade.com/games/${encodeURIComponent(slug)}/${encodeURIComponent(id)}`;
  }
  return undefined;
}

export function parseGamesInventoryResponse(rawResult: unknown): GameInventoryItem[] {
  const payload = extractMcpToolPayload(rawResult);

  let rawList: unknown[] | null = null;
  if (Array.isArray(payload)) {
    rawList = payload;
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    const candidateKeys = ['games', 'items', 'data', 'results', 'my_games', 'myGames'];
    for (const key of candidateKeys) {
      if (Array.isArray(obj[key])) {
        rawList = obj[key] as unknown[];
        break;
      }
    }
    if (!rawList && typeof obj.text === 'string') {
      throw new Error(`Unexpected non-JSON inventory output from list_my_games: ${obj.text.slice(0, 180)}`);
    }
  }

  if (!rawList) {
    throw new Error('Could not locate a games array in the list_my_games MCP response.');
  }

  const normalized: GameInventoryItem[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i];
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const id = pickString(obj, ['id', 'gameId', 'game_id', 'slug', 'uuid']) ?? `unknown-${i}`;
    const title = pickString(obj, ['title', 'name', 'gameTitle', 'game_title']) ?? `Untitled Game (${id})`;
    const playCount = pickNumber(obj, ['playCount', 'play_count', 'plays', 'totalPlays', 'total_plays', 'views']);
    const updatedAt = pickString(obj, ['updatedAt', 'updated_at', 'lastUpdated', 'modifiedAt']);
    const publishedStatus = derivePublishedStatus(obj);
    const draftStatus = deriveDraftStatus(obj);
    const slug = pickString(obj, ['slug']);
    const playableUrl = extractPlayableUrl(obj, id, title);

    const item: GameInventoryItem = {
      id,
      title,
      publishedStatus,
      draftStatus,
      playCount,
      updatedAt,
      slug,
      playableUrl,
      rawMetadata: obj,
    };
    item.isPrivateDraft = isPrivateDraftEligible(item);
    normalized.push(item);
  }

  return normalized;
}

export function parsePaginatedGamesInventoryResponse(rawResult: unknown): {
  games: GameInventoryItem[];
  nextPaginationToken: string | null;
} {
  const games = parseGamesInventoryResponse(rawResult);
  const payload = extractMcpToolPayload(rawResult);
  let nextPaginationToken: string | null = null;

  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    const tokenCandidate = pickString(obj, [
      'pagination_token',
      'paginationToken',
      'next_pagination_token',
      'nextPaginationToken',
      'next_cursor',
      'nextCursor',
      'cursor',
    ]);
    if (tokenCandidate) {
      nextPaginationToken = tokenCandidate;
    }
  }

  return {
    games,
    nextPaginationToken,
  };
}

function buildFilePreview(name: string, content: string): PulledGameFilePreview {
  const sizeBytes = Buffer.byteLength(content, 'utf8');
  const lines = content.split('\n');
  return {
    name,
    sizeBytes,
    lineCount: lines.length,
    preview: lines.slice(0, 24).join('\n'),
  };
}

/** Extract signed source-file download links without retaining or logging their credentials. */
export function extractPullGameDownloadUrls(rawResult: unknown): Record<string, string> {
  const payload = extractMcpToolPayload(rawResult);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const obj = payload as Record<string, unknown>;
  const game = obj.game && typeof obj.game === 'object' ? obj.game as Record<string, unknown> : obj;
  const candidate = obj.file_downloads ?? obj.fileDownloads ?? game.file_downloads ?? game.fileDownloads;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return {};
  const downloads: Record<string, string> = {};
  for (const [name, value] of Object.entries(candidate as Record<string, unknown>)) {
    const url = typeof value === 'string'
      ? value
      : value && typeof value === 'object'
        ? pickString(value as Record<string, unknown>, ['url', 'download_url', 'downloadUrl'])
        : undefined;
    if (url) downloads[name] = url;
  }
  return downloads;
}

export function parsePullGameResponse(
  rawResult: unknown,
  requestedGameId: string,
  fallbackTitle?: string
): PulledGameDetails {
  const payload = extractMcpToolPayload(rawResult);
  const filesPreview: PulledGameFilePreview[] = [];
  const filesMap: Record<string, string> = {};
  const fileNameSet = new Set<string>();

  let resolvedId = requestedGameId;
  let resolvedTitle = fallbackTitle || requestedGameId;
  let summary: string | undefined;
  let playableUrl: string | undefined;
  let syncToken: string | undefined;
  let draftPlayUrl: string | undefined;

  const inspectObject = (obj: Record<string, unknown>) => {
    const maybeGame =
      obj.game && typeof obj.game === 'object' ? (obj.game as Record<string, unknown>) : obj;

    const sessionObj =
      obj.session && typeof obj.session === 'object'
        ? (obj.session as Record<string, unknown>)
        : undefined;

    resolvedId =
      pickString(maybeGame, ['id', 'gameId', 'game_id']) ??
      pickString(obj, ['id', 'gameId', 'game_id']) ??
      resolvedId;
    resolvedTitle =
      pickString(maybeGame, ['title', 'name', 'gameTitle', 'game_title']) ??
      pickString(obj, ['title', 'name', 'gameTitle', 'game_title']) ??
      resolvedTitle;
    summary = pickString(maybeGame, ['description', 'summary']) ?? pickString(obj, ['description', 'summary']);
    playableUrl =
      extractPlayableUrl(maybeGame, resolvedId, resolvedTitle) ??
      extractPlayableUrl(obj, resolvedId, resolvedTitle);
    syncToken =
      pickString(maybeGame, ['sync_token', 'syncToken']) ??
      (sessionObj ? pickString(sessionObj, ['sync_token', 'syncToken']) : undefined) ??
      syncToken;
    draftPlayUrl =
      pickString(obj, ['draft_play_url', 'draftPlayUrl']) ??
      pickString(maybeGame, ['draft_play_url', 'draftPlayUrl']) ??
      draftPlayUrl;

    const filesCandidate = obj.files ?? maybeGame.files ?? obj.sourceFiles ?? obj.source_files ?? obj.assets;
    if (Array.isArray(filesCandidate)) {
      for (const item of filesCandidate) {
        if (typeof item === 'string') {
          fileNameSet.add(item);
        } else if (item && typeof item === 'object') {
          const f = item as Record<string, unknown>;
          const fname = pickString(f, ['name', 'path', 'filename', 'fileName', 'key']);
          const fcontent =
            typeof f.content === 'string'
              ? f.content
              : typeof f.code === 'string'
                ? f.code
                : typeof f.source === 'string'
                  ? f.source
                  : null;
          if (fname) {
            fileNameSet.add(fname);
            if (fcontent !== null) {
              filesMap[fname] = fcontent;
              filesPreview.push(buildFilePreview(fname, fcontent));
            }
          }
        }
      }
    } else if (filesCandidate && typeof filesCandidate === 'object') {
      for (const [fname, val] of Object.entries(filesCandidate as Record<string, unknown>)) {
        fileNameSet.add(fname);
        if (typeof val === 'string') {
          filesMap[fname] = val;
          filesPreview.push(buildFilePreview(fname, val));
        } else if (val && typeof val === 'object') {
          const inner = val as Record<string, unknown>;
          const fcontent =
            typeof inner.content === 'string'
              ? inner.content
              : typeof inner.code === 'string'
                ? inner.code
                : null;
          if (fcontent !== null) {
            filesMap[fname] = fcontent;
            filesPreview.push(buildFilePreview(fname, fcontent));
          }
        }
      }
    }

    for (const inlineKey of ['html', 'code', 'source', 'indexHtml', 'mainJs']) {
      if (typeof obj[inlineKey] === 'string' && !fileNameSet.has(inlineKey)) {
        const mappedName = inlineKey === 'html' || inlineKey === 'indexHtml' ? 'index.html' : inlineKey;
        fileNameSet.add(mappedName);
        filesMap[mappedName] = obj[inlineKey] as string;
        filesPreview.push(buildFilePreview(mappedName, obj[inlineKey] as string));
      }
    }
  };

  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.text === 'string' && Object.keys(obj).length === 1) {
      summary = obj.text.slice(0, 400);
    } else {
      inspectObject(obj);
    }
  } else if (typeof payload === 'string') {
    summary = payload.slice(0, 400);
  }

  return {
    id: resolvedId,
    title: resolvedTitle,
    retrievalStatus: 'retrieved',
    retrievedAt: new Date().toISOString(),
    playableUrl,
    fileNames: Array.from(fileNameSet),
    filesPreview,
    filesMap,
    syncToken,
    draftPlayUrl,
    summary,
  };
}

export function evaluateAcceptanceCriteria(input: {
  isAuthenticated: boolean;
  hasRealInventory: boolean;
  hasRealPulledGame: boolean;
  isSimulated?: boolean;
}): AcceptanceSummary {
  if (input.isSimulated) {
    return {
      authenticated: false,
      inventoryRetrieved: false,
      gameDetailsRetrieved: false,
      passedCount: 0,
      totalCount: 3,
      allPassed: false,
    };
  }

  const authenticated = Boolean(input.isAuthenticated);
  const inventoryRetrieved = authenticated && Boolean(input.hasRealInventory);
  const gameDetailsRetrieved = inventoryRetrieved && Boolean(input.hasRealPulledGame);
  const passedCount =
    Number(authenticated) + Number(inventoryRetrieved) + Number(gameDetailsRetrieved);

  return {
    authenticated,
    inventoryRetrieved,
    gameDetailsRetrieved,
    passedCount,
    totalCount: 3,
    allPassed: passedCount === 3,
  };
}

export function pickGameIdArgKey(inputProperties?: string[]): string {
  if (!inputProperties || inputProperties.length === 0) {
    return 'game_id';
  }
  const preferredOrder = ['game_id', 'gameId', 'id', 'slug'];
  for (const candidate of preferredOrder) {
    if (inputProperties.includes(candidate)) {
      return candidate;
    }
  }
  return inputProperties[0];
}

export function sanitizeDiagnosticText(input: string): string {
  const withoutStack = input
    .split(/\r?\n/)
    .filter((line) => !/^\s+at\s+/.test(line))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  return withoutStack
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, 'postgresql://[REDACTED]')
    .replace(
      /(access_token|refresh_token|client_secret|code_verifier|database_url|automation_token_key|gemini_api_key|scheduler_secret|x-goog-api-key|api_key|apikey)\s*[:=]\s*([^\s"'`&,;]+)/gi,
      '$1=[REDACTED]'
    )
    .replace(/\/(?:app|Users|home|var|tmp|srv)\/[^\s):]+/g, '[SERVER_PATH]');
}

export const SIMULATED_PREVIEW_GAMES: GameInventoryItem[] = [
  {
    id: 'sim-game-001',
    title: 'Orbital Drift (Simulated Sample)',
    publishedStatus: 'Published',
    draftStatus: 'No Draft',
    playCount: 1420,
    updatedAt: '2026-11-10T14:22:00Z',
    isPrivateDraft: false,
  },
  {
    id: 'sim-game-002',
    title: 'Pixel Courier (Simulated Sample)',
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    updatedAt: '2026-11-12T09:15:00Z',
    isPrivateDraft: true,
  },
  {
    id: 'sim-game-003',
    title: 'Neon Breakwater (Simulated Sample)',
    publishedStatus: 'Published',
    draftStatus: 'Has Draft',
    playCount: 845,
    updatedAt: '2026-11-14T18:40:00Z',
    isPrivateDraft: false,
  },
];

export function getSimulatedGameDetails(game: GameInventoryItem): PulledGameDetails {
  return {
    id: game.id,
    title: game.title,
    retrievalStatus: 'retrieved',
    retrievedAt: new Date().toISOString(),
    fileNames: ['index.html', 'src/game.js', 'src/audio.js', 'manifest.json'],
    filesPreview: [
      {
        name: 'index.html',
        sizeBytes: 512,
        lineCount: 14,
        preview: '<!-- SIMULATED PREVIEW FILE -->\n<!doctype html>\n<html>\n  <body><canvas id="stage"></canvas></body>\n</html>',
      },
      {
        name: 'src/game.js',
        sizeBytes: 1840,
        lineCount: 42,
        preview: '// SIMULATED PREVIEW FILE — NOT LIVE ASTROCADE DATA\nexport function step(dt) {\n  return dt;\n}',
      },
    ],
    summary: 'Simulated preview payload for layout inspection only. Connect to Astrocade to pull real game files.',
  };
}
