import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Database,
  Eraser,
  History,
  Lock,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  User,
  XCircle,
} from 'lucide-react';
import type {
  AiBrainChatConversation,
  AiBrainChatConversationDetail,
  AiBrainChatMessage,
} from '../types/astrocade';
import type { AiBrainState, AiSystemHealthReport } from './AiBrainDashboard';

const MAX_CHAT_MESSAGE_LENGTH = 2000;

const STARTER_QUESTIONS = [
  'What is the current AI Brain and Gemini model status?',
  'Summarize the latest QA test results and failures.',
  'Which private drafts have confirmed bugs or repair history?',
  'Explain what safety guardrails are currently active.',
];

interface AiBrainChatProps {
  apiFetch: (url: string, init?: RequestInit) => Promise<any>;
  aiState: AiBrainState;
  systemHealth: AiSystemHealthReport | null;
  onAiBrainUpdate: (nextAiBrain?: AiBrainState, nextSystemHealth?: AiSystemHealthReport) => void;
}

function getChatConnectionBadge(aiState: AiBrainState): {
  label: string;
  classes: string;
  healthy: boolean;
} {
  const conn = aiState.geminiHealth?.connectionStatus;
  if (conn === 'connected') {
    return {
      label: 'ONLINE',
      classes: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
      healthy: true,
    };
  }
  if (conn === 'degraded_fallback') {
    return {
      label: 'FALLBACK ACTIVE',
      classes: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
      healthy: true,
    };
  }
  if (conn === 'quota_limited') {
    return {
      label: 'QUOTA LIMITED',
      classes: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      healthy: false,
    };
  }
  if (conn === 'unconfigured') {
    return {
      label: 'API KEY MISSING',
      classes: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      healthy: false,
    };
  }
  if (conn === 'unavailable' || conn === 'error' || aiState.status === 'error') {
    return {
      label: 'UNAVAILABLE',
      classes: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      healthy: false,
    };
  }
  return {
    label: 'STANDBY',
    classes: 'bg-slate-800 text-slate-300 border-slate-700',
    healthy: true,
  };
}

function formatStorageLabel(backend: string | null): string {
  if (backend === 'postgres_neon') return 'Neon Postgres';
  if (backend === 'firestore') return 'Cloud Firestore';
  if (backend === 'local_ephemeral_dev_only') return 'Local Atomic Store';
  return backend || 'Durable Store';
}

function createClientMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `cmsg-${crypto.randomUUID()}`;
  }
  return `cmsg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function renderInlineSegments(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={`b-${keyIdx++}`} className="font-semibold text-white">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={`c-${keyIdx++}`}
          className="px-1 py-0.5 rounded bg-slate-950 border border-slate-800 font-mono text-[11px] text-purple-200 break-all"
        >
          {token.slice(1, -1)}
        </code>
      );
    }
    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

const FormattedChatText: React.FC<{ content: string }> = ({ content }) => {
  const lines = content.split(/\r?\n/);
  return (
    <div className="space-y-1.5 text-xs sm:text-[13px] leading-relaxed break-words">
      {lines.map((rawLine, idx) => {
        const trimmed = rawLine.trim();
        if (!trimmed) {
          return <div key={`sp-${idx}`} className="h-1" />;
        }
        if (/^-{3,}$/.test(trimmed)) {
          return <hr key={`hr-${idx}`} className="border-slate-800 my-1.5" />;
        }
        const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
        if (headingMatch) {
          return (
            <div key={`h-${idx}`} className="font-semibold text-purple-200 pt-1">
              {renderInlineSegments(headingMatch[1])}
            </div>
          );
        }
        const bulletMatch = trimmed.match(/^[-*•]\s+(.+)$/);
        if (bulletMatch) {
          return (
            <div key={`li-${idx}`} className="flex items-start gap-2 pl-1">
              <span className="text-purple-400 shrink-0 mt-0.5">•</span>
              <span className="min-w-0 flex-1">{renderInlineSegments(bulletMatch[1])}</span>
            </div>
          );
        }
        return (
          <p key={`p-${idx}`} className="min-w-0">
            {renderInlineSegments(rawLine)}
          </p>
        );
      })}
    </div>
  );
};

export const AiBrainChat: React.FC<AiBrainChatProps> = ({
  apiFetch,
  aiState,
  systemHealth,
  onAiBrainUpdate,
}) => {
  const [conversations, setConversations] = useState<AiBrainChatConversation[]>([]);
  const [activeConversation, setActiveConversation] =
    useState<AiBrainChatConversationDetail | null>(null);
  const [storageBackend, setStorageBackend] = useState<string | null>(
    systemHealth?.backendHealth.storageBackend ?? null
  );
  const [loadingList, setLoadingList] = useState<boolean>(true);
  const [loadingConversation, setLoadingConversation] = useState<boolean>(false);
  const [isSending, setIsSending] = useState<boolean>(false);
  const [clearingChat, setClearingChat] = useState<boolean>(false);
  const [creatingChat, setCreatingChat] = useState<boolean>(false);
  const [inputText, setInputText] = useState<string>('');
  const [chatError, setChatError] = useState<string | null>(null);
  const [showMobileHistory, setShowMobileHistory] = useState<boolean>(false);

  const sendInFlightRef = useRef<boolean>(false);
  const activeConversationIdRef = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    activeConversationIdRef.current = activeConversation?.id ?? null;
  }, [activeConversation]);

  const loadConversation = useCallback(
    async (conversationId: string) => {
      setLoadingConversation(true);
      setChatError(null);
      try {
        const data = await apiFetch(
          `/api/ai/brain/chat/conversations/${encodeURIComponent(conversationId)}`
        );
        if (data?.conversation) {
          setActiveConversation(data.conversation);
        }
        if (typeof data?.storageBackend === 'string') {
          setStorageBackend(data.storageBackend);
        }
      } catch (err) {
        setChatError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingConversation(false);
      }
    },
    [apiFetch]
  );

  const loadConversations = useCallback(
    async (selectFirstIfNone = true) => {
      setLoadingList(true);
      try {
        const data = await apiFetch('/api/ai/brain/chat/conversations');
        const list: AiBrainChatConversation[] = Array.isArray(data?.conversations)
          ? data.conversations
          : [];
        setConversations(list);
        if (typeof data?.storageBackend === 'string') {
          setStorageBackend(data.storageBackend);
        }
        if (data?.aiBrain || data?.systemHealth) {
          onAiBrainUpdate(data.aiBrain, data.systemHealth);
        }

        const currentId = activeConversationIdRef.current;
        if (currentId && list.some((c) => c.id === currentId)) {
          await loadConversation(currentId);
        } else if (selectFirstIfNone && list.length > 0) {
          await loadConversation(list[0].id);
        } else if (!list.some((c) => c.id === currentId)) {
          setActiveConversation(null);
        }
      } catch (err) {
        setChatError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingList(false);
      }
    },
    [apiFetch, loadConversation, onAiBrainUpdate]
  );

  useEffect(() => {
    void loadConversations(true);
  }, [loadConversations]);

  useEffect(() => {
    if (messagesEndRef.current) {
      messagesEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [activeConversation?.messages.length, isSending]);

  const handleNewChat = async () => {
    if (creatingChat || isSending) return;
    setCreatingChat(true);
    setChatError(null);
    try {
      const data = await apiFetch('/api/ai/brain/chat/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'New QA Chat' }),
      });
      if (data?.conversation) {
        const created: AiBrainChatConversationDetail = {
          ...data.conversation,
          messages: Array.isArray(data.conversation.messages) ? data.conversation.messages : [],
        };
        setActiveConversation(created);
        setConversations((prev) => [
          {
            id: created.id,
            title: created.title,
            messageCount: created.messageCount,
            lastMessagePreview: created.lastMessagePreview,
            createdAt: created.createdAt,
            updatedAt: created.updatedAt,
          },
          ...prev.filter((c) => c.id !== created.id),
        ]);
        setShowMobileHistory(false);
        inputRef.current?.focus();
      }
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingChat(false);
    }
  };

  const handleClearChat = async () => {
    if (!activeConversation || clearingChat || isSending) return;
    setClearingChat(true);
    setChatError(null);
    try {
      const data = await apiFetch(
        `/api/ai/brain/chat/conversations/${encodeURIComponent(activeConversation.id)}/clear`,
        { method: 'POST' }
      );
      if (data?.conversation) {
        setActiveConversation(data.conversation);
        setConversations((prev) =>
          prev.map((c) =>
            c.id === data.conversation.id
              ? {
                  ...c,
                  title: data.conversation.title,
                  messageCount: 0,
                  lastMessagePreview: null,
                  updatedAt: data.conversation.updatedAt,
                }
              : c
          )
        );
      }
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearingChat(false);
    }
  };

  const handleDeleteConversation = async (conversationId: string) => {
    if (isSending) return;
    setChatError(null);
    try {
      await apiFetch(
        `/api/ai/brain/chat/conversations/${encodeURIComponent(conversationId)}`,
        { method: 'DELETE' }
      );
      const remaining = conversations.filter((c) => c.id !== conversationId);
      setConversations(remaining);
      if (activeConversation?.id === conversationId) {
        if (remaining.length > 0) {
          await loadConversation(remaining[0].id);
        } else {
          setActiveConversation(null);
        }
      }
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err));
    }
  };

  const sendMessageText = async (rawText: string) => {
    if (sendInFlightRef.current || isSending) return;
    const trimmed = rawText.trim();
    if (!trimmed) {
      setChatError('Please enter a non-empty question before sending.');
      return;
    }
    if (trimmed.length > MAX_CHAT_MESSAGE_LENGTH) {
      setChatError(
        `Message exceeds the ${MAX_CHAT_MESSAGE_LENGTH}-character limit (${trimmed.length} characters).`
      );
      return;
    }

    sendInFlightRef.current = true;
    setIsSending(true);
    setChatError(null);

    const clientMessageId = createClientMessageId();
    const targetConversationId = activeConversation?.id;

    try {
      const data = await apiFetch('/api/ai/brain/chat/message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: targetConversationId,
          message: trimmed,
          clientMessageId,
        }),
      });

      if (data?.aiBrain || data?.systemHealth) {
        onAiBrainUpdate(data.aiBrain, data.systemHealth);
      }
      if (typeof data?.storageBackend === 'string') {
        setStorageBackend(data.storageBackend);
      }
      if (data?.conversation) {
        setActiveConversation(data.conversation);
      }
      if (Array.isArray(data?.conversations)) {
        setConversations(data.conversations);
      }
      setInputText('');
      setShowMobileHistory(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setChatError(msg);
      // Refresh AI Brain state so quota/unavailable errors reflect immediately
      try {
        const statusData = await apiFetch('/api/ai/brain/status');
        onAiBrainUpdate(statusData?.aiBrain, statusData?.systemHealth);
      } catch {
        // Ignore secondary status refresh error
      }
    } finally {
      sendInFlightRef.current = false;
      setIsSending(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessageText(inputText);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void sendMessageText(inputText);
    }
  };

  const connBadge = getChatConnectionBadge(aiState);
  const gHealth = aiState.geminiHealth;
  const activeModel =
    gHealth?.selectedModel || gHealth?.activeModel || gHealth?.primaryModel || 'No Model Selected';
  const messages: AiBrainChatMessage[] = activeConversation?.messages ?? [];
  const trimmedInput = inputText.trim();
  const isOverLimit = inputText.length > MAX_CHAT_MESSAGE_LENGTH;

  return (
    <section
      id="ai-chat"
      aria-label="Embedded AI Brain QA Chat"
      className="bg-slate-900/80 border border-slate-800 rounded-xl p-4 sm:p-5 space-y-4"
    >
      {/* Chat Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-800 pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <MessageSquare className="w-4 h-4 text-purple-400 shrink-0" />
            <h3 className="text-base font-semibold text-white">AI Brain Interactive Chat</h3>
            <span
              className={`px-2 py-0.5 rounded border text-[11px] font-semibold inline-flex items-center gap-1 ${connBadge.classes}`}
            >
              {connBadge.healthy ? (
                <CheckCircle2 className="w-3 h-3" />
              ) : (
                <XCircle className="w-3 h-3" />
              )}
              <span>AI: {connBadge.label}</span>
            </span>
            <span className="px-2 py-0.5 rounded border border-purple-500/30 bg-purple-500/15 text-purple-200 text-[11px] font-mono inline-flex items-center gap-1">
              <Sparkles className="w-3 h-3 text-purple-300" />
              <span>{activeModel}</span>
            </span>
            <span className="px-2 py-0.5 rounded border border-slate-700 bg-slate-950 text-slate-300 text-[11px] font-medium inline-flex items-center gap-1">
              <Lock className="w-3 h-3 text-emerald-400" />
              <span>Read-Only QA Mode</span>
            </span>
          </div>
          <p className="text-xs text-slate-400">
            Ask questions about your loaded game inventory, QA test results, failures, repairs, and Gemini model health. Chat cannot modify or publish games.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowMobileHistory((v) => !v)}
            className="lg:hidden inline-flex items-center gap-1.5 px-3 min-h-[44px] rounded-lg border border-slate-700 bg-slate-950 hover:bg-slate-800 text-xs font-medium text-slate-200 cursor-pointer"
          >
            <History className="w-3.5 h-3.5 text-purple-300" />
            <span>History ({conversations.length})</span>
          </button>

          <button
            type="button"
            onClick={handleNewChat}
            disabled={creatingChat || isSending}
            className="inline-flex items-center gap-1.5 px-3.5 min-h-[44px] rounded-lg border border-purple-500/40 bg-purple-600/20 hover:bg-purple-600/30 disabled:opacity-50 text-xs font-semibold text-purple-100 cursor-pointer transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New Chat</span>
          </button>

          <button
            type="button"
            onClick={handleClearChat}
            disabled={!activeConversation || messages.length === 0 || clearingChat || isSending}
            className="inline-flex items-center gap-1.5 px-3.5 min-h-[44px] rounded-lg border border-slate-700 bg-slate-950 hover:bg-slate-800 disabled:opacity-40 text-xs font-medium text-slate-200 cursor-pointer transition-colors"
          >
            <Eraser className="w-3.5 h-3.5 text-slate-400" />
            <span>Clear Chat</span>
          </button>
        </div>
      </div>

      {/* Main Split Workspace: Conversation History + Active Thread */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Conversation History List */}
        <aside
          aria-label="Conversation History"
          className={`${
            showMobileHistory ? 'block' : 'hidden'
          } lg:block lg:col-span-4 bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-3`}
        >
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <History className="w-3.5 h-3.5 text-purple-400" />
              <span>Conversations ({conversations.length})</span>
            </span>
            <span
              className="text-[11px] font-mono text-slate-400 flex items-center gap-1"
              title="Persistent chat storage backend"
            >
              <Database className="w-3 h-3 text-slate-500" />
              <span>{formatStorageLabel(storageBackend)}</span>
            </span>
          </div>

          <div className="space-y-1.5 max-h-80 lg:max-h-[430px] overflow-y-auto pr-0.5">
            {loadingList ? (
              <div className="py-6 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-purple-400" />
                <span>Loading history…</span>
              </div>
            ) : conversations.length === 0 ? (
              <div className="py-6 px-3 text-center text-xs text-slate-500 border border-dashed border-slate-800 rounded-lg">
                No saved conversations yet. Send a question or click New Chat to start.
              </div>
            ) : (
              conversations.map((conv) => {
                const isActive = activeConversation?.id === conv.id;
                return (
                  <div
                    key={conv.id}
                    className={`group flex items-start gap-1.5 rounded-lg border transition-colors ${
                      isActive
                        ? 'bg-purple-950/35 border-purple-500/45 text-white'
                        : 'bg-slate-900/60 border-slate-800/80 text-slate-300 hover:bg-slate-900'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setShowMobileHistory(false);
                        void loadConversation(conv.id);
                      }}
                      className="flex-1 min-w-0 text-left px-3 py-2.5 min-h-[44px] cursor-pointer"
                    >
                      <div className="text-xs font-medium truncate">{conv.title}</div>
                      <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate-400 font-mono tabular-nums">
                        <span>{conv.messageCount} msg</span>
                        <span>{new Date(conv.updatedAt).toLocaleTimeString()}</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteConversation(conv.id)}
                      disabled={isSending}
                      aria-label={`Delete conversation ${conv.title}`}
                      className="p-2.5 min-h-[44px] min-w-[40px] flex items-center justify-center text-slate-500 hover:text-rose-400 disabled:opacity-40 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        {/* Active Conversation Panel */}
        <div className="lg:col-span-8 flex flex-col bg-slate-950 border border-slate-800 rounded-xl overflow-hidden min-h-[420px]">
          {/* Active thread bar */}
          <div className="px-4 py-2.5 border-b border-slate-800 bg-slate-900/50 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-slate-200 truncate">
              {activeConversation ? activeConversation.title : 'New QA Chat'}
            </span>
            <span className="text-slate-400 font-mono tabular-nums">
              {messages.length} message{messages.length === 1 ? '' : 's'}
            </span>
          </div>

          {/* Messages Scroll Area */}
          <div
            data-testid="ai-brain-chat-messages"
            className="flex-1 p-4 space-y-3 max-h-[380px] min-h-[250px] overflow-y-auto"
          >
            {loadingConversation ? (
              <div className="h-full flex items-center justify-center py-12 text-xs text-slate-400 gap-2">
                <RefreshCw className="w-4 h-4 animate-spin text-purple-400" />
                <span>Loading conversation messages…</span>
              </div>
            ) : messages.length === 0 ? (
              <div className="py-6 space-y-4">
                <div className="text-center space-y-1.5 max-w-md mx-auto">
                  <div className="inline-flex items-center justify-center w-9 h-9 rounded-lg bg-purple-950/60 border border-purple-800/50 text-purple-300">
                    <Bot className="w-5 h-5" />
                  </div>
                  <p className="text-sm font-medium text-slate-200">
                    Ask the Embedded AI Brain about live QA data
                  </p>
                  <p className="text-xs text-slate-400">
                    Grounded directly in your active game inventory, QA reports, failures, repairs, and Gemini model health.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                  {STARTER_QUESTIONS.map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => {
                        setInputText(q);
                        inputRef.current?.focus();
                      }}
                      className="text-left px-3 py-2.5 min-h-[44px] rounded-lg border border-slate-800 bg-slate-900/70 hover:bg-slate-900 hover:border-purple-500/40 text-xs text-slate-300 transition-colors cursor-pointer"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg) => {
                const isUser = msg.role === 'user';
                return (
                  <div
                    key={msg.id}
                    className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`min-w-0 max-w-[94%] sm:max-w-[84%] rounded-xl px-3.5 py-2.5 border text-xs sm:text-sm space-y-1.5 ${
                        isUser
                          ? 'bg-purple-600/20 border-purple-500/35 text-slate-100'
                          : 'bg-slate-900 border-slate-800 text-slate-200'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                        <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
                          {isUser ? (
                            <>
                              <User className="w-3 h-3 text-purple-300" />
                              <span>You</span>
                            </>
                          ) : (
                            <>
                              <Bot className="w-3 h-3 text-emerald-400" />
                              <span>AI Brain</span>
                              {msg.modelUsed && (
                                <span className="font-mono text-purple-300">
                                  ({msg.modelUsed}
                                  {msg.usedFallback ? ' fallback' : ''})
                                </span>
                              )}
                            </>
                          )}
                        </span>
                        <span className="font-mono tabular-nums">
                          {new Date(msg.createdAt).toLocaleTimeString()}
                        </span>
                      </div>
                      {isUser ? (
                        <div className="whitespace-pre-wrap break-words leading-relaxed text-xs sm:text-[13px]">
                          {msg.content}
                        </div>
                      ) : (
                        <FormattedChatText content={msg.content} />
                      )}
                    </div>
                  </div>
                );
              })
            )}

            {isSending && (
              <div className="flex justify-start">
                <div className="rounded-xl px-3.5 py-2.5 border border-purple-500/30 bg-slate-900 text-xs text-purple-200 inline-flex items-center gap-2">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-purple-300" />
                  <span>AI Brain is thinking…</span>
                </div>
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          {/* Error Display */}
          {chatError && (
            <div
              role="alert"
              className="mx-4 mb-2 rounded-lg border border-rose-800/60 bg-rose-950/50 px-3 py-2 text-xs text-rose-200 flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span className="break-words">{chatError}</span>
            </div>
          )}

          {/* Composer */}
          <form
            onSubmit={handleSubmit}
            className="border-t border-slate-800 bg-slate-900/40 p-3 space-y-2"
          >
            <label htmlFor="ai-brain-chat-input" className="sr-only">
              Ask the Embedded AI Brain
            </label>
            <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-end">
              <textarea
                id="ai-brain-chat-input"
                ref={inputRef}
                rows={2}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={isSending}
                placeholder="Ask about game inventory, QA bugs, repair history, or Gemini model status…"
                className="flex-1 min-h-[48px] max-h-32 resize-y rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-purple-500 disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={isSending || trimmedInput.length === 0 || isOverLimit}
                className="inline-flex items-center justify-center gap-2 px-4 min-h-[44px] rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-45 disabled:hover:bg-purple-600 text-white text-xs font-semibold transition-colors cursor-pointer shrink-0"
              >
                {isSending ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                <span>{isSending ? 'Sending…' : 'Send'}</span>
              </button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
              <span>Press Enter to send, Shift+Enter for new line</span>
              <span
                className={`font-mono tabular-nums ${
                  isOverLimit ? 'text-rose-400 font-semibold' : ''
                }`}
              >
                {inputText.length} / {MAX_CHAT_MESSAGE_LENGTH}
              </span>
            </div>
          </form>
        </div>
      </div>
    </section>
  );
};
