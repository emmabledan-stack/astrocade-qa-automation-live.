import { transformSync } from 'esbuild';
import { GoogleGenAI, Type } from '@google/genai';
import {
  isPrivateDraftEligible,
  sanitizeDiagnosticText,
  verifyStrictPrivateUnpublishedDraft,
} from '../lib/mcpSafety.ts';
import type { GameBugReport, GameInventoryItem, PatchedFileRecord } from '../types/astrocade.ts';
import { aiBrainService } from './aiBrainService.ts';
import {
  classifyGeminiError,
  generateWithGeminiModelFallback,
  InvalidGeminiResponseError,
} from './geminiRetry.ts';
import { GroqProviderError } from './groqFallback.ts';
import { ThetaProviderError } from './thetaFallback.ts';
import { generateWithAiFallback, OpenRouterProviderError } from './aiProviderFallback.ts';

export interface ProposedDraftRepair {
  canSafelyRepair: boolean;
  method: 'deterministic' | 'ai_assisted' | 'none';
  rootCause: string;
  summary: string;
  patchedFilesMap: Record<string, string>;
  patchedFileRecords: PatchedFileRecord[];
  reasonIfSkipped?: string;
  providerUsed?: 'gemini' | 'groq' | 'theta' | 'openrouter';
}

export function getRepairProvider(modelUsed: string): 'gemini' | 'groq' | 'theta' | 'openrouter' {
  if (modelUsed.startsWith('groq:')) return 'groq';
  if (modelUsed.startsWith('theta:')) return 'theta';
  if (modelUsed.startsWith('openrouter:')) return 'openrouter';
  return 'gemini';
}

/** Detect provider quota exhaustion even when several fallback errors are wrapped in AggregateError. */
export function isRepairProviderQuotaError(error: unknown): boolean {
  if (error instanceof GroqProviderError || error instanceof ThetaProviderError || error instanceof OpenRouterProviderError) {
    return error.quotaLimited;
  }
  if (error instanceof AggregateError) {
    return Array.from(error.errors).some((nested) => isRepairProviderQuotaError(nested));
  }
  return false;
}

function parseJavaScriptSnippet(fileName: string, code: string): string | null {
  try {
    transformSync(code, { loader: 'js', sourcefile: fileName, format: 'esm' });
    return null;
  } catch (error) {
    const buildError = error as {
      errors?: Array<{ text?: string; location?: { line?: number; column?: number } }>;
    };
    const first = buildError.errors?.[0];
    const location = first?.location;
    const position = location?.line
      ? ' at line ' + location.line + ', column ' + ((location.column ?? 0) + 1)
      : '';
    const message = first?.text || (error instanceof Error ? error.message : 'Unknown JavaScript syntax error');
    return (message + position).slice(0, 400);
  }
}

export function getJavaScriptSyntaxDiagnostic(fileName: string, code: string): string | null {
  if (/\.(js|mjs)$/i.test(fileName)) {
    return parseJavaScriptSnippet(fileName, code);
  }
  if (!/\.html?$/i.test(fileName)) return null;

  // Validate executable inline scripts in HTML bundles before an AI patch can
  // be saved. External scripts and non-JavaScript data blocks are not parsed.
  let scriptIndex = 0;
  const scriptTag = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (const match of code.matchAll(scriptTag)) {
    scriptIndex++;
    const attributes = match[1] ?? '';
    if (/(?:^|\s)src\s*=/i.test(attributes)) continue;
    const typeMatch = attributes.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const scriptType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? '').trim().toLowerCase();
    if (scriptType && !/^(?:module|text\/(?:java|ecma)script|application\/(?:java|ecma)script|text\/javascript1\.[0-9]+)(?:\s*;.*)?$/.test(scriptType)) {
      continue;
    }
    const diagnostic = parseJavaScriptSnippet(fileName + '#inline-script-' + scriptIndex + '.js', match[2] ?? '');
    if (diagnostic) {
      return 'Inline JavaScript syntax error in script ' + scriptIndex + ': ' + diagnostic;
    }
  }
  return null;
}

export function validateJavaScriptSyntax(fileName: string, code: string): boolean {
  return getJavaScriptSyntaxDiagnostic(fileName, code) === null;
}

