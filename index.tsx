/**
 * "Sidecar AI" — CLIENT HALF (`index.tsx`) of a standalone SDK 1.1 runtime plugin.
 *
 * Bundled to `dist/client.mjs` at install time and imported in the browser from
 * `/api/plugins/plugin.ai/assets/client.mjs`. The installer rewrites `react` and `react/jsx-runtime` to shims, so these
 * components share the host's single React instance — but the bundle may import ONLY `react` and its own relative files:
 * no app modules, no `node:*`, no npm packages (so no icon library — every icon below is inline SVG).
 *
 * Two contributions:
 *  - `pages`: the full-screen Sidecar AI workspace mounted at `/p/plugin.ai` (`{ subpath, apiBase }`);
 *  - `dashboardWidgets`: a compact "recent conversations" card on the dashboard.
 *
 * Every data call is a same-origin `fetch` against `/api/p/plugin.ai/...` — this plugin's own `server.ts`, behind the
 * host's permission gate. The OpenRouter key never reaches this file: completions run server-side through the host.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

type Thread = {
    id: string;
    title: string;
    model: string;
    status: 'active' | 'archived';
    created_at: string;
    updated_at: string;
};

type Message = {
    id: string;
    thread_id: string;
    role: 'user' | 'assistant';
    content: string;
    created_at: string;
    /** A local echo shown while the server round-trip is in flight. */
    local?: boolean;
};

/** Both host-supplied props are optional so a hand-mounted component still works in a standalone bundle. */
type PageProps = { subpath?: string; apiBase?: string };
type WidgetProps = { accountDisplayName?: string };

const DEFAULT_API_BASE = '/api/p/plugin.ai';
const PAGE_HREF = '/p/plugin.ai';
const DEFAULT_MODEL = 'openai/gpt-4o-mini';
const MAX_PROMPT = 16_000;
/** Same shape the server accepts: `vendor/model`, optionally with further path segments or a `:tag`. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

const CUSTOM_MODEL = '__custom__';

const MODEL_PRESETS: readonly { id: string; label: string }[] = [
    { id: 'openai/gpt-4o-mini', label: 'OpenAI · GPT-4o mini' },
    { id: 'anthropic/claude-3.5-sonnet', label: 'Anthropic · Claude 3.5 Sonnet' },
    { id: 'google/gemini-2.5-flash', label: 'Google · Gemini 2.5 Flash' },
];

const modelLabel = (model: string): string =>
    MODEL_PRESETS.find(option => option.id === model)?.label ?? model;

/* -------------------------------------------------------------------------- */
/* API helpers                                                                */
/* -------------------------------------------------------------------------- */

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Same-origin JSON call with `credentials: 'same-origin'`; the session cookie is what authorises the request. */
const call = async (url: string, init?: RequestInit): Promise<unknown> => {
    const response = await fetch(url, {
        ...init,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
    });
    return response.json().catch(() => null) as Promise<unknown>;
};

const parseThread = (value: unknown): Thread | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0) return null;
    return {
        id: value.id,
        title: typeof value.title === 'string' && value.title.trim().length > 0 ? value.title : 'New conversation',
        model: typeof value.model === 'string' && value.model.length > 0 ? value.model : DEFAULT_MODEL,
        status: value.status === 'archived' ? 'archived' : 'active',
        created_at: typeof value.created_at === 'string' ? value.created_at : '',
        updated_at: typeof value.updated_at === 'string' ? value.updated_at : '',
    };
};

const parseMessage = (value: unknown): Message | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.content !== 'string') return null;
    const role = value.role === 'assistant' ? 'assistant' : value.role === 'user' ? 'user' : null;
    if (!role) return null;
    return {
        id: value.id,
        thread_id: typeof value.thread_id === 'string' ? value.thread_id : '',
        role,
        content: value.content,
        created_at: typeof value.created_at === 'string' ? value.created_at : '',
    };
};

const parseThreads = (body: unknown): { items: Thread[]; error: string | null } => {
    if (!isRecord(body)) return { items: [], error: 'unavailable' };
    const error = typeof body.error === 'string' ? body.error : null;
    const items = Array.isArray(body.items)
        ? body.items.map(parseThread).filter((item): item is Thread => item !== null)
        : [];
    return { items, error };
};

