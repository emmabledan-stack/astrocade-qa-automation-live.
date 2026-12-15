import * as ts from 'typescript';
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

export interface ProposedDraftRepair {
  canSafelyRepair: boolean;
  method: 'deterministic' | 'ai_assisted' | 'none';
  rootCause: string;
  summary: string;
  patchedFilesMap: Record<string, string>;
  patchedFileRecords: PatchedFileRecord[];
  reasonIfSkipped?: string;
}

export function validateJavaScriptSyntax(fileName: string, code: string): boolean {
  if (!/\.(js|mjs)$/i.test(fileName)) return true;

  // Parse as JavaScript with module syntax supported. Unlike vm.Script's
  // script-only parser, this validates ESM imports/exports without executing
  // code or treating any syntax error containing the words "import"/"export"
  // as valid.
  const sourceFile = ts.createSourceFile(
    fileName,
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  return sourceFile.parseDiagnostics.length === 0;
}

export async function generateTargetedPrivateDraftRepair(input: {
  game: GameInventoryItem;
  filesMap: Record<string, string>;
  bugs: GameBugReport[];
  consoleErrors: string[];
  pageErrors: string[];
}): Promise<ProposedDraftRepair> {
  const { game, filesMap, bugs, consoleErrors, pageErrors } = input;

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

  if (bugs.length === 0) {
    return {
      canSafelyRepair: false,
      method: 'none',
      rootCause: 'No confirmed bugs discovered.',
      summary: 'No repair needed.',
      patchedFilesMap: filesMap,
      patchedFileRecords: [],
      reasonIfSkipped: 'Zero confirmed bugs.',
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
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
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
    const candidateModels = await aiBrainService.ensureDiscoveredCandidateModels({
      capability: 'text_json',
    });
    if (candidateModels.length === 0) {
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

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: 30_000,
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const sourceContext = fileEntries
      .slice(0, 8)
      .map(([name, content]) => `--- FILE: ${name} ---\n${content.slice(0, 45000)}`)
      .join('\n\n');

    const errorContext = [
      ...bugs.map((b) => `[${b.severity.toUpperCase()} / ${b.category}] ${b.message}`),
      ...pageErrors.map((e) => `[pageerror] ${e}`),
      ...consoleErrors.map((e) => `[console.error] ${e}`),
    ].join('\n');

    const prompt = `You are repairing a confirmed bug in an Astrocade private-draft HTML5 game ("${game.title}", ID: ${game.id}).

Observed errors and failed checks from real Chromium gameplay testing:
${errorContext}

Source files:
${sourceContext}

Rules:
1. Only propose a repair if the root cause is clear and the fix is minimal and safe.
2. Repair ONLY the confirmed bug(s) listed above (such as LIVES / LEVEL HUD overlap or title subtitle/sprite collision). Do not change unrelated gameplay, controls, scoring, or files.
3. For HUD/canvas text overlap or subtitle/sprite collision bugs, minimally adjust text coordinates, horizontal spacing, alignment, font size, or draw order so labels render cleanly without colliding with each other, HUD buttons (like RESTART/PAUSE), or character sprites on desktop or portrait mobile viewports (for example, keep SCORE/LIVES/LEVEL well inside the center gap between RESTART and PAUSE buttons, and on menu screens draw overlay text cleanly clear of character sprites or in a dedicated legible card/band after sprites).
4. If the cause is ambiguous or repairing it could break unrelated functionality, set canSafelyRepair to false.
5. For every modified file, return the COMPLETE updated file content (not a diff snippet) so it can be saved directly to the private draft.`;

    interface ParsedRepairPayload {
      canSafelyRepair?: boolean;
      rootCause?: string;
      summary?: string;
      reasonIfSkipped?: string;
      patches?: Array<{ fileName: string; updatedContent: string }>;
    }

    const { model: modelUsed, result: parsed } =
      await generateWithGeminiModelFallback<ParsedRepairPayload>(
        async (model) => {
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

    aiBrainService.recordExternalGeminiSuccess(modelUsed);

    if (!parsed.canSafelyRepair || !parsed.patches || parsed.patches.length === 0) {
      return {
        canSafelyRepair: false,
        method: 'none',
        rootCause: parsed.rootCause || 'Uncertain root cause.',
        summary: parsed.summary || 'Flagged for manual review because a safe minimal patch was not certain.',
        patchedFilesMap: filesMap,
        patchedFileRecords: [],
        reasonIfSkipped: parsed.reasonIfSkipped || 'Uncertain repair safety.',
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

      if (!validateJavaScriptSyntax(patch.fileName, patch.updatedContent)) {
        return {
          canSafelyRepair: false,
          method: 'none',
          rootCause: parsed.rootCause || 'Proposed JS patch had invalid syntax.',
          summary: `Aborted repair: syntax check failed on "${patch.fileName}".`,
          patchedFilesMap: filesMap,
          patchedFileRecords: [],
          reasonIfSkipped: 'Syntax validation failed.',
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
    };
  } catch (err) {
    const classified = classifyGeminiError(err);
    const rawMsg = sanitizeDiagnosticText(classified.message);
    const isCapacityOrQuota =
      classified.isQuotaError ||
      classified.category === 'service_unavailable' ||
      classified.category === 'timeout';
    return {
      canSafelyRepair: false,
      method: 'none',
      rootCause: classified.isAuthError
        ? 'Gemini API authentication/permission failure.'
        : isCapacityOrQuota
          ? `Gemini repair service unavailable (${classified.category}).`
          : 'Repair analysis failed.',
      summary: isCapacityOrQuota
        ? `Stopped safely without saving: Gemini returned ${classified.category} (${rawMsg}).`
        : `Flagged for manual review: ${rawMsg}`,
      patchedFilesMap: filesMap,
      patchedFileRecords: [],
      reasonIfSkipped: classified.isQuotaError
        ? 'Gemini quota/rate-limit reached; stopped safely without saving unverified patch.'
        : isCapacityOrQuota
          ? 'Gemini service temporarily unavailable; stopped safely without saving unverified patch.'
          : 'Repair service error.',
    };
  }
}
