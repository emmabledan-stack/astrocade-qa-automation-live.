import { AlertCircle, CheckCircle2, FileCode2, FolderSearch } from 'lucide-react';
import { useState } from 'react';
import type { GameInventoryItem, PulledGameDetails } from '../types/astrocade';

interface GameInspectorPanelProps {
  selectedCandidate: GameInventoryItem | null;
  pulledGame: PulledGameDetails | null;
  loading: boolean;
  isSimulated: boolean;
  onPullGame: (gameId: string) => void;
}

export function GameInspectorPanel({
  selectedCandidate,
  pulledGame,
  loading,
  isSimulated,
  onPullGame,
}: GameInspectorPanelProps) {
  const [activeFileName, setActiveFileName] = useState<string | null>(null);

  const activeDetails =
    pulledGame && selectedCandidate && pulledGame.id === selectedCandidate.id
      ? pulledGame
      : pulledGame;

  const activePreviewFile = activeDetails?.filesPreview.find(
    (f) => f.name === (activeFileName ?? activeDetails.filesPreview[0]?.name)
  );

  return (
    <section
      id="inspector"
      aria-labelledby="inspector-heading"
      className="rounded-lg border border-slate-200 bg-white"
    >
      <div className="border-b border-slate-200 px-4 py-4 sm:px-6">
        <div className="flex items-center justify-between gap-2">
          <h2 id="inspector-heading" className="text-base font-semibold text-slate-900">
            Selected Game Inspector
          </h2>
          {isSimulated && (
            <span className="text-xs font-semibold text-amber-700">Simulated</span>
          )}
        </div>
        <p className="mt-0.5 text-sm text-slate-600">
          Retrieves source file list for a single selected game via read-only{' '}
          <code className="font-mono text-xs text-slate-800">pull_game</code>.
        </p>
      </div>

      <div className="p-4 sm:p-6">
        {!selectedCandidate ? (
          <div className="py-8 text-center">
            <FolderSearch className="mx-auto h-8 w-8 text-slate-300" aria-hidden="true" />
            <p className="mt-3 text-sm font-medium text-slate-900">No game selected</p>
            <p className="mt-1 text-xs text-slate-600">
              Select one game row from the Game Inventory table to retrieve its details and file names.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5">
              <div className="text-xs font-medium text-slate-500">Selected Target Game</div>
              <div className="mt-1 text-base font-semibold text-slate-900 break-words">
                {selectedCandidate.title}
              </div>
              <div className="mt-0.5 font-mono text-xs text-slate-600 break-all">
                ID: {selectedCandidate.id}
              </div>
            </div>

            <button
              type="button"
              onClick={() => onPullGame(selectedCandidate.id)}
              disabled={loading}
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-50 transition-colors cursor-pointer"
            >
              <FileCode2 className="h-4 w-4" aria-hidden="true" />
              <span>
                {loading ? 'Retrieving Game Details…' : 'Retrieve Selected Game Details'}
              </span>
            </button>

            {activeDetails && activeDetails.id === selectedCandidate.id && (
              <div className="space-y-4 border-t border-slate-200 pt-4">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-medium text-slate-600">Retrieval Status</span>
                  {activeDetails.retrievalStatus === 'retrieved' ? (
                    <span
                      className="inline-flex items-center gap-1.5 font-semibold text-emerald-700"
                      data-testid="pull-game-status"
                    >
                      <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                      <span>Retrieved</span>
                    </span>
                  ) : activeDetails.retrievalStatus === 'error' ? (
                    <span
                      className="inline-flex items-center gap-1.5 font-semibold text-red-700"
                      data-testid="pull-game-status"
                    >
                      <AlertCircle className="h-4 w-4" aria-hidden="true" />
                      <span>Error</span>
                    </span>
                  ) : (
                    <span className="font-medium text-slate-600">{activeDetails.retrievalStatus}</span>
                  )}
                </div>

                {activeDetails.errorMessage && (
                  <p className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">
                    {activeDetails.errorMessage}
                  </p>
                )}

                <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                  <div>
                    <dt className="text-slate-500">Title</dt>
                    <dd className="mt-0.5 font-medium text-slate-900">{activeDetails.title}</dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Game ID</dt>
                    <dd className="mt-0.5 font-mono text-slate-900 break-all">{activeDetails.id}</dd>
                  </div>
                </dl>

                {activeDetails.summary && (
                  <p className="text-xs leading-relaxed text-slate-600">{activeDetails.summary}</p>
                )}

                <div>
                  <div className="flex items-center justify-between text-xs font-semibold text-slate-700">
                    <span>Available Files</span>
                    <span className="font-mono tabular-nums text-slate-500">
                      {activeDetails.fileNames.length}
                    </span>
                  </div>
                  {activeDetails.fileNames.length > 0 ? (
                    <ul className="mt-2 divide-y divide-slate-100 rounded-lg border border-slate-200">
                      {activeDetails.fileNames.map((fileName) => {
                        const hasPreview = activeDetails.filesPreview.some(
                          (f) => f.name === fileName
                        );
                        const isActivePreview = activePreviewFile?.name === fileName;
                        return (
                          <li key={fileName} className="flex items-center justify-between px-3 py-2">
                            <span className="font-mono text-xs text-slate-800 break-all">
                              {fileName}
                            </span>
                            {hasPreview && (
                              <button
                                type="button"
                                onClick={() => setActiveFileName(fileName)}
                                className={`ml-2 text-xs font-medium whitespace-nowrap cursor-pointer ${
                                  isActivePreview
                                    ? 'text-blue-700 underline'
                                    : 'text-slate-600 hover:text-slate-900'
                                }`}
                              >
                                {isActivePreview ? 'Viewing' : 'Preview'}
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="mt-1 text-xs text-slate-500">
                      No file entries returned in this pull_game response.
                    </p>
                  )}
                </div>

                {activePreviewFile && (
                  <div>
                    <div className="flex items-center justify-between text-xs text-slate-500">
                      <span className="font-mono font-medium text-slate-700">
                        {activePreviewFile.name} (Read-only excerpt)
                      </span>
                      <span className="font-mono tabular-nums">
                        {activePreviewFile.lineCount} lines · {activePreviewFile.sizeBytes} B
                      </span>
                    </div>
                    <pre className="mt-1.5 max-h-48 overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-100">
                      {activePreviewFile.preview}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