const parseDetail = (body: unknown): { thread: Thread | null; messages: Message[]; error: string | null } => {
    if (!isRecord(body)) return { thread: null, messages: [], error: 'unavailable' };
    const error = typeof body.error === 'string' ? body.error : null;
    const thread = parseThread(body.item);
    const messages = Array.isArray(body.messages)
        ? body.messages.map(parseMessage).filter((item): item is Message => item !== null)
        : [];
    return { thread, messages, error: error ?? (thread ? null : 'unavailable') };
};

const numberOr = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const ERROR_COPY: Readonly<Record<string, string>> = Object.freeze({
    unavailable: 'The Sidecar AI database is unavailable right now.',
    invalid_request: 'That request was rejected. Check the message and the model id.',
    not_found: 'That conversation no longer exists. Refreshing the list.',
    forbidden: 'Only administrators can view or change the OpenRouter key.',
    unauthenticated: 'Sign in again to use Sidecar AI.',
    legacy_unavailable: 'Legacy conversations are not available right now.',
    ai_not_configured: 'No OpenRouter key is configured yet. Open AI settings, save a key, then send the message again.',
    ai_upstream_error: 'The model provider rejected the request. Try again, or pick another model.',
    ai_empty_response: 'The model returned an empty reply. Try again.',
    ai_unavailable: 'The assistant could not answer just now. Your message was saved — try again in a moment.',
});

const errorCopy = (code: string | null): string | null =>
    (code ? ERROR_COPY[code] ?? 'The request failed. Try again.' : null);

