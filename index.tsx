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
    <svg width={16} height={16} {...icon(className)}>
        <path d="M12 3.5l1.7 4.3 4.3 1.7-4.3 1.7L12 15.5l-1.7-4.3L6 9.5l4.3-1.7z" />
        <path d="M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" />
        <path d="M5 16.5l.6 1.4 1.4.6-1.4.6L5 20.5l-.6-1.4L3 18.5l1.4-.6z" />
    </svg>
);

const PlusIcon = ({ className }: IconProps) => (
    <svg width={16} height={16} {...icon(className)}>
        <path d="M12 5v14M5 12h14" />
    </svg>
);

const SendIcon = ({ className }: IconProps) => (
    <svg width={16} height={16} {...icon(className)}>
        <path d="M4.5 11.5L20 4l-7.5 15.5-2.2-6.3z" />
        <path d="M10.3 13.2L20 4" />
    </svg>
);

const TrashIcon = ({ className }: IconProps) => (
    <svg width={16} height={16} {...icon(className)}>
        <path d="M4 7h16M10 4h4m-7 3l1 13h8l1-13" />
        <path d="M10 11v6M14 11v6" />
    </svg>
);

const DownloadIcon = ({ className }: IconProps) => (
    <svg width={16} height={16} {...icon(className)}>
        <path d="M12 4v10m0 0l-3.5-3.5M12 14l3.5-3.5" />
        <path d="M5 17.5v1A1.5 1.5 0 006.5 20h11a1.5 1.5 0 001.5-1.5v-1" />
    </svg>
);

const KeyIcon = ({ className }: IconProps) => (
    <svg width={16} height={16} {...icon(className)}>
        <circle cx="8.5" cy="8.5" r="3.5" />
        <path d="M11 11l8 8m-3 0h3v-3" />
    </svg>
);

const ChatIcon = ({ className }: IconProps) => (
    <svg width={16} height={16} {...icon(className)}>
        <path d="M20 12.5a7.5 7.5 0 01-7.5 7.5H8l-4 3v-4.2A7.5 7.5 0 0112.5 5H13a7 7 0 017 7v.5z" />
        <path d="M9 11h6M9 14h4" />
    </svg>
);

