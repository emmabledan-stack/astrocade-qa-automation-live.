import { LogOut, PlugZap } from 'lucide-react';
import type { ConnectionStatus, OAuthStatus } from '../types/astrocade';

interface TopBarProps {
  readOnlyEnforced?: boolean;
  connectionStatus: ConnectionStatus;
  oauthStatus: OAuthStatus;
  isBusy: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
}

export function TopBar({
  readOnlyEnforced = false,
  connectionStatus,
  oauthStatus,
  isBusy,
  onConnect,
  onDisconnect,
}: TopBarProps) {
  const isAuthenticated = oauthStatus === 'authenticated' || connectionStatus === 'connected';

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-sm">
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-2 px-3 py-3 sm:px-6 lg:gap-8">
        <a
          href="#overview"
          className="font-display text-sm font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 sm:text-lg"
        >
          Astrocade Connection Tester
        </a>

        <nav
          aria-label="Primary sections"
          className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600"
        >
          <a
            href="#overview"
            className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
          >
            Overview
          </a>
          <a
            href="#qa-engine"
            className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
          >
            QA Engine
          </a>
          <a
            href="#inventory"
            className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
          >
            Inventory
          </a>
          <a
            href="#qa-report"
            className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
          >
            QA Report
          </a>
          <a
            href="#report"
            className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
          >
            Test Report
          </a>
        </nav>

        <div className="flex items-center shrink-0">
          {isAuthenticated ? (
            readOnlyEnforced ? (
              <span role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900">OAuth handoff only</span>
            ) : (
            <button
              type="button"
              onClick={onDisconnect}
              disabled={isBusy}
              className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer sm:gap-2 sm:px-4 sm:text-sm"
            >
              <LogOut className="h-3.5 w-3.5 text-slate-600 sm:h-4 sm:w-4" aria-hidden="true" />
              <span>Disconnect</span>
            </button>
            )
          ) : (
            <button
              type="button"
              onClick={onConnect}
              disabled={isBusy}
              className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer sm:gap-2 sm:px-4 sm:text-sm"
            >
              <PlugZap className="h-3.5 w-3.5 sm:h-4 sm:w-4" aria-hidden="true" />
              <span>{oauthStatus === 'authorizing' ? 'Authorizing…' : 'Connect to Astrocade'}</span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