const when = (value: string): string => {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return '';
    const date = new Date(ms);
    return `${date.toLocaleDateString()} ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
};

const shortWhen = (value: string): string => {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return '';
    const date = new Date(ms);
    const now = new Date();
    const sameDay = date.getFullYear() === now.getFullYear()
        && date.getMonth() === now.getMonth()
        && date.getDate() === now.getDate();
    return sameDay ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : date.toLocaleDateString();
};

/* -------------------------------------------------------------------------- */
/* Inline icons (no icon package is allowed in a runtime bundle)              */
/* -------------------------------------------------------------------------- */

type IconProps = { className?: string };

const icon = (className = 'h-4 w-4') => ({
    viewBox: '0 0 24 24',
    fill: 'none' as const,
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className,
    'aria-hidden': true,
});

const SparklesIcon = ({ className }: IconProps) => (
    <svg {...icon(className)}>
        <path d="M12 3.5l1.7 4.3 4.3 1.7-4.3 1.7L12 15.5l-1.7-4.3L6 9.5l4.3-1.7z" />
        <path d="M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" />
        <path d="M5 16.5l.6 1.4 1.4.6-1.4.6L5 20.5l-.6-1.4L3 18.5l1.4-.6z" />
    </svg>
);

const PlusIcon = ({ className }: IconProps) => (
    <svg {...icon(className)}>
        <path d="M12 5v14M5 12h14" />
    </svg>
);

const SendIcon = ({ className }: IconProps) => (
    <svg {...icon(className)}>
        <path d="M4.5 11.5L20 4l-7.5 15.5-2.2-6.3z" />
        <path d="M10.3 13.2L20 4" />
    </svg>
);

const TrashIcon = ({ className }: IconProps) => (
    <svg {...icon(className)}>
        <path d="M4 7h16M10 4h4m-7 3l1 13h8l1-13" />
        <path d="M10 11v6M14 11v6" />
    </svg>
);

const DownloadIcon = ({ className }: IconProps) => (
    <svg {...icon(className)}>
        <path d="M12 4v10m0 0l-3.5-3.5M12 14l3.5-3.5" />
        <path d="M5 17.5v1A1.5 1.5 0 006.5 20h11a1.5 1.5 0 001.5-1.5v-1" />
    </svg>
);

const KeyIcon = ({ className }: IconProps) => (
    <svg {...icon(className)}>
        <circle cx="8.5" cy="8.5" r="3.5" />
        <path d="M11 11l8 8m-3 0h3v-3" />
    </svg>
);

const ChatIcon = ({ className }: IconProps) => (
    <svg {...icon(className)}>
        <path d="M20 12.5a7.5 7.5 0 01-7.5 7.5H8l-4 3v-4.2A7.5 7.5 0 0112.5 5H13a7 7 0 017 7v.5z" />
        <path d="M9 11h6M9 14h4" />
    </svg>
);

const RefreshIcon = ({ className }: IconProps) => (
    <svg {...icon(className)}>
        <path d="M20 11a8 8 0 10-2.3 5.7" />
        <path d="M20 5v6h-6" />
    </svg>
);

/* -------------------------------------------------------------------------- */
/* pages — full-screen Sidecar AI workspace                                   */
/* -------------------------------------------------------------------------- */

export const AiHomePage = ({ subpath, apiBase = DEFAULT_API_BASE }: PageProps) => {
    const base = typeof apiBase === 'string' && apiBase.startsWith('/api/p/') ? apiBase : DEFAULT_API_BASE;

    const [threads, setThreads] = useState<Thread[]>([]);
    const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading');
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [detail, setDetail] = useState<{ thread: Thread; messages: Message[] } | null>(null);
    const [threadLoading, setThreadLoading] = useState(false);
    const [pending, setPending] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    const [draft, setDraft] = useState('');
    const [modelChoice, setModelChoice] = useState(DEFAULT_MODEL);
    const [customModel, setCustomModel] = useState('');
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

    const [configOpen, setConfigOpen] = useState(false);
    const [configState, setConfigState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
    const [config, setConfig] = useState<{ hasApiKey: boolean } | null>(null);
    const [configError, setConfigError] = useState<string | null>(null);
    const [apiKeyDraft, setApiKeyDraft] = useState('');

    const [subpathLabel, setSubpathLabel] = useState('');
    const composerRef = useRef<HTMLTextAreaElement | null>(null);
    const transcriptEndRef = useRef<HTMLDivElement | null>(null);

    const loadThreads = useCallback(async (): Promise<Thread[]> => {
        setListState('loading');
        try {
            const body = await call(`${base}/threads`);
            const parsed = parseThreads(body);
            if (parsed.error) {
                setError(errorCopy(parsed.error));
                setListState('error');
                return [];
            }
            setThreads(parsed.items);
            setListState('ready');
            return parsed.items;
        } catch {
            setError(ERROR_COPY.unavailable);
            setListState('error');
            return [];
        }
    }, [base]);

    const openThread = useCallback(async (id: string) => {
        setSelectedId(id);
        setThreadLoading(true);
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/threads/${encodeURIComponent(id)}`);
            const parsed = parseDetail(body);
            if (parsed.error) {
                setError(errorCopy(parsed.error));
                setDetail(null);
                if (parsed.error === 'not_found') {
                    setSelectedId(null);
                    void loadThreads();
                }
                return;
            }
            setDetail(parsed.thread ? { thread: parsed.thread, messages: parsed.messages } : null);
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setThreadLoading(false);
        }
    }, [base, loadThreads]);

    const selectThread = (id: string) => {
        setConfirmDeleteId(null);
        void openThread(id);
    };

    // First paint: the caller's conversations, with the most recent one opened.
    useEffect(() => {
        let cancelled = false;
        void (async () => {
            const items = await loadThreads();
            if (cancelled || items.length === 0) return;
            await openThread(items[0].id);
        })();
        return () => { cancelled = true; };
    }, [loadThreads, openThread]);

    // `subpath` is the host's normalized path below `/p/plugin.ai`; echoed so the page can declare routes.
    useEffect(() => {
        setSubpathLabel(typeof subpath === 'string' ? subpath : '');
    }, [subpath]);

    // Keep the newest turn in view as the transcript grows and while the assistant is thinking.
    useEffect(() => {
        const node = transcriptEndRef.current;
        if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' });
    }, [detail?.thread.id, detail?.messages.length, pending]);

    const loadConfig = useCallback(async () => {
        setConfigState('loading');
        setConfigError(null);
        try {
            const body = await call(`${base}/config`);
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setConfigError(errorCopy(record.error));
                setConfigState('error');
                return;
            }
            setConfig({ hasApiKey: record.hasApiKey === true });
            setConfigState('ready');
        } catch {
            setConfigError(ERROR_COPY.unavailable);
            setConfigState('error');
        }
    }, [base]);

    const toggleConfig = () => {
        const next = !configOpen;
        setConfigOpen(next);
        if (next && configState === 'idle') void loadConfig();
    };

    const saveConfig = async () => {
        const apiKey = apiKeyDraft.trim();
        if (apiKey.length === 0) return;
        setPending('config');
        setConfigError(null);
        try {
            const body = await call(`${base}/config`, { method: 'PUT', body: JSON.stringify({ apiKey }) });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setConfigError(errorCopy(record.error));
                return;
            }
            setApiKeyDraft('');
            setConfig({ hasApiKey: true });
            setConfigState('ready');
            setError(null);
            setNotice('OpenRouter key saved. New messages will use it.');
        } catch {
            setConfigError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const createThread = async () => {
        const model = (modelChoice === CUSTOM_MODEL ? customModel.trim() : modelChoice);
        if (!MODEL_ID.test(model)) {
            setError('Use a model id like "vendor/model" before creating the conversation.');
            return;
        }
        setPending('create');
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/threads`, { method: 'POST', body: JSON.stringify({ model }) });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const created = parseThread(record.item);
            if (!created) {
                setError(ERROR_COPY.unavailable);
                return;
            }
            setThreads(current => [created, ...current.filter(thread => thread.id !== created.id)]);
            setListState('ready');
            setDetail({ thread: created, messages: [] });
            setSelectedId(created.id);
            setConfirmDeleteId(null);
            setNotice('New conversation ready — write the first message below.');
            if (composerRef.current && typeof composerRef.current.focus === 'function') composerRef.current.focus();
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const sendMessage = async () => {
        const threadId = detail?.thread.id;
        const content = draft.trim().slice(0, MAX_PROMPT);
        if (!threadId || content.length === 0 || pending === 'send') return;

        const optimisticId = `local-${Date.now()}`;
        setPending('send');
        setError(null);
        setNotice(null);
        setDetail(current => (current && current.thread.id === threadId
            ? {
                thread: current.thread,
                messages: [
                    ...current.messages,
                    {
                        id: optimisticId,
                        thread_id: threadId,
                        role: 'user',
                        content,
                        created_at: new Date().toISOString(),
                        local: true,
                    },
                ],
            }
            : current));

        try {
            const body = await call(`${base}/threads/${encodeURIComponent(threadId)}/messages`, {
                method: 'POST',
                body: JSON.stringify({ content }),
            });
            const record = isRecord(body) ? body : {};
            const userMessage = parseMessage(record.userMessage);
            const assistantMessage = parseMessage(record.assistantMessage);
            const nextThread = parseThread(record.thread);

            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                setDetail(current => {
                    if (!current || current.thread.id !== threadId) return current;
                    const kept = current.messages.filter(message => !message.local);
                    // The user's turn is stored even when the model could not answer: keep it visible.
                    return { thread: current.thread, messages: userMessage ? [...kept, userMessage] : kept };
                });
            } else if (userMessage && assistantMessage) {
                setDetail(current => {
                    if (!current || current.thread.id !== threadId) return current;
                    return {
                        thread: nextThread ?? current.thread,
                        messages: [...current.messages.filter(message => !message.local), userMessage, assistantMessage],
                    };
                });
            } else {
                await openThread(threadId);
            }

            if (userMessage) setDraft('');
            await loadThreads();
        } catch {
            setError(ERROR_COPY.unavailable);
            setDetail(current => (current && current.thread.id === threadId
                ? { thread: current.thread, messages: current.messages.filter(message => !message.local) }
                : current));
        } finally {
            setPending(null);
        }
    };

    const removeThread = async (id: string) => {
        setPending(`delete:${id}`);
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/threads/${encodeURIComponent(id)}`, { method: 'DELETE' });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            setConfirmDeleteId(null);
            setDetail(current => (current && current.thread.id === id ? null : current));
            setSelectedId(current => (current === id ? null : current));
            const items = await loadThreads();
            const first = items[0];
            if (first) await openThread(first.id);
            setNotice('Conversation deleted.');
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const importLegacy = async () => {
        setPending('import');
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/import-legacy`, { method: 'POST', body: JSON.stringify({}) });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const importedThreads = numberOr(record.importedThreads, 0);
            const importedMessages = numberOr(record.importedMessages, 0);
            const summary = importedThreads === 0 && importedMessages === 0
                ? 'Nothing new to import — your legacy conversations are already here.'
                : `Imported ${importedThreads} conversation${importedThreads === 1 ? '' : 's'} and ${importedMessages} message${importedMessages === 1 ? '' : 's'}.`;

            const items = await loadThreads();
            const first = items[0];
            if (first) await openThread(first.id);
            setNotice(summary);
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const activeThread = detail?.thread ?? null;
    const messages = detail?.messages ?? [];
    const customModelValid = MODEL_ID.test(customModel.trim());
    const configuredModel = modelChoice === CUSTOM_MODEL ? customModel.trim() : modelChoice;

    return (
        <section
            className="app-panel flex flex-col gap-4 p-4 sm:p-5"
            data-plugin-extension="ai-home"
            data-ai-subpath={subpathLabel}
        >
            <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex flex-col gap-1">
                    <p className="app-eyebrow flex items-center gap-1.5">
                        <SparklesIcon className="h-3.5 w-3.5" />
                        Sidecar AI
                    </p>
                    <h2 className="app-title">Assistant workspace</h2>
                    <p className="app-subtitle">
                        Multi-thread conversations with the model you choose. Private to you, stored in this plugin’s own
                        schema, and answered server-side — your OpenRouter key is never exposed to the browser.
                    </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={() => { void importLegacy(); }}
                        disabled={pending === 'import'}
                        data-ai-import
                        className="app-secondary-button text-xs"
                        title="Copy your legacy AI conversations into this plugin (safe to run more than once)"
                    >
                        <DownloadIcon className="h-3.5 w-3.5" />
                        {pending === 'import' ? 'Importing…' : 'Import legacy conversations'}
                    </button>
                    <button
                        type="button"
                        onClick={toggleConfig}
                        aria-expanded={configOpen}
                        aria-controls="ai-config-panel"
                        data-ai-config-toggle
                        className="app-secondary-button text-xs"
                        title="OpenRouter key configuration (administrators)"
                    >
                        <KeyIcon className="h-3.5 w-3.5" />
                        AI settings
                    </button>
                </div>
            </header>

            {error && (
                <p
                    role="alert"
                    data-ai-error
                    className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300"
                >
                    {error}
                </p>
            )}
            {notice && !error && (
                <p
                    data-ai-notice
                    className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-700 dark:text-emerald-300"
                >
                    {notice}
                </p>
            )}

            <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
                {/* ----------------------------- sidebar ----------------------------- */}
                <aside className="flex min-w-0 flex-col gap-3" data-ai-sidebar>
                    <div className="app-panel-muted flex flex-col gap-2 p-3">
                        <p className="app-section-label">New conversation</p>
                        <label htmlFor="ai-model" className="sr-only">Model</label>
                        <select
                            id="ai-model"
                            value={modelChoice}
                            onChange={event => setModelChoice(event.target.value)}
                            disabled={pending === 'create'}
                            data-ai-model
                            className="app-control h-9 w-full px-2 text-xs"
                        >
                            {MODEL_PRESETS.map(option => (
                                <option key={option.id} value={option.id}>{option.label}</option>
                            ))}
                            <option value={CUSTOM_MODEL}>Custom model id…</option>
                        </select>
                        {modelChoice === CUSTOM_MODEL && (
                            <>
                                <label htmlFor="ai-custom-model" className="sr-only">Custom model id</label>
                                <input
                                    id="ai-custom-model"
                                    value={customModel}
                                    onChange={event => setCustomModel(event.target.value)}
                                    placeholder="vendor/model"
                                    spellCheck={false}
                                    autoComplete="off"
                                    maxLength={128}
                                    data-ai-custom-model
                                    className="app-control h-9 w-full px-2 font-mono text-xs"
                                />
                                {customModel.trim().length > 0 && !customModelValid && (
                                    <p className="text-[11px] leading-4 text-red-600 dark:text-red-400">
                                        Use an OpenRouter id such as <code className="font-mono">vendor/model</code>.
                                    </p>
                                )}
                            </>
                        )}
                        <button
                            type="button"
                            onClick={() => { void createThread(); }}
                            disabled={pending === 'create' || (modelChoice === CUSTOM_MODEL && !customModelValid)}
                            data-ai-new-thread
                            data-ai-new-model={configuredModel}
                            className="app-primary-button text-xs"
                        >
                            <PlusIcon className="h-3.5 w-3.5" />
                            {pending === 'create' ? 'Creating…' : 'New thread'}
                        </button>
                    </div>

                    <div className="flex min-w-0 flex-col gap-1.5">
                        <div className="flex items-center justify-between px-1">
                            <p className="app-section-label">Conversations</p>
                            <span className="text-[11px] text-zinc-500" data-ai-thread-count>
                                {listState === 'ready' ? threads.length : ''}
                            </span>
                        </div>

                        {listState === 'loading' && threads.length === 0 ? (
                            <p className="px-1 text-xs leading-5 text-zinc-500" data-ai-threads-loading>Loading conversations…</p>
                        ) : threads.length === 0 ? (
                            <p className="app-panel-muted px-2.5 py-3 text-xs leading-5 text-zinc-500" data-ai-threads-empty>
                                No conversations yet. Pick a model above and start the first thread — or import your legacy
                                conversations.
                            </p>
                        ) : (
                            <ul className="flex max-h-[26rem] flex-col gap-1 overflow-y-auto pr-0.5" data-ai-thread-list>
                                {threads.map(thread => {
                                    const active = thread.id === selectedId;
                                    return (
                                        <li
                                            key={thread.id}
                                            data-ai-thread-id={thread.id}
                                            data-ai-thread-active={active ? 'true' : 'false'}
                                            className={`group flex items-start gap-1 rounded-lg border px-2 py-1.5 transition ${
                                                active
                                                    ? 'border-blue-500/40 bg-blue-500/10'
                                                    : 'border-transparent hover:bg-zinc-100 dark:hover:bg-zinc-800/60'
                                            }`}
                                        >
                                            <button
                                                type="button"
                                                onClick={() => selectThread(thread.id)}
                                                aria-current={active ? 'true' : undefined}
                                                className="min-w-0 flex-1 text-left"
                                            >
                                                <span className="block truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">
                                                    {thread.title}
                                                </span>
                                                <span className="mt-0.5 block truncate text-[11px] text-zinc-500">
                                                    {modelLabel(thread.model)}{thread.updated_at ? ` · ${shortWhen(thread.updated_at)}` : ''}
                                                </span>
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setConfirmDeleteId(thread.id);
                                                    if (!active) void openThread(thread.id);
                                                }}
                                                aria-label={`Delete conversation ${thread.title}`}
                                                data-ai-thread-delete={thread.id}
                                                className="mt-0.5 shrink-0 rounded-md p-1 text-zinc-400 transition hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                                            >
                                                <TrashIcon className="h-3.5 w-3.5" />
                                            </button>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                    </div>
                </aside>

                {/* ----------------------------- transcript ----------------------------- */}
                <section className="app-panel-muted flex min-h-[30rem] min-w-0 flex-col" data-ai-chat>
                    {activeThread ? (
                        <header className="flex flex-col gap-2 border-b border-zinc-200 p-3 dark:border-zinc-800 sm:flex-row sm:items-start sm:justify-between">
                            <div className="min-w-0">
                                <h3 className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100" data-ai-thread-title>
                                    {activeThread.title}
                                </h3>
                                <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                                    <span className="inline-flex items-center rounded-full border border-blue-500/30 bg-blue-500/10 px-2 py-0.5 font-medium text-blue-700 dark:text-blue-300">
                                        {modelLabel(activeThread.model)}
                                    </span>
                                    <span>{messages.length} message{messages.length === 1 ? '' : 's'}</span>
                                </p>
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                {confirmDeleteId === activeThread.id ? (
                                    <>
                                        <span className="text-[11px] text-red-600 dark:text-red-400">Delete this conversation?</span>
                                        <button
                                            type="button"
                                            onClick={() => { void removeThread(activeThread.id); }}
                                            disabled={pending === `delete:${activeThread.id}`}
                                            data-ai-delete-confirm={activeThread.id}
                                            className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-xs font-medium text-red-700 transition hover:bg-red-500/20 disabled:opacity-50 dark:text-red-300"
                                        >
                                            <TrashIcon className="h-3.5 w-3.5" />
                                            {pending === `delete:${activeThread.id}` ? 'Deleting…' : 'Delete'}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setConfirmDeleteId(null)}
                                            data-ai-delete-cancel
                                            className="app-secondary-button text-xs"
                                        >
                                            Cancel
                                        </button>
                                    </>
                                ) : (
                                    <>
                                        <button
                                            type="button"
                                            onClick={() => { void openThread(activeThread.id); }}
                                            disabled={threadLoading}
                                            data-ai-refresh
                                            className="app-secondary-button text-xs"
                                            title="Reload this conversation"
                                        >
                                            <RefreshIcon className="h-3.5 w-3.5" />
                                            Reload
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setConfirmDeleteId(activeThread.id)}
                                            data-ai-delete={activeThread.id}
                                            className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 bg-red-500/5 px-2.5 py-1.5 text-xs font-medium text-red-700 transition hover:bg-red-500/10 dark:text-red-300"
                                        >
                                            <TrashIcon className="h-3.5 w-3.5" />
                                            Delete
                                        </button>
                                    </>
                                )}
                            </div>
                        </header>
                    ) : (
                        <header className="flex items-center gap-2 border-b border-zinc-200 p-3 dark:border-zinc-800">
                            <ChatIcon className="h-4 w-4 text-zinc-400" />
                            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">No conversation selected</h3>
                        </header>
                    )}

                    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 sm:max-h-[26rem]" data-ai-transcript>
                        {threadLoading ? (
                            <p className="text-xs leading-5 text-zinc-500" data-ai-thread-loading>Loading conversation…</p>
                        ) : !activeThread ? (
                            <p className="app-subtitle" data-ai-chat-empty>
                                Pick a conversation on the left, or create a new thread with the model of your choice.
                            </p>
                        ) : messages.length === 0 ? (
                            <p className="app-subtitle" data-ai-transcript-empty>
                                This conversation is empty. Write the first message below — the model answers with the key
                                configured in <strong>AI settings</strong>.
                            </p>
                        ) : (
                            messages.map(message => {
                                const mine = message.role === 'user';
                                return (
                                    <div
                                        key={message.id}
                                        data-ai-message-role={message.role}
                                        className={`flex flex-col gap-1 ${mine ? 'items-end' : 'items-start'}`}
                                    >
                                        <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                                            {mine ? 'You' : 'Sidecar AI'}
                                        </span>
                                        <div
                                            className={`max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2.5 text-sm leading-6 ${
                                                mine
                                                    ? 'bg-blue-600 text-white'
                                                    : 'border border-zinc-200 bg-white text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200'
                                            } ${message.local ? 'opacity-70' : ''}`}
                                        >
                                            {message.content}
                                        </div>
                                        <span className="text-[10px] text-zinc-400">
                                            {message.local ? 'Sending…' : when(message.created_at)}
                                        </span>
                                    </div>
                                );
                            })
                        )}
                        {pending === 'send' && (
                            <div className="flex items-center gap-2 text-xs text-zinc-500" data-ai-thinking>
                                <span className="h-2 w-2 animate-pulse rounded-full bg-blue-500" />
                                Sidecar AI is thinking…
                            </div>
                        )}
                        <div ref={transcriptEndRef} />
                    </div>

                    <div className="flex flex-col gap-2 border-t border-zinc-200 p-3 dark:border-zinc-800" data-ai-composer>
                        <label htmlFor="ai-composer-input" className="sr-only">Message Sidecar AI</label>
                        <textarea
                            id="ai-composer-input"
                            ref={composerRef}
                            value={draft}
                            onChange={event => setDraft(event.target.value)}
                            onKeyDown={event => {
                                if (event.key === 'Enter' && !event.shiftKey) {
                                    event.preventDefault();
                                    void sendMessage();
                                }
                            }}
                            rows={3}
                            maxLength={MAX_PROMPT}
                            spellCheck
                            disabled={!activeThread || pending === 'send'}
                            placeholder={activeThread ? 'Ask Sidecar AI anything…' : 'Select a conversation first'}
                            data-ai-composer-input
                            className="app-control min-h-[5rem] w-full resize-y px-3 py-2 text-sm"
                        />
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                            <p className="text-[11px] leading-4 text-zinc-500">
                                Enter sends · Shift+Enter adds a line · {activeThread ? modelLabel(activeThread.model) : 'no model yet'}
                            </p>
                            <button
                                type="button"
                                onClick={() => { void sendMessage(); }}
                                disabled={!activeThread || pending === 'send' || draft.trim().length === 0}
                                data-ai-send
                                className="app-primary-button shrink-0 text-xs"
                            >
                                <SendIcon className="h-3.5 w-3.5" />
                                {pending === 'send' ? 'Sending…' : 'Send'}
                            </button>
                        </div>
                    </div>
                </section>
            </div>

            {/* ----------------------------- admin config ----------------------------- */}
            {configOpen && (
                <section
                    id="ai-config-panel"
                    data-ai-config
                    className="app-panel-muted flex flex-col gap-2 p-3"
                >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                            <p className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">OpenRouter API key</p>
                            <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                                Administrators only. The key is stored server-side by Sidecar and never sent back to this
                                page — the browser only ever learns whether one is configured.
                            </p>
                        </div>
                        {configState === 'loading' ? (
                            <span className="text-[11px] text-zinc-500" data-ai-config-loading>Checking…</span>
                        ) : config ? (
                            <span
                                data-ai-config-state={config.hasApiKey ? 'configured' : 'missing'}
                                className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                                    config.hasApiKey
                                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                        : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                                }`}
                            >
                                {config.hasApiKey ? 'Key configured' : 'No key yet'}
                            </span>
                        ) : null}
                    </div>

                    {configError && (
                        <p role="alert" data-ai-config-error className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                            {configError}
                        </p>
                    )}

                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                        <label htmlFor="ai-api-key" className="sr-only">OpenRouter API key</label>
                        <input
                            id="ai-api-key"
                            type="password"
                            value={apiKeyDraft}
                            onChange={event => setApiKeyDraft(event.target.value)}
                            placeholder={config?.hasApiKey ? 'Replace the stored key' : 'sk-or-v1-…'}
                            autoComplete="off"
                            spellCheck={false}
                            maxLength={512}
                            data-ai-config-key
                            className="app-control h-9 w-full px-3 font-mono text-sm sm:max-w-md"
                        />
                        <button
                            type="button"
                            onClick={() => { void saveConfig(); }}
                            disabled={pending === 'config' || apiKeyDraft.trim().length === 0}
                            data-ai-config-save
                            className="app-primary-button shrink-0 text-xs"
                        >
                            <KeyIcon className="h-3.5 w-3.5" />
                            {pending === 'config' ? 'Saving…' : 'Save key'}
                        </button>
                    </div>
                    <p className="text-[11px] leading-5 text-zinc-500">
                        Get a key at openrouter.ai/keys, then save it here. Saving a new key replaces the old one; the stored
                        value is never displayed again.
                    </p>
                </section>
            )}
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* dashboardWidgets — recent conversations card                               */
/* -------------------------------------------------------------------------- */