const RefreshIcon = ({ className }: IconProps) => (
    <svg width={16} height={16} {...icon(className)}>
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

    const drafts = useRef(new Map<string, string>());
    const [draft, setDraft] = useState('');
    const requestId = useRef(0);
    const busy = pending !== null || threadLoading || listState === 'loading';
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
        const request = ++requestId.current;
        setDetail(current => current?.thread.id === id ? current : null);
        setDraft(drafts.current.get(id) ?? '');
        setSelectedId(id);
        setThreadLoading(true);
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/threads/${encodeURIComponent(id)}`);
            if (request !== requestId.current) return;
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
            if (request !== requestId.current) return;
            setError(ERROR_COPY.unavailable);
        } finally {
            if (request === requestId.current) setThreadLoading(false);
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
        const node = transcriptEndRef.current?.parentElement;
        if (node) node.scrollTop = node.scrollHeight;
    }, [detail?.thread.id, detail?.messages, threadLoading]);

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
        if (!next) setApiKeyDraft('');
        if (next && (configState === 'idle' || configState === 'error')) void loadConfig();
    };

    const saveConfig = async () => {
        const apiKey = apiKeyDraft.trim();
        if (busy || configState !== 'ready' || apiKey.length === 0) return;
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
            setDraft('');
            setDetail({ thread: created, messages: [] });
            setSelectedId(created.id);
            setConfirmDeleteId(null);
            setNotice('New conversation ready — write the first message below.');
            requestAnimationFrame(() => composerRef.current?.focus());
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const sendMessage = async () => {
        const threadId = detail?.thread.id;
        const content = draft.trim().slice(0, MAX_PROMPT);
        if (!threadId || threadId !== selectedId || content.length === 0 || busy) return;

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

            if (userMessage) {
                drafts.current.delete(threadId);
                setDraft('');
            }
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
            drafts.current.delete(id);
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
        <div style={{ overflowWrap: 'anywhere' }} className="min-w-0 space-y-4" data-plugin-extension="ai-home" data-ai-subpath={subpathLabel}>
            {/* ------------------------------ action row ------------------------------ */}
            <div data-requires-write className="flex flex-wrap items-center justify-end gap-2">
                <button
                    type="button"
                    onClick={() => { void importLegacy(); }}
                    disabled={busy}
                    data-requires-write
                    data-ai-import
                    className="app-secondary-button app-touch-target shrink-0"
                    title="Copy your legacy AI conversations into this plugin (safe to run more than once)"
                >
                    <DownloadIcon className="h-3.5 w-3.5" />
                    {pending === 'import' ? 'Importing…' : 'Import legacy'}
                </button>
                <button
                    type="button"
                    onClick={toggleConfig}
                    disabled={pending === 'config'}
                    aria-expanded={configOpen}
                    aria-controls="ai-config-panel"
                    data-requires-write
                    data-ai-config-toggle
                    className="app-secondary-button app-touch-target shrink-0"
                    title="OpenRouter key configuration (administrators)"
                >
                    <KeyIcon className="h-3.5 w-3.5" />
                    AI settings
                </button>
            </div>

            {error && (
                <p
                    role="alert"
                    data-ai-error
                    className="rounded-lg border border-red-900/60 bg-red-950/40 px-3 py-2 text-sm leading-5 text-red-300"
                >
                    {error}
                </p>
            )}
            {notice && !error && (
                <p
                    role="status"
                    data-ai-notice
                    className="rounded-lg border border-emerald-900 bg-emerald-950/60 px-3 py-2 text-sm leading-5 text-emerald-300"
                >
                    {notice}
                </p>
            )}

                        {/* ----------------------------- admin config ----------------------------- */}
            {configOpen && (
                <section data-requires-write
                    id="ai-config-panel"
                    data-ai-config
                    className="app-panel-muted flex flex-col gap-2 p-4"
                >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                            <p className="text-sm font-semibold text-zinc-100">OpenRouter API key</p>
                            <p className="mt-0.5 text-xs leading-5 text-zinc-400">
                                Administrators only. The key is stored server-side by Sidecar and never sent back to this
                                page — the browser only ever learns whether one is configured.
                            </p>
                        </div>
                        {configState === 'loading' ? (
                            <span role="status" className="text-xs text-zinc-400" data-ai-config-loading>Checking…</span>
                        ) : config ? (
                            <span
                                data-ai-config-state={config.hasApiKey ? 'configured' : 'missing'}
                                className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium ${
                                    config.hasApiKey
                                        ? 'border-emerald-900 bg-emerald-950/60 text-emerald-300'
                                        : 'border-amber-900/60 bg-amber-950/40 text-amber-300'
                                }`}
                            >
                                {config.hasApiKey ? 'Key configured' : 'No key yet'}
                            </span>
                        ) : null}
                    </div>

                    {configError && (
                        <p role="alert" data-ai-config-error className="rounded-lg border border-red-900/60 bg-red-950/40 px-2.5 py-2 text-xs leading-5 text-red-300">
                            {configError}
                        </p>
                    )}

                    {configState === 'ready' && (
                        <form className="flex flex-col gap-2 sm:flex-row sm:items-center" onSubmit={event => { event.preventDefault(); void saveConfig(); }}>
                            <label htmlFor="ai-api-key" className="sr-only">OpenRouter API key</label>
                            <input
                                id="ai-api-key"
                                type="password"
                                disabled={busy}
                                value={apiKeyDraft}
                                onChange={event => setApiKeyDraft(event.target.value)}
                                placeholder={config?.hasApiKey ? 'Replace the stored key' : 'sk-or-v1-…'}
                                autoComplete="off"
                                spellCheck={false}
                                maxLength={512}
                                data-requires-write
                                data-ai-config-key
                                className="app-control app-touch-target w-full px-3 font-mono text-sm"
                            />
                            <button
                                type="submit"
                                disabled={busy || apiKeyDraft.trim().length === 0}
                                data-requires-write
                                data-ai-config-save
                                className="app-primary-button app-touch-target shrink-0"
                            >
                                <KeyIcon className="h-3.5 w-3.5" />
                                {pending === 'config' ? 'Saving…' : 'Save key'}
                            </button>
                        </form>
                    )}
                    <p className="text-xs leading-5 text-zinc-400">
                        Get a key at <a className="text-blue-400 hover:underline" href="https://openrouter.ai/keys" target="_blank" rel="noopener noreferrer">openrouter.ai/keys</a>, then save it here. Saving a new key replaces the old one; the stored
                        value is never displayed again.
                    </p>
                </section>
            )}

            {/* -------------------------- conversation workspace ------------------------- */}
            <div className="app-panel overflow-hidden grid lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
                {/* ------------------------------ threads pane ------------------------------ */}
                <aside style={{ backgroundColor: '#0d0d0f' }} className="flex min-w-0 flex-col border-b border-zinc-800" data-ai-sidebar>
                    <div className="space-y-2 border-b border-zinc-800 p-3">
                        <div className="flex items-center justify-between gap-2">
                            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Conversations</p>
                            <span className="text-xs tabular-nums text-zinc-400" data-ai-thread-count>
                                {listState === 'ready' ? threads.length : ''}
                            </span>
                        </div>
                        <label htmlFor="ai-model" className="sr-only">Model</label>
                        <select
                            id="ai-model"
                            value={modelChoice}
                            onChange={event => setModelChoice(event.target.value)}
                            disabled={busy}
                            data-requires-write
                            data-ai-model
                            className="app-control app-touch-target w-full px-2 text-xs"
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
                                    disabled={busy}
                            aria-invalid={customModel.length > 0 && !customModelValid}
                                    data-requires-write
                                    data-ai-custom-model
                                    className="app-control app-touch-target w-full px-2 font-mono text-xs"
                                />
                                {customModel.trim().length > 0 && !customModelValid && (
                                    <p className="text-xs leading-4 text-red-400">
                                        Use an OpenRouter id such as <code className="font-mono">vendor/model</code>.
                                    </p>
                                )}
                            </>
                        )}
                        <button
                            type="button"
                            onClick={() => { void createThread(); }}
                            disabled={busy || (modelChoice === CUSTOM_MODEL && !customModelValid)}
                            data-requires-write
                            data-ai-new-thread
                            data-ai-new-model={configuredModel}
                            className="app-primary-button app-touch-target w-full"
                        >
                            <PlusIcon className="h-3.5 w-3.5" />
                            {pending === 'create' ? 'Creating…' : 'New conversation'}
                        </button>
                    </div>

                    <div className="min-h-0 max-h-[26rem] flex-1 overflow-y-auto p-2">
                        {listState === 'loading' && threads.length === 0 ? (
                            <p role="status" className="px-2 py-6 text-center text-xs leading-5 text-zinc-400" data-ai-threads-loading>
                                Loading conversations…
                            </p>
                        ) : listState === 'error' ? (
                            <button type="button" className="app-secondary-button app-touch-target" onClick={() => { setError(null); void loadThreads(); }}>Retry conversations</button>
                        ) : threads.length === 0 ? (
                            <p className="app-empty-state p-3" data-ai-threads-empty>
                                <span className="text-zinc-400">No conversations yet.<span data-requires-write> Choose a model to start one or import legacy conversations.</span></span>
                            </p>
                        ) : (
                            <ul className="flex flex-col gap-0.5" data-ai-thread-list>
                                {threads.map(thread => {
                                    const active = thread.id === selectedId;
                                    return (
                                        <li
                                            key={thread.id}
                                            data-ai-thread-id={thread.id}
                                            data-ai-thread-active={active ? 'true' : 'false'}
                                            className={`flex items-center gap-1 rounded-lg px-2 py-1 transition-colors ${
                                                active ? 'bg-zinc-800 text-white' : 'hover:bg-zinc-900'
                                            }`}
                                        >
                                            <button
                                                type="button"
                                                disabled={busy}
                                                onClick={() => selectThread(thread.id)}
                                                aria-current={active ? 'true' : undefined}
                                                className="app-touch-target min-w-0 flex-1 text-left"
                                            >
                                                <span className={`block truncate text-xs font-medium ${active ? 'text-white' : 'text-zinc-200'}`}>
                                                    {thread.title}
                                                </span>
                                                <span className="mt-0.5 block truncate text-xs text-zinc-400">
                                                    {modelLabel(thread.model)}{thread.updated_at ? ` · ${shortWhen(thread.updated_at)}` : ''}
                                                </span>
                                            </button>
                                            <button
                                                type="button"
                                                disabled={busy}
                                                onClick={() => {
                                                    setConfirmDeleteId(thread.id);
                                                    if (!active) void openThread(thread.id);
                                                }}
                                                aria-label={`Delete conversation ${thread.title}`}
                                                data-requires-write
                                                data-ai-thread-delete={thread.id}
                                                className="app-touch-target shrink-0 rounded-md px-3 text-zinc-400 transition hover:bg-zinc-800"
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

                {/* ---------------------------- conversation pane --------------------------- */}
                <section className="flex min-h-[30rem] min-w-0 flex-col" data-ai-chat>
                    {activeThread ? (
                        <header className="flex flex-wrap items-start justify-between gap-2 border-b border-zinc-800 px-4 py-3">
                            <div className="min-w-0">
                                <h3 className="text-base font-semibold text-white" data-ai-thread-title>
                                    {activeThread.title}
                                </h3>
                                <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-zinc-400">
                                    <span className="inline-flex items-center rounded-full border border-violet-900 bg-violet-950/40 px-1.5 py-0.5 text-xs font-bold uppercase tracking-wide text-violet-300">
                                        {modelLabel(activeThread.model)}
                                    </span>
                                    <span>{messages.length} message{messages.length === 1 ? '' : 's'}</span>
                                </p>
                            </div>
                            <div onKeyDown={event => { if (event.key === 'Escape' && !busy) setConfirmDeleteId(null); }} className="flex flex-wrap items-center gap-1.5">
                                {confirmDeleteId === activeThread.id ? (
                                    <>
                                        <span className="text-xs text-red-400">Delete this conversation?</span>
                                        <button
                                            type="button"
                                            onClick={() => { void removeThread(activeThread.id); }}
                                            disabled={busy}
                                            data-requires-write
                                            data-ai-delete-confirm={activeThread.id}
                                            className="app-danger-button app-touch-target"
                                        >
                                            <TrashIcon className="h-3.5 w-3.5" />
                                            {pending === `delete:${activeThread.id}` ? 'Deleting…' : 'Delete'}
                                        </button>
                                        <button
                                            type="button"
                                            autoFocus
                                            disabled={pending !== null}
                                            onClick={() => setConfirmDeleteId(null)}
                                            data-ai-delete-cancel
                                            className="app-secondary-button app-touch-target"
                                        >
                                            Cancel
                                        </button>
                                    </>
                                ) : (
                                    <>
                                        <button
                                            type="button"
                                            onClick={() => { void openThread(activeThread.id); }}
                                            disabled={busy}
                                            data-ai-refresh
                                            className="app-secondary-button app-touch-target"
                                            title="Reload this conversation"
                                        >
                                            <RefreshIcon className="h-3.5 w-3.5" />
                                            Reload
                                        </button>
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => setConfirmDeleteId(activeThread.id)}
                                            data-requires-write
                                            data-ai-delete={activeThread.id}
                                            className="app-danger-button app-touch-target"
                                        >
                                            <TrashIcon className="h-3.5 w-3.5" />
                                            Delete
                                        </button>
                                    </>
                                )}
                            </div>
                        </header>
                    ) : (
                        <header className="flex items-center gap-2 border-b border-zinc-800 px-4 py-3">
                            <ChatIcon className="h-4 w-4 text-zinc-400" />
                            <h3 className="text-base font-semibold text-zinc-100">No conversation selected</h3>
                        </header>
                    )}

                    <div role="log" aria-label="Conversation messages" tabIndex={0} style={{ height: 'clamp(18rem, 48vh, 36rem)' }} className="flex shrink-0 flex-col gap-3 overflow-y-auto p-4" data-ai-transcript>
                        {threadLoading ? (
                            <p role="status" className="text-xs leading-5 text-zinc-400" data-ai-thread-loading>Loading conversation…</p>
                        ) : !activeThread ? (
                            <p className="max-w-md text-sm leading-6 text-zinc-400" data-ai-chat-empty>
                                Select a conversation to view its messages.
                            </p>
                        ) : messages.length === 0 ? (
                            <p className="max-w-md text-sm leading-6 text-zinc-400" data-ai-transcript-empty>
                                This conversation is empty.<span data-requires-write> Write the first message below.</span>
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
                                        {!mine && (
                                            <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                                                Sidecar AI
                                            </span>
                                        )}
                                        <div
                                            className={`max-w-[85%] whitespace-pre-wrap text-sm ${
                                                mine
                                                    ? 'rounded-2xl rounded-br-md bg-blue-600/90 px-3.5 py-2 text-white'
                                                    : 'rounded-2xl rounded-tl-md border border-zinc-800 bg-zinc-900/70 px-3.5 py-2.5 text-zinc-100'
                                            } ${message.local ? 'opacity-70' : ''}`}
                                        >
                                            {message.content}
                                        </div>
                                        <span className="text-xs text-zinc-400">
                                            {message.local ? 'Sending…' : when(message.created_at)}
                                        </span>
                                    </div>
                                );
                            })
                        )}
                        {pending === 'send' && (
                            <div className="flex items-center gap-2 text-xs text-zinc-400" data-ai-thinking>
                                <span className="h-2 w-2 animate-pulse rounded-full bg-blue-500" />
                                Sidecar AI is thinking…
                            </div>
                        )}
                        <div ref={transcriptEndRef} />
                    </div>

                    <div data-requires-write className="border-t border-zinc-800 p-3" data-ai-composer>
                        <div className="flex flex-col gap-2">
                            <label htmlFor="ai-composer-input" className="sr-only">Message Sidecar AI</label>
                            <textarea
                                id="ai-composer-input"
                                ref={composerRef}
                                value={draft}
                                onChange={event => {
                                    const value = event.target.value;
                                    if (activeThread) drafts.current.set(activeThread.id, value);
                                    setDraft(value);
                                }}
                                onKeyDown={event => {
                                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                                        event.preventDefault();
                                        void sendMessage();
                                    }
                                }}
                                rows={3}
                                maxLength={MAX_PROMPT}
                                spellCheck
                                disabled={!activeThread}
                                readOnly={busy}
                                placeholder={activeThread ? 'Ask Sidecar AI anything…' : 'Select a conversation first'}
                                data-requires-write
                                data-ai-composer-input
                                className="app-control min-h-[5rem] w-full resize-y px-3 py-2 text-sm"
                            />
                            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                                <p className="text-xs leading-4 text-zinc-400">
                                    Enter sends · Shift+Enter adds a line · {activeThread ? modelLabel(activeThread.model) : 'no model yet'}
                                </p>
                                <button
                                    type="button"
                                    onClick={() => { void sendMessage(); }}
                                    disabled={!activeThread || busy || draft.trim().length === 0}
                                    data-requires-write
                                    data-ai-send
                                    className="app-primary-button app-touch-target shrink-0"
                                >
                                    <SendIcon className="h-3.5 w-3.5" />
                                    {pending === 'send' ? 'Sending…' : 'Send'}
                                </button>
                            </div>
                        </div>
                    </div>
                </section>
            </div>

        </div>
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
        <section style={{ overflowWrap: 'anywhere' }} className="app-panel flex h-full min-w-0 flex-col gap-2 p-4" data-plugin-extension="ai-summary">
            <header className="flex flex-col gap-0.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400 flex items-center gap-1.5">
                    <SparklesIcon className="h-3.5 w-3.5" />
                    Sidecar AI
                </p>
                <h3 className="text-base font-semibold">AI conversations</h3>
            </header>
            {failed ? (
                <p role="alert" className="text-sm leading-5 text-zinc-400">Sidecar AI is unavailable right now.</p>
            ) : count === null ? (
                <p role="status" className="text-sm leading-5 text-zinc-400" data-ai-summary-loading>Loading…</p>
            ) : (
                <>
                    <p className="text-sm leading-5 text-zinc-400" data-ai-summary-count={count}>
                        {count === 1 ? '1 conversation' : `${count} conversations`} for {who}.
                    </p>
                    {threads.length > 0 ? (
                        <ul className="flex flex-col gap-1" data-ai-summary-list>
                            {threads.map(thread => (
                                <li key={thread.id} className="flex min-w-0 items-baseline gap-1.5">
                                    <span title={thread.title} className="truncate text-xs text-zinc-700 dark:text-zinc-300">• {thread.title}</span>
                                    <span className="ml-auto shrink-0 text-xs text-zinc-400">
                                        {thread.updated_at ? shortWhen(thread.updated_at) : ''}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="text-sm leading-5 text-zinc-400" data-ai-summary-empty>No conversations yet.</p>
                    )}
                </>
            )}
            <a
                href={PAGE_HREF}
                className="mt-auto app-touch-target inline-flex items-center text-sm font-medium text-blue-400 underline-offset-2 hover:underline dark:text-blue-400"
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