export async function generateTargetedPrivateDraftRepair(input: {
  game: GameInventoryItem;
  filesMap: Record<string, string>;
  bugs: GameBugReport[];
  consoleErrors: string[];
  pageErrors: string[];
  reviewReasons?: string[];
  gameplaySteps?: Array<{ id: string; name: string; status?: string; detail: string; evidence?: string }>;
}): Promise<ProposedDraftRepair> {
  const { game, filesMap, bugs, consoleErrors, pageErrors, reviewReasons = [], gameplaySteps = [] } = input;

  const strictCheck = verifyStrictPrivateUnpublishedDraft(game);
  if (!isPrivateDraftEligible(game) || !strictCheck.eligible) {
    return {
      canSafelyRepair: false,
      method: 'none',
      rootCause: 'Game is a published original or non-draft entry.',
      summary: 'Skipped repair: publishing safety rules prohibit modifying non-private-draft games.',
      patchedFilesMap: filesMap,
      patchedFileRecords: [],
      reasonIfSkipped: strictCheck.reason || 'Not an eligible private draft.',
    };
  }

  if (bugs.length === 0 && reviewReasons.length === 0) {
    return {
      canSafelyRepair: false,
      method: 'none',
      rootCause: 'No diagnostic findings supplied.',
      summary: 'Repair analysis could not run because no gameplay findings were supplied.',
      patchedFilesMap: filesMap,
      patchedFileRecords: [],
      reasonIfSkipped: 'No diagnostic findings.',
    };
  }

  const fileEntries = Object.entries(filesMap);
  if (fileEntries.length === 0) {
    return {
      canSafelyRepair: false,
      method: 'none',
      rootCause: 'No editable source files were returned by pull_game.',
      summary: 'Flagged for manual review: source files unavailable.',
      patchedFilesMap: filesMap,
      patchedFileRecords: [],
      reasonIfSkipped: 'Missing source files.',
    };
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if ((!apiKey || apiKey === 'MY_GEMINI_API_KEY') && !process.env.GROQ_API_KEY?.trim() && !(process.env.THETA_ENABLE_FALLBACK === 'true' && process.env.THETA_API_KEY?.trim() && process.env.THETA_MODEL?.trim()) && !process.env.OPENROUTER_API_KEY?.trim()) {
    return {
      canSafelyRepair: false,
      method: 'none',
      rootCause: bugs.map((b) => b.message).join('; '),
      summary: 'Flagged for review: automated AI source repair unavailable without GEMINI_API_KEY.',
      patchedFilesMap: filesMap,
      patchedFileRecords: [],
      reasonIfSkipped: 'GEMINI_API_KEY not configured.',
    };
  }

  try {
    const secondaryProviderConfigured =
      Boolean(process.env.GROQ_API_KEY?.trim()) ||
      (process.env.THETA_ENABLE_FALLBACK === 'true' &&
        Boolean(process.env.THETA_API_KEY?.trim()) &&
        Boolean(process.env.THETA_MODEL?.trim())) ||
      Boolean(process.env.OPENROUTER_API_KEY?.trim());

    // Gemini model discovery can itself fail (for example, a temporary API
    // outage or invalid Gemini credential). Keep secondary providers available
    // instead of returning early before Groq/Theta gets a chance.
    let candidateModels: string[] = [];
    try {
      candidateModels = await aiBrainService.ensureDiscoveredCandidateModels({
        capability: 'text_json',
      });
    } catch (discoveryError) {
      if (!secondaryProviderConfigured) throw discoveryError;
    }
    if (candidateModels.length === 0 && !secondaryProviderConfigured) {
      return {
        canSafelyRepair: false,
        method: 'none',
        rootCause: 'No compatible Gemini content-generation models discovered for repair.',
        summary: 'Stopped safely without saving: no compatible Gemini models available.',
        patchedFilesMap: filesMap,
        patchedFileRecords: [],
        reasonIfSkipped: 'Model discovery found zero compatible Gemini models.',
      };
    }

    const ai = apiKey && apiKey !== 'MY_GEMINI_API_KEY' ? new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: 30_000,
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    }) : null;

    const sourceContext = fileEntries
      .slice(0, 8)
      .map(([name, content]) => `--- FILE: ${name} ---\n${content.slice(0, 45000)}`)
      .join('\n\n');

    const errorContext = [
      ...bugs.map((b) => `[${b.severity.toUpperCase()} / ${b.category}] ${b.message} | Evidence: ${b.evidence}`),
      ...reviewReasons.map((reason) => `[INCONCLUSIVE DIAGNOSTIC - NOT A CONFIRMED BUG] ${reason}`),
      ...gameplaySteps.filter((step) => step.status === 'failed' || step.status === 'inconclusive')
        .map((step) => `[TEST ${step.status?.toUpperCase()}] ${step.id}: ${step.name} — ${step.detail}${step.evidence ? ` | Evidence: ${step.evidence}` : ''}`),
      ...pageErrors.map((e) => `[pageerror] ${e}`),
      ...consoleErrors.map((e) => `[console.error] ${e}`),
    ].join('\n');

    const prompt = `You are performing evidence-led diagnosis and, only when justified, repairing an Astrocade private-draft HTML5 game ("${game.title}", ID: ${game.id}).

The first Chromium run may contain inconclusive observations. Those observations are NOT proof of a bug. Inspect the supplied source and test evidence to determine whether a concrete defect exists.

Observed errors, inconclusive findings, and failed checks from real Chromium gameplay testing:
${errorContext}

Source files:
${sourceContext}

Rules:
1. Inconclusive observations are leads for investigation, NOT confirmed bugs. Do not invent a defect from missing DOM score text, canvas-only HUD, passive animation, or an action that may not match the game's rules.
2. Only propose a repair when the supplied source proves a concrete defect (such as a start handler that never starts gameplay, a broken event binding, an unreachable scoring condition, a runtime exception path, or overlapping HUD coordinates).
3. If the source appears valid or evidence is insufficient, set canSafelyRepair to false and explain what game-specific interaction/evidence is missing.
4. Repair only the identified defect with the smallest safe change. Preserve the game's concept, visuals, controls, progression, scoring, sounds, and unrelated features.
5. Never replace or regenerate the whole game, simplify it, or add features to mask a failed test.
6. For every modified file, return the COMPLETE updated file content so it can be saved directly to the private draft.`;

    interface ParsedRepairPayload {
      canSafelyRepair?: boolean;
      rootCause?: string;
      summary?: string;
      reasonIfSkipped?: string;
      patches?: Array<{ fileName: string; updatedContent: string }>;
    }

    let modelUsed = '';
    let parsed: ParsedRepairPayload;
    try {
      const generated =
      await generateWithGeminiModelFallback<ParsedRepairPayload>(
        async (model) => {
          if (!ai) throw new Error('Gemini is not configured.');
          const response = await ai.models.generateContent({
            model,
            contents: prompt,
            config: {
              systemInstruction:
                'You are a careful game QA engineer. Return strict JSON matching the schema. Never invent features or strip existing gameplay.',
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  canSafelyRepair: { type: Type.BOOLEAN },
                  rootCause: { type: Type.STRING },
                  summary: { type: Type.STRING },
                  reasonIfSkipped: { type: Type.STRING },
                  patches: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        fileName: { type: Type.STRING },
                        updatedContent: { type: Type.STRING },
                      },
                      required: ['fileName', 'updatedContent'],
                    },
                  },
                },
                required: ['canSafelyRepair', 'rootCause', 'summary', 'patches'],
              },
            },
          });

          const rawText = response.text?.trim() ?? '';
          if (!rawText) {
            throw new InvalidGeminiResponseError(
              `Gemini repair model "${model}" returned empty response.`
            );
          }
          try {
            const obj = JSON.parse(rawText) as ParsedRepairPayload;
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
              throw new InvalidGeminiResponseError(
                `Gemini repair model "${model}" returned non-object JSON.`
              );
            }
            return obj;
          } catch (parseErr) {
            if (parseErr instanceof InvalidGeminiResponseError) throw parseErr;
            throw new InvalidGeminiResponseError(
              `Gemini repair model "${model}" returned malformed JSON.`
            );
          }
        },
        {
          models: candidateModels,
          onModelFailed: (record, classified) => {
            aiBrainService.recordExternalModelFailure(
              record.model,
              classified.message,
              classified.category === 'model_not_found'
            );
          },
          onModelNotFound: () => aiBrainService.refreshAfterModelNotFound(),
        }
      );
      modelUsed = generated.model;
      parsed = generated.result;
    } catch (geminiError) {
      if (!process.env.GROQ_API_KEY?.trim() && !(process.env.THETA_ENABLE_FALLBACK === 'true' && process.env.THETA_API_KEY?.trim() && process.env.THETA_MODEL?.trim()) && !process.env.OPENROUTER_API_KEY?.trim()) throw geminiError;
      const fallback = await generateWithAiFallback<string>({
        systemInstruction: 'You are a careful game QA engineer. Return strict JSON only. Never invent features, replace the whole game, or strip existing gameplay.',
        contents: prompt,
        jsonMode: true,
        maxTokens: 8192,
        timeoutMs: 45_000,
      });
      const fallbackPayload = JSON.parse(fallback.result) as ParsedRepairPayload;
      if (!fallbackPayload || typeof fallbackPayload !== 'object' || Array.isArray(fallbackPayload)) {
        throw new Error('Secondary provider returned a non-object JSON repair payload.');
      }
      modelUsed = `${fallback.provider}:${fallback.model}`;
      parsed = fallbackPayload;
    }
    const providerUsed = getRepairProvider(modelUsed);
    if (providerUsed === 'gemini') {
      aiBrainService.recordExternalGeminiSuccess(modelUsed);
    }

    if (!parsed.canSafelyRepair || !parsed.patches || parsed.patches.length === 0) {
      return {
        canSafelyRepair: false,
        method: 'none',
        rootCause: parsed.rootCause || 'Uncertain root cause.',
        summary: parsed.summary || 'Flagged for manual review because a safe minimal patch was not certain.',
        patchedFilesMap: filesMap,
        patchedFileRecords: [],
        reasonIfSkipped: parsed.reasonIfSkipped || 'Uncertain repair safety.',
        providerUsed,
      };
    }

    const updatedMap = { ...filesMap };
    const records: PatchedFileRecord[] = [];

    for (const patch of parsed.patches) {
      const original = filesMap[patch.fileName];
      if (original === undefined) {
        return {
          canSafelyRepair: false,
          method: 'none',
          rootCause: parsed.rootCause || 'Patch targeted an unknown file.',
          summary: `Aborted repair: patch referenced missing file "${patch.fileName}".`,
          patchedFilesMap: filesMap,
          patchedFileRecords: [],
          reasonIfSkipped: 'Target file mismatch.',
        };
      }

      if (patch.updatedContent.trim().length < original.trim().length * 0.5) {
        return {
          canSafelyRepair: false,
          method: 'none',
          rootCause: parsed.rootCause || 'Patch shrank file excessively.',
          summary: `Aborted repair: proposed patch for "${patch.fileName}" removed too much existing code.`,
          patchedFilesMap: filesMap,
          patchedFileRecords: [],
          reasonIfSkipped: 'Destructive truncation safeguard triggered.',
        };
      }

      const syntaxDiagnostic = getJavaScriptSyntaxDiagnostic(patch.fileName, patch.updatedContent);
      if (syntaxDiagnostic) {
        return {
          canSafelyRepair: false,
          method: 'none',
          rootCause: parsed.rootCause || 'Proposed JS patch had invalid syntax.',
          summary: `Aborted repair: syntax check failed on "${patch.fileName}": ${syntaxDiagnostic}`,
          patchedFilesMap: filesMap,
          patchedFileRecords: [],
          reasonIfSkipped: `Syntax validation failed: ${syntaxDiagnostic}`,
        };
      }

      updatedMap[patch.fileName] = patch.updatedContent;
      records.push({
        name: patch.fileName,
        summary: parsed.summary || 'Targeted bug fix',
        originalBytes: Buffer.byteLength(original, 'utf8'),
        patchedBytes: Buffer.byteLength(patch.updatedContent, 'utf8'),
      });
    }

    return {
      canSafelyRepair: true,
      method: 'ai_assisted',
      rootCause: parsed.rootCause || 'Confirmed runtime/layout bug',
      summary: parsed.summary || 'Applied targeted repair to private draft.',
      patchedFilesMap: updatedMap,
      patchedFileRecords: records,
      providerUsed,
    };
  } catch (err) {
    const classified = classifyGeminiError(err);
    const providerLabel = err instanceof AggregateError ? 'Secondary AI fallback chain' : err instanceof GroqProviderError ? 'Groq fallback' : err instanceof ThetaProviderError ? 'Theta fallback' : err instanceof OpenRouterProviderError ? 'OpenRouter fallback' : 'Gemini';
    const rawMsg = sanitizeDiagnosticText(classified.message);
    const providerQuotaFailure = isRepairProviderQuotaError(err);
    const quotaFailure = classified.isQuotaError || providerQuotaFailure;
    const isCapacityOrQuota =
      quotaFailure ||
      classified.category === 'service_unavailable' ||
      classified.category === 'timeout';
    return {
      canSafelyRepair: false,
      method: 'none',
      rootCause: classified.isAuthError
        ? `${providerLabel} API authentication/permission failure.`
        : quotaFailure
          ? `${providerLabel} repair service unavailable (quota_rate_limit).`
          : isCapacityOrQuota
            ? `${providerLabel} repair service unavailable (${classified.category}).`
            : 'Repair analysis failed.',
      summary: isCapacityOrQuota
        ? `Stopped safely without saving: ${providerLabel} returned ${quotaFailure ? 'quota/rate-limit exhaustion' : classified.category} (${rawMsg}).`
        : `Flagged for manual review: ${rawMsg}`,
      patchedFilesMap: filesMap,
      patchedFileRecords: [],
      reasonIfSkipped: quotaFailure
        ? `${providerLabel} quota/rate-limit reached; stopped safely without saving unverified patch.`
        : isCapacityOrQuota
          ? `${providerLabel} service temporarily unavailable; stopped safely without saving unverified patch.`
          : 'Repair service error.',
    };
  }
}