export const AiSummaryWidget = ({ accountDisplayName }: WidgetProps) => {
    const [threads, setThreads] = useState<Thread[]>([]);
    const [count, setCount] = useState<number | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void call(`${DEFAULT_API_BASE}/threads`)
            .then(body => {
                if (cancelled) return;
                const parsed = parseThreads(body);
                if (parsed.error) {
                    setFailed(true);
                    return;
                }
                setThreads(parsed.items.slice(0, 4));
                setCount(parsed.items.length);
            })
            .catch(() => { if (!cancelled) setFailed(true); });
        return () => { cancelled = true; };
    }, []);

    const who = typeof accountDisplayName === 'string' && accountDisplayName.trim().length > 0
        ? accountDisplayName.trim().slice(0, 80)
        : 'this workspace';

    return (
        <section className="app-panel flex h-full flex-col gap-2 p-4" data-plugin-extension="ai-summary">
            <header className="flex flex-col gap-0.5">
                <p className="app-eyebrow flex items-center gap-1.5">
                    <SparklesIcon className="h-3.5 w-3.5" />
                    Sidecar AI
                </p>
                <h3 className="app-title">AI conversations</h3>
            </header>
            {failed ? (
                <p className="app-subtitle">Sidecar AI is unavailable right now.</p>
            ) : count === null ? (
                <p className="app-subtitle" data-ai-summary-loading>Loading…</p>
            ) : (
                <>
                    <p className="app-subtitle" data-ai-summary-count={count}>
                        {count === 1 ? '1 conversation' : `${count} conversations`} for {who}.
                    </p>
                    {threads.length > 0 ? (
                        <ul className="flex flex-col gap-1" data-ai-summary-list>
                            {threads.map(thread => (
                                <li key={thread.id} className="flex min-w-0 items-baseline gap-1.5">
                                    <span className="truncate text-xs text-zinc-700 dark:text-zinc-300">• {thread.title}</span>
                                    <span className="ml-auto shrink-0 text-[10px] text-zinc-400">
                                        {thread.updated_at ? shortWhen(thread.updated_at) : ''}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="app-subtitle" data-ai-summary-empty>No conversations yet.</p>
                    )}
                </>
            )}
            <a
                href={PAGE_HREF}
                className="mt-auto text-xs font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400"
            >
                Open Sidecar AI
            </a>
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* Runtime bundle export                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The documented runtime bundle shape: `export default { extensions: { <kind>: [{ id, component }] } }`. Ids match
 * `sidecar.plugin.json` (`pages[].id`, `extensions.dashboardWidgets[].id`); the host resolves the component for the
 * matched id and mounts it inside its own error boundary.
 */
export const extensions = {
    pages: [{ id: 'ai-home', component: AiHomePage }],
    dashboardWidgets: [{ id: 'ai-summary', component: AiSummaryWidget }],
};

export default { extensions };
