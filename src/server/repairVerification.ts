export interface PersistedRepairVerification {
  verified: boolean;
  missingFiles: string[];
  mismatchedFiles: string[];
}

/**
 * Confirms that every file proposed by the repair is present in the freshly
 * re-pulled draft with byte-for-byte identical text. Extra files are allowed:
 * the save operation must preserve the rest of the project, not delete assets.
 */
export function verifyPersistedRepairFiles(
  expectedFiles: Record<string, string> | null | undefined,
  persistedFiles: Record<string, string> | null | undefined
): PersistedRepairVerification {
  const missingFiles: string[] = [];
  const mismatchedFiles: string[] = [];

  if (!expectedFiles || Object.keys(expectedFiles).length === 0 || !persistedFiles) {
    return {
      verified: false,
      missingFiles: expectedFiles ? Object.keys(expectedFiles) : [],
      mismatchedFiles: [],
    };
  }

  for (const [name, expectedContent] of Object.entries(expectedFiles)) {
    if (!Object.prototype.hasOwnProperty.call(persistedFiles, name)) {
      missingFiles.push(name);
      continue;
    }
    if (persistedFiles[name] !== expectedContent) {
      mismatchedFiles.push(name);
    }
  }

  return {
    verified: missingFiles.length === 0 && mismatchedFiles.length === 0,
    missingFiles,
    mismatchedFiles,
  };
}
