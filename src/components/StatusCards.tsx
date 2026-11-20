import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Database,
  KeyRound,
  Link2Off,
  Server,
  Wifi,
} from 'lucide-react';
import type { ConnectionStatus, McpStatus, OAuthStatus } from '../types/astrocade';

interface StatusCardsProps {
  connectionStatus: ConnectionStatus;
  oauthStatus: OAuthStatus;
  oauthExpired?: boolean;
  mcpStatus: McpStatus;
  gamesCount: number;
  mcpEndpoint: string;
  isSimulated: boolean;
  clientIdPreview?: string;
  isBusy?: boolean;
  onReconnect?: () => void;
}

export function StatusCards({
  connectionStatus,
  oauthStatus,
  oauthExpired = false,
  mcpStatus,
  gamesCount,
  mcpEndpoint,
  isSimulated,
  clientIdPreview,
  isBusy = false,
  onReconnect,
}: StatusCardsProps) {
  const isInitializingMcp =
    oauthStatus === 'authenticated' &&
    !oauthExpired &&
    (mcpStatus === 'connecting' || connectionStatus === 'connecting');

  const connectionMeta = (() => {
    if (oauthExpired) {
      return {
        label: 'Session Expired',
        subtext: 'Astrocade OAuth expired — reconnect required',
        tone: 'text-red-700',
        Icon: AlertCircle,
      };
    }
    switch (connectionStatus) {
      case 'connected':
        return {
          label: 'Connected',
          subtext: 'Authenticated & MCP session active',
          tone: 'text-emerald-700',
          Icon: CheckCircle2,
        };
      case 'connecting':
        return {
          label: 'Connecting',
          subtext: isInitializingMcp
            ? 'OAuth verified · Initializing MCP connection'
            : 'Handshake in progress',
          tone: 'text-amber-700',
          Icon: Clock,
        };
      case 'error':
        return {
          label: 'Error',
          subtext: 'See diagnostic error panel below',
          tone: 'text-red-700',
          Icon: AlertCircle,
        };
      default:
        return {
          label: oauthStatus === 'authenticated' ? 'Authenticated' : 'Disconnected',
          subtext:
            oauthStatus === 'authenticated'
              ? mcpStatus === 'connecting'
                ? 'OAuth verified · Initializing MCP connection'
                : 'OAuth verified · Ready to connect MCP'
              : 'Awaiting Astrocade sign-in',
          tone: oauthStatus === 'authenticated' ? 'text-amber-700' : 'text-slate-700',
          Icon: oauthStatus === 'authenticated' ? Clock : Link2Off,
        };
    }
  })();

  const oauthMeta = (() => {
    if (oauthExpired) {
      return {
        label: 'Session Expired',
        subtext: 'Reconnect Astrocade OAuth to continue',
        tone: 'text-red-700',
      };
    }
    switch (oauthStatus) {
      case 'authenticated':
        return {
          label: 'Authenticated',
          subtext: clientIdPreview
            ? `Tokens server-side · Client ${clientIdPreview}`
            : 'Tokens stored server-side only',
          tone: 'text-emerald-700',
        };
      case 'authorizing':
        return {
          label: 'Authorizing',
          subtext: 'Complete sign-in in Astrocade window',
          tone: 'text-amber-700',
        };
      case 'error':
        return {
          label: 'Auth Error',
          subtext: 'Authorization did not complete',
          tone: 'text-red-700',
        };
      default:
        return {
          label: 'Not Authenticated',
          subtext: 'OAuth 2.0 + PKCE (scope: creator)',
          tone: 'text-slate-700',
        };
    }
  })();

  const mcpMeta = (() => {
    switch (mcpStatus) {
      case 'connected':
        return {
          label: 'Connected',
          subtext: mcpEndpoint,
          tone: 'text-emerald-700',
        };
      case 'connecting':
        return {
          label: 'Connecting',
          subtext:
            oauthStatus === 'authenticated'
              ? 'OAuth verified · Initializing MCP connection'
              : mcpEndpoint,
          tone: 'text-amber-700',
        };
      case 'error':
        return {
          label: 'Error',
          subtext: mcpEndpoint,
          tone: 'text-red-700',
        };
      default:
        return {
          label: 'Not Connected',
          subtext: mcpEndpoint,
          tone: 'text-slate-700',
        };
    }
  })();

  const ConnectionIcon = connectionMeta.Icon;

  return (
    <section aria-label="Connection Telemetry Summary" className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <div className="rounded-lg border border-slate-200 bg-white p-4">
        <div className="flex items-center justify-between text-xs font-medium text-slate-500">
          <span>Connection Status</span>
          <Wifi className="h-4 w-4 text-slate-400" aria-hidden="true" />
        </div>
        <div className={`mt-2 flex items-center gap-2 text-lg font-semibold ${connectionMeta.tone}`}>
          <ConnectionIcon className="h-5 w-5 shrink-0" aria-hidden="true" />
          <span data-testid="connection-status-label">{connectionMeta.label}</span>
        </div>
        <p className="mt-1 text-xs text-slate-500">{connectionMeta.subtext}</p>
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-4">
        <div className="flex items-center justify-between text-xs font-medium text-slate-500">
          <span>OAuth Authentication</span>
          <KeyRound className="h-4 w-4 text-slate-400" aria-hidden="true" />
        </div>
        <div className={`mt-2 text-lg font-semibold ${oauthMeta.tone}`} data-testid="oauth-status-label">
          {oauthMeta.label}
        </div>
        <p className="mt-1 truncate text-xs text-slate-500" title={oauthMeta.subtext}>
          {oauthMeta.subtext}
        </p>
        {oauthExpired && onReconnect && (
          <button
            type="button"
            onClick={onReconnect}
            disabled={isBusy}
            className="mt-2.5 inline-flex min-h-[34px] items-center justify-center rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-50 transition-colors cursor-pointer"
          >
            Reconnect Astrocade
          </button>
        )}
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-4">
        <div className="flex items-center justify-between text-xs font-medium text-slate-500">
          <span>MCP Server Status</span>
          <Server className="h-4 w-4 text-slate-400" aria-hidden="true" />
        </div>
        <div className={`mt-2 text-lg font-semibold ${mcpMeta.tone}`} data-testid="mcp-status-label">
          {mcpMeta.label}
        </div>
        <p className="mt-1 truncate font-mono text-xs text-slate-500" title={mcpMeta.subtext}>
          {mcpMeta.subtext}
        </p>
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-4">
        <div className="flex items-center justify-between text-xs font-medium text-slate-500">
          <span>Games Retrieved</span>
          <Database className="h-4 w-4 text-slate-400" aria-hidden="true" />
        </div>
        <div className="mt-2 flex items-baseline gap-2">
          <span
            className="font-mono text-2xl font-semibold text-slate-900 tabular-nums"
            data-testid="games-count"
          >
            {gamesCount}
          </span>
          {isSimulated && (
            <span className="text-xs font-semibold text-amber-700">Simulated preview</span>
          )}
        </div>
        <p className="mt-1 text-xs text-slate-500">
          {isSimulated
            ? 'Sample UI layout only — not live Astrocade data'
            : 'Real count from list_my_games'}
        </p>
      </div>
    </section>
  );
}
