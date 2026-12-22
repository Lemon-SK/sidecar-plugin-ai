/**
 * "Sidecar AI" 2.0 — CLIENT HALF (`index.tsx`) of a standalone SDK 1.2 runtime plugin.
 *
 * Bundled to `dist/client.mjs` at install time and imported in the browser from
 * `/api/plugins/plugin.ai/assets/client.mjs`. The installer rewrites `react` and `react/jsx-runtime` to shims, so these
 * components share the host's single React instance — but the bundle may import ONLY `react`: no app modules, no
 * `node:*`, no npm packages, no CSS and no image imports (so every icon is inline SVG). NO character art or personal
 * character is bundled: characters are installed at runtime by an administrator and their images are served by this
 * plugin's own `GET agents/:id/assets/:slot` route; with none installed a generic "Assistant" sparkle badge is shown.
 *
 * Three contributions:
 *  - `overlays`: the global floating companion (`ai-overlay`), mounted once by the host for every signed-in user;
 *  - `pages`: the full workspace at `/p/plugin.ai`;
 *  - `dashboardWidgets`: a compact "recent conversations" card.
 *
 * Tailwind v4 does not scan this repository, so layout and colours are inline styles; only the host's own `app-*`
 * component classes (`app-panel`, `app-primary-button`, `app-secondary-button`, `app-danger-button`) are reused.
 *
 * Every data call is a same-origin `fetch` against `/api/p/plugin.ai/...` — this plugin's own `server.ts`, behind the
 * host's permission gate. No key or signing secret ever reaches this file.
 */
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, Dispatch, DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode, SetStateAction } from 'react';

/* -------------------------------------------------------------------------- */
/* Characters (dynamic: stored by the plugin server, none are bundled)        */
/* -------------------------------------------------------------------------- */

type AgentId = string;
type AvatarState = 'idle' | 'thinking' | 'working' | 'success' | 'warning' | 'excited' | 'sleepy' | 'offline';

type SpriteConfig = { frames: number; fps: number; pingpongStates: string[] };

/** One installed character as `GET agents` returns it (`systemPrompt` only for administrators). */
type AgentInfo = {
    id: AgentId;
    displayName: string;
    role: string;
    tagline: string;
    description: string;
    accentColor: string;
    greeting: string;
    suggestedPrompts: string[];
    spriteConfig: SpriteConfig;
    enabled: boolean;
    sortOrder: number;
    availableAssets: string[];
    assetsUpdatedAt: string | null;
    /** Optional per-character model id; `null` = use the default model. */
    model: string | null;
    systemPrompt?: string;
};

const FALLBACK_ID = 'assistant';
const DEFAULT_SPRITE: SpriteConfig = { frames: 9, fps: 9, pingpongStates: ['sleepy'] };

/** The one generic character shown when no custom character is installed: a sparkle badge, no artwork. */
const FALLBACK_AGENT: AgentInfo = {
    id: FALLBACK_ID,
    displayName: 'Assistant',
    role: 'General AI Assistant',
    tagline: 'Ready to help with tickets, docs, and daily IT work',
    description: '',
    accentColor: '#3b82f6',
    greeting: 'How can I help today?',
    suggestedPrompts: ['Summarize an issue and suggest next steps', 'Draft a troubleshooting checklist', 'Help me write a clear status update'],
    spriteConfig: DEFAULT_SPRITE,
    enabled: true,
    sortOrder: 0,
    availableAssets: [],
    assetsUpdatedAt: null,
    model: null,
    systemPrompt: 'You are a helpful, concise IT assistant.',
};

const AGENT_SLUG = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
/** A usable model id (<= 100 chars) or `null`. */
const modelOf = (value: unknown): string | null => {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    return trimmed.length > 0 && trimmed.length <= 100 && MODEL_ID.test(trimmed) ? trimmed : null;
};
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const ASSET_SLOTS = ['avatar', 'portrait', 'idle', 'thinking', 'working', 'success', 'warning', 'excited', 'offline'] as const;
type AssetSlot = (typeof ASSET_SLOTS)[number];
const STRIP_SLOTS: readonly AvatarState[] = ['idle', 'thinking', 'working', 'success', 'warning', 'excited', 'offline'];
const SPRITE_STATES: readonly string[] = ['idle', 'thinking', 'working', 'success', 'warning', 'excited', 'sleepy', 'offline'];

const agentIdOf = (value: unknown): AgentId => (typeof value === 'string' && AGENT_SLUG.test(value) ? value : FALLBACK_ID);

const parseAgent = (value: unknown): AgentInfo | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || !AGENT_SLUG.test(value.id)) return null;
    const sprite = isRecord(value.spriteConfig) ? value.spriteConfig : {};
    const frames = Number(sprite.frames);
    const fps = Number(sprite.fps);
    const strings = (input: unknown): string[] => (Array.isArray(input) ? input.filter((item): item is string => typeof item === 'string') : []);
    return {
        id: value.id,
        displayName: str(value.displayName).trim() || value.id,
        role: str(value.role),
        tagline: str(value.tagline),
        description: str(value.description),
        accentColor: typeof value.accentColor === 'string' && HEX_COLOR.test(value.accentColor) ? value.accentColor : FALLBACK_AGENT.accentColor,
        greeting: str(value.greeting),
        suggestedPrompts: strings(value.suggestedPrompts),
        spriteConfig: {
            frames: Number.isInteger(frames) && frames >= 1 && frames <= 64 ? frames : DEFAULT_SPRITE.frames,
            fps: Number.isFinite(fps) && fps >= 1 && fps <= 60 ? fps : DEFAULT_SPRITE.fps,
            pingpongStates: Array.isArray(sprite.pingpongStates) ? strings(sprite.pingpongStates) : DEFAULT_SPRITE.pingpongStates,
        },
        enabled: value.enabled !== false,
        sortOrder: Number.isFinite(Number(value.sortOrder)) ? Number(value.sortOrder) : 0,
        availableAssets: strings(value.availableAssets).filter(slot => (ASSET_SLOTS as readonly string[]).includes(slot)),
        assetsUpdatedAt: typeof value.assetsUpdatedAt === 'string' ? value.assetsUpdatedAt : null,
        model: modelOf(value.model),
        ...(typeof value.systemPrompt === 'string' ? { systemPrompt: value.systemPrompt } : {}),
    };
};

const parseAgentList = (body: unknown): AgentInfo[] =>
    isRecord(body) && Array.isArray(body.items) ? body.items.map(parseAgent).filter((item): item is AgentInfo => item !== null) : [];

/** The enabled characters in display order, or the single generic assistant when none is installed. */
const rosterOf = (all: readonly AgentInfo[]): AgentInfo[] => {
    const enabled = all.filter(item => item.enabled);
    return enabled.length > 0 ? enabled : [FALLBACK_AGENT];
};

/** The character to show for an id: the roster first, then any installed one, else the generic assistant (like the server). */
const pickAgent = (roster: readonly AgentInfo[], all: readonly AgentInfo[], id: unknown): AgentInfo =>
    roster.find(item => item.id === id) ?? all.find(item => item.id === id) ?? FALLBACK_AGENT;

/** What the UI should preselect: the remembered character if it still exists, else the first of the roster. */
const activeAgent = (roster: readonly AgentInfo[], id: unknown): AgentInfo => roster.find(item => item.id === id) ?? roster[0] ?? FALLBACK_AGENT;

/* -------------------------------------------------------------------------- */
/* Animated avatar (sprite strips, static avatar, or a generated monogram)    */
/* -------------------------------------------------------------------------- */

const DEFAULT_API_BASE = '/api/p/plugin.ai';
const PAGE_HREF = '/p/plugin.ai';
const enc = encodeURIComponent;

const assetUrl = (agent: AgentInfo, slot: string): string =>
    `/api/p/plugin.ai/agents/${enc(agent.id)}/assets/${slot}?v=${enc(agent.assetsUpdatedAt ?? '')}`;

/** `sleepy` has no strip of its own: it plays the `offline` strip. */
const stripSlot = (state: AvatarState): string => (state === 'sleepy' ? 'offline' : state);

const sequenceFor = (frames: number, pingPong: boolean): number[] => {
    const forward = Array.from({ length: frames }, (_, index) => index);
    // 0..n-1 then n-2..1: the loop restarts on 0 without repeating either end frame.
    return pingPong && frames > 2 ? [...forward, ...forward.slice(1, -1).reverse()] : forward;
};

const useReducedMotion = (): boolean => {
    const [reduced, setReduced] = useState(() =>
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    useEffect(() => {
        if (typeof window.matchMedia !== 'function') return undefined;
        const query = window.matchMedia('(prefers-reduced-motion: reduce)');
        const update = () => setReduced(query.matches);
        query.addEventListener?.('change', update);
        return () => query.removeEventListener?.('change', update);
    }, []);
    return reduced;
};

const SPARKLE_PATH = 'M12 2.5l1.9 5.6 5.6 1.9-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.9L12 2.5zM18.5 15l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2z';

const monogramOf = (name: string): string => {
    const words = name.trim().split(/\s+/).filter(Boolean);
    const letters = words.length > 1 ? `${words[0][0]}${words[1][0]}` : (words[0] ?? '?').slice(0, 2);
    return letters.toUpperCase();
};

/** A crisp accent-coloured badge for a character without images (a sparkle for the built-in generic assistant). */
const Monogram = ({ agent, size, pulse, style, label }: { agent: AgentInfo; size: number; pulse: boolean; style?: CSSProperties; label: string }) => (
    <div
        role="img"
        aria-label={label}
        className={pulse ? 'sai-pulse' : undefined}
        style={{
            width: size, height: size, flexShrink: 0, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: `radial-gradient(circle at 30% 25%, ${agent.accentColor}, ${agent.accentColor}b3)`, color: '#fff', fontWeight: 700,
            fontSize: Math.max(10, Math.round(size * 0.38)), letterSpacing: '.02em', boxShadow: `0 0 0 2px ${agent.accentColor}55`, userSelect: 'none', ...style,
        }}
    >
        {agent.id === FALLBACK_ID && agent.availableAssets.length === 0
            ? <svg width={Math.round(size * 0.56)} height={Math.round(size * 0.56)} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={SPARKLE_PATH} /></svg>
            : monogramOf(agent.displayName)}
    </div>
);

// Share decoded art across surfaces. Versioned URLs invalidate edits, and the
// bounded cache drops older characters as the user moves through the roster.
const artCache = new Map<string, Promise<HTMLImageElement | null>>();
const loadArt = (url: string) => {
    const cached = artCache.get(url);
    if (cached) return cached;
    const ready = new Promise<HTMLImageElement | null>(resolve => {
        const image = new Image();
        image.onload = async () => {
            try { await image.decode?.(); } catch { /* A loaded image can still be painted. */ }
            resolve(image);
        };
        image.onerror = () => resolve(null);
        image.src = url;
    });
    if (artCache.size >= 48) artCache.delete(artCache.keys().next().value!);
    artCache.set(url, ready);
    void ready.then(image => {
        if (!image && artCache.get(url) === ready) artCache.delete(url);
    });
    return ready;
};

type AvatarProps = {
    agent: AgentInfo; state?: AvatarState; size?: number; label?: string; style?: CSSProperties;
    preload?: boolean; previews?: Record<string, string>; previewOffline?: boolean;
};
type LoadedArt = { id: string; image: HTMLImageElement; strip: boolean };

export const AgentAvatar = ({ agent, state = 'idle', size = 64, label, style, preload, previews, previewOffline }: AvatarProps) => {
    const reduced = useReducedMotion();
    const [loaded, setLoaded] = useState<LoadedArt | null>(null);
    const art = loaded?.id === agent.id ? loaded : null;
    const { frames, fps, pingpongStates } = agent.spriteConfig;
    const pingPong = pingpongStates.includes(state);
    const still = reduced || (state === 'offline' && !previewOffline);
    const busy = state === 'thinking' || state === 'working';
    const sheet = useRef<HTMLCanvasElement | null>(null);
    const { id, assetsUpdatedAt, availableAssets } = agent;
    const slots = availableAssets.join(',');

    useEffect(() => {
        let cancelled = false;
        const urls = new Map(availableAssets.map(slot => [slot, previews?.[slot] ?? assetUrl(agent, slot)]));
        const select = async () => {
            for (const slot of new Set([stripSlot(state), 'idle', 'avatar', 'portrait'])) {
                const url = urls.get(slot);
                if (!url) continue;
                const image = await loadArt(url);
                if (cancelled) return;
                if (image) {
                    setLoaded({ id, image, strip: slot !== 'avatar' && slot !== 'portrait' });
                    return;
                }
            }
            setLoaded(null);
        };
        // Keep the previous frame mounted until the replacement has decoded.
        void select();
        if (preload) urls.forEach(url => void loadArt(url));
        return () => { cancelled = true; };
    }, [id, assetsUpdatedAt, slots, state, previews, preload]);

    const name = label ?? `${agent.displayName}, ${state}`;
    const count = art?.strip ? frames : 1;
    // Draw from the decoded image itself, including on hosts that disable HTTP caching.
    // Fit a complete cell into the stage at display resolution, preserving its aspect ratio.
    const draw = useCallback((frame: number) => {
        const canvas = sheet.current;
        const context = canvas?.getContext('2d');
        if (!canvas || !context || !art) return;
        const { image } = art;
        const width = image.naturalWidth / count;
        const height = image.naturalHeight;
        const scale = canvas.width / Math.max(width, height);
        const w = Math.round(width * scale);
        const h = Math.round(height * scale);
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.imageSmoothingQuality = 'high';
        context.drawImage(image, frame * width, 0, width, height,
            Math.round((canvas.width - w) / 2), Math.round((canvas.height - h) / 2), w, h);
    }, [art, count]);

    // Callback refs run before paint so a newly mounted canvas never shows an empty frame.
    const mount = useCallback((canvas: HTMLCanvasElement | null) => {
        sheet.current = canvas;
        if (!canvas) return;
        canvas.width = canvas.height = Math.round(size * (window.devicePixelRatio || 1));
        draw(0);
    }, [draw, size]);

    useEffect(() => {
        draw(0);
        if (!art?.strip || frames < 2 || still) return;
        const sequence = sequenceFor(frames, pingPong);
        let tick = 0;
        const timer = window.setInterval(() => {
            tick = (tick + 1) % sequence.length;
            draw(sequence[tick]);
        }, 1000 / fps);
        return () => window.clearInterval(timer);
    }, [art, draw, frames, fps, pingPong, still]);

    const accent = agent.accentColor;
    return (
        <div className="sai-stage" style={{
            position: 'relative', isolation: 'isolate', display: 'grid', placeItems: 'center', flexShrink: 0,
            width: size, height: size, ...(state === 'offline' ? { opacity: .62, filter: 'grayscale(.8)' } : {}), ...style,
        }}>
            <span aria-hidden="true" className={busy ? 'sai-halo' : undefined} style={{
                position: 'absolute', inset: '-12%', zIndex: -1, pointerEvents: 'none',
                background: `radial-gradient(circle, ${accent}${busy ? '66' : '35'}, transparent 70%)`,
            }} />
            {state === 'success' && <span aria-hidden="true" className="sai-ring" style={{ position: 'absolute', inset: 0, borderRadius: '50%', border: `2px solid ${accent}`, zIndex: -1 }} />}
            {art ? (
                <canvas ref={mount} role="img" aria-label={name} className={busy ? 'sai-breathe' : undefined}
                    style={{ width: size, height: size, display: 'block' }} />
            ) : <Monogram agent={agent} size={size} label={name} pulse={busy && !reduced} />}
        </div>
    );
};

/** A static face (no animation): cheap enough for every message bubble and list row. */
const AgentFace = ({ agent, size = 28 }: { agent: AgentInfo; size?: number }) => {
    const [broken, setBroken] = useState(false);
    const slot = agent.availableAssets.includes('avatar') ? 'avatar' : agent.availableAssets.includes('portrait') ? 'portrait' : null;
    useEffect(() => setBroken(false), [agent.id, agent.assetsUpdatedAt]);
    if (!slot || broken) return <Monogram agent={agent} size={size} pulse={false} label={agent.displayName} style={{ border: `2px solid ${agent.accentColor}`, boxShadow: 'none' }} />;
    return (
        <img
            src={assetUrl(agent, slot)}
            alt=""
            aria-hidden="true"
            width={size}
            height={size}
            onError={() => setBroken(true)}
            style={{ width: size, height: size, flexShrink: 0, borderRadius: '50%', objectFit: 'cover', border: `2px solid ${agent.accentColor}` }}
        />
    );
};

/* -------------------------------------------------------------------------- */
/* Shapes, API helpers and copy                                               */
/* -------------------------------------------------------------------------- */

type Thread = {
    id: string;
    title: string;
    model: string;
    status: 'active' | 'archived';
    agent_id: AgentId;
    active_run_id: string | null;
    last_event_seq: number;
    created_at: string;
    updated_at: string;
    /** Delegation (v2.1): a child thread points at the conversation that delegated to it. */
    parent_thread_id: string | null;
    delegated_by_agent_id: AgentId | null;
    delegation_status: DelegationStatus | null;
    delegation_progress: number;
    delegation_summary: string | null;
    /** Custom user group (v2.2): `null` means ungrouped. */
    group_id: string | null;
    /** Per-thread explicit opt-in to the persistent sandbox workspace (v2.5). */
    sandbox_enabled: boolean;
};

type SandboxStatus = 'off' | 'creating' | 'running' | 'stopped' | 'deleting' | 'error';

const SANDBOX_STATUSES: readonly string[] = ['off', 'creating', 'running', 'stopped', 'deleting', 'error'];
const sandboxStatusOf = (value: unknown): SandboxStatus =>
    typeof value === 'string' && SANDBOX_STATUSES.includes(value) ? (value as SandboxStatus) : 'off';

type SandboxState = {
    status: SandboxStatus;
    diskBytes: number;
    diskLimitBytes: number | null;
    expiresAt: string | null;
    lastUsedAt: string | null;
};

type SandboxFileEntry = {
    path: string;
    size: number;
    isDir: boolean;
    mtime: string;
};

type SandboxFileListing = {
    files: SandboxFileEntry[];
    diskBytes: number;
    diskLimitBytes: number | null;
};

type SandboxGeneratedFile = string | { path: string; size?: number };

type ParsedSandboxEvent = {
    type: 'tool.started' | 'tool.completed';
    callId: string;
    tool: string;
    seq?: number;
    title?: string;
    command?: string;
    status?: string;
    exitCode?: number;
    durationMs?: number;
    stdout?: string;
    stderr?: string;
    generatedFiles?: string[];
    path?: string;
    summary?: string;
};

type SandboxCommand = {
    key: string;
    callId: string;
    tool: string;
    command: string;
    running: boolean;
    status: string | null;
    exitCode: number | null;
    durationMs: number | null;
    stdout: string;
    stderr: string;
    generatedFiles: string[];
    title: string;
};

type ThreadGroup = {
    id: string;
    name: string;
    sort_order: number;
    created_at: string;
    updated_at: string;
};

type DelegationStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
const DELEGATION_STATUSES: readonly string[] = ['queued', 'running', 'completed', 'failed', 'cancelled'];
const delegationStatusOf = (value: unknown): DelegationStatus | null =>
    typeof value === 'string' && DELEGATION_STATUSES.includes(value) ? (value as DelegationStatus) : null;

/** One delegated task as the UI shows it: a persisted child thread, overlaid with live `delegation.*` events of the run. */
type DelegationItem = {
    key: string;
    childThreadId: string | null;
    agentId: AgentId;
    delegatedBy: AgentId | null;
    title: string;
    model: string | null;
    status: DelegationStatus;
    progress: number;
    summary: string;
    createdAt?: string;
};

type ParentInfo = { id: string; title: string; agent_id: AgentId };

type Message = {
    id: string;
    thread_id: string;
    role: 'user' | 'assistant';
    content: string;
    agent_id: AgentId | null;
    created_at: string;
    local?: boolean;
};

type Mode = 'sidecar_ai' | 'openrouter' | 'unconfigured';
type Status = {
    mode: Mode;
    backend: { ready: boolean; defaultModel: string | null; allowedModels: string[] } | null;
    sandboxAvailable: boolean;
    openrouter: { configured: boolean; model: string };
};

type ConfigView = {
    backendMode: Mode;
    hasSidecarAiSecret: boolean;
    hasOpenRouterKey: boolean;
    sidecarAiBaseUrl: string | null;
    sidecarAiKeyId: string | null;
    model: string | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const safeBase = (apiBase: unknown): string =>
    typeof apiBase === 'string' && apiBase.startsWith('/api/p/') ? apiBase.replace(/\/+$/, '') : DEFAULT_API_BASE;

type ApiResult = { ok: boolean; status: number; body: unknown };

/** Same-origin JSON call; the session cookie is what authorises the request. Never throws. */
const api = async (url: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<ApiResult> => {
    try {
        const response = await fetch(url, {
            method: init?.method ?? 'GET',
            ...(init?.signal ? { signal: init.signal } : {}),
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { accept: 'application/json', ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}) },
            ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        });
        const body: unknown = await response.json().catch(() => null);
        return { ok: response.ok, status: response.status, body };
    } catch {
        return { ok: false, status: 0, body: null };
    }
};

const errorCode = (result: ApiResult): string =>
    isRecord(result.body) && typeof result.body.error === 'string' ? result.body.error : result.status === 0 ? 'unavailable' : 'unavailable';

const ERROR_COPY: Record<string, string> = {
    unavailable: 'Sidecar AI is unavailable right now. Try again in a moment.',
    unauthenticated: 'Sign in again to use Sidecar AI.',
    forbidden: 'Only an administrator can change these settings.',
    invalid_request: 'That request was not valid. Check the values and try again.',
    not_found: 'That item no longer exists.',
    ai_not_configured: 'Sidecar AI is not configured yet. An administrator can add a backend or an OpenRouter key in Settings.',
    ai_upstream_error: 'The AI provider did not answer. Try again.',
    ai_empty_response: 'The AI returned an empty answer. Try again.',
    backend_auth_failed: 'The Sidecar AI backend rejected this plugin’s credentials.',
    rate_limited: 'Too many requests. Wait a moment and retry.',
    run_in_progress: 'A reply is still being written for this conversation.',
    ai_run_failed: 'The run failed. Try sending your message again.',
    run_not_found: 'The run was lost. Send your message again.',
    legacy_unavailable: 'Legacy conversations could not be read.',
    unsupported_media_type: 'Only PNG, JPEG or WebP images are accepted.',
    payload_too_large: 'That image is larger than 2.5 MB.',
    limit_reached: 'The maximum number of characters is installed.',
    model_not_allowed: 'That model is not allowed by the Sidecar AI backend. Pick one from the list or use the default.',
    model_invalid: 'That model id is not valid. Check the spelling (for example anthropic/claude-sonnet-4).',
    model_catalog_unavailable: 'The Sidecar AI backend could not load its model list right now. Try again, or enter a model id by hand.',
};
const errorCopy = (code: string): string => ERROR_COPY[code] ?? 'The request failed. Try again.';

const str = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);

const parseThread = (value: unknown): Thread | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0) return null;
    return {
        id: value.id,
        title: str(value.title).trim() || 'New conversation',
        model: str(value.model),
        status: value.status === 'archived' ? 'archived' : 'active',
        agent_id: agentIdOf(value.agent_id),
        active_run_id: typeof value.active_run_id === 'string' && value.active_run_id.length > 0 ? value.active_run_id : null,
        last_event_seq: Number.isFinite(Number(value.last_event_seq)) ? Number(value.last_event_seq) : 0,
        created_at: str(value.created_at),
        updated_at: str(value.updated_at),
        parent_thread_id: typeof value.parent_thread_id === 'string' && value.parent_thread_id.length > 0 ? value.parent_thread_id : null,
        delegated_by_agent_id: typeof value.delegated_by_agent_id === 'string' ? agentIdOf(value.delegated_by_agent_id) : null,
        delegation_status: delegationStatusOf(value.delegation_status),
        delegation_progress: Number.isFinite(Number(value.delegation_progress)) ? Math.max(0, Math.min(100, Math.round(Number(value.delegation_progress)))) : 0,
        delegation_summary: typeof value.delegation_summary === 'string' && value.delegation_summary.length > 0 ? value.delegation_summary : null,
        group_id: typeof value.group_id === 'string' && value.group_id.length > 0 ? value.group_id : null,
        sandbox_enabled: value.sandbox_enabled === true,
    };
};

const parseGroup = (value: unknown): ThreadGroup | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0) return null;
    return {
        id: value.id,
        name: str(value.name).trim() || 'Group',
        sort_order: Number.isFinite(Number(value.sort_order)) ? Number(value.sort_order) : 0,
        created_at: str(value.created_at),
        updated_at: str(value.updated_at),
    };
};

const parseThreads = (value: unknown): Thread[] =>
    Array.isArray(value) ? value.map(parseThread).filter((item): item is Thread => item !== null) : [];

const parseParent = (value: unknown): ParentInfo | null =>
    isRecord(value) && typeof value.id === 'string' && value.id.length > 0
        ? { id: value.id, title: str(value.title).trim() || 'New conversation', agent_id: agentIdOf(value.agent_id) }
        : null;

const delegationFromThread = (child: Thread): DelegationItem => ({
    key: child.id,
    childThreadId: child.id,
    agentId: child.agent_id,
    delegatedBy: child.delegated_by_agent_id,
    title: child.title,
    model: child.model || null,
    status: child.delegation_status ?? 'queued',
    progress: child.delegation_status === 'completed' ? 100 : child.delegation_progress,
    summary: child.delegation_summary ?? '',
    createdAt: child.created_at,
});

/** Persisted children first (oldest first), live events overlay them by `childThreadId`; live-only entries trail. */
const mergeDelegations = (children: readonly Thread[], live: Readonly<Record<string, DelegationItem>>): DelegationItem[] => {
    const liveByChild = new Map<string, DelegationItem>();
    const liveOnly: DelegationItem[] = [];
    for (const item of Object.values(live)) {
        if (item.childThreadId) liveByChild.set(item.childThreadId, item);
    }
    // A persisted terminal state is never reopened by a stale live (non-terminal) overlay.
    const out = children.map(child => {
        const overlay = liveByChild.get(child.id);
        return overlay && !(isTerminalDelegation(child.delegation_status) && !isTerminalDelegation(overlay.status))
            ? { ...overlay, createdAt: overlay.createdAt ?? child.created_at }
            : delegationFromThread(child);
    });
    const known = new Set(children.map(child => child.id));
    for (const item of Object.values(live)) if (!item.childThreadId || !known.has(item.childThreadId)) liveOnly.push(item);
    return [...out, ...liveOnly];
};

const isTerminalDelegation = (status: DelegationStatus | null | undefined): boolean =>
    status === 'completed' || status === 'failed' || status === 'cancelled';

const delegationBadge = (status: DelegationStatus | null, progress: number): string =>
    status === 'running' ? `Running ${progress}%` : status === 'completed' ? 'Done' : status === 'failed' ? 'Failed' : status === 'cancelled' ? 'Cancelled' : status === 'queued' ? 'Queued' : '';

const delegationAvatarState = (status: DelegationStatus | null): AvatarState =>
    status === 'running' ? 'working' : status === 'completed' ? 'success' : status === 'failed' || status === 'cancelled' ? 'warning' : status === 'queued' ? 'thinking' : 'idle';

const threadHref = (id: string): string => `${PAGE_HREF}?thread=${enc(id)}`;
const threadFilesHref = (id: string): string => `${PAGE_HREF}?thread=${enc(id)}&files=1`;

const parseMessage = (value: unknown): Message | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.content !== 'string') return null;
    const role = value.role === 'assistant' ? 'assistant' : value.role === 'user' ? 'user' : null;
    if (!role) return null;
    return {
        id: value.id,
        thread_id: str(value.thread_id),
        role,
        content: value.content,
        agent_id: typeof value.agent_id === 'string' ? agentIdOf(value.agent_id) : null,
        created_at: str(value.created_at),
    };
};

const parseThreadList = (body: unknown): Thread[] =>
    isRecord(body) && Array.isArray(body.items) ? body.items.map(parseThread).filter((item): item is Thread => item !== null) : [];

const parseGroupList = (body: unknown): ThreadGroup[] => {
    const raw = Array.isArray(body)
        ? body
        : isRecord(body) && Array.isArray(body.items)
            ? body.items
            : isRecord(body) && Array.isArray(body.groups)
                ? body.groups
                : [];
    return raw.map(parseGroup).filter((item): item is ThreadGroup => item !== null);
};

const parseStatus = (body: unknown): Status | null => {
    if (!isRecord(body)) return null;
    const mode: Mode = body.mode === 'sidecar_ai' || body.mode === 'openrouter' ? body.mode : 'unconfigured';
    const backend = isRecord(body.backend)
        ? {
            ready: body.backend.ready === true,
            defaultModel: typeof body.backend.defaultModel === 'string' ? body.backend.defaultModel : null,
            allowedModels: Array.isArray(body.backend.allowedModels) ? body.backend.allowedModels.filter((item): item is string => typeof item === 'string') : [],
        }
        : null;
    const openrouter = isRecord(body.openrouter)
        ? { configured: body.openrouter.configured === true, model: str(body.openrouter.model) }
        : { configured: false, model: '' };
    return { mode, backend, sandboxAvailable: body.sandboxAvailable === true, openrouter };
};

const parseConfig = (body: unknown): ConfigView | null => {
    if (!isRecord(body) || typeof body.backendMode !== 'string') return null;
    return {
        backendMode: body.backendMode === 'sidecar_ai' || body.backendMode === 'openrouter' ? body.backendMode : 'unconfigured',
        hasSidecarAiSecret: body.hasSidecarAiSecret === true,
        hasOpenRouterKey: body.hasOpenRouterKey === true,
        sidecarAiBaseUrl: typeof body.sidecarAiBaseUrl === 'string' ? body.sidecarAiBaseUrl : null,
        sidecarAiKeyId: typeof body.sidecarAiKeyId === 'string' ? body.sidecarAiKeyId : null,
        model: typeof body.model === 'string' ? body.model : null,
    };
};

const nonNegativeNumber = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value);
    if (typeof value === 'string' && value.trim().length > 0) {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
    }
    return null;
};

const parseSandboxState = (body: unknown): SandboxState | null => {
    if (!isRecord(body)) return null;
    return {
        status: sandboxStatusOf(body.status),
        diskBytes: nonNegativeNumber(body.diskBytes) ?? 0,
        diskLimitBytes: nonNegativeNumber(body.diskLimitBytes),
        expiresAt: typeof body.expiresAt === 'string' && body.expiresAt.length > 0 ? body.expiresAt : null,
        lastUsedAt: typeof body.lastUsedAt === 'string' && body.lastUsedAt.length > 0 ? body.lastUsedAt : null,
    };
};

const parseSandboxFiles = (body: unknown): SandboxFileListing | null => {
    if (!isRecord(body)) return null;
    const files: SandboxFileEntry[] = [];
    if (Array.isArray(body.files)) {
        for (const item of body.files) {
            if (!isRecord(item) || typeof item.path !== 'string' || item.path.length === 0) continue;
            const mtimeRaw = item.mtime;
            files.push({
                path: item.path,
                size: nonNegativeNumber(item.size) ?? 0,
                isDir: item.isDir === true,
                mtime: typeof mtimeRaw === 'string' ? mtimeRaw : '',
            });
        }
    }
    return {
        files,
        diskBytes: nonNegativeNumber(body.diskBytes) ?? 0,
        diskLimitBytes: nonNegativeNumber(body.diskLimitBytes),
    };
};

const parseGeneratedFilePaths = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    for (const item of value) {
        const path = typeof item === 'string' ? item : isRecord(item) && typeof item.path === 'string' ? item.path : '';
        if (path.length > 0) out.push(path);
    }
    return out;
};

const parseSandboxEvent = (value: unknown): ParsedSandboxEvent | null => {
    if (!isRecord(value)) return null;
    const typeRaw = str(value.type) || str(value.event);
    if (typeRaw !== 'tool.started' && typeRaw !== 'tool.completed') return null;
    let tool = str(value.tool) || str(value.toolName) || str(value.name);
    if (!tool && typeRaw === 'tool.completed' && (value.command !== undefined || value.exitCode !== undefined || value.exit_code !== undefined || value.stdout !== undefined || value.stderr !== undefined || value.generatedFiles !== undefined)) {
        tool = 'sandbox_exec';
    }
    if (!tool || !tool.startsWith('sandbox_')) return null;
    const callId = str(value.callId) || str(value.call_id) || str(value.toolCallId)
        || `seq-${Number.isFinite(Number(value.seq)) ? Number(value.seq) : '0'}`;
    const out: ParsedSandboxEvent = { type: typeRaw, callId, tool };
    const seq = Number(value.seq);
    if (Number.isFinite(seq)) out.seq = Math.round(seq);
    const title = str(value.title);
    if (title) out.title = title;
    const command = str(value.command) || str(value.cmd);
    if (command) out.command = command;
    const status = str(value.status);
    if (status) out.status = status;
    const exitRaw = value.exitCode ?? value.exit_code;
    if (exitRaw !== undefined && exitRaw !== null && Number.isFinite(Number(exitRaw))) out.exitCode = Math.trunc(Number(exitRaw));
    const durationRaw = value.durationMs ?? value.duration_ms;
    if (durationRaw !== undefined && durationRaw !== null && Number.isFinite(Number(durationRaw)) && Number(durationRaw) >= 0) out.durationMs = Math.round(Number(durationRaw));
    if (typeof value.stdout === 'string') out.stdout = value.stdout;
    if (typeof value.stderr === 'string') out.stderr = value.stderr;
    const generatedFiles = parseGeneratedFilePaths(value.generatedFiles ?? value.generated_files);
    if (generatedFiles.length > 0) out.generatedFiles = generatedFiles;
    const path = str(value.path);
    if (path) out.path = path;
    const summary = str(value.summary);
    if (summary) out.summary = summary;
    return out;
};

/** Prefer the server's structured `sandboxEvents`; fall back to projected tool events for resilience. */
const sandboxEventsOfPoll = (body: Record<string, unknown>, events: readonly unknown[]): ParsedSandboxEvent[] => {
    if (Array.isArray(body.sandboxEvents)) {
        const direct = body.sandboxEvents.map(parseSandboxEvent).filter((item): item is ParsedSandboxEvent => item !== null);
        if (direct.length > 0) return direct;
    }
    const derived: ParsedSandboxEvent[] = [];
    for (const raw of events) {
        if (!isRecord(raw) || typeof raw.type !== 'string') continue;
        const data = isRecord(raw.data) ? raw.data : {};
        const parsed = parseSandboxEvent({ ...data, type: raw.type, seq: raw.seq });
        if (parsed) derived.push(parsed);
    }
    return derived;
};

const relWorkspacePath = (path: string): string => {
    const trimmed = path.trim();
    if (trimmed === '/workspace') return '';
    if (trimmed.startsWith('/workspace/')) return trimmed.slice('/workspace/'.length);
    if (trimmed.startsWith('workspace/')) return trimmed.slice('workspace/'.length);
    return trimmed.replace(/^\/+/, '');
};

const fullWorkspacePath = (path: string): string => {
    const rel = relWorkspacePath(path);
    return rel ? `/workspace/${rel}` : '/workspace';
};

const sandboxDownloadUrl = (base: string, threadId: string, path: string): string => {
    const rel = relWorkspacePath(path);
    return `${base}/threads/${enc(threadId)}/sandbox/download?path=${enc(rel || path)}`;
};

const fileBaseName = (path: string): string => {
    const rel = relWorkspacePath(path);
    const parts = rel.split('/').filter(Boolean);
    return parts[parts.length - 1] ?? rel ?? 'file';
};

const formatBytes = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    const rounded = unit === 0 ? Math.round(value) : value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
    return `${rounded} ${units[unit]}`;
};

const formatDuration = (ms: number): string => {
    if (!Number.isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const seconds = ms / 1000;
    if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`;
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round(seconds % 60);
    return `${minutes}m ${rest}s`;
};

const countdownLabel = (iso: string): { text: string; title: string } => {
    const target = Date.parse(iso);
    if (!Number.isFinite(target)) return { text: '', title: iso };
    const diff = target - Date.now();
    if (diff <= 0) return { text: 'Expired', title: iso };
    const totalMinutes = Math.floor(diff / 60_000);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    const span = days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes}m` : totalMinutes > 0 ? `${minutes}m` : '< 1m';
    return { text: `Expires in ${span}`, title: iso };
};

const store = {
    get(key: string): string | null {
        try { return window.localStorage.getItem(key); } catch { return null; }
    },
    set(key: string, value: string | null) {
        try {
            if (value === null) window.localStorage.removeItem(key);
            else window.localStorage.setItem(key, value);
        } catch { /* storage unavailable: the choice just is not remembered */ }
    },
};
const AGENT_KEY = 'sidecar-ai:agent';
const overlayThreadKey = (agent: AgentId) => `sidecar-ai:overlay-thread:${agent}`;

const relativeTime = (iso: string): string => {
    const time = Date.parse(iso);
    if (!Number.isFinite(time)) return '';
    const minutes = Math.round((Date.now() - time) / 60_000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.round(hours / 24)}d ago`;
};

const sleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

/* -------------------------------------------------------------------------- */
/* Status + conversation hooks                                                */
/* -------------------------------------------------------------------------- */

const useStatus = (base: string) => {
    const [status, setStatus] = useState<Status | null>(null);
    const [loading, setLoading] = useState(true);
    const refresh = useCallback(async (): Promise<Status | null> => {
        setLoading(true);
        const result = await api(`${base}/status`);
        const parsed = result.ok ? parseStatus(result.body) : null;
        setStatus(parsed);
        setLoading(false);
        return parsed;
    }, [base]);
    useEffect(() => { void refresh(); }, [refresh]);
    return { status, loading, refresh };
};

/** The installed characters (`GET agents`): the enabled roster, or the single generic assistant when none is installed. */
const useAgents = (base: string) => {
    const [all, setAll] = useState<AgentInfo[]>([]);
    const [loaded, setLoaded] = useState(false);
    const refresh = useCallback(async (): Promise<AgentInfo[]> => {
        const result = await api(`${base}/agents`);
        const items = result.ok ? parseAgentList(result.body) : [];
        setAll(items);
        setLoaded(true);
        return items;
    }, [base]);
    useEffect(() => { void refresh(); }, [refresh]);
    const roster = useMemo(() => rosterOf(all), [all]);
    const lookup = useCallback((id: unknown) => pickAgent(roster, all, id), [roster, all]);
    return { all, roster, lookup, loaded, refresh };
};

const statusLabel = (status: Status | null, loading: boolean): { text: string; tone: 'ok' | 'warn' | 'off' } => {
    if (!status) return { text: loading ? 'Checking…' : 'Unavailable', tone: 'off' };
    if (status.mode === 'sidecar_ai') return status.backend?.ready ? { text: 'Sidecar AI · ready', tone: 'ok' } : { text: 'Sidecar AI · unreachable', tone: 'warn' };
    if (status.mode === 'openrouter') return { text: 'OpenRouter', tone: 'ok' };
    return { text: 'Not configured', tone: 'off' };
};

type Phase = 'idle' | 'loading' | 'sending' | 'running';
type SendOptions = {
    agentId: AgentId;
    includeContext?: { tickets?: boolean; kb?: boolean; contacts?: boolean };
    pageContext?: { surface: string; recordId?: string } | null;
    /** When creating a new thread, place it in this custom group. */
    groupId?: string | null;
};

/**
 * One conversation: loading a thread, sending a turn and — for `sidecar_ai` runs — polling the durable event stream
 * (`async_run`), streaming deltas into `stream`. OpenRouter answers synchronously. `token` invalidates a stale poll loop
 * whenever the conversation is switched, cancelled or unmounted.
 */
const useConversation = (base: string, onChanged?: () => void, nameOf?: (id: AgentId) => string) => {
    const [thread, setThread] = useState<Thread | null>(null);
    const [children, setChildren] = useState<Thread[]>([]);
    const [parent, setParent] = useState<ParentInfo | null>(null);
    const [live, setLive] = useState<Record<string, DelegationItem>>({});
    const names = useRef(nameOf);
    names.current = nameOf;
    const [messages, setMessages] = useState<Message[]>([]);
    const [phase, setPhase] = useState<Phase>('idle');
    const [stream, setStream] = useState('');
    const [activity, setActivity] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [flash, setFlash] = useState(false);
    const [sandboxCards, setSandboxCards] = useState<SandboxCommand[]>([]);
    const [sandboxRefresh, setSandboxRefresh] = useState(0);
    const token = useRef(0);
    const threadRef = useRef<Thread | null>(null);
    threadRef.current = thread;
    const changed = useRef(onChanged);
    changed.current = onChanged;
    const flashTimer = useRef<number | undefined>(undefined);
    /** The in-flight poll request: aborted on unmount, thread switch, new send and cancel. */
    const pollAbort = useRef<AbortController | null>(null);
    const abortPoll = () => {
        pollAbort.current?.abort();
        pollAbort.current = null;
    };

    useEffect(() => () => {
        token.current += 1;
        abortPoll();
        window.clearTimeout(flashTimer.current);
    }, []);

    const celebrate = () => {
        setFlash(true);
        window.clearTimeout(flashTimer.current);
        flashTimer.current = window.setTimeout(() => setFlash(false), 3500);
    };

    const appendOnce = (message: Message | null) => {
        if (!message) return;
        setMessages(current => (current.some(item => item.id === message.id) ? current : [...current.filter(item => !item.local), message]));
    };

    const applySandboxEvents = (incoming: readonly ParsedSandboxEvent[]) => {
        if (incoming.length === 0) return;
        if (incoming.some(event => event.type === 'tool.completed' && event.tool.startsWith('sandbox_'))) {
            setSandboxRefresh(value => value + 1);
        }
        setSandboxCards(current => {
            let next = current.slice();
            for (const event of incoming) {
                const callId = event.callId;
                const idx = next.findIndex(card => card.callId === callId);
                if (event.type === 'tool.started') {
                    if (event.tool !== 'sandbox_exec') continue;
                    const card: SandboxCommand = idx >= 0 ? { ...next[idx] } : {
                        key: callId, callId, tool: 'sandbox_exec', command: '', running: true, status: null,
                        exitCode: null, durationMs: null, stdout: '', stderr: '', generatedFiles: [], title: '',
                    };
                    card.tool = event.tool;
                    card.command = event.command ?? card.command;
                    card.title = event.title ?? card.title;
                    card.running = true;
                    card.status = event.status ?? card.status;
                    if (event.exitCode !== undefined) card.exitCode = event.exitCode;
                    if (event.durationMs !== undefined) card.durationMs = event.durationMs;
                    if (event.stdout !== undefined) card.stdout = event.stdout;
                    if (event.stderr !== undefined) card.stderr = event.stderr;
                    if (event.generatedFiles && event.generatedFiles.length > 0) card.generatedFiles = event.generatedFiles;
                    if (idx >= 0) next[idx] = card;
                    else next = [...next, card];
                } else if (event.type === 'tool.completed') {
                    const existing = idx >= 0 ? next[idx] : null;
                    const targetTool = event.tool || existing?.tool || '';
                    if (targetTool !== 'sandbox_exec' && existing?.tool !== 'sandbox_exec') continue;
                    const card: SandboxCommand = existing ? { ...existing } : {
                        key: callId, callId, tool: 'sandbox_exec', command: '', running: false, status: null,
                        exitCode: null, durationMs: null, stdout: '', stderr: '', generatedFiles: [], title: '',
                    };
                    card.tool = 'sandbox_exec';
                    card.command = event.command ?? card.command;
                    card.title = event.title ?? card.title;
                    card.running = false;
                    card.status = event.status ?? card.status ?? (event.exitCode === undefined ? null : event.exitCode === 0 ? 'ok' : 'failed');
                    if (event.exitCode !== undefined) card.exitCode = event.exitCode;
                    if (event.durationMs !== undefined) card.durationMs = event.durationMs;
                    if (event.stdout !== undefined) card.stdout = event.stdout;
                    if (event.stderr !== undefined) card.stderr = event.stderr;
                    if (event.generatedFiles && event.generatedFiles.length > 0) card.generatedFiles = event.generatedFiles;
                    if (idx >= 0) next[idx] = card;
                    else next = [...next, card];
                }
            }
            return next;
        });
    };

    const poll = useCallback(async (threadId: string, runId: string, startAfter: number, mine: number) => {
        let after = startAfter;
        let failures = 0;
        let text = '';
        let liveNow: Record<string, DelegationItem> = {};
        for (let round = 0; round < 3000 && token.current === mine; round += 1) {
            const controller = new AbortController();
            pollAbort.current = controller;
            const result = await api(`${base}/threads/${enc(threadId)}/runs/${enc(runId)}/poll?after=${after}`, { signal: controller.signal });
            if (pollAbort.current === controller) pollAbort.current = null;
            if (token.current !== mine || controller.signal.aborted) return;
            if (!result.ok || !isRecord(result.body)) {
                failures += 1;
                if (failures >= 5) {
                    setError(errorCode(result));
                    setPhase('idle');
                    setActivity(null);
                    return;
                }
                await sleep(1200 * failures);
                continue;
            }
            failures = 0;
            const body = result.body;
            const events = Array.isArray(body.events) ? body.events : [];
            for (const event of events) {
                if (!isRecord(event) || typeof event.type !== 'string') continue;
                const data = isRecord(event.data) ? event.data : {};
                if (event.type === 'message.started') {
                    if (text.trim().length > 0) text += '\n\n';
                } else if (event.type === 'message.delta' && typeof data.text === 'string') {
                    text += data.text;
                } else if (event.type === 'tool.started') {
                    setActivity(str(data.title) || 'Reading Sidecar data');
                } else if (event.type === 'tool.completed') {
                    setActivity(null);
                } else if ((event.type === 'delegation.started' || event.type === 'delegation.progress' || event.type === 'delegation.completed') && str(data.delegationId)) {
                    const id = str(data.delegationId);
                    const before = liveNow[id];
                    // A terminal card never regresses: a replayed `started` / `progress` is ignored once it is done.
                    if (event.type !== 'delegation.completed' && before && isTerminalDelegation(before.status)) continue;
                    const status: DelegationStatus = event.type === 'delegation.completed' ? delegationStatusOf(data.status) ?? 'completed' : 'running';
                    const progress = Number.isFinite(Number(data.progress)) ? Math.max(0, Math.min(100, Math.round(Number(data.progress)))) : before?.progress ?? 0;
                    const merged: DelegationItem = {
                        key: id,
                        childThreadId: str(data.childThreadId) || before?.childThreadId || null,
                        agentId: typeof data.agentId === 'string' ? agentIdOf(data.agentId) : before?.agentId ?? FALLBACK_ID,
                        delegatedBy: typeof data.delegatedBy === 'string' ? agentIdOf(data.delegatedBy) : before?.delegatedBy ?? null,
                        title: str(data.title) || before?.title || 'Delegated task',
                        model: str(data.model) || before?.model || null,
                        status,
                        progress: status === 'completed' ? 100 : progress,
                        summary: str(data.summary) || before?.summary || '',
                    };
                    liveNow = { ...liveNow, [id]: merged };
                    setLive(liveNow);
                    if (status === 'running') {
                        const who = names.current ? names.current(merged.agentId) : merged.agentId;
                        setActivity(`Delegated to ${who}: ${merged.title} (${merged.progress}%)`);
                    } else {
                        setActivity(null);
                    }
                }
            }
            const sandboxEvents = sandboxEventsOfPoll(body, events);
            if (sandboxEvents.length > 0) applySandboxEvents(sandboxEvents);
            if (Array.isArray(body.children)) setChildren(parseThreads(body.children));
            if (events.length > 0) setStream(text);
            if (Number.isFinite(Number(body.lastSeq))) after = Math.max(after, Number(body.lastSeq));

            if (body.done === true) {
                const status = str(body.status);
                const latest = parseThread(body.thread);
                if (latest) setThread(latest);
                setActivity(null);
                setStream('');
                setPhase('idle');
                if (status === 'completed') {
                    appendOnce(parseMessage(body.assistantMessage));
                    celebrate();
                } else if (status === 'failed') {
                    setError(str(body.error) || 'ai_run_failed');
                    setThread(current => (current ? { ...current, active_run_id: null } : current));
                } else {
                    setThread(current => (current ? { ...current, active_run_id: null } : current));
                }
                changed.current?.();
                return;
            }
            if (events.length === 0) await sleep(400);
        }
    }, [base]);

    /**
     * While this (idle) conversation has delegated children that still own a live run, follow each of them in the background so
     * the Delegation Cards go Running -> Done without a manual refresh. Aborted on unmount / thread switch / new send.
     */
    const activeChildKey = children.filter(child => child.active_run_id).map(child => `${child.id}:${child.active_run_id}`).join('|');
    const parentId = thread?.id ?? null;
    const parentBusy = Boolean(thread?.active_run_id);
    useEffect(() => {
        if (!parentId || parentBusy || phase !== 'idle' || activeChildKey.length === 0) return undefined;
        const controller = new AbortController();
        const targets = children.filter(child => child.active_run_id);
        const follow = async (child: Thread) => {
            let after = child.last_event_seq;
            let failures = 0;
            for (let round = 0; round < 600 && !controller.signal.aborted; round += 1) {
                const result = await api(`${base}/threads/${enc(child.id)}/runs/${enc(child.active_run_id!)}/poll?after=${after}`, { signal: controller.signal });
                if (controller.signal.aborted) return;
                if (!result.ok || !isRecord(result.body)) {
                    failures += 1;
                    if (failures >= 5) return;
                    await sleep(1500 * failures);
                    continue;
                }
                failures = 0;
                if (Number.isFinite(Number(result.body.lastSeq))) after = Math.max(after, Number(result.body.lastSeq));
                if (result.body.done === true) {
                    const refreshed = await api(`${base}/threads/${enc(parentId)}`, { signal: controller.signal });
                    if (controller.signal.aborted) return;
                    if (refreshed.ok && isRecord(refreshed.body)) {
                        setChildren(parseThreads(refreshed.body.children));
                        const updatedParent = parseThread(refreshed.body.item);
                        if (updatedParent) {
                            setThread(updatedParent);
                            if (updatedParent.active_run_id) {
                                const mine = ++token.current;
                                setPhase('running');
                                setStream('');
                                setActivity('Synthesizing specialist results…');
                                void poll(updatedParent.id, updatedParent.active_run_id, updatedParent.last_event_seq, mine);
                            }
                        }
                    }
                    changed.current?.();
                    return;
                }
                await sleep(800);
            }
        };
        void Promise.all(targets.map(follow));
        return () => controller.abort();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [base, parentId, parentBusy, phase, activeChildKey]);

    const open = useCallback(async (id: string): Promise<boolean> => {
        const mine = ++token.current;
        abortPoll();
        setPhase('loading');
        setError(null);
        setStream('');
        setActivity(null);
        setLive({});
        setSandboxCards([]);
        const result = await api(`${base}/threads/${enc(id)}`);
        if (token.current !== mine) return false;
        const loaded = result.ok && isRecord(result.body) ? parseThread(result.body.item) : null;
        if (!loaded) {
            setThread(null);
            setChildren([]);
            setParent(null);
            setMessages([]);
            setPhase('idle');
            setError(errorCode(result));
            return false;
        }
        setThread(loaded);
        setChildren(isRecord(result.body) ? parseThreads(result.body.children) : []);
        setParent(isRecord(result.body) ? parseParent(result.body.parent) : null);
        setMessages(isRecord(result.body) && Array.isArray(result.body.messages)
            ? result.body.messages.map(parseMessage).filter((item): item is Message => item !== null) : []);
        if (loaded.active_run_id) {
            setPhase('running');
            void poll(loaded.id, loaded.active_run_id, 0, mine);
        } else {
            setPhase('idle');
        }
        return true;
    }, [base, poll]);

    const reset = useCallback(() => {
        token.current += 1;
        abortPoll();
        setThread(null);
        setChildren([]);
        setParent(null);
        setLive({});
        setMessages([]);
        setStream('');
        setActivity(null);
        setError(null);
        setSandboxCards([]);
        setPhase('idle');
    }, []);

    const send = useCallback(async (content: string, options: SendOptions) => {
        const text = content.trim();
        if (!text) return;
        const mine = ++token.current;
        abortPoll();
        setError(null);
        setStream('');
        setLive({});
        setSandboxCards([]);
        setPhase('sending');

        let current = threadRef.current;
        if (!current) {
            const created = await api(`${base}/threads`, {
                method: 'POST',
                body: {
                    agentId: options.agentId,
                    ...(options.groupId !== undefined ? { groupId: options.groupId } : {}),
                },
            });
            if (token.current !== mine) return;
            current = created.ok && isRecord(created.body) ? parseThread(created.body.item) : null;
            if (!current) {
                setError(errorCode(created));
                setPhase('idle');
                return;
            }
            setThread(current);
        }

        const localId = `local-${Date.now()}`;
        setMessages(list => [...list, { id: localId, thread_id: current!.id, role: 'user', content: text, agent_id: null, created_at: new Date().toISOString(), local: true }]);

        const result = await api(`${base}/threads/${enc(current.id)}/messages`, {
            method: 'POST',
            body: {
                content: text,
                agentId: options.agentId,
                ...(options.includeContext && Object.values(options.includeContext).some(Boolean) ? { includeContext: options.includeContext } : {}),
                ...(options.pageContext ? { pageContext: options.pageContext } : {}),
            },
        });
        const body = isRecord(result.body) ? result.body : {};
        if (token.current !== mine) {
            // If the user clicked Stop while POST was in flight and a run was created, cancel it instead of leaving it orphaned.
            if (result.ok && body.mode === 'async_run' && typeof body.runId === 'string') {
                void api(`${base}/threads/${enc(current.id)}/runs/${enc(body.runId)}/cancel`, { method: 'POST', body: {} });
            }
            return;
        }
        const userMessage = parseMessage(body.userMessage);
        const swapLocal = () => setMessages(list => list.map(item => (item.id === localId ? (userMessage ?? { ...item, local: false }) : item)));

        if (!result.ok) {
            swapLocal();
            setError(errorCode(result));
            setPhase('idle');
            return;
        }
        swapLocal();
        const latest = parseThread(body.thread);
        if (latest) setThread(latest);
        if (body.mode === 'async_run' && typeof body.runId === 'string') {
            setPhase('running');
            void poll(current.id, body.runId, 0, mine);
            return;
        }
        appendOnce(parseMessage(body.assistantMessage));
        if (Array.isArray(body.children)) setChildren(parseThreads(body.children));
        setPhase('idle');
        celebrate();
        changed.current?.();
    }, [base, poll]);

    const cancel = useCallback(async () => {
        const current = threadRef.current;
        const runId = current?.active_run_id;
        abortPoll();
        const mine = ++token.current;
        setActivity(null);
        setSandboxCards(previous => previous.map(card => (card.running ? { ...card, running: false, status: 'cancelled' } : card)));
        if (!current || !runId) {
            setStream('');
            setPhase('idle');
            return;
        }
        const result = await api(`${base}/threads/${enc(current.id)}/runs/${enc(runId)}/cancel`, { method: 'POST', body: {} });
        if (token.current !== mine) return;
        const cancelBody = isRecord(result.body) ? result.body : {};
        if (!result.ok || cancelBody.alreadyTerminal === true) {
            // Not cancelled (either upstream error or run already completed): keep following so the reply finalizes cleanly.
            if (!result.ok) setError(errorCode(result));
            setStream('');
            setPhase('running');
            void poll(current.id, runId, 0, mine);
            return;
        }
        const latest = parseThread(cancelBody.thread);
        setStream('');
        setPhase('idle');
        setThread(value => latest ?? (value ? { ...value, active_run_id: null } : value));
        changed.current?.();
    }, [base, poll]);

    /** Keeps the open conversation in step after a sidebar rename or group move. */
    const applyThread = useCallback((updated: Thread) => {
        setThread(current => (current && current.id === updated.id ? updated : current));
    }, []);

    const delegations = useMemo(() => mergeDelegations(children, live), [children, live]);
    return { thread, messages, phase, stream, activity, error, flash, children, parent, delegations, sandboxCards, sandboxRefresh, setError, open, reset, send, cancel, applyThread };
};

const deriveAvatarState = (input: { configured: boolean | null; phase: Phase; activity: string | null; error: string | null; flash: boolean }): AvatarState => {
    if (input.phase === 'running' || input.phase === 'sending') return input.activity ? 'working' : 'thinking';
    if (input.error) return 'warning';
    if (input.flash) return 'success';
    if (input.configured === false) return 'offline';
    return 'idle';
};

/* -------------------------------------------------------------------------- */
/* Shared UI                                                                  */
/* -------------------------------------------------------------------------- */

const T = {
    bg: '#09090b', canvas: '#0d0d10', panel: '#111114', card: '#16161a', raised: '#222227', border: '#26262b', borderHi: '#383840',
    hairline: 'rgba(255,255,255,0.07)', hairlineHi: 'rgba(255,255,255,0.13)',
    text: '#f4f4f5', muted: '#a1a1aa', dim: '#8b8b94', ok: '#34d399', warn: '#fbbf24', danger: '#f87171',
};

const cssVars = (vars: Record<string, string>): CSSProperties => vars as CSSProperties;

const hexLuminance = (hex: string): number | null => {
    const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
    if (!match) return null;
    const value = parseInt(match[1], 16);
    const channel = (component: number) => {
        const s = component / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel((value >> 16) & 255) + 0.7152 * channel((value >> 8) & 255) + 0.0722 * channel(value & 255);
};

const contrastRatio = (a: string, b: string): number => {
    const la = hexLuminance(a);
    const lb = hexLuminance(b);
    if (la === null || lb === null) return 1;
    const high = Math.max(la, lb);
    const low = Math.min(la, lb);
    return (high + 0.05) / (low + 0.05);
};

/** Contrast-checked foreground (dark or white) for a solid accent surface. */
const accentFg = (accent: string): string =>
    contrastRatio('#ffffff', accent) >= contrastRatio('#09090b', accent) ? '#ffffff' : '#09090b';

/** Use a speaker accent for text when it reads on the surface; otherwise fall back to primary text. */
const readableAccent = (accent: string, background: string = T.canvas): string =>
    contrastRatio(accent, background) >= 3 ? accent : T.text;

const GLOBAL_CSS = `
@keyframes sai-pulse{0%,100%{opacity:.45}50%{opacity:1}}
@keyframes sai-pop{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes sai-spin{to{transform:rotate(360deg)}}
.sai-spin{animation:sai-spin .9s linear infinite}
.sai-pulse{animation:sai-pulse 1.4s ease-in-out infinite}
.sai-pop{animation:sai-pop .16s ease-out}
@keyframes sai-breathe{50%{transform:translateY(-2%) scale(1.018)}}
@keyframes sai-halo{0%,100%{opacity:.55}50%{transform:scale(1.15)}}
@keyframes sai-ring{from{opacity:1;transform:scale(.78)}to{opacity:0;transform:scale(1.22)}}
@keyframes sai-shimmer{to{background-position:-200% 0}}
@keyframes sai-glow{0%,100%{opacity:.65;transform:translate(-50%,-50%) scale(.94)}50%{opacity:1;transform:translate(-50%,-50%) scale(1.06)}}
@keyframes sai-drawer{from{opacity:0;transform:translateY(18px)}}
.sai-breathe{animation:sai-breathe 2.8s ease-in-out infinite}
.sai-halo{animation:sai-halo 2s ease-in-out infinite}
.sai-ring{animation:sai-ring 1.1s ease-out both}
.sai-glow{animation:sai-glow 4.5s ease-in-out infinite}
.sai-drawer{animation:sai-drawer .24s ease-out;bottom:104px;max-height:min(38rem,calc(100dvh - 7.5rem))}
@media (max-height: 500px){
.sai-drawer{bottom:8px;max-height:calc(100dvh - 16px)}
.sai-drawer + button{display:none!important}
}
.sai-progress{transition:width .4s ease}
.sai-shimmer{background-image:linear-gradient(105deg,transparent 35%,#ffffff88 50%,transparent 65%);background-size:200% 100%;animation:sai-shimmer 1.65s linear infinite}
.sai-touch{transition:transform .16s ease,filter .16s ease,background-color .16s ease,border-color .16s ease}
.sai-touch:hover,.sai-touch:focus-visible{transform:translateY(-1px);filter:brightness(1.12);background-color:rgba(255,255,255,.06)}
.sai-touch:active{transform:scale(.98)}
.sai-touch:focus-visible,.sai-icon-btn:focus-visible,.sai-prompt-row:focus-visible,.sai-row-btn:focus-visible,.sai-char-chip:focus-visible,.sai-chip:focus-visible,.sai-search-clear:focus-visible,.sai-footer-btn:focus-visible,.sai-copy-btn:focus-visible,.sai-backdrop:focus-visible{outline:2px solid #bae6fd;outline-offset:2px}
.sai-app button:focus-visible,.sai-app a:focus-visible,.sai-app input:focus-visible{outline:2px solid #bae6fd;outline-offset:2px}
.sai-app pre:focus-visible{outline:2px solid #bae6fd;outline-offset:-2px}
.sai-app textarea:focus-visible{outline:none}
.sai-chip{transition:background-color .15s ease,border-color .15s ease}
.sai-chip[aria-pressed="false"]:hover{background-color:rgba(255,255,255,.06)!important}
.sai-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.sai-icon-btn{transition:background-color .15s ease,color .15s ease,border-color .15s ease}
.sai-icon-btn:hover{background-color:rgba(255,255,255,.07)!important;color:#f4f4f5!important}
.sai-newchat{transition:background-color .15s ease,border-color .15s ease}
.sai-newchat:hover{background-color:var(--sai-newchat-hover,rgba(255,255,255,.07))!important}
.sai-char-chip{transition:background-color .15s ease,border-color .15s ease,opacity .15s ease}
.sai-char-chip:hover{background-color:rgba(255,255,255,.06)!important}
.sai-footer-btn{transition:background-color .15s ease,color .15s ease}
.sai-footer-btn:hover{background-color:rgba(255,255,255,.06);color:#f4f4f5!important}
.sai-row{transition:background-color .14s ease}
.sai-row:hover{background-color:rgba(255,255,255,.045)}
.sai-row-actions{opacity:0;transition:opacity .14s ease}
.sai-row:hover .sai-row-actions,.sai-row:focus-within .sai-row-actions,.sai-row-actions[data-visible="true"]{opacity:1}
.sai-msg-actions{opacity:0;transition:opacity .15s ease}
.sai-msg:hover .sai-msg-actions,.sai-msg:focus-within .sai-msg-actions{opacity:1}
.sai-copy-btn{transition:background-color .15s ease,color .15s ease}
.sai-copy-btn:hover{background-color:rgba(255,255,255,.07);color:#f4f4f5}
.sai-menu-item{transition:background-color .12s ease,color .12s ease}
.sai-menu-item:hover,.sai-menu-item:focus-visible{background-color:rgba(255,255,255,.08)!important}
.sai-menu-item[data-danger="true"]{color:#fca5a5}
.sai-menu-item[data-danger="true"]:hover,.sai-menu-item[data-danger="true"]:focus-visible{background-color:rgba(248,113,113,.14)!important;color:#fecaca}
.sai-group-header{transition:background-color .14s ease}
.sai-group-header:hover{background-color:rgba(255,255,255,.04)}
.sai-group-header .sai-row-actions{opacity:0;transition:opacity .14s ease}
.sai-group-header:hover .sai-row-actions,.sai-group-header:focus-within .sai-row-actions,.sai-group-header .sai-row-actions[data-visible="true"]{opacity:1}
.sai-prompt-row{transition:background-color .14s ease,color .14s ease}
.sai-prompt-row:hover{background-color:rgba(255,255,255,.045)!important;color:#ffffff!important}
.sai-composer{transition:border-color .18s ease,box-shadow .18s ease}
.sai-composer:focus-within{border-color:var(--sai-accent-border,rgba(255,255,255,.24))!important;box-shadow:0 10px 28px rgba(0,0,0,.32),0 0 0 1px var(--sai-accent-glow,rgba(255,255,255,.12))!important}
.sai-composer textarea{font-size:15px;line-height:23px}
.sai-composer[data-compact="true"] textarea{font-size:14px;line-height:21px}
@media (max-width: 899px){.sai-composer textarea,.sai-composer[data-compact="true"] textarea{font-size:16px;line-height:24px}}
.sai-composer textarea::placeholder{color:#8b8b94;opacity:1}
.sai-search-input::placeholder{color:#8b8b94;opacity:1}
.sai-search-input::-webkit-search-cancel-button,.sai-search-input::-webkit-search-decoration{-webkit-appearance:none;appearance:none}
.sai-composer-dock{position:relative;flex-shrink:0}
.sai-composer-dock::before{content:"";position:absolute;left:0;right:0;top:-28px;height:28px;pointer-events:none;background:linear-gradient(to top,#0d0d10 0%,rgba(13,13,16,0) 100%)}
.sai-stop:hover{background-color:rgba(248,113,113,.24)!important}
@media (hover: none),(pointer: coarse){
.sai-row-actions,.sai-msg-actions,.sai-group-header .sai-row-actions{opacity:1}
.sai-row-actions{min-width:44px!important}
.sai-row-actions button{min-width:44px;min-height:44px}
.sai-msg-actions{height:auto!important;min-height:44px}
.sai-msg-actions button{min-width:44px;min-height:44px}
.sai-row{min-height:52px}
.sai-chip{min-height:36px}
}
@media (prefers-reduced-motion: reduce){
.sai-pulse,.sai-pop,.sai-breathe,.sai-halo,.sai-ring,.sai-glow,.sai-drawer,.sai-shimmer,.sai-spin{animation:none}
.sai-progress,.sai-touch,.sai-icon-btn,.sai-newchat,.sai-char-chip,.sai-footer-btn,.sai-row,.sai-row-actions,.sai-msg-actions,.sai-copy-btn,.sai-prompt-row,.sai-composer,.sai-chip,.sai-menu-item,.sai-group-header{transition:none}
.sai-touch:is(:hover,:focus-visible,:active){transform:none}
}
.sai-scroll{scrollbar-width:thin;scrollbar-color:#383840 transparent}
.sai-md p{margin:0 0 .8em}.sai-md p:last-child{margin-bottom:0}
.sai-md ul,.sai-md ol{margin:0 0 .8em;padding-left:1.35em}
.sai-md li{margin:.25em 0}
.sai-md blockquote{margin:0 0 .8em;padding:2px 0 2px 12px;border-left:2px solid #3f3f46;color:#a1a1aa}
.sai-md hr{border:0;border-top:1px solid rgba(255,255,255,.1);margin:1.25em 0}
.sai-md a{color:#7dd3fc;text-decoration:underline;text-underline-offset:3px}
.sai-md a:hover{color:#bae6fd}
#main-content:has([data-plugin-page-host="plugin.ai"]){height:100dvh;overflow:hidden;padding:12px!important;box-sizing:border-box}
#main-content:has([data-plugin-page-host="plugin.ai"]) [data-plugin-page-host="plugin.ai"]{max-width:none;height:100%;margin:0}
#main-content:has([data-plugin-page-host="plugin.ai"]) astro-island,#main-content:has([data-plugin-page-host="plugin.ai"]) [data-plugin-runtime-page="plugin.ai"]{display:block;height:100%}
@media (max-width: 767px){#main-content:has([data-plugin-page-host="plugin.ai"]){padding:3.75rem 8px 8px!important}}
`;
const GlobalStyle = () => <style>{GLOBAL_CSS}</style>;

const companionPresence = (conversation: ReturnType<typeof useConversation>, configured: boolean | null) => {
    const { phase, activity, error, flash, delegations, stream } = conversation;
    const delegating = delegations.some(item => item.status === 'running' || item.status === 'queued');
    const state = deriveAvatarState({ configured, phase, activity: activity || stream, error, flash });
    const avatarState = delegating && !error ? 'working' : state;
    const presence = activity?.startsWith('Synthesizing') ? 'Synthesizing'
        : delegating && !error ? 'Delegating' : avatarState[0].toUpperCase() + avatarState.slice(1);
    return { avatarState, presence };
};

const Presence = ({ label, accent }: { label: string; accent: string }) => (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0, whiteSpace: 'nowrap', padding: '3px 8px', borderRadius: 999, background: `${accent}20`, color: T.text, fontSize: 11, fontWeight: 600 }}>
        <span className={['Working', 'Thinking', 'Delegating', 'Synthesizing'].includes(label) ? 'sai-pulse' : undefined}
            style={{ width: 6, height: 6, background: accent, borderRadius: '50%', boxShadow: `0 0 6px ${accent}` }} />
        {label}
    </span>
);

const inputStyle: CSSProperties = {
    width: '100%', boxSizing: 'border-box', background: T.bg, color: T.text, border: `1px solid ${T.borderHi}`,
    borderRadius: 10, padding: '8px 10px', fontSize: 14, lineHeight: 1.4, outline: 'none', fontFamily: 'inherit',
};

const Icon = ({ path, size = 16 }: { path: string; size?: number }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={path} />
    </svg>
);
const ICON = {
    send: 'M22 2 11 13M22 2l-7 20-4-9-9-4 20-7z',
    arrowUp: 'M12 19V5M5 12l7-7 7 7',
    close: 'M18 6 6 18M6 6l12 12',
    plus: 'M12 5v14M5 12h14',
    search: 'M21 21l-4.35-4.35M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z',
    check: 'M20 6 9 17l-5-5',
    chevronDown: 'M6 9l6 6 6-6',
    chevronRight: 'M9 6l6 6-6 6',
    trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6',
    gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
    stop: 'M6 6h12v12H6z',
    copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
    expand: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
    paperclip: 'M21 12.5 12.5 21a5.5 5.5 0 0 1-8-8l9-9a3.7 3.7 0 0 1 5.3 5.3l-9 9a1.8 1.8 0 0 1-2.6-2.6l8-8',
    arrowUpRight: 'M7 17 17 7M7 7h10v10',
    menu: 'M4 7h16M4 12h16M4 17h16',
    import: 'M12 3v12M7 10l5 5 5-5M4 21h16',
    folder: 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z',
    folderPlus: 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2ZM12 10v6M9 13h6',
    more: 'M5 12h.01M12 12h.01M19 12h.01',
    edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z',
    link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
    terminal: 'M4 17l6-6-6-6M12 19h8',
    file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6',
    download: 'M12 3v12M7 10l5 5 5-5M5 21h14',
    upload: 'M12 21V9M7 14l5-5 5 5M5 3h14',
    refresh: 'M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6',
    image: 'M3 5h18v14H3zM8.5 11a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM21 15l-5-5L5 21',
};

const menuItemStyle: CSSProperties = {
    display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: 34, padding: '0 9px',
    background: 'transparent', border: 0, borderRadius: 8, color: T.text, fontSize: 13, lineHeight: '18px',
    fontWeight: 500, cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit', whiteSpace: 'nowrap',
};
const menuDividerStyle: CSSProperties = { height: 1, margin: '4px 3px', background: T.hairline, flexShrink: 0 };
const menuHeadingStyle: CSSProperties = {
    padding: '5px 9px 3px', fontSize: 10.5, lineHeight: '14px', fontWeight: 700, letterSpacing: '.06em',
    textTransform: 'uppercase', color: T.dim,
};
const menuInputStyle: CSSProperties = {
    width: '100%', boxSizing: 'border-box', height: 32, padding: '0 8px', background: T.bg, color: T.text,
    border: `1px solid ${T.borderHi}`, borderRadius: 8, fontSize: 13, lineHeight: '18px', outline: 'none', fontFamily: 'inherit',
};

/** Viewport-clamped floating dark menu; rendered at the workspace root so no sidebar overflow clips it. */
const FloatingMenu = ({ x, y, label, resetKey, width = 232, children }: {
    x: number; y: number; label: string; resetKey: string; width?: number; children: ReactNode;
}) => {
    const ref = useRef<HTMLDivElement | null>(null);
    const [pos, setPos] = useState<{ left: number; top: number }>(() => ({ left: x, top: y }));
    useLayoutEffect(() => {
        const element = ref.current;
        if (!element) return;
        const rect = element.getBoundingClientRect();
        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;
        const left = Math.max(8, Math.min(x, viewportWidth - rect.width - 8));
        const top = Math.max(8, Math.min(y, viewportHeight - rect.height - 8));
        setPos(current => (current.left === left && current.top === top ? current : { left, top }));
    }, [x, y, resetKey]);
    // Keyboard access: focus the first item on open (unless an input inside already has focus).
    useEffect(() => {
        const element = ref.current;
        if (!element || element.contains(document.activeElement)) return;
        element.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
    }, []);
    const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        if ((event.target as HTMLElement).tagName === 'INPUT') return;
        const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []);
        if (items.length === 0) return;
        event.preventDefault();
        const index = items.indexOf(document.activeElement as HTMLElement);
        const next = event.key === 'ArrowDown' ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
        items[next]?.focus();
    };
    return (
        <div
            ref={ref}
            role="menu"
            aria-label={label}
            data-sai-menu="true"
            className="sai-pop"
            onKeyDown={onMenuKeyDown}
            onContextMenu={event => event.preventDefault()}
            style={{
                position: 'fixed', left: pos.left, top: pos.top, zIndex: 95, width, maxHeight: 'calc(100dvh - 16px)',
                overflowY: 'auto', boxSizing: 'border-box', padding: 6, display: 'flex', flexDirection: 'column', gap: 2,
                background: '#18181b', border: `1px solid ${T.borderHi}`, borderRadius: 12,
                boxShadow: '0 18px 48px rgba(0,0,0,.6), 0 2px 8px rgba(0,0,0,.45)', fontFamily: 'inherit',
            }}
        >
            {children}
        </div>
    );
};

const StatusPill = ({ status, loading }: { status: Status | null; loading: boolean }) => {
    const { text, tone } = statusLabel(status, loading);
    const color = tone === 'ok' ? T.ok : tone === 'warn' ? T.warn : T.dim;
    return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '2px 9px', borderRadius: 999, border: `1px solid ${T.borderHi}`, fontSize: 11, color: T.muted, whiteSpace: 'nowrap' }}>
            <span style={{ width: 7, height: 7, borderRadius: '50%', background: color }} />
            {text}
        </span>
    );
};

/* ---- Sandbox workspace pill + popover ---- */

const useSandboxState = (base: string, threadId: string | null, active: boolean, refreshKey = '') => {
    const [sandbox, setSandbox] = useState<SandboxState | null>(null);
    const [loading, setLoading] = useState(false);
    const refresh = useCallback(async (): Promise<SandboxState | null> => {
        if (!base || !threadId || !active) {
            setSandbox(null);
            return null;
        }
        setLoading(true);
        const result = await api(`${base}/threads/${enc(threadId)}/sandbox`);
        const parsed = result.ok ? parseSandboxState(result.body) : null;
        setSandbox(parsed);
        setLoading(false);
        return parsed;
    }, [base, threadId, active]);
    useEffect(() => {
        if (!threadId || !active) {
            setSandbox(null);
            return undefined;
        }
        void refresh();
        return undefined;
    }, [threadId, active, refresh, refreshKey]);
    useEffect(() => {
        if (!threadId || !active) return undefined;
        const timer = window.setInterval(() => { void refresh(); }, 20_000);
        return () => window.clearInterval(timer);
    }, [threadId, active, refresh]);
    return { sandbox, loading, refresh };
};

type SandboxPillProps = {
    base: string;
    thread: Thread | null;
    available: boolean;
    onThreadUpdated?: (thread: Thread) => void;
    onChanged?: () => void;
    refreshKey?: string;
};

const SandboxPill = ({ base, thread, available, onThreadUpdated, onChanged, refreshKey = '' }: SandboxPillProps) => {
    const threadId = thread?.id ?? null;
    const enabled = thread?.sandbox_enabled === true;
    const visible = Boolean(thread && (available || enabled));
    const active = Boolean(visible && threadId);
    const { sandbox, loading, refresh } = useSandboxState(base, threadId, active, refreshKey);
    const [open, setOpen] = useState(false);
    const [pos, setPos] = useState<{ right: number; top: number } | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [confirmReset, setConfirmReset] = useState(false);
    const [, setTick] = useState(0);
    const buttonRef = useRef<HTMLButtonElement | null>(null);
    const panelRef = useRef<HTMLDivElement | null>(null);
    const dialogTitleId = useId();

    useEffect(() => {
        setOpen(false);
        setConfirmReset(false);
        setError(null);
    }, [threadId]);

    useEffect(() => {
        if (!open) return undefined;
        const place = () => {
            const rect = buttonRef.current?.getBoundingClientRect();
            if (!rect) return;
            setPos({
                right: Math.max(8, window.innerWidth - rect.right),
                top: Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 350)),
            });
        };
        place();
        const onPointerDown = (event: MouseEvent) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (panelRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
            setOpen(false);
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            if (confirmReset) {
                if (!busy) setConfirmReset(false);
                return;
            }
            setOpen(false);
            buttonRef.current?.focus();
        };
        document.addEventListener('mousedown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown);
        window.addEventListener('resize', place);
        return () => {
            document.removeEventListener('mousedown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('resize', place);
        };
    }, [open, confirmReset, busy]);

    useEffect(() => {
        if (!open) return undefined;
        const timer = window.setInterval(() => setTick(value => value + 1), 30_000);
        return () => window.clearInterval(timer);
    }, [open]);

    if (!visible || !thread) return null;

    const status: SandboxStatus = enabled ? (sandbox?.status ?? (loading ? 'creating' : 'off')) : 'off';
    const tone = status === 'creating' || status === 'deleting' ? 'blue' : status === 'running' ? 'green' : status === 'stopped' ? 'amber' : status === 'error' ? 'red' : 'off';
    const color = tone === 'green' ? T.ok : tone === 'amber' ? T.warn : tone === 'red' ? T.danger : tone === 'blue' ? '#60a5fa' : T.dim;
    const label = status === 'creating' ? 'Starting'
        : status === 'deleting' ? 'Resetting'
        : status === 'running' ? 'Running'
        : status === 'stopped' ? 'Stopped'
        : status === 'error' ? 'Error'
        : 'Sandbox Off';

    const toggle = async (next: boolean) => {
        if (busy) return;
        setBusy(true);
        setError(null);
        const result = await api(`${base}/threads/${enc(thread.id)}/sandbox`, { method: 'PUT', body: { enabled: next } });
        if (!result.ok) {
            setError(errorCode(result));
            setBusy(false);
            return;
        }
        const updated = isRecord(result.body) && isRecord(result.body.thread) ? parseThread(result.body.thread) : null;
        onThreadUpdated?.(updated ?? { ...thread, sandbox_enabled: next });
        await refresh();
        onChanged?.();
        setBusy(false);
    };

    const wipe = async () => {
        if (busy) return;
        setBusy(true);
        setError(null);
        const result = await api(`${base}/threads/${enc(thread.id)}/sandbox`, { method: 'DELETE' });
        if (!result.ok) {
            setError(errorCode(result));
            setBusy(false);
            return;
        }
        setConfirmReset(false);
        await refresh();
        onChanged?.();
        setBusy(false);
    };

    const diskBytes = sandbox?.diskBytes ?? 0;
    const diskLimit = sandbox?.diskLimitBytes ?? null;
    const usagePercent = diskLimit && diskLimit > 0 ? Math.max(0, Math.min(100, (diskBytes / diskLimit) * 100)) : 0;
    const usageText = diskLimit && diskLimit > 0 ? `${formatBytes(diskBytes)} / ${formatBytes(diskLimit)}` : formatBytes(diskBytes);
    const countdown = sandbox?.expiresAt ? countdownLabel(sandbox.expiresAt) : null;

    return (
        <>
            <button
                ref={buttonRef}
                type="button"
                className="sai-chip"
                aria-haspopup="dialog"
                aria-expanded={open}
                aria-label={`Sandbox: ${label}`}
                title={`Sandbox: ${label}`}
                onClick={() => {
                    setError(null);
                    const rect = buttonRef.current?.getBoundingClientRect();
                    if (rect) {
                        setPos({
                            right: Math.max(8, window.innerWidth - rect.right),
                            top: Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 350)),
                        });
                    }
                    setOpen(value => !value);
                }}
                style={{
                    display: 'inline-flex', alignItems: 'center', gap: 6, height: 30, padding: '0 9px', borderRadius: 999,
                    border: `1px solid ${tone === 'off' ? T.borderHi : `${color}88`}`, background: tone === 'off' ? 'transparent' : `${color}18`,
                    color: tone === 'off' ? T.muted : T.text, cursor: 'pointer', fontSize: 11.5, fontWeight: 600, whiteSpace: 'nowrap',
                }}
            >
                <Icon path={ICON.terminal} size={13} />
                {tone !== 'off' ? (
                    status === 'creating' || status === 'deleting' || (loading && !sandbox)
                        ? <span className="sai-spin" aria-hidden="true" style={{ width: 9, height: 9, borderRadius: '50%', border: `1.5px solid ${color}`, borderTopColor: 'transparent', flexShrink: 0 }} />
                        : <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: color, flexShrink: 0 }} />
                ) : null}
                <span>{label}</span>
            </button>

            {open && pos ? (
                <div
                    ref={panelRef}
                    role="dialog"
                    aria-label="Sandbox workspace"
                    className="sai-pop"
                    style={{
                        position: 'fixed', right: pos.right, top: pos.top, zIndex: 100, width: 'min(320px, calc(100vw - 16px))',
                        boxSizing: 'border-box', padding: 14, display: 'flex', flexDirection: 'column', gap: 11,
                        background: '#18181b', border: `1px solid ${T.borderHi}`, borderRadius: 14,
                        boxShadow: '0 18px 48px rgba(0,0,0,.6), 0 2px 8px rgba(0,0,0,.45)',
                    }}
                >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                        <span style={{ fontSize: 12.5, fontWeight: 650, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <Icon path={ICON.terminal} size={14} /> Sandbox workspace
                        </span>
                        <button
                            type="button"
                            role="switch"
                            aria-checked={enabled}
                            aria-label="Enable sandbox for this thread"
                            disabled={busy || (!available && !enabled)}
                            onClick={() => void toggle(!enabled)}
                            style={{
                                position: 'relative', width: 36, height: 20, padding: 0, borderRadius: 999, cursor: busy || (!available && !enabled) ? 'not-allowed' : 'pointer',
                                border: `1px solid ${enabled ? T.ok : T.borderHi}`, background: enabled ? `${T.ok}38` : T.raised, opacity: busy || (!available && !enabled) ? 0.65 : 1,
                            }}
                        >
                            <span aria-hidden="true" style={{
                                position: 'absolute', top: 2, left: enabled ? 18 : 2, width: 14, height: 14, borderRadius: '50%',
                                background: enabled ? T.ok : T.muted, transition: 'left .15s ease, background-color .15s ease',
                            }} />
                        </button>
                    </div>
                    <div style={{ fontSize: 11.5, color: T.muted, marginTop: -4 }}>
                        {enabled ? 'Enabled for this thread — tools can use an isolated Linux workspace.' : available ? 'Off for this thread. Turn on to let the assistant run commands and generate files.' : 'The AI backend does not advertise sandbox support.'}
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 11.5 }}>
                            <span style={{ color: T.muted }}>Disk usage</span>
                            <span style={{ color: T.text, fontVariantNumeric: 'tabular-nums' }}>{usageText}</span>
                        </div>
                        <div role="progressbar" aria-label="Sandbox disk usage" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(usagePercent)}
                            style={{ height: 6, borderRadius: 999, background: T.raised, overflow: 'hidden' }}>
                            <div style={{ width: `${usagePercent}%`, height: '100%', borderRadius: 999, background: usagePercent >= 90 ? T.warn : '#60a5fa', transition: 'width .3s ease' }} />
                        </div>
                        {countdown && countdown.text ? (
                            <div title={countdown.title} style={{ fontSize: 11.5, color: T.muted }}>{countdown.text}</div>
                        ) : null}
                    </div>

                    <p style={{ margin: 0, fontSize: 11.5, lineHeight: '17px', color: T.dim }}>
                        Isolated Linux workspace. No access to Sidecar secrets or your local network. Outbound access is limited to package registries and GitHub releases. Files are automatically deleted when the workspace expires.
                    </p>

                    {error ? <div role="alert" style={{ fontSize: 12, color: '#fca5a5' }}>{errorCopy(error)}</div> : null}

                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmReset(true)}
                        style={{
                            alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 30, padding: '0 10px',
                            borderRadius: 8, border: '1px solid rgba(248,113,113,.42)', background: 'rgba(248,113,113,.12)',
                            color: '#fca5a5', fontSize: 12, fontWeight: 600, cursor: busy ? 'not-allowed' : 'pointer', opacity: busy ? 0.65 : 1,
                        }}
                    >
                        <Icon path={ICON.trash} size={13} /> Reset workspace
                    </button>
                </div>
            ) : null}

            {confirmReset ? (
                <div
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby={dialogTitleId}
                    onMouseDown={event => { if (event.target === event.currentTarget && !busy) setConfirmReset(false); }}
                    style={{ position: 'fixed', inset: 0, zIndex: 110, display: 'grid', placeItems: 'center', padding: 16, background: 'rgba(0,0,0,.62)' }}
                >
                    <div style={{ width: 'min(400px, 100%)', boxSizing: 'border-box', padding: 18, background: T.card, border: `1px solid ${T.borderHi}`, borderRadius: 16, boxShadow: '0 24px 60px rgba(0,0,0,.6)' }}>
                        <div id={dialogTitleId} style={{ fontSize: 15, fontWeight: 650, marginBottom: 8 }}>Reset workspace</div>
                        <p style={{ margin: 0, fontSize: 13, lineHeight: '19px', color: T.muted }}>
                            Wipe all files and installed packages in this thread’s workspace? This cannot be undone.
                        </p>
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
                            <button type="button" className="app-secondary-button" disabled={busy} onClick={() => setConfirmReset(false)}>Cancel</button>
                            <button type="button" className="app-danger-button" disabled={busy} onClick={() => void wipe()}>{busy ? 'Wiping…' : 'Wipe workspace'}</button>
                        </div>
                    </div>
                </div>
            ) : null}
        </>
    );
};

/* ---- Markdown (headings, lists, quotes, rules, bold, inline code, fenced code with Copy) ---- */

type Block =
    | { kind: 'p'; text: string }
    | { kind: 'h'; level: number; text: string }
    | { kind: 'ul' | 'ol'; items: string[] }
    | { kind: 'quote'; text: string }
    | { kind: 'hr' }
    | { kind: 'code'; lang: string; text: string };

const parseBlocks = (source: string): Block[] => {
    const blocks: Block[] = [];
    const lines = source.replace(/\r\n/g, '\n').split('\n');
    let paragraph: string[] = [];
    const flush = () => {
        if (paragraph.length > 0) blocks.push({ kind: 'p', text: paragraph.join(' ') });
        paragraph = [];
    };
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const fence = /^\s*```\s*([A-Za-z0-9_+-]*)\s*$/.exec(line);
        if (fence) {
            flush();
            const code: string[] = [];
            index += 1;
            while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) { code.push(lines[index]); index += 1; }
            blocks.push({ kind: 'code', lang: fence[1], text: code.join('\n') });
            continue;
        }
        if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) {
            flush();
            blocks.push({ kind: 'hr' });
            continue;
        }
        const quote = /^\s*>\s?(.*)$/.exec(line);
        if (quote) {
            flush();
            const quoted: string[] = [quote[1]];
            while (index + 1 < lines.length) {
                const next = /^\s*>\s?(.*)$/.exec(lines[index + 1]);
                if (!next) break;
                quoted.push(next[1]);
                index += 1;
            }
            blocks.push({ kind: 'quote', text: quoted.join(' ').trim() });
            continue;
        }
        const heading = /^(#{1,4})\s+(.*)$/.exec(line);
        if (heading) { flush(); blocks.push({ kind: 'h', level: heading[1].length, text: heading[2] }); continue; }
        const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
        const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
        if (bullet || numbered) {
            flush();
            const kind = bullet ? 'ul' : 'ol';
            const last = blocks[blocks.length - 1];
            const text = (bullet ?? numbered)![1];
            if (last && last.kind === kind) last.items.push(text);
            else blocks.push({ kind, items: [text] });
            continue;
        }
        if (line.trim() === '') { flush(); continue; }
        paragraph.push(line.trim());
    }
    flush();
    return blocks;
};

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*(?!\s)[^*\n]+(?<!\s)\*|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))/g;
const renderInline = (text: string): ReactNode[] =>
    text.split(INLINE).map((part, index) => {
        if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
            return <code key={index} style={{ background: T.raised, borderRadius: 5, padding: '2px 5px', fontSize: '0.88em', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>{part.slice(1, -1)}</code>;
        }
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={index}>{part.slice(2, -2)}</strong>;
        if (index % 2 === 1 && part.startsWith('*')) return <em key={index}>{part.slice(1, -1)}</em>;
        const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(part);
        if (link) return <a key={index} href={link[2]} target="_blank" rel="noopener noreferrer">{link[1]}</a>;
        return part;
    });

const CodeBlock = ({ lang, text }: { lang: string; text: string }) => {
    const [copied, setCopied] = useState(false);
    const timer = useRef<number | undefined>(undefined);
    useEffect(() => () => window.clearTimeout(timer.current), []);
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setCopied(false), 1500);
        } catch { /* clipboard unavailable */ }
    };
    return (
        <div style={{ margin: '14px 0', border: `1px solid ${T.borderHi}`, borderRadius: 12, overflow: 'hidden', background: T.bg }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 36, padding: '0 12px', boxSizing: 'border-box', background: T.card, fontSize: 11, color: T.muted }}>
                <span>{lang || 'code'}</span>
                <button type="button" className="sai-copy-btn" onClick={() => void copy()} aria-label={copied ? 'Copied code' : 'Copy code'} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, height: 28, padding: '0 6px', background: 'transparent', border: 0, borderRadius: 7, color: copied ? T.ok : T.muted, cursor: 'pointer', fontSize: 11, fontWeight: 500 }}>
                    <Icon path={copied ? ICON.check : ICON.copy} size={13} /> {copied ? 'Copied' : 'Copy'}
                </button>
            </div>
            <pre className="sai-scroll" tabIndex={0} role="region" aria-label={`${lang || 'Code'} snippet`} style={{ margin: 0, padding: 14, overflowX: 'auto', fontSize: 13, lineHeight: '21px', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', color: T.text }}>{text}</pre>
        </div>
    );
};

const Markdown = ({ text, compact = false }: { text: string; compact?: boolean }) => {
    const blocks = useMemo(() => parseBlocks(text), [text]);
    return (
        <div className="sai-md" style={{ fontSize: compact ? 14 : 15, lineHeight: compact ? '22px' : '25px', color: T.text, overflowWrap: 'anywhere', minWidth: 0 }}>
            {blocks.map((block, index) => {
                if (block.kind === 'code') return <CodeBlock key={index} lang={block.lang} text={block.text} />;
                if (block.kind === 'hr') return <hr key={index} />;
                if (block.kind === 'quote') return <blockquote key={index}>{renderInline(block.text)}</blockquote>;
                if (block.kind === 'h') {
                    return <div key={index} role="heading" aria-level={Math.min(block.level + 2, 6)} style={{ fontWeight: 600, fontSize: block.level <= 1 ? 17 : block.level === 2 ? 15.5 : 14.5, margin: '.4em 0 .35em' }}>{renderInline(block.text)}</div>;
                }
                if (block.kind === 'p') return <p key={index}>{renderInline(block.text)}</p>;
                const items = block.items.map((item, i) => <li key={i}>{renderInline(item)}</li>);
                return block.kind === 'ul' ? <ul key={index}>{items}</ul> : <ol key={index}>{items}</ol>;
            })}
        </div>
    );
};

/* ---- Delegation cards ---- */

const STATUS_TONE: Record<DelegationStatus, string> = { queued: T.muted, running: '#7dd3fc', completed: T.ok, failed: T.danger, cancelled: T.warn };

const StatusPillSmall = ({ status, progress }: { status: DelegationStatus | null; progress: number }) => {
    const label = delegationBadge(status, progress);
    if (!status || !label) return null;
    return (
        <span
            className={status === 'running' || status === 'queued' ? 'sai-pulse' : undefined}
            style={{ flexShrink: 0, fontSize: 10.5, fontWeight: 600, padding: '0 7px', borderRadius: 999, border: `1px solid ${STATUS_TONE[status]}88`, color: STATUS_TONE[status], whiteSpace: 'nowrap' }}
        >
            {label}
        </span>
    );
};

type DelegationCardsProps = {
    items: readonly DelegationItem[];
    lookup: (id: unknown) => AgentInfo;
    /** Open a child thread inside the workspace. Without it each card links to `/p/plugin.ai?thread=<id>`. */
    onOpen?: (threadId: string) => void;
    compact?: boolean;
};

const summaryPreview = (text: string): string =>
    text.trimStart()
        .replace(/^#{1,6}\s+/, '')
        .replace(/(\*\*?|`)([^*`\n]+?)\1/g, '$2')
        .replace(/^[*`]+\s*/, '');

/** "Delegated Threads": one card per delegated task — parent → specialist, task, model, live progress and an "Open thread →" action. */
const DelegationCards = ({ items, lookup, onOpen, compact = false }: DelegationCardsProps) => {
    if (items.length === 0) return null;
    return (
        <section aria-label="Delegated threads" data-testid="delegated-threads" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: '.06em', textTransform: 'uppercase', color: T.muted }}>Delegated threads · {items.length}</div>
            {items.map(item => {
                const specialist = lookup(item.agentId);
                const by = item.delegatedBy ? lookup(item.delegatedBy) : null;
                const open = item.childThreadId;
                const action: CSSProperties = {
                    alignSelf: 'flex-start', padding: '5px 10px', borderRadius: 8, background: `${specialist.accentColor}20`,
                    color: T.text, border: `1px solid ${specialist.accentColor}44`, cursor: 'pointer', fontSize: 12, fontWeight: 600, textDecoration: 'none',
                };
                return (
                    <article
                        key={item.key} className="sai-pop"
                        data-delegation-status={item.status}
                        style={{ display: 'flex', gap: compact ? 10 : 16, alignItems: 'flex-start', padding: compact ? 12 : 16, borderRadius: 16, background: `linear-gradient(115deg, ${specialist.accentColor}1f, transparent 65%), ${T.panel}`, border: `1px solid ${specialist.accentColor}66`, borderLeft: `3px solid ${specialist.accentColor}` }}
                    >
                        <AgentAvatar agent={specialist} state={delegationAvatarState(item.status)} preload={item.status === 'running' || item.status === 'queued'} size={compact ? 46 : 68} />
                        <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12, fontWeight: 600 }}>
                                <span style={{ padding: '4px 9px', borderRadius: 9, background: T.card, overflowWrap: 'anywhere' }}>
                                    {by?.displayName ?? 'Parent'} <span style={{ color: T.muted }}>→</span> <span style={{ color: specialist.accentColor }}>{specialist.displayName}</span>
                                </span>
                                <ModelBadge model={item.model} />
                                <StatusPillSmall status={item.status} progress={item.progress} />
                            </div>
                            <div style={{ fontSize: 13.5, color: T.text, overflowWrap: 'anywhere' }}>{item.title}</div>
                            <div role="progressbar" aria-label={`${item.title} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={item.progress} style={{ height: 5, borderRadius: 999, background: T.raised, overflow: 'hidden' }}>
                                <div className={item.status === 'running' ? 'sai-progress sai-shimmer' : 'sai-progress'}
                                    style={{ width: `${item.progress}%`, height: '100%', borderRadius: 999, backgroundColor: item.status === 'running' ? specialist.accentColor : STATUS_TONE[item.status] }} />
                            </div>
                            {item.summary ? <div style={{ fontSize: 12, color: T.muted, overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: compact ? 2 : 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{summaryPreview(item.summary)}</div> : null}
                            {open ? (
                                onOpen ? (
                                    <button type="button" className="sai-touch" onClick={() => onOpen(open)} style={action}>Open thread →</button>
                                ) : (
                                    <a className="sai-touch" href={threadHref(open)} style={action}>Open thread →</a>
                                )
                            ) : null}
                        </div>
                    </article>
                );
            })}
        </section>
    );
};

/** Shown at the top of a child thread: who delegated it, from which conversation, its status, and the way back. */
const ChildBanner = ({ thread, parent, lookup, onBack }: { thread: Thread; parent: ParentInfo | null; lookup: (id: unknown) => AgentInfo; onBack: (parentId: string) => void }) => {
    if (!thread.parent_thread_id) return null;
    const by = thread.delegated_by_agent_id ? lookup(thread.delegated_by_agent_id) : parent ? lookup(parent.agent_id) : null;
    return (
        <div role="note" data-testid="child-banner" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12, padding: '8px 12px', borderRadius: 12, border: `1px solid ${T.borderHi}`, background: T.panel }}>
            <div style={{ minWidth: 0, flex: 1, fontSize: 13, color: T.text }}>
                Delegated by <strong style={{ color: by?.accentColor ?? T.text }}>{by?.displayName ?? 'a teammate'}</strong>
                {parent ? <> from “<span style={{ overflowWrap: 'anywhere' }}>{parent.title}</span>”</> : null}
            </div>
            <StatusPillSmall status={thread.delegation_status} progress={thread.delegation_progress} />
            <button type="button" className="app-secondary-button app-touch-target" onClick={() => onBack(thread.parent_thread_id!)} style={{ whiteSpace: 'nowrap' }}>← Back to parent</button>
        </div>
    );
};

/* ---- Transcript ---- */

type TranscriptProps = {
    agent: AgentInfo;
    lookup: (id: unknown) => AgentInfo;
    messages: Message[];
    stream: string;
    activity: string | null;
    phase: Phase;
    compact?: boolean;
    delegations?: readonly DelegationItem[];
    sandboxCards?: readonly SandboxCommand[];
    base?: string;
    threadId?: string | null;
    onOpenThread?: (threadId: string) => void;
};

const CopyButton = ({ text, compact = false }: { text: string; compact?: boolean }) => {
    const [copied, setCopied] = useState(false);
    const timer = useRef<number | undefined>(undefined);
    useEffect(() => () => window.clearTimeout(timer.current), []);
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setCopied(false), 1500);
        } catch { /* clipboard unavailable */ }
    };
    return (
        <button
            type="button"
            className="sai-copy-btn"
            onClick={() => void copy()}
            aria-label={copied ? 'Copied' : 'Copy message'}
            title="Copy"
            style={{
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 5, height: compact ? 24 : 28,
                width: copied ? 'auto' : compact ? 24 : 28, padding: copied ? '0 8px' : 0, flexShrink: 0,
                background: 'transparent', border: 0, borderRadius: 7, color: copied ? T.ok : T.muted, cursor: 'pointer', fontSize: 11, fontWeight: 600,
            }}
        >
            <Icon path={copied ? ICON.check : ICON.copy} size={15} />
            {copied ? <span aria-live="polite">Copied</span> : null}
        </button>
    );
};

/* ---- Inline sandbox_exec command cards ---- */

const smallCardButton: CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: 3, height: 22, padding: '0 6px', background: 'transparent',
    border: 0, borderRadius: 6, color: T.muted, cursor: 'pointer', fontSize: 10.5, fontWeight: 600, fontFamily: 'inherit',
};

const OutputBlock = ({ label, text }: { label: 'stdout' | 'stderr'; text: string }) => {
    const [showAll, setShowAll] = useState(false);
    const [copied, setCopied] = useState(false);
    const timer = useRef<number | undefined>(undefined);
    useEffect(() => () => window.clearTimeout(timer.current), []);
    useEffect(() => { setShowAll(false); }, [text]);
    const normalized = text.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    let preview = lines.slice(0, 12).join('\n');
    if (preview.length > 4096) preview = preview.slice(0, 4096);
    const truncated = preview.length < normalized.length || lines.length > 12;
    const shown = showAll ? normalized : preview;
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(normalized);
            setCopied(true);
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setCopied(false), 1500);
        } catch { /* clipboard unavailable */ }
    };
    return (
        <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '4px 9px', background: T.panel, borderTop: `1px solid ${T.hairline}` }}>
                <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', color: label === 'stderr' ? '#fca5a5' : T.muted }}>{label}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                    {truncated ? (
                        <button type="button" className="sai-copy-btn" onClick={() => setShowAll(value => !value)} style={smallCardButton}>
                            {showAll ? 'Show less' : 'Show more'}
                        </button>
                    ) : null}
                    <button type="button" className="sai-copy-btn" onClick={() => void copy()} aria-label={copied ? `Copied ${label}` : `Copy ${label}`} style={{ ...smallCardButton, color: copied ? T.ok : T.muted }}>
                        <Icon path={copied ? ICON.check : ICON.copy} size={11} /> {copied ? 'Copied' : 'Copy'}
                    </button>
                </div>
            </div>
            <pre className="sai-scroll" style={{
                margin: 0, padding: '7px 9px', maxHeight: showAll ? 260 : 170, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
                fontSize: 11.5, lineHeight: '17px', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', color: T.text, background: T.bg,
            }}>{shown || '\u00a0'}</pre>
            {truncated ? (
                <div style={{ padding: '3px 9px 6px', fontSize: 10.5, color: T.dim }}>
                    {showAll ? `Full output · ${lines.length} lines · ${normalized.length} chars` : `Truncated · showing first 12 lines / 4 KB of ${lines.length} lines (${normalized.length} chars)`}
                </div>
            ) : null}
        </div>
    );
};

const SandboxCommandCard = ({ card, base, threadId, compact = false }: { card: SandboxCommand; base: string; threadId: string | null; compact?: boolean }) => {
    const failed = !card.running && (
        (card.exitCode !== null && card.exitCode !== 0)
        || card.status === 'failed' || card.status === 'error' || card.status === 'timeout' || card.status === 'denied'
    );
    const cancelled = !card.running && card.status === 'cancelled';
    const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
    const expanded = expandedOverride ?? failed;
    const files = threadId ? card.generatedFiles : [];
    const success = !failed && !cancelled && (card.exitCode === 0 || card.status === 'ok' || card.status === 'completed' || (!card.running && card.exitCode === null));
    const badgeColor = failed ? '#fca5a5' : cancelled ? T.warn : T.ok;
    const badgeBorder = failed ? 'rgba(248,113,113,.48)' : cancelled ? 'rgba(251,191,36,.48)' : 'rgba(52,211,153,.42)';
    const badgeBg = failed ? 'rgba(248,113,113,.14)' : cancelled ? 'rgba(251,191,36,.14)' : 'rgba(52,211,153,.14)';
    const badgeText = card.exitCode !== null ? `Exit ${card.exitCode}`
        : card.status === 'ok' || card.status === 'completed' ? 'Done'
        : card.status === 'cancelled' ? 'Cancelled'
        : card.status ? card.status.replace(/_/g, ' ')
        : success ? 'Done' : 'Failed';
    const commandText = card.command || (card.running ? 'Running command…' : card.title || 'sandbox_exec');
    return (
        <article
            data-sandbox-command={card.callId}
            data-sandbox-running={card.running ? 'true' : 'false'}
            style={{
                border: `1px solid ${failed ? 'rgba(248,113,113,.42)' : T.borderHi}`, borderRadius: 10,
                background: compact ? T.panel : T.card, overflow: 'hidden', minWidth: 0,
            }}
        >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '7px 8px', minWidth: 0 }}>
                <span aria-hidden="true" style={{ display: 'inline-flex', flexShrink: 0, color: failed ? '#fca5a5' : T.muted }}><Icon path={ICON.terminal} size={14} /></span>
                <code title={card.command || card.title} style={{
                    flex: 1, minWidth: 0, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11.5,
                    lineHeight: '16px', color: T.text, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
                }}>{commandText}</code>
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                    {card.running ? (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 10.5, fontWeight: 600, color: '#93c5fd' }}>
                            <span className="sai-spin" aria-hidden="true" style={{ width: 9, height: 9, borderRadius: '50%', border: '1.5px solid #60a5fa', borderTopColor: 'transparent' }} />
                            Running
                        </span>
                    ) : (
                        <span style={{ fontSize: 10.5, fontWeight: 700, padding: '2px 7px', borderRadius: 999, border: `1px solid ${badgeBorder}`, background: badgeBg, color: badgeColor, whiteSpace: 'nowrap' }}>
                            {badgeText}
                        </span>
                    )}
                    {card.durationMs !== null ? (
                        <span style={{ fontSize: 10.5, color: T.dim, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{formatDuration(card.durationMs)}</span>
                    ) : null}
                    <button
                        type="button"
                        className="sai-icon-btn"
                        onClick={() => setExpandedOverride(!expanded)}
                        aria-label={expanded ? 'Collapse command output' : 'Expand command output'}
                        aria-expanded={expanded}
                        style={{ width: 24, height: 24, display: 'grid', placeItems: 'center', padding: 0, background: 'transparent', border: 0, borderRadius: 6, color: T.muted, cursor: 'pointer', flexShrink: 0 }}
                    >
                        <Icon path={expanded ? ICON.chevronDown : ICON.chevronRight} size={13} />
                    </button>
                </div>
            </div>
            {expanded ? (
                <div style={{ borderTop: `1px solid ${T.hairline}`, background: T.bg, minWidth: 0 }}>
                    {card.stdout ? <OutputBlock label="stdout" text={card.stdout} /> : null}
                    {card.stderr ? <OutputBlock label="stderr" text={card.stderr} /> : null}
                    {!card.stdout && !card.stderr ? (
                        <div style={{ padding: '9px 10px', fontSize: 11.5, color: T.muted }}>{card.running ? 'Waiting for output…' : 'No output.'}</div>
                    ) : null}
                </div>
            ) : null}
            {files.length > 0 ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, padding: '7px 8px', borderTop: `1px solid ${T.hairline}`, background: compact ? T.panel : T.card }}>
                    {files.map((file, index) => {
                        const rel = relWorkspacePath(file);
                        const href = sandboxDownloadUrl(base, threadId!, rel || file);
                        return (
                            <a
                                key={`${file}:${index}`}
                                href={href}
                                download={fileBaseName(file)}
                                title={fullWorkspacePath(file)}
                                className="sai-chip"
                                style={{
                                    display: 'inline-flex', alignItems: 'center', gap: 4, maxWidth: '100%', padding: '3px 8px', borderRadius: 999,
                                    border: `1px solid ${T.borderHi}`, color: T.text, textDecoration: 'none', fontSize: 11, background: T.panel,
                                }}
                            >
                                <Icon path={ICON.download} size={11} />
                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{fileBaseName(file)}</span>
                            </a>
                        );
                    })}
                </div>
            ) : null}
        </article>
    );
};

const SandboxCommandCards = ({ cards, base, threadId, compact = false }: { cards: readonly SandboxCommand[]; base: string; threadId: string | null; compact?: boolean }) => {
    if (cards.length === 0) return null;
    return (
        <section aria-label="Sandbox commands" data-testid="sandbox-commands" style={{ display: 'flex', flexDirection: 'column', gap: compact ? 8 : 10, minWidth: 0 }}>
            {cards.map(card => <SandboxCommandCard key={card.key} card={card} base={base} threadId={threadId} compact={compact} />)}
        </section>
    );
};

const Transcript = ({ agent, lookup, messages, stream, activity, phase, compact = false, delegations = [], sandboxCards = [], base = DEFAULT_API_BASE, threadId = null, onOpenThread }: TranscriptProps) => {
    const narrow = useNarrow();
    const endRef = useRef<HTMLDivElement | null>(null);
    const stickRef = useRef(true);
    const threadKey = messages[0]?.thread_id ?? '';
    const lastThreadRef = useRef(threadKey);
    useEffect(() => {
        if (lastThreadRef.current === threadKey) return;
        lastThreadRef.current = threadKey;
        stickRef.current = true;
    }, [threadKey]);
    // Follow the stream only while the reader is already near the bottom.
    useEffect(() => {
        const viewport = endRef.current?.closest('.sai-scroll') as HTMLElement | null;
        if (!viewport) return undefined;
        const update = () => {
            stickRef.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 80;
        };
        viewport.addEventListener('scroll', update, { passive: true });
        return () => viewport.removeEventListener('scroll', update);
    }, []);
    useEffect(() => {
        // The reader's own new message always brings the view back to the bottom.
        if (messages[messages.length - 1]?.role === 'user') stickRef.current = true;
        if (!stickRef.current) return;
        const viewport = endRef.current?.closest('.sai-scroll') as HTMLElement | null;
        if (viewport) viewport.scrollTop = viewport.scrollHeight;
    }, [messages.length, stream, phase, activity, delegations.length]);
    const busy = phase === 'running' || phase === 'sending';
    const runningLink = onOpenThread ? undefined : delegations.find(item => item.status === 'running' && item.childThreadId)?.childThreadId ?? undefined;
    // Anchor each delegation card inline right after the message that preceded its creation, so cards stay where they happened.
    const beforeMessages: DelegationItem[] = [];
    const afterMessage = new Map<number, DelegationItem[]>();
    const trailingDelegations: DelegationItem[] = [];
    const messageTimes = messages.map(m => Date.parse(m.created_at));
    for (const item of delegations) {
        const dTime = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
        if (!Number.isFinite(dTime) || messages.length === 0) {
            trailingDelegations.push(item);
            continue;
        }
        let anchor = -1;
        for (let i = 0; i < messageTimes.length; i += 1) {
            const mTime = messageTimes[i]!;
            if (Number.isFinite(mTime) && mTime <= dTime) anchor = i;
        }
        if (anchor < 0) beforeMessages.push(item);
        else {
            const bucket = afterMessage.get(anchor);
            if (bucket) bucket.push(item);
            else afterMessage.set(anchor, [item]);
        }
    }
    const faceSize = compact ? (narrow ? 24 : 26) : (narrow ? 24 : 28);
    const faceGap = compact ? 8 : narrow ? 8 : 12;
    const actionStrip = compact ? 24 : 28;
    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? 12 : 24, minWidth: 0 }}>
            <DelegationCards items={beforeMessages} lookup={lookup} onOpen={onOpenThread} compact={compact} />
            {messages.map((message, index) => {
                const anchored = afterMessage.get(index) ?? [];
                if (message.role === 'user') {
                    return (
                        <Fragment key={message.id}>
                            <div
                                className="sai-msg sai-pop"
                                style={{ alignSelf: 'flex-end', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2, maxWidth: compact ? '90%' : narrow ? '92%' : 'min(82%, 600px)', minWidth: 0 }}
                            >
                                <div style={{
                                    maxWidth: '100%', background: `linear-gradient(0deg, ${agent.accentColor}0d, ${agent.accentColor}0d), ${T.raised}`,
                                    border: `1px solid ${T.hairline}`, borderRadius: '16px 16px 5px 16px', padding: compact ? '8px 12px' : '11px 16px',
                                    opacity: message.local ? 0.7 : 1, boxSizing: 'border-box',
                                }}>
                                    <div style={{ fontSize: compact ? 14 : 15, lineHeight: compact ? '22px' : '24px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: T.text }}>{message.content}</div>
                                </div>
                                <div className="sai-msg-actions" style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', minHeight: actionStrip, width: '100%' }}>
                                    <CopyButton text={message.content} compact={compact} />
                                </div>
                            </div>
                            <DelegationCards items={anchored} lookup={lookup} onOpen={onOpenThread} compact={compact} />
                        </Fragment>
                    );
                }
                const speaker = message.agent_id ? lookup(message.agent_id) : agent;
                return (
                    <Fragment key={message.id}>
                        <div className="sai-msg sai-pop" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                            <div style={{ display: 'flex', gap: faceGap, alignItems: 'flex-start', minWidth: 0 }}>
                                <AgentFace agent={speaker} size={faceSize} />
                                <div style={{ minWidth: 0, flex: 1 }}>
                                    <div style={{ fontSize: compact ? 11.5 : 12, lineHeight: '16px', color: readableAccent(speaker.accentColor), fontWeight: 600, marginBottom: compact ? 2 : 4 }}>{speaker.displayName}</div>
                                    <Markdown text={message.content} compact={compact} />
                                </div>
                            </div>
                            <div className="sai-msg-actions" style={{ display: 'flex', alignItems: 'center', minHeight: actionStrip, marginLeft: compact ? 32 : narrow ? 32 : 40 }}>
                                <CopyButton text={message.content} compact={compact} />
                            </div>
                        </div>
                        <DelegationCards items={anchored} lookup={lookup} onOpen={onOpenThread} compact={compact} />
                    </Fragment>
                );
            })}
            <DelegationCards items={trailingDelegations} lookup={lookup} onOpen={onOpenThread} compact={compact} />
            <SandboxCommandCards cards={sandboxCards} base={base} threadId={threadId} compact={compact} />
            {busy ? (
                <div className="sai-pop" style={{ display: 'flex', gap: faceGap, alignItems: 'flex-start', minWidth: 0 }}>
                    <AgentAvatar agent={agent} state={activity || stream ? 'working' : 'thinking'} size={compact ? 28 : 32} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: compact ? 11.5 : 12, lineHeight: '16px', color: readableAccent(agent.accentColor), fontWeight: 600, marginBottom: 4 }}>{agent.displayName}</div>
                        {stream ? <Markdown text={stream} compact={compact} /> : null}
                        <div className="sai-pulse" role="status" aria-live="polite" style={{ fontSize: 12, lineHeight: '18px', color: T.muted, marginTop: stream ? 6 : 0 }}>{activity ?? (stream ? 'Writing…' : 'Thinking…')}</div>
                        {runningLink ? <a href={threadHref(runningLink)} style={{ fontSize: 12, color: '#7dd3fc', textDecoration: 'underline', textUnderlineOffset: 3 }}>Open delegated thread →</a> : null}
                    </div>
                </div>
            ) : null}
            <div ref={endRef} />
        </div>
    );
};

/* ---- Composer ---- */

type ContextFlags = { tickets: boolean; kb: boolean; contacts: boolean };

type ComposerProps = {
    value: string;
    onChange: (value: string) => void;
    onSend: () => void;
    onCancel: () => void;
    phase: Phase;
    accent: string;
    placeholder: string;
    flags?: ContextFlags;
    onFlags?: (flags: ContextFlags) => void;
    onFiles?: (files: File[]) => void;
    compact?: boolean;
};

const Composer = ({ value, onChange, onSend, onCancel, phase, accent, placeholder, flags, onFlags, onFiles, compact = false }: ComposerProps) => {
    const busy = phase === 'running' || phase === 'sending';
    const disabled = phase === 'loading';
    const areaRef = useRef<HTMLTextAreaElement | null>(null);
    const fileRef = useRef<HTMLInputElement | null>(null);
    const helpId = useId();
    // Grow with the controlled value (including after send / reset), capped for long drafts.
    useEffect(() => {
        const area = areaRef.current;
        if (!area) return;
        const max = compact ? 100 : Math.min(200, Math.max(96, window.innerHeight * 0.3));
        area.style.height = 'auto';
        const next = Math.min(area.scrollHeight, max);
        area.style.height = `${Math.max(34, next)}px`;
        area.style.overflowY = area.scrollHeight > Math.max(34, next) + 1 ? 'auto' : 'hidden';
    }, [value, compact]);
    const sendDisabled = disabled || value.trim().length === 0;
    const fg = accentFg(accent);
    const sendSize = compact ? 32 : 36;
    const flagButton = (key: keyof ContextFlags, label: string) => {
        const on = flags?.[key] === true;
        return (
            <button
                key={key}
                type="button"
                className="sai-chip"
                aria-pressed={on}
                onClick={() => flags && onFlags?.({ ...flags, [key]: !flags[key] })}
                style={{
                    display: 'inline-flex', alignItems: 'center', gap: 4, height: 28, padding: '0 10px', borderRadius: 999,
                    fontSize: 12, lineHeight: '18px', fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap',
                    border: `1px solid ${on ? `${accent}40` : T.hairlineHi}`,
                    background: on ? `${accent}18` : 'transparent',
                    color: on ? T.text : T.muted,
                }}
            >
                {on ? <Icon path={ICON.check} size={11} /> : null}
                {label}
            </button>
        );
    };
    const compactInline = compact && !(flags && onFlags);
    return (
        <div
            className="sai-composer"
            data-compact={compact ? 'true' : undefined}
            style={{
                display: 'flex', flexDirection: compactInline ? 'row' : 'column', alignItems: compactInline ? 'flex-end' : undefined, gap: compactInline ? 8 : 0,
                background: T.card, border: `1px solid ${T.borderHi}`,
                borderRadius: compact ? 14 : 20, padding: compact ? '8px 8px 8px 12px' : '14px 14px 10px', boxSizing: 'border-box',
                boxShadow: compact ? '0 8px 22px rgba(0,0,0,.28)' : '0 10px 28px rgba(0,0,0,.32)',
                ...cssVars({ '--sai-accent-border': `${accent}80`, '--sai-accent-glow': `${accent}22` }),
            }}
        >
            <textarea
                ref={areaRef}
                value={value}
                disabled={disabled}
                rows={1}
                maxLength={16000}
                placeholder={placeholder}
                aria-label="Message"
                aria-describedby={helpId}
                onChange={event => onChange(event.target.value)}
                onPaste={event => {
                    if (!onFiles) return;
                    const pasted = event.clipboardData?.files;
                    if (pasted && pasted.length > 0) {
                        event.preventDefault();
                        onFiles(Array.from(pasted));
                    }
                }}
                onKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        if (!busy && value.trim().length > 0) onSend();
                    }
                }}
                className="sai-scroll"
                style={{
                    width: '100%', flex: compactInline ? 1 : undefined, minWidth: 0, boxSizing: 'border-box', background: 'transparent', color: T.text, border: 0, outline: 'none',
                    resize: 'none', padding: compactInline ? '4px 0' : 0, margin: 0, fontFamily: 'inherit', minHeight: compactInline ? 24 : 34,
                    maxHeight: compact ? 100 : 'min(200px, 30dvh)', overflowY: 'hidden', display: 'block',
                }}
            />
            <span id={helpId} className="sai-sr-only">Press Enter to send, Shift+Enter for a new line.</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: compactInline ? 0 : 10, minWidth: 0, flexShrink: compactInline ? 0 : undefined }}>
                {flags && onFlags ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        {flagButton('tickets', 'Tickets')}
                        {flagButton('kb', 'KB')}
                        {flagButton('contacts', 'Contacts')}
                    </div>
                ) : null}
                <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    {onFiles ? (
                        <>
                            <input
                                ref={fileRef}
                                type="file"
                                multiple
                                tabIndex={-1}
                                aria-hidden="true"
                                style={{ display: 'none' }}
                                onChange={event => {
                                    const picked = Array.from(event.target.files ?? []);
                                    event.target.value = '';
                                    if (picked.length > 0) onFiles(picked);
                                }}
                            />
                            <button
                                type="button"
                                className="sai-icon-btn"
                                onClick={() => fileRef.current?.click()}
                                disabled={disabled}
                                aria-label="Attach files"
                                title="Attach files (or drag & drop)"
                                style={{
                                    width: compact ? 30 : 32, height: compact ? 30 : 32, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                                    background: 'transparent', border: 0, borderRadius: 9, color: T.muted, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1,
                                }}
                            >
                                <Icon path={ICON.paperclip} size={compact ? 15 : 16} />
                            </button>
                        </>
                    ) : null}
                    {busy ? (
                        <button
                            type="button"
                            className="sai-stop sai-icon-btn"
                            onClick={onCancel}
                            aria-label="Stop"
                            title="Stop generating"
                            style={{
                                width: sendSize, height: sendSize, padding: 0, display: 'grid', placeItems: 'center', borderRadius: '50%', cursor: 'pointer',
                                background: 'rgba(248,113,113,.16)', border: '1px solid rgba(248,113,113,.42)', color: '#fca5a5',
                            }}
                        >
                            <svg width={14} height={14} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
                        </button>
                    ) : (
                        <button
                            type="button"
                            onClick={onSend}
                            disabled={sendDisabled}
                            aria-label="Send"
                            title="Send"
                            style={{
                                width: sendSize, height: sendSize, padding: 0, display: 'grid', placeItems: 'center', borderRadius: '50%', border: 0,
                                cursor: sendDisabled ? 'not-allowed' : 'pointer',
                                background: sendDisabled ? T.raised : accent, color: sendDisabled ? T.muted : fg,
                                transition: 'background-color .15s ease, color .15s ease, opacity .15s ease', opacity: sendDisabled ? 0.8 : 1,
                            }}
                        >
                            <Icon path={ICON.arrowUp} size={18} />
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
};

const ErrorBanner = ({ code, onClose }: { code: string; onClose: () => void }) => (
    <div role="alert" style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8, border: '1px solid #7f1d1d99', background: '#450a0a66', color: '#fca5a5', borderRadius: 10, padding: '8px 10px', fontSize: 13, lineHeight: 1.4 }}>
        <span>{errorCopy(code)}</span>
        <button type="button" onClick={onClose} aria-label="Dismiss" style={{ background: 'transparent', border: 0, color: 'inherit', cursor: 'pointer', padding: 0 }}><Icon path={ICON.close} size={14} /></button>
    </div>
);

const PromptChips = ({ agent, onPick, compact = false }: { agent: AgentInfo; onPick: (prompt: string) => void; compact?: boolean }) => {
    const prompts = agent.suggestedPrompts.slice(0, compact ? 2 : 3);
    if (prompts.length === 0) return null;
    if (compact) {
        return (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {prompts.map(prompt => (
                    <button
                        key={prompt} className="sai-touch"
                        type="button"
                        onClick={() => onPick(prompt)}
                        style={{ flex: '1 1 100%', display: 'flex', justifyContent: 'space-between', gap: 8, overflowWrap: 'anywhere', textAlign: 'left', padding: 10, borderRadius: 13, border: `1px solid ${agent.accentColor}44`, background: `linear-gradient(145deg, ${agent.accentColor}14, transparent), ${T.card}`, color: T.text, fontSize: 12.5, cursor: 'pointer', lineHeight: 1.35 }}
                    >
                        {prompt}<span aria-hidden="true" style={{ color: agent.accentColor }}>↗</span>
                    </button>
                ))}
            </div>
        );
    }
    return (
        <div style={{ display: 'flex', flexDirection: 'column', width: '100%', borderBottom: `1px solid ${T.hairline}`, minWidth: 0 }}>
            {prompts.map(prompt => (
                <button
                    key={prompt}
                    type="button"
                    className="sai-prompt-row"
                    onClick={() => onPick(prompt)}
                    style={{
                        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, width: '100%', minHeight: 50,
                        padding: '10px 12px', boxSizing: 'border-box', background: 'transparent', border: 0, borderTop: `1px solid ${T.hairline}`,
                        borderRadius: 8, color: T.muted, fontSize: 14, lineHeight: '21px', fontWeight: 400, textAlign: 'left',
                        cursor: 'pointer', overflowWrap: 'anywhere',
                    }}
                >
                    <span style={{ minWidth: 0 }}>{prompt}</span>
                    <span aria-hidden="true" style={{ flexShrink: 0, display: 'inline-flex', color: 'currentColor' }}><Icon path={ICON.arrowUpRight} size={15} /></span>
                </button>
            ))}
        </div>
    );
};

/* -------------------------------------------------------------------------- */
/* overlays — global floating companion                                       */
/* -------------------------------------------------------------------------- */

type OverlayProps = { currentPath?: string; securityLevel?: string; apiBase?: string };
type PageContextInfo = { surface: 'tickets' | 'kb' | 'contacts' | 'scratchpad'; recordId?: string; label: string };

/** The record the user is looking at, read from the live `pathname + search`. */
const parsePageContext = (path: string): PageContextInfo | null => {
    let url: URL;
    try { url = new URL(path, 'http://sidecar.local'); } catch { return null; }
    const pathname = url.pathname.replace(/\/+$/, '');
    const pick = (name: string) => {
        const value = url.searchParams.get(name);
        return value && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) ? value : undefined;
    };
    if (pathname === '/p/plugin.tickets') {
        const recordId = pick('ticket');
        return { surface: 'tickets', recordId, label: recordId ? 'Ticket in view' : 'Tickets' };
    }
    if (pathname === '/p/plugin.kb') {
        const recordId = pick('article');
        return { surface: 'kb', recordId, label: recordId ? 'KB article in view' : 'Knowledge base' };
    }
    if (pathname === '/p/plugin.contacts') {
        const recordId = pick('contact');
        return { surface: 'contacts', recordId, label: recordId ? 'Contact in view' : 'Contacts' };
    }
    if (pathname === '/p/plugin.scratchpad') return { surface: 'scratchpad', label: 'Scratchpad' };
    return null;
};

const AiOverlayInner = ({ currentPath = '', apiBase }: OverlayProps) => {
    const base = safeBase(apiBase);
    const [open, setOpen] = useState(false);
    const [chosenId, setChosenId] = useState<AgentId>(() => store.get(AGENT_KEY) ?? FALLBACK_ID);
    const [draft, setDraft] = useState('');
    const [notice, setNotice] = useState<UploadNotice | null>(null);
    const [usePage, setUsePage] = useState(true);
    const { status, loading, refresh } = useStatus(base);
    const { roster, lookup } = useAgents(base);
    const agent = activeAgent(roster, chosenId);
    const agentId = agent.id;
    const conversation = useConversation(base, undefined, id => lookup(id).displayName);
    const { open: openThread, reset, thread, applyThread } = conversation;
    const loadedFor = useRef<AgentId | null>(null);
    const launcherRef = useRef<HTMLButtonElement | null>(null);
    const pageContext = useMemo(() => parsePageContext(currentPath), [currentPath]);
    const configured = status ? status.mode !== 'unconfigured' : null;
    const { avatarState, presence } = companionPresence(conversation, configured);
    const uploads = useFileUploads({
        base,
        sandboxAvailable: status?.sandboxAvailable === true,
        agentId,
        thread,
        openThread,
        applyThread,
        setDraft,
        setNotice,
    });

    // Restore this character's quick thread the first time the panel opens and whenever the character changes.
    useEffect(() => {
        if (!open || loadedFor.current === agentId) return;
        loadedFor.current = agentId;
        const remembered = store.get(overlayThreadKey(agentId));
        if (remembered) {
            void openThread(remembered).then(found => { if (!found) store.set(overlayThreadKey(agentId), null); });
        } else {
            reset();
        }
    }, [open, agentId, openThread, reset]);

    useEffect(() => {
        if (thread && thread.agent_id === agentId) store.set(overlayThreadKey(agentId), thread.id);
    }, [thread, agentId]);

    const choose = (next: AgentId) => {
        if (next === agentId) return;
        store.set(AGENT_KEY, next);
        setChosenId(next);
        setDraft('');
    };

    const send = (text: string) => {
        if (!text.trim()) return;
        setDraft('');
        void conversation.send(text, {
            agentId,
            pageContext: usePage && pageContext ? { surface: pageContext.surface, ...(pageContext.recordId ? { recordId: pageContext.recordId } : {}) } : null,
        });
    };

    const newChat = () => {
        store.set(overlayThreadKey(agentId), null);
        reset();
        setDraft('');
    };

    const toggle = () => {
        setOpen(value => {
            if (!value) void refresh();
            return !value;
        });
    };

    return (
        <>
            <GlobalStyle />
            {open ? (
                <section
                    className="sai-drawer sai-app"
                    aria-label="Sidecar AI"
                    {...uploads.dragHandlers}
                    onKeyDown={event => {
                        if (event.key !== 'Escape' || event.defaultPrevented) return;
                        event.stopPropagation();
                        setOpen(false);
                        launcherRef.current?.focus();
                    }}
                    style={{
                        position: 'fixed', right: 16, zIndex: 70, width: 'min(26rem, calc(100vw - 2rem))',
                        height: '38rem', minHeight: 0, boxSizing: 'border-box',
                        display: 'flex', flexDirection: 'column', background: T.card, color: T.text, border: `1px solid ${T.borderHi}`,
                        borderRadius: 18, boxShadow: '0 24px 60px rgba(0,0,0,.55)', overflow: 'hidden',
                    }}
                >
                    {uploads.dragActive ? <DropOverlay accent={agent.accentColor} inset={6} /> : null}
                    <header style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderBottom: `1px solid ${T.border}`, background: T.panel }}>
                        <AgentAvatar agent={agent} state={avatarState} size={44} />
                        <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontWeight: 600, fontSize: 15, display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                                <span style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>{agent.displayName}</span>
                                <ModelBadge model={agent.model} />
                            </div>
                            <div style={{ fontSize: 11.5, color: T.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{agent.role}</div>
                        </div>
                        <button type="button" className="sai-icon-btn" onClick={newChat} aria-label="New chat" title="New chat" style={{ width: 32, height: 32, flexShrink: 0, display: 'grid', placeItems: 'center', background: 'transparent', border: 0, borderRadius: 8, color: T.muted, cursor: 'pointer', padding: 0 }}><Icon path={ICON.plus} /></button>
                        <button type="button" className="sai-icon-btn" onClick={toggle} aria-label="Close" title="Close" style={{ width: 32, height: 32, flexShrink: 0, display: 'grid', placeItems: 'center', background: 'transparent', border: 0, borderRadius: 8, color: T.muted, cursor: 'pointer', padding: 0 }}><Icon path={ICON.close} /></button>
                    </header>

                    {roster.length > 1 && (
                        <div className="sai-scroll" role="group" aria-label="Characters" style={{ display: 'flex', flexShrink: 0, minWidth: 0, gap: 6, padding: '7px 12px', overflowX: 'auto' }}>
                            {roster.map(item => (
                                <button
                                    key={item.id}
                                    type="button"
                                    className="sai-touch"
                                    aria-pressed={item.id === agentId}
                                    aria-label={item.displayName}
                                    title={item.displayName}
                                    onClick={() => choose(item.id)}
                                    style={{
                                        display: 'flex', flexShrink: 0, padding: 1, borderRadius: 12, cursor: 'pointer', background: item.id === agentId ? `${item.accentColor}2e` : 'transparent',
                                        border: `1.5px solid ${item.id === agentId ? item.accentColor : 'transparent'}`, opacity: item.id === agentId ? 1 : 0.75,
                                    }}
                                >
                                    <AgentAvatar agent={item} state={item.id === agentId ? avatarState : configured === false ? 'offline' : 'idle'} size={34} />
                                </button>
                            ))}
                        </div>
                    )}

                    <div style={{ display: 'flex', flexShrink: 0, flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '5px 12px', borderBottom: `1px solid ${T.border}` }}>
                        <StatusPill status={status} loading={loading} />
                        <SandboxPill
                            base={base}
                            thread={thread}
                            available={status?.sandboxAvailable === true}
                            onThreadUpdated={applyThread}
                            refreshKey={`${conversation.sandboxRefresh}:${conversation.phase}`}
                        />
                        {pageContext ? (
                            <button
                                type="button"
                                className="sai-touch" aria-pressed={usePage}
                                onClick={() => setUsePage(value => !value)}
                                title={`Share what you are looking at with this conversation (${pageContext.label})`}
                                style={{
                                    display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0, marginLeft: 'auto', padding: '3px 8px', borderRadius: 999, fontSize: 12, cursor: 'pointer',
                                    border: `1px solid ${usePage ? agent.accentColor : T.borderHi}`, background: usePage ? `${agent.accentColor}26` : 'transparent', color: usePage ? T.text : T.muted,
                                }}
                            >
                                <Icon path={ICON.paperclip} size={12} />
                                <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{pageContext.label}</span>
                                {usePage ? null : '(off)'}
                            </button>
                        ) : null}
                    </div>

                    <div className="sai-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 15px' }}>
                        {conversation.messages.length === 0 && conversation.phase === 'idle' ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                                <div style={{ fontSize: 14, lineHeight: 1.5, color: T.muted }}>{agent.greeting}</div>
                                <PromptChips agent={agent} compact onPick={send} />
                            </div>
                        ) : (
                            <Transcript agent={agent} lookup={lookup} messages={conversation.messages} stream={conversation.stream} activity={conversation.activity} phase={conversation.phase} compact delegations={conversation.delegations} sandboxCards={conversation.sandboxCards} base={base} threadId={thread?.id ?? null} />
                        )}
                    </div>

                    <div style={{ padding: '4px 12px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {notice ? (
                            <div role="status" style={{ padding: '7px 10px', borderRadius: 10, fontSize: 12.5, lineHeight: 1.4, border: `1px solid ${notice.tone === 'ok' ? '#064e3b' : '#7f1d1d99'}`, background: notice.tone === 'ok' ? '#022c2299' : '#450a0a66', color: notice.tone === 'ok' ? '#6ee7b7' : '#fca5a5' }}>
                                {notice.text}
                            </div>
                        ) : null}
                        {conversation.error ? <ErrorBanner code={conversation.error} onClose={() => conversation.setError(null)} /> : null}
                        <UploadChipBar items={uploads.uploads} onRemove={uploads.removeUpload} />
                        <Composer
                            compact
                            value={draft}
                            onChange={setDraft}
                            onSend={() => send(draft)}
                            onCancel={() => void conversation.cancel()}
                            phase={conversation.phase}
                            accent={agent.accentColor}
                            placeholder={`Message ${agent.displayName}…`}
                            onFiles={files => { void uploads.uploadFiles(files); }}
                        />
                        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                            <a href={PAGE_HREF} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#7dd3fc', textDecoration: 'none' }}>
                                <Icon path={ICON.expand} size={12} /> Open full workspace
                            </a>
                            {thread && thread.sandbox_enabled ? (
                                <a href={threadFilesHref(thread.id)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#7dd3fc', textDecoration: 'none' }}>
                                    <Icon path={ICON.folder} size={12} /> View all files
                                </a>
                            ) : null}
                        </div>
                    </div>
                </section>
            ) : null}

            <button
                ref={launcherRef}
                type="button"
                onClick={toggle}
                aria-label={open ? 'Close Sidecar AI' : `Open Sidecar AI with ${agent.displayName}`}
                aria-expanded={open} className="sai-touch"
                style={{
                    position: 'fixed', right: 16, bottom: 16, zIndex: 70, display: 'flex', alignItems: 'center', gap: 8, padding: '5px 16px 5px 6px', maxWidth: 'calc(100vw - 32px)', cursor: 'pointer',
                    background: T.card, color: T.text, border: `1px solid ${agent.accentColor}99`, borderRadius: 999, boxShadow: '0 8px 24px rgba(0,0,0,.45)',
                }}
            >
                <AgentAvatar preload agent={agent} state={avatarState} size={64} />
                <span style={{ display: 'grid', justifyItems: 'start', gap: 3, minWidth: 0 }}>
                    <span style={{ maxWidth: '100%', whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden', fontSize: 13.5, fontWeight: 600 }}>{agent.displayName}</span>
                    {avatarState === 'working' || avatarState === 'thinking' ? <Presence label={presence} accent={agent.accentColor} /> : null}
                </span>
            </button>
        </>
    );
};

/** Hidden on the full workspace so the companion never doubles up with the page it launches. */
export const AiOverlay = (props: OverlayProps) => {
    const pathname = (props.currentPath ?? '').split(/[?#]/)[0];
    if (pathname === PAGE_HREF || pathname.startsWith(`${PAGE_HREF}/`)) return null;
    return <AiOverlayInner {...props} />;
};

/* -------------------------------------------------------------------------- */
/* pages — full Sidecar AI workspace (`/p/plugin.ai`)                         */
/* -------------------------------------------------------------------------- */

type PageProps = { subpath?: string; apiBase?: string };

const useNarrow = (): boolean => {
    const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 899px)').matches);
    useEffect(() => {
        if (typeof window.matchMedia !== 'function') return undefined;
        const query = window.matchMedia('(max-width: 899px)');
        const update = () => setNarrow(query.matches);
        query.addEventListener?.('change', update);
        return () => query.removeEventListener?.('change', update);
    }, []);
    return narrow;
};

const FieldLabel = ({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) => (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5, color: T.muted }}>
        <span style={{ fontWeight: 600, color: T.text }}>{label}</span>
        {children}
        {hint ? <span style={{ fontSize: 11.5, color: T.dim }}>{hint}</span> : null}
    </label>
);

/* -------------------------------------------------------------------------- */
/* Character manager (administrators): add / edit / import / export            */
/* -------------------------------------------------------------------------- */

const PACK_FORMAT = 'sidecar-ai-characters';
const PACK_VERSION = 1;
/** Base64 characters per upload request (96 KB): each PUT body stays far below the host's 256 KiB limit. */
const CHUNK_CHARS = 96 * 1024;
const MAX_ASSET_BYTES = 2_621_440;
const IMAGE_MIMES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp'];

const SLOT_LABEL: Record<AssetSlot, string> = {
    avatar: 'avatar image', portrait: 'portrait image', idle: 'idle strip', thinking: 'thinking strip', working: 'working strip',
    success: 'success strip', warning: 'warning strip', excited: 'excited strip', offline: 'offline strip',
};

const slugify = (value: string): string => {
    const slug = value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '');
    return AGENT_SLUG.test(slug) ? slug : 'character';
};

const randomId = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;

/** The image type from the first bytes of a base64 string (PNG, JPEG, WebP only), like the server. */
const sniffMime = (base64: string): string | null => {
    if (base64.length < 16) return null;
    let head: string;
    try { head = atob(base64.slice(0, 16)); } catch { return null; }
    const code = (index: number) => head.charCodeAt(index);
    if (code(0) === 0x89 && head.slice(1, 4) === 'PNG') return 'image/png';
    if (code(0) === 0xff && code(1) === 0xd8 && code(2) === 0xff) return 'image/jpeg';
    if (head.slice(0, 4) === 'RIFF' && head.slice(8, 12) === 'WEBP') return 'image/webp';
    return null;
};

const parseDataUrl = (value: unknown): { mime: string; base64: string } | null => {
    if (typeof value !== 'string' || !value.startsWith('data:')) return null;
    const comma = value.indexOf(',');
    if (comma < 0) return null;
    const header = value.slice(5, comma);
    if (!/;base64$/i.test(header)) return null;
    const base64 = value.slice(comma + 1);
    const mime = sniffMime(base64) ?? header.replace(/;base64$/i, '').toLowerCase();
    return { mime, base64 };
};

const blobToDataUrl = (blob: Blob): Promise<string> => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.readAsDataURL(blob);
});

const readFileText = (file: File): Promise<string> => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.readAsText(file);
});

const downloadJson = (filename: string, payload: unknown) => {
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(href), 10_000);
};

/** Uploads one image slot in <= 96 KB base64 chunks. Returns an error code, or `null` on success. */
const uploadAsset = async (
    base: string,
    agentId: string,
    slot: AssetSlot,
    mime: string,
    base64: string,
    onChunk?: (done: number, total: number) => void,
): Promise<string | null> => {
    if (!IMAGE_MIMES.includes(mime)) return 'unsupported_media_type';
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    if (Math.floor((base64.length * 3) / 4) - padding > MAX_ASSET_BYTES) return 'payload_too_large';
    const total = Math.max(1, Math.ceil(base64.length / CHUNK_CHARS));
    const uploadId = randomId();
    const url = `${base}/agents/${enc(agentId)}/assets/${slot}`;
    for (let index = 0; index < total; index += 1) {
        const data = base64.slice(index * CHUNK_CHARS, (index + 1) * CHUNK_CHARS);
        const body = total > 1 ? { uploadId, mimeType: mime, chunkIndex: index, totalChunks: total, data } : { mimeType: mime, data };
        let result = await api(url, { method: 'PUT', body });
        if (!result.ok && (result.status === 0 || result.status === 503)) result = await api(url, { method: 'PUT', body });
        if (!result.ok) return errorCode(result);
        onChunk?.(index + 1, total);
        if (index === total - 1 && !(isRecord(result.body) && result.body.complete === true)) return 'unavailable';
    }
    return null;
};

type PackCharacter = {
    id: string;
    displayName: string;
    role: string;
    tagline: string;
    description: string;
    accentColor: string;
    greeting: string;
    systemPrompt: string;
    suggestedPrompts: string[];
    enabled: boolean;
    sortOrder: number;
    spriteConfig: SpriteConfig;
    model: string | null;
    assets: Partial<Record<AssetSlot, string>>;
};

const fetchDataUrl = async (url: string): Promise<string | null> => {
    try {
        const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) return null;
        const url64 = await blobToDataUrl(await response.blob());
        return parseDataUrl(url64) ? url64 : null;
    } catch {
        return null;
    }
};

/** One character in the portable v1 format, images inlined as `data:<mime>;base64,...`. */
const exportCharacter = async (
    base: string,
    agent: AgentInfo,
    onSlot?: (slot: AssetSlot) => void,
    onMissing?: (slot: AssetSlot) => void,
): Promise<PackCharacter> => {
    const assets: Partial<Record<AssetSlot, string>> = {};
    for (const slot of ASSET_SLOTS) {
        if (!agent.availableAssets.includes(slot)) continue;
        onSlot?.(slot);
        const dataUrl = await fetchDataUrl(`${base}/agents/${enc(agent.id)}/assets/${slot}`);
        if (dataUrl) assets[slot] = dataUrl;
        else onMissing?.(slot);
    }
    return {
        id: agent.id,
        displayName: agent.displayName,
        role: agent.role,
        tagline: agent.tagline,
        description: agent.description,
        accentColor: agent.accentColor,
        greeting: agent.greeting,
        systemPrompt: agent.systemPrompt ?? '',
        suggestedPrompts: agent.suggestedPrompts,
        enabled: agent.enabled,
        sortOrder: agent.sortOrder,
        spriteConfig: agent.spriteConfig,
        model: agent.model,
        assets,
    };
};

type ImportEntry = { id: string; name: string; body: Record<string, unknown>; assets: Array<[AssetSlot, { mime: string; base64: string }]> };

/** Validates and sanitises one pack entry into a `POST agents` body plus its decoded assets. `null` = not a character. */
const toImportEntry = (value: unknown): ImportEntry | null => {
    if (!isRecord(value)) return null;
    const displayName = str(value.displayName).trim().slice(0, 80) || str(value.name).trim().slice(0, 80);
    const rawId = typeof value.id === 'string' ? value.id : '';
    if (!displayName && !rawId) return null;
    const id = AGENT_SLUG.test(rawId) ? rawId : slugify(displayName || rawId);
    const body: Record<string, unknown> = { id, displayName: displayName || id };
    const setText = (key: string, max: number) => { if (typeof value[key] === 'string') body[key] = (value[key] as string).trim().slice(0, max); };
    setText('role', 200); setText('tagline', 300); setText('description', 2000); setText('greeting', 1000);
    if (typeof value.systemPrompt === 'string') body.systemPrompt = value.systemPrompt.slice(0, 8000);
    if (typeof value.accentColor === 'string' && HEX_COLOR.test(value.accentColor)) body.accentColor = value.accentColor;
    if (Array.isArray(value.suggestedPrompts)) {
        body.suggestedPrompts = value.suggestedPrompts
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map(item => item.trim().slice(0, 300)).slice(0, 8);
    }
    if (typeof value.enabled === 'boolean') body.enabled = value.enabled;
    if (Number.isInteger(value.sortOrder)) body.sortOrder = Math.max(-1_000_000, Math.min(1_000_000, value.sortOrder as number));
    {
        const packModel = modelOf(value.model);
        if (packModel) body.model = packModel;
    }
    if (isRecord(value.spriteConfig)) {
        const sprite: Record<string, unknown> = {};
        const frames = Number(value.spriteConfig.frames);
        const fps = Number(value.spriteConfig.fps);
        if (Number.isFinite(frames) && frames >= 1 && frames <= 64) sprite.frames = Math.round(frames);
        if (Number.isFinite(fps) && fps >= 1 && fps <= 60) sprite.fps = Math.round(fps);
        if (Array.isArray(value.spriteConfig.pingpongStates)) {
            sprite.pingpongStates = value.spriteConfig.pingpongStates.filter((item): item is string => typeof item === 'string' && SPRITE_STATES.includes(item));
        }
        body.spriteConfig = sprite;
    }
    const assets: ImportEntry['assets'] = [];
    if (isRecord(value.assets)) {
        for (const slot of ASSET_SLOTS) {
            const parsed = parseDataUrl(value.assets[slot]);
            if (parsed) assets.push([slot, parsed]);
        }
    }
    return { id, name: displayName || id, body, assets };
};

/** The accepted shapes: the v1 wrapper, a bare list, or a single character object. */
const packEntries = (value: unknown): ImportEntry[] | string => {
    let raw: unknown[];
    if (isRecord(value) && Array.isArray(value.characters)) {
        if (value.format !== undefined && value.format !== PACK_FORMAT) return 'This file is not a Sidecar AI character pack.';
        if (typeof value.version === 'number' && value.version > PACK_VERSION) return 'This pack was made by a newer version of Sidecar AI.';
        raw = value.characters;
    } else if (Array.isArray(value)) {
        raw = value;
    } else if (isRecord(value)) {
        raw = [value];
    } else {
        return 'This file does not contain any characters.';
    }
    const entries = raw.map(toImportEntry).filter((entry): entry is ImportEntry => entry !== null);
    return entries.length > 0 ? entries.slice(0, 64) : 'This file does not contain any characters.';
};

type ModelChoice = { id: string; label: string; selectable: boolean; default: boolean; vision: boolean };
type ModelCatalog = { loaded: boolean; backendMode: string; defaultModel: string; mode: string; choices: ModelChoice[] };
const EMPTY_CATALOG: ModelCatalog = { loaded: false, backendMode: 'unconfigured', defaultModel: '', mode: 'manual', choices: [] };

const parseModelCatalog = (body: unknown): ModelCatalog => {
    if (!isRecord(body)) return EMPTY_CATALOG;
    const choices = Array.isArray(body.choices)
        ? body.choices.flatMap((item): ModelChoice[] => {
            if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0) return [];
            return [{ id: item.id, label: str(item.label).trim() || item.id, selectable: item.selectable !== false, default: item.default === true, vision: item.vision === true }];
        })
        : [];
    return { loaded: true, backendMode: str(body.backendMode, 'unconfigured'), defaultModel: str(body.defaultModel), mode: str(body.mode, 'manual'), choices };
};

/** Per-character model: a searchable list when the Sidecar AI backend publishes a catalog, a plain text input otherwise. */
const ModelPicker = ({ value, catalog, onChange }: { value: string; catalog: ModelCatalog; onChange: (model: string) => void }) => {
    const selectable = catalog.choices.filter(choice => choice.selectable);
    const [filter, setFilter] = useState('');
    const [custom, setCustom] = useState(() => value.length > 0 && !selectable.some(choice => choice.id === value));
    const defaultLabel = `Use default${catalog.defaultModel ? ` (${catalog.defaultModel})` : ''}`;
    const needle = filter.trim().toLowerCase();
    const shown = selectable.filter(choice => needle.length === 0 || choice.id.toLowerCase().includes(needle) || choice.label.toLowerCase().includes(needle) || choice.id === value);
    const asList = selectable.length > 0 && !custom;
    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5, color: T.muted }}>
            <span style={{ fontWeight: 600, color: T.text }}>Model</span>
            {asList ? (
                <>
                    <input style={inputStyle} value={filter} placeholder="Filter models…" aria-label="Filter models" onChange={event => setFilter(event.target.value)} />
                    <select style={inputStyle} aria-label="Model" value={value} onChange={event => onChange(event.target.value)}>
                        <option value="">{defaultLabel}</option>
                        {value.length > 0 && !shown.some(choice => choice.id === value) ? (
                            <option value={value}>{value} (current)</option>
                        ) : null}
                        {shown.map(choice => (
                            <option key={choice.id} value={choice.id}>{choice.label === choice.id ? choice.id : `${choice.label} (${choice.id})`}{choice.vision ? ' [vision]' : ''}</option>
                        ))}
                    </select>
                </>
            ) : (
                <input style={inputStyle} aria-label="Model" value={value} maxLength={100} spellCheck={false} placeholder={defaultLabel || 'Use default (anthropic/claude-sonnet-4)'} onChange={event => onChange(event.target.value)} />
            )}
            <span style={{ fontSize: 11.5, color: T.dim, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <span>{asList ? 'Leave on default to follow the backend’s default model.' : 'Optional. Leave empty to use the default model.'}</span>
                {selectable.length > 0 ? (
                    <button type="button" className="app-secondary-button" onClick={() => setCustom(current => !current)} style={{ padding: '1px 8px', fontSize: 11.5 }}>
                        {custom ? 'Pick from list' : 'Enter a custom model ID'}
                    </button>
                ) : null}
            </span>
        </div>
    );
};

const ModelBadge = ({ model }: { model: string | null }) => (model ? (
    <span title={`Uses model ${model}`} style={{ fontSize: 10.5, fontWeight: 500, color: T.muted, border: `1px solid ${T.border}`, borderRadius: 999, padding: '0 6px', maxWidth: 'min(14rem, 100%)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-block', verticalAlign: 'middle' }}>{model}</span>
) : null);

const SPRITE_STATE_LABEL: Record<string, string> = { sleepy: 'sleepy (offline strip)' };

type FormState = {
    id: string; displayName: string; role: string; tagline: string; description: string; accentColor: string; greeting: string;
    systemPrompt: string; prompts: string; frames: string; fps: string; pingpong: string[]; enabled: boolean; model: string;
};

const formFrom = (agent: AgentInfo | null): FormState => ({
    id: agent?.id ?? '',
    displayName: agent?.displayName ?? '',
    role: agent?.role ?? '',
    tagline: agent?.tagline ?? '',
    description: agent?.description ?? '',
    accentColor: agent?.accentColor ?? '#3b82f6',
    greeting: agent?.greeting ?? '',
    systemPrompt: agent?.systemPrompt ?? '',
    prompts: (agent?.suggestedPrompts ?? []).join('\n'),
    frames: String(agent?.spriteConfig.frames ?? DEFAULT_SPRITE.frames),
    fps: String(agent?.spriteConfig.fps ?? DEFAULT_SPRITE.fps),
    pingpong: agent?.spriteConfig.pingpongStates ?? DEFAULT_SPRITE.pingpongStates,
    enabled: agent?.enabled ?? true,
    model: agent?.model ?? '',
});

type Notice = { tone: 'ok' | 'error'; text: string };

const AnimationPreview = ({ agent, form, files, removals }: {
    agent: AgentInfo | null; form: FormState; files: Partial<Record<AssetSlot, File>>; removals: AssetSlot[];
}) => {
    const [state, setState] = useState<AvatarState>('idle');
    const [previews, setPreviews] = useState<Record<string, string>>({});
    const reduced = useReducedMotion();
    useEffect(() => {
        const urls: Record<string, string> = {};
        for (const [slot, file] of Object.entries(files)) {
            if (file && IMAGE_MIMES.includes(file.type) && file.size <= MAX_ASSET_BYTES) urls[slot] = URL.createObjectURL(file);
        }
        setPreviews(urls);
        return () => {
            for (const url of Object.values(urls)) {
                artCache.delete(url);
                URL.revokeObjectURL(url);
            }
        };
    }, [files]);

    const availableAssets = ASSET_SLOTS.filter(slot => !removals.includes(slot) && (files[slot] ? previews[slot] : agent?.availableAssets.includes(slot)));
    const accent = HEX_COLOR.test(form.accentColor) ? form.accentColor : FALLBACK_AGENT.accentColor;
    const frames = Number(form.frames);
    const fps = Number(form.fps);
    const preview: AgentInfo = {
        ...(agent ?? FALLBACK_AGENT), id: agent?.id ?? 'preview', displayName: form.displayName.trim() || FALLBACK_AGENT.displayName,
        accentColor: accent, availableAssets,
        spriteConfig: {
            frames: Number.isInteger(frames) && frames >= 1 && frames <= 64 ? frames : DEFAULT_SPRITE.frames,
            fps: Number.isInteger(fps) && fps >= 1 && fps <= 60 ? fps : DEFAULT_SPRITE.fps,
            pingpongStates: form.pingpong,
        },
    };
    const hasStrip = preview.availableAssets.includes(state);
    return (
        <section aria-label="Live Animation Preview" style={{ padding: 14, borderRadius: 14, border: `1px solid ${accent}44`, background: `linear-gradient(105deg, ${accent}1f, transparent), ${T.panel}`, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 18 }}>
            <AgentAvatar agent={preview} state={state} previews={previews} preload previewOffline size={132} />
            <div style={{ display: 'grid', gap: 10, flex: '1 1 230px', minWidth: 0 }}>
                <strong style={{ fontSize: 14 }}>Live Animation Preview</strong>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {STRIP_SLOTS.map(slot => (
                        <button key={slot} type="button" className="sai-touch" aria-pressed={state === slot} onClick={() => setState(slot)}
                            style={{ fontSize: 12, textTransform: 'capitalize', padding: '5px 9px', cursor: 'pointer', borderRadius: 9, color: T.text, border: `1px solid ${state === slot ? accent : T.borderHi}`, background: state === slot ? `${accent}33` : T.card }}>
                            {slot}
                        </button>
                    ))}
                </div>
                <div role="status" style={{ fontSize: 12, color: T.muted }}>
                    {hasStrip ? `${preview.spriteConfig.frames} frames · ${preview.spriteConfig.fps} fps` : 'No strip for this state. Showing fallback art.'}
                    {reduced ? ' Motion reduced.' : state === 'offline' && hasStrip ? ' Offline stays still outside the editor.' : ''}
                </div>
            </div>
        </section>
    );
};

const CharacterForm = ({ base, agent, existingIds, models, onSaved, onCancel }: {
    base: string;
    models: ModelCatalog;
    agent: AgentInfo | null;
    existingIds: readonly string[];
    onSaved: (text: string) => void;
    onCancel: () => void;
}) => {
    const creating = agent === null;
    const [form, setForm] = useState<FormState>(() => formFrom(agent));
    const [idTouched, setIdTouched] = useState(false);
    const [files, setFiles] = useState<Partial<Record<AssetSlot, File>>>({});
    const [removals, setRemovals] = useState<AssetSlot[]>([]);
    const [busy, setBusy] = useState(false);
    const [progress, setProgress] = useState('');
    const [error, setError] = useState('');
    const update = (patch: Partial<FormState>) => setForm(current => ({ ...current, ...patch }));

    const generatedId = (name: string): string => {
        const base0 = slugify(name);
        let candidate = base0;
        for (let n = 2; existingIds.includes(candidate) && n < 100; n += 1) candidate = `${base0.slice(0, 44)}-${n}`;
        return candidate;
    };

    const save = async () => {
        setError('');
        const displayName = form.displayName.trim();
        const id = creating ? (idTouched ? form.id.trim() : generatedId(displayName)) : agent.id;
        if (!displayName) return setError('Give the character a display name.');
        if (!AGENT_SLUG.test(id)) return setError('The ID must be 1-48 characters: lowercase letters, digits, "-" or "_".');
        if (creating && existingIds.includes(id)) return setError('A character with this ID already exists. Edit it, or choose another ID.');
        if (!HEX_COLOR.test(form.accentColor)) return setError('The accent colour must look like #3b82f6.');
        const frames = Number(form.frames);
        const fps = Number(form.fps);
        if (!Number.isInteger(frames) || frames < 1 || frames > 64) return setError('Frames must be a whole number from 1 to 64.');
        if (!Number.isInteger(fps) || fps < 1 || fps > 60) return setError('FPS must be a whole number from 1 to 60.');
        const modelValue = form.model.trim();
        if (modelValue && !modelOf(modelValue)) return setError(errorCopy('model_invalid'));

        const body = {
            displayName,
            role: form.role.trim(),
            tagline: form.tagline.trim(),
            description: form.description.trim(),
            accentColor: form.accentColor,
            greeting: form.greeting.trim(),
            systemPrompt: form.systemPrompt,
            suggestedPrompts: form.prompts.split('\n').map(line => line.trim()).filter(Boolean).slice(0, 8),
            spriteConfig: { frames, fps, pingpongStates: form.pingpong },
            enabled: form.enabled,
            model: modelValue || null,
        };
        setBusy(true);
        setProgress('Saving character…');
        const saved = creating
            ? await api(`${base}/agents`, { method: 'POST', body: { id, ...body } })
            : await api(`${base}/agents/${enc(id)}`, { method: 'PUT', body });
        if (!saved.ok) {
            setBusy(false);
            setProgress('');
            return setError(errorCopy(errorCode(saved)));
        }
        const failures: string[] = [];
        for (const slot of removals) {
            if (files[slot]) continue;
            setProgress(`Removing ${SLOT_LABEL[slot]}…`);
            const removed = await api(`${base}/agents/${enc(id)}/assets/${slot}`, { method: 'DELETE' });
            if (!removed.ok && removed.status !== 404) failures.push(`${slot}: ${errorCopy(errorCode(removed))}`);
        }
        for (const slot of ASSET_SLOTS) {
            const file = files[slot];
            if (!file) continue;
            setProgress(`Uploading ${SLOT_LABEL[slot]}…`);
            try {
                const parsed = parseDataUrl(await blobToDataUrl(file));
                if (!parsed) { failures.push(`${slot}: not a PNG, JPEG or WebP image.`); continue; }
                const code = await uploadAsset(base, id, slot, parsed.mime, parsed.base64, (done, total) => setProgress(`Uploading ${SLOT_LABEL[slot]} (${done}/${total})…`));
                if (code) failures.push(`${slot}: ${errorCopy(code)}`);
            } catch {
                failures.push(`${slot}: the file could not be read.`);
            }
        }
        setBusy(false);
        setProgress('');
        if (failures.length > 0) {
            setError(`Saved, but some images failed — ${failures.join(' · ')}`);
            return;
        }
        onSaved(`${displayName} saved.`);
    };

    const row = (children: ReactNode) => <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))', gap: 10 }}>{children}</div>;
    const present = new Set(agent?.availableAssets ?? []);

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 15, fontWeight: 600 }}>{creating ? 'Add character' : `Edit ${agent.displayName}`}</div>
            {row(<>
                <FieldLabel label="Display name">
                    <input style={inputStyle} value={form.displayName} maxLength={80} onChange={event => {
                        const name = event.target.value;
                        update({ displayName: name, ...(creating && !idTouched ? { id: generatedId(name) } : {}) });
                    }} />
                </FieldLabel>
                <FieldLabel label="ID" hint={creating ? 'Lowercase slug, generated from the name.' : 'The ID cannot change.'}>
                    <input
                        style={inputStyle}
                        value={form.id}
                        readOnly={!creating}
                        maxLength={48}
                        spellCheck={false}
                        onChange={event => { setIdTouched(true); update({ id: event.target.value.toLowerCase() }); }}
                    />
                </FieldLabel>
            </>)}
            {row(<>
                <FieldLabel label="Role"><input style={inputStyle} value={form.role} maxLength={200} onChange={event => update({ role: event.target.value })} /></FieldLabel>
                <FieldLabel label="Tagline"><input style={inputStyle} value={form.tagline} maxLength={300} onChange={event => update({ tagline: event.target.value })} /></FieldLabel>
            </>)}
            <ModelPicker value={form.model} catalog={models} onChange={model => update({ model })} />
            <FieldLabel label="Accent color">
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <input
                        type="color"
                        aria-label="Accent color picker"
                        value={HEX_COLOR.test(form.accentColor) ? form.accentColor : '#3b82f6'}
                        onChange={event => update({ accentColor: event.target.value })}
                        style={{ width: 40, height: 34, padding: 0, border: `1px solid ${T.borderHi}`, borderRadius: 8, background: 'transparent' }}
                    />
                    <input style={{ ...inputStyle, maxWidth: 140 }} value={form.accentColor} maxLength={7} spellCheck={false} onChange={event => update({ accentColor: event.target.value })} />
                </div>
            </FieldLabel>
            <FieldLabel label="Greeting"><textarea style={{ ...inputStyle, resize: 'vertical' }} rows={2} value={form.greeting} maxLength={1000} onChange={event => update({ greeting: event.target.value })} /></FieldLabel>
            <FieldLabel label="System prompt" hint="Sent to the model as this character's instructions.">
                <textarea style={{ ...inputStyle, resize: 'vertical' }} rows={5} value={form.systemPrompt} maxLength={8000} onChange={event => update({ systemPrompt: event.target.value })} />
            </FieldLabel>
            <FieldLabel label="Suggested prompts" hint="One per line (up to 8).">
                <textarea style={{ ...inputStyle, resize: 'vertical' }} rows={3} value={form.prompts} onChange={event => update({ prompts: event.target.value })} />
            </FieldLabel>
            <FieldLabel label="Description (optional)"><textarea style={{ ...inputStyle, resize: 'vertical' }} rows={2} value={form.description} maxLength={2000} onChange={event => update({ description: event.target.value })} /></FieldLabel>

            <fieldset style={{ border: `1px solid ${T.border}`, borderRadius: 12, padding: 12, margin: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
                <legend style={{ padding: '0 6px', fontSize: 12, fontWeight: 600, color: T.muted }}>Sprite animation</legend>
                {row(<>
                    <FieldLabel label="Frames per strip"><input style={inputStyle} inputMode="numeric" value={form.frames} onChange={event => update({ frames: event.target.value })} /></FieldLabel>
                    <FieldLabel label="Frames per second"><input style={inputStyle} inputMode="numeric" value={form.fps} onChange={event => update({ fps: event.target.value })} /></FieldLabel>
                </>)}
                <div style={{ fontSize: 12.5, color: T.muted }}>
                    <div style={{ fontWeight: 600, color: T.text, marginBottom: 4 }}>Ping-pong states (play forward, then back)</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                        {SPRITE_STATES.map(state => (
                            <label key={state} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                <input
                                    type="checkbox"
                                    checked={form.pingpong.includes(state)}
                                    onChange={event => update({ pingpong: event.target.checked ? [...form.pingpong, state] : form.pingpong.filter(item => item !== state) })}
                                />
                                {SPRITE_STATE_LABEL[state] ?? state}
                            </label>
                        ))}
                    </div>
                </div>
            </fieldset>

            <AnimationPreview agent={agent} form={form} files={files} removals={removals} />

            <fieldset style={{ border: `1px solid ${T.border}`, borderRadius: 12, padding: 12, margin: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <legend style={{ padding: '0 6px', fontSize: 12, fontWeight: 600, color: T.muted }}>Images (PNG, JPEG or WebP, up to 2.5 MB each)</legend>
                <div style={{ fontSize: 12, color: T.dim }}>Strips are one row of equally sized frames (e.g. 9 × 256 px = 2304 × 256). With no images the character shows a monogram badge.</div>
                {ASSET_SLOTS.map(slot => {
                    const queued = files[slot];
                    const removed = removals.includes(slot);
                    return (
                        <div key={slot} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13 }}>
                            <span style={{ width: 120, fontWeight: 600 }}>{slot}</span>
                            <input
                                type="file"
                                accept="image/png,image/jpeg,image/webp"
                                aria-label={`${slot} image`}
                                onChange={event => {
                                    const file = event.target.files?.[0];
                                    setFiles(current => {
                                        const next = { ...current };
                                        if (file) next[slot] = file; else delete next[slot];
                                        return next;
                                    });
                                    if (file) setRemovals(current => current.filter(item => item !== slot));
                                }}
                                style={{ flex: 1, minWidth: 0, fontSize: 12, color: T.muted }}
                            />
                            <span style={{ fontSize: 11.5, color: queued ? T.warn : present.has(slot) && !removed ? T.ok : T.dim }}>
                                {queued ? 'will upload' : present.has(slot) ? (removed ? 'will remove' : 'uploaded') : 'empty'}
                            </span>
                            {present.has(slot) && !queued ? (
                                <button type="button" className="app-secondary-button" onClick={() => setRemovals(current => (removed ? current.filter(item => item !== slot) : [...current, slot]))} style={{ padding: '2px 8px', fontSize: 12 }}>
                                    {removed ? 'Keep' : 'Remove'}
                                </button>
                            ) : null}
                        </div>
                    );
                })}
            </fieldset>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <input type="checkbox" checked={form.enabled} onChange={event => update({ enabled: event.target.checked })} /> Enabled (shown in the workspace, overlay and dashboard)
            </label>

            {error ? <div role="alert" style={{ fontSize: 13, color: '#fca5a5' }}>{error}</div> : null}
            {progress ? <div role="status" className="sai-pulse" style={{ fontSize: 13, color: T.muted }}>{progress}</div> : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="app-secondary-button app-touch-target" disabled={busy} onClick={onCancel}>Cancel</button>
                <button type="button" className="app-primary-button app-touch-target" disabled={busy} onClick={() => void save()}>{creating ? 'Create character' : 'Save changes'}</button>
            </div>
        </div>
    );
};

const CharacterManager = ({ base, onChanged }: { base: string; onChanged: () => Promise<unknown> }) => {
    const [items, setItems] = useState<AgentInfo[]>([]);
    const [loading, setLoading] = useState(true);
    const [editing, setEditing] = useState<AgentInfo | 'new' | null>(null);
    const [busy, setBusy] = useState(false);
    const [progress, setProgress] = useState('');
    const [notice, setNotice] = useState<Notice | null>(null);
    const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
    const [models, setModels] = useState<ModelCatalog>(EMPTY_CATALOG);
    const fileInput = useRef<HTMLInputElement | null>(null);

    const load = useCallback(async () => {
        const result = await api(`${base}/agents`);
        if (result.ok) setItems(parseAgentList(result.body));
        else setNotice({ tone: 'error', text: errorCopy(errorCode(result)) });
        setLoading(false);
    }, [base]);
    useEffect(() => { void load(); }, [load]);
    useEffect(() => {
        let alive = true;
        void api(`${base}/models`).then(result => {
            if (!alive) return;
            if (result.ok) setModels(parseModelCatalog(result.body));
        });
        return () => { alive = false; };
    }, [base]);

    const changed = async () => {
        await load();
        await onChanged();
    };

    const toggle = async (item: AgentInfo) => {
        setBusy(true);
        const result = await api(`${base}/agents/${enc(item.id)}`, { method: 'PUT', body: { enabled: !item.enabled } });
        setBusy(false);
        if (!result.ok) setNotice({ tone: 'error', text: errorCopy(errorCode(result)) });
        await changed();
    };

    const remove = async (item: AgentInfo) => {
        if (confirmDelete !== item.id) {
            setConfirmDelete(item.id);
            return;
        }
        setConfirmDelete(null);
        setBusy(true);
        const result = await api(`${base}/agents/${enc(item.id)}`, { method: 'DELETE' });
        setBusy(false);
        setNotice(result.ok || result.status === 404 ? { tone: 'ok', text: `${item.displayName} deleted.` } : { tone: 'error', text: errorCopy(errorCode(result)) });
        await changed();
    };

    const exportSome = async (list: readonly AgentInfo[], filename: string) => {
        if (list.length === 0) return;
        setBusy(true);
        setNotice(null);
        try {
            const characters: PackCharacter[] = [];
            const missingAssets: string[] = [];
            for (const [index, agent] of list.entries()) {
                characters.push(await exportCharacter(
                    base,
                    agent,
                    slot => setProgress(`Exporting ${index + 1}/${list.length}: ${agent.displayName} — ${slot}…`),
                    slot => missingAssets.push(`${agent.displayName}/${slot}`),
                ));
            }
            downloadJson(filename, { format: PACK_FORMAT, version: PACK_VERSION, characters });
            setNotice(missingAssets.length === 0
                ? { tone: 'ok', text: `Exported ${list.length} character${list.length === 1 ? '' : 's'} to ${filename}.` }
                : { tone: 'error', text: `Exported ${list.length} character${list.length === 1 ? '' : 's'} with ${missingAssets.length} missing image(s): ${missingAssets.slice(0, 4).join(', ')}${missingAssets.length > 4 ? '…' : ''}` });
        } catch {
            setNotice({ tone: 'error', text: 'The export failed. Try again.' });
        }
        setProgress('');
        setBusy(false);
    };

    const importPack = async (file: File) => {
        setBusy(true);
        setNotice(null);
        let entries: ImportEntry[] | string;
        try {
            setProgress(`Reading ${file.name}…`);
            entries = packEntries(JSON.parse(await readFileText(file)));
        } catch {
            entries = 'That file is not valid JSON.';
        }
        if (typeof entries === 'string') {
            setNotice({ tone: 'error', text: entries });
            setProgress('');
            setBusy(false);
            return;
        }
        const failures: string[] = [];
        let characters = 0;
        let images = 0;
        for (const [index, entry] of entries.entries()) {
            const where = `Importing ${index + 1}/${entries.length}: ${entry.name}`;
            setProgress(`${where} — saving character…`);
            let saved = await api(`${base}/agents`, { method: 'POST', body: entry.body });
            if (!saved.ok && entry.body.model !== undefined && ['model_not_allowed', 'model_invalid'].includes(errorCode(saved))) {
                // The pack's model is not available here: import the character on the default model instead of dropping it.
                const { model: _model, ...withoutModel } = entry.body;
                saved = await api(`${base}/agents`, { method: 'POST', body: withoutModel });
                if (saved.ok) failures.push(`${entry.name}: model ${String(entry.body.model)} is not available here, so the default model is used.`);
            }
            if (!saved.ok) {
                failures.push(`${entry.name}: ${errorCopy(errorCode(saved))}`);
                continue;
            }
            characters += 1;
            for (const [slot, asset] of entry.assets) {
                setProgress(`${where} — uploading ${SLOT_LABEL[slot]}…`);
                const code = await uploadAsset(base, entry.id, slot, asset.mime, asset.base64, (done, total) => {
                    if (total > 1) setProgress(`${where} — uploading ${SLOT_LABEL[slot]} (chunk ${done}/${total})…`);
                });
                if (code) failures.push(`${entry.name} (${slot}): ${errorCopy(code)}`);
                else images += 1;
            }
        }
        setProgress('');
        setBusy(false);
        setNotice(failures.length === 0
            ? { tone: 'ok', text: `Imported ${characters} character${characters === 1 ? '' : 's'} and ${images} image${images === 1 ? '' : 's'}.` }
            : { tone: 'error', text: `Imported ${characters} character(s) and ${images} image(s). ${failures.length} problem(s): ${failures.slice(0, 4).join(' · ')}` });
        await changed();
    };

    if (editing !== null) {
        return (
            <CharacterForm
                base={base}
                agent={editing === 'new' ? null : editing}
                existingIds={items.map(item => item.id)}
                models={models}
                onCancel={() => setEditing(null)}
                onSaved={text => {
                    setEditing(null);
                    setNotice({ tone: 'ok', text });
                    void changed();
                }}
            />
        );
    }

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 12.5, color: T.muted, lineHeight: 1.5 }}>
                No characters are bundled with this plugin. Without any, Sidecar AI shows one generic Assistant. Add characters here or import a
                portable <code>.json</code> pack — they appear in the workspace, the floating overlay and the dashboard.
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button type="button" className="app-primary-button app-touch-target" disabled={busy} onClick={() => setEditing('new')} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <Icon path={ICON.plus} size={14} /> Add Character
                </button>
                <button type="button" className="app-secondary-button app-touch-target" disabled={busy} onClick={() => fileInput.current?.click()}>Import Pack (.json)</button>
                <button type="button" className="app-secondary-button app-touch-target" disabled={busy || items.length === 0} onClick={() => void exportSome(items, 'sidecar-ai-characters.json')}>Export All (.json)</button>
                <input
                    ref={fileInput}
                    type="file"
                    accept="application/json,.json"
                    aria-label="Import character pack"
                    style={{ display: 'none' }}
                    onChange={event => {
                        const file = event.target.files?.[0];
                        event.target.value = '';
                        if (file) void importPack(file);
                    }}
                />
            </div>

            {progress ? <div role="status" className="sai-pulse" style={{ fontSize: 13, color: T.muted }}>{progress}</div> : null}
            {notice ? <div role="status" style={{ fontSize: 13, color: notice.tone === 'ok' ? '#6ee7b7' : '#fca5a5', overflowWrap: 'anywhere' }}>{notice.text}</div> : null}

            {loading ? <p style={{ margin: 0, fontSize: 13, color: T.muted }}>Loading characters…</p> : null}
            {!loading && items.length === 0 ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: 12, border: `1px dashed ${T.borderHi}`, borderRadius: 12 }}>
                    <AgentAvatar agent={FALLBACK_AGENT} size={44} />
                    <div style={{ fontSize: 13, color: T.muted }}>
                        <div style={{ color: T.text, fontWeight: 600 }}>Assistant <span style={{ fontWeight: 400 }}>(built-in)</span></div>
                        No custom characters yet. This generic assistant is used until you add one.
                    </div>
                </div>
            ) : null}
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
                {items.map(item => (
                    <li key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: 10, border: `1px solid ${T.border}`, borderRadius: 12, opacity: item.enabled ? 1 : 0.7 }}>
                        <AgentAvatar agent={item} size={44} />
                        <div style={{ minWidth: 0, flex: '1 1 10rem' }}>
                            <div style={{ fontSize: 14, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                                <span style={{ width: 8, height: 8, borderRadius: '50%', background: item.accentColor }} />
                                {item.displayName}
                                <span style={{ fontSize: 11, fontWeight: 400, color: T.dim }}>{item.id}</span>
                                <ModelBadge model={item.model} />
                            </div>
                            <div style={{ fontSize: 12, color: T.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.role || item.tagline || 'No role set'}</div>
                        </div>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12.5, color: T.muted }}>
                            <input type="checkbox" checked={item.enabled} disabled={busy} onChange={() => void toggle(item)} aria-label={`Enable ${item.displayName}`} /> Enabled
                        </label>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            <button type="button" className="app-secondary-button" disabled={busy} onClick={() => setEditing(item)} style={{ padding: '3px 10px', fontSize: 12.5 }}>Edit</button>
                            <button type="button" className="app-secondary-button" disabled={busy} onClick={() => void exportSome([item], `${item.id}.sidecar-agents.json`)} style={{ padding: '3px 10px', fontSize: 12.5 }}>Export</button>
                            <button type="button" className="app-danger-button" disabled={busy} onClick={() => void remove(item)} style={{ padding: '3px 10px', fontSize: 12.5 }}>
                                {confirmDelete === item.id ? 'Confirm delete' : 'Delete'}
                            </button>
                        </div>
                    </li>
                ))}
            </ul>
        </div>
    );
};

type SettingsProps = {
    base: string;
    config: ConfigView;
    status: Status | null;
    onClose: () => void;
    onSaved: (config: ConfigView) => void;
    onRefresh: () => Promise<Status | null>;
    onAgentsChanged: () => Promise<unknown>;
};

/** Administrator-only (`manage_settings`): the host rejects `config` for everyone else, so this never even opens for them. */
const SettingsModal = ({ base, config, status, onClose, onSaved, onRefresh, onAgentsChanged }: SettingsProps) => {
    const [tab, setTab] = useState<'backend' | 'characters'>('backend');
    const [url, setUrl] = useState(config.sidecarAiBaseUrl ?? '');
    const [keyId, setKeyId] = useState(config.sidecarAiKeyId ?? '');
    const [secret, setSecret] = useState('');
    const [orKey, setOrKey] = useState('');
    const [model, setModel] = useState(config.model ?? '');
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    const put = async (body: Record<string, unknown>): Promise<boolean> => {
        setBusy(true);
        const result = await api(`${base}/config`, { method: 'PUT', body });
        setBusy(false);
        const parsed = result.ok ? parseConfig(result.body) : null;
        if (!parsed) {
            setMessage({ tone: 'error', text: errorCopy(errorCode(result)) });
            return false;
        }
        onSaved(parsed);
        return true;
    };

    const describe = (next: Status | null): { tone: 'ok' | 'error'; text: string } => {
        if (!next) return { tone: 'error', text: 'Could not read the status.' };
        if (next.mode === 'sidecar_ai') {
            return next.backend?.ready
                ? { tone: 'ok', text: `Sidecar AI backend is ready${next.backend.defaultModel ? ` (default model ${next.backend.defaultModel})` : ''}.` }
                : { tone: 'error', text: 'The Sidecar AI backend did not answer as ready. Check the URL, key id and secret.' };
        }
        if (next.mode === 'openrouter') return { tone: 'ok', text: 'OpenRouter direct is active.' };
        return { tone: 'error', text: 'Nothing is configured yet.' };
    };

    const save = async () => {
        const body: Record<string, unknown> = {};
        if (url.trim() !== (config.sidecarAiBaseUrl ?? '')) body.sidecarAiBaseUrl = url.trim();
        if (keyId.trim() !== (config.sidecarAiKeyId ?? '')) body.sidecarAiKeyId = keyId.trim();
        if (secret.trim()) body.sidecarAiSecret = secret.trim();
        if (orKey.trim()) body.openrouterApiKey = orKey.trim();
        if (model.trim() !== (config.model ?? '')) body.model = model.trim();
        if (Object.keys(body).length === 0) {
            setMessage({ tone: 'ok', text: 'Nothing changed.' });
            return;
        }
        if (await put(body)) {
            setSecret('');
            setOrKey('');
            setMessage(describe(await onRefresh()));
        }
    };

    const test = async () => {
        setBusy(true);
        const next = await onRefresh();
        setBusy(false);
        setMessage(describe(next));
    };

    const clear = async (body: Record<string, unknown>, text: string) => {
        if (await put(body)) {
            setMessage({ tone: 'ok', text });
            await onRefresh();
        }
    };

    return (
        <div
            role="dialog"
            aria-modal="true"
            aria-label="Sidecar AI settings"
            onClick={event => { if (event.target === event.currentTarget) onClose(); }}
            style={{ position: 'fixed', inset: 0, zIndex: 80, background: 'rgba(0,0,0,.65)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
        >
            <div className="sai-pop sai-scroll" style={{ width: 'min(46rem, 100%)', maxHeight: '90vh', overflowY: 'auto', background: T.card, border: `1px solid ${T.borderHi}`, borderRadius: 16, padding: 20, color: T.text, display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div style={{ fontSize: 17, fontWeight: 600 }}>Sidecar AI settings</div>
                    <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'transparent', border: 0, color: T.muted, cursor: 'pointer' }}><Icon path={ICON.close} /></button>
                </div>

                <div role="tablist" aria-label="Settings sections" style={{ display: 'flex', gap: 6, borderBottom: `1px solid ${T.border}` }}>
                    {([['backend', 'Backend & Models'], ['characters', 'Characters']] as const).map(([id, label]) => (
                        <button
                            key={id}
                            type="button"
                            role="tab"
                            aria-selected={tab === id}
                            onClick={() => setTab(id)}
                            style={{
                                padding: '7px 12px', cursor: 'pointer', background: 'transparent', color: tab === id ? T.text : T.muted, fontSize: 13.5, fontWeight: 600,
                                border: 0, borderBottom: `2px solid ${tab === id ? '#60a5fa' : 'transparent'}`, marginBottom: -1,
                            }}
                        >
                            {label}
                        </button>
                    ))}
                </div>

                {tab === 'characters' ? <CharacterManager base={base} onChanged={onAgentsChanged} /> : (<>
                <fieldset style={{ border: `1px solid ${T.border}`, borderRadius: 12, padding: 14, margin: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <legend style={{ padding: '0 6px', fontSize: 12, fontWeight: 600, color: T.muted }}>Sidecar AI backend (preferred)</legend>
                    <FieldLabel label="Base URL" hint="https://… (http only for localhost).">
                        <input style={inputStyle} value={url} onChange={event => setUrl(event.target.value)} placeholder="https://ai.example.com" autoComplete="off" spellCheck={false} />
                    </FieldLabel>
                    <FieldLabel label="Key ID">
                        <input style={inputStyle} value={keyId} onChange={event => setKeyId(event.target.value)} autoComplete="off" spellCheck={false} />
                    </FieldLabel>
                    <FieldLabel label="Secret" hint={config.hasSidecarAiSecret ? 'A secret is saved. Leave blank to keep it.' : 'Used to sign requests; never shown again.'}>
                        <input style={inputStyle} type="password" value={secret} onChange={event => setSecret(event.target.value)} placeholder={config.hasSidecarAiSecret ? '•••••••• saved' : ''} autoComplete="new-password" />
                    </FieldLabel>
                    <div>
                        <button type="button" className="app-danger-button app-touch-target" disabled={busy} onClick={() => void clear({ clearSidecarAi: true }, 'Sidecar AI backend settings removed.')}>Remove backend</button>
                    </div>
                </fieldset>

                <fieldset style={{ border: `1px solid ${T.border}`, borderRadius: 12, padding: 14, margin: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <legend style={{ padding: '0 6px', fontSize: 12, fontWeight: 600, color: T.muted }}>OpenRouter direct (fallback)</legend>
                    <FieldLabel label="API key" hint={config.hasOpenRouterKey ? 'A key is saved. Leave blank to keep it.' : 'Used only while no Sidecar AI backend is configured.'}>
                        <input style={inputStyle} type="password" value={orKey} onChange={event => setOrKey(event.target.value)} placeholder={config.hasOpenRouterKey ? '•••••••• saved' : 'sk-or-v1-…'} autoComplete="new-password" />
                    </FieldLabel>
                    <FieldLabel label="Model" hint={status?.backend?.allowedModels.length ? `Backend models: ${status.backend.allowedModels.slice(0, 6).join(', ')}` : 'e.g. openai/gpt-4o-mini. Also sent to the backend when set.'}>
                        <input style={inputStyle} value={model} onChange={event => setModel(event.target.value)} placeholder="openai/gpt-4o-mini" autoComplete="off" spellCheck={false} />
                    </FieldLabel>
                    <div>
                        <button type="button" className="app-danger-button app-touch-target" disabled={busy || !config.hasOpenRouterKey} onClick={() => void clear({ clearApiKey: true }, 'OpenRouter key removed.')}>Remove key</button>
                    </div>
                </fieldset>

                {message ? (
                    <div role="status" style={{ fontSize: 13, color: message.tone === 'ok' ? '#6ee7b7' : '#fca5a5' }}>{message.text}</div>
                ) : null}

                <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" className="app-secondary-button app-touch-target" disabled={busy} onClick={() => void test()}>Test / Refresh status</button>
                    <button type="button" className="app-primary-button app-touch-target" disabled={busy} onClick={() => void save()}>Save &amp; test</button>
                </div>
                </>)}
            </div>
        </div>
    );
};

const MAX_TREE_DEPTH = 4; // deepest indent level; deeper branches keep rendering at this indent
const THREAD_GROUPS = ['Today', 'Yesterday', 'Last 7 Days', 'Older'] as const;
type ThreadGroupLabel = (typeof THREAD_GROUPS)[number];
const startOfLocalDaysAgo = (days: number, now: number = Date.now()): number => {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - days);
    return date.getTime();
};
const threadGroupOf = (updatedAt: string, now: number = Date.now()): ThreadGroupLabel => {
    const time = Date.parse(updatedAt);
    if (!Number.isFinite(time)) return 'Older';
    const day = new Date(time);
    day.setHours(0, 0, 0, 0);
    const value = day.getTime();
    if (value >= startOfLocalDaysAgo(0, now)) return 'Today';
    if (value === startOfLocalDaysAgo(1, now)) return 'Yesterday';
    if (value >= startOfLocalDaysAgo(6, now)) return 'Last 7 Days';
    return 'Older';
};

type ContextMenuState =
    | { kind: 'thread'; threadId: string; x: number; y: number }
    | { kind: 'group'; groupId: string; x: number; y: number };

/* ---- Workspace Files panel (full workspace) ---- */

const IMAGE_FILE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
const TEXT_FILE_EXTENSIONS = [
    'txt', 'md', 'markdown', 'json', 'jsonl', 'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'sh', 'bash', 'zsh',
    'yml', 'yaml', 'toml', 'ini', 'conf', 'cfg', 'env', 'csv', 'tsv', 'log', 'xml', 'html', 'htm', 'css', 'scss',
    'sql', 'rs', 'go', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'vue', 'svelte', 'diff', 'patch',
];

const fileExtensionOf = (path: string): string => {
    const name = fileBaseName(path).toLowerCase();
    const index = name.lastIndexOf('.');
    return index > 0 ? name.slice(index + 1) : '';
};

const previewKindOf = (path: string, size: number): 'image' | 'json' | 'text' | 'other' => {
    const ext = fileExtensionOf(path);
    if (IMAGE_FILE_EXTENSIONS.includes(ext)) return 'image';
    if (ext === 'json') return 'json';
    if (TEXT_FILE_EXTENSIONS.includes(ext)) return 'text';
    if (ext === '' && size <= 131_072) return 'text';
    return 'other';
};

const readFileAsBase64 = (file: File): Promise<string> => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
        const value = typeof reader.result === 'string' ? reader.result : '';
        const comma = value.indexOf(',');
        resolve(comma >= 0 ? value.slice(comma + 1) : value);
    };
    reader.onerror = () => reject(new Error('read_failed'));
    reader.readAsDataURL(file);
});

/* ---- Chat file uploads (drag & drop, attach button, paste) ---- */

const MAX_CHAT_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_TEXT_UPLOAD_BYTES = 64 * 1024;
const TEXT_UPLOAD_EXTENSIONS = ['txt', 'md', 'csv', 'json', 'log', 'xml', 'yaml', 'yml', 'ts', 'tsx', 'js', 'jsx', 'py', 'sh', 'ps1', 'sql', 'ini', 'conf'];

type UploadNotice = { tone: 'ok' | 'error'; text: string };

type UploadChipItem = {
    id: string;
    name: string;
    size: number;
    status: 'uploading' | 'uploaded' | 'error';
    path?: string;
    message?: string;
};

const textUploadKindOf = (name: string): { text: true; lang: string } | { text: false } => {
    const lower = name.toLowerCase();
    if (lower.endsWith('.env.example')) return { text: true, lang: 'env' };
    const dot = lower.lastIndexOf('.');
    const ext = dot > 0 ? lower.slice(dot + 1) : '';
    return TEXT_UPLOAD_EXTENSIONS.includes(ext) ? { text: true, lang: ext } : { text: false };
};

const fencedTextBlock = (name: string, text: string): string => {
    const kind = textUploadKindOf(name);
    const lang = kind.text ? kind.lang : '';
    const body = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    const fence = body.includes('```') ? '````' : '```';
    return `${fence}${lang}\n${body}\n${fence}`;
};

const DropOverlay = ({ accent, inset = 8 }: { accent: string; inset?: number }) => (
    <div
        role="status"
        aria-live="polite"
        style={{
            position: 'absolute', inset, zIndex: 30, pointerEvents: 'none', display: 'flex', flexDirection: 'column',
            alignItems: 'center', justifyContent: 'center', gap: 10, padding: 16, borderRadius: 16,
            border: `2px dashed ${accent}`, background: 'rgba(9,9,11,.78)', backdropFilter: 'blur(2px)',
            color: T.text, textAlign: 'center', boxSizing: 'border-box',
        }}
    >
        <span aria-hidden="true" style={{ width: 48, height: 48, borderRadius: 14, display: 'grid', placeItems: 'center', border: `1px solid ${accent}66`, background: `${accent}22`, color: accent }}>
            <Icon path={ICON.upload} size={22} />
        </span>
        <span style={{ fontSize: 14, fontWeight: 600, lineHeight: '20px' }}>Drop files to upload to workspace</span>
    </div>
);

const UploadChipBar = ({ items, onRemove }: { items: readonly UploadChipItem[]; onRemove: (id: string) => void }) => {
    if (items.length === 0) return null;
    return (
        <div aria-label="Attached files" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, minWidth: 0 }}>
            {items.map(item => (
                <div
                    key={item.id}
                    style={{
                        display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', minWidth: 0,
                        padding: '5px 5px 5px 9px', borderRadius: 10, boxSizing: 'border-box',
                        border: `1px solid ${item.status === 'error' ? '#7f1d1d99' : T.borderHi}`,
                        background: T.panel, color: T.text, fontSize: 11.5, lineHeight: '16px',
                    }}
                >
                    {item.status === 'uploading' ? (
                        <span className="sai-spin" aria-hidden="true" style={{ width: 11, height: 11, borderRadius: '50%', border: '1.5px solid #7dd3fc', borderTopColor: 'transparent', flexShrink: 0 }} />
                    ) : (
                        <span aria-hidden="true" style={{ display: 'inline-flex', flexShrink: 0, color: item.status === 'error' ? '#fca5a5' : T.ok }}>
                            <Icon path={item.status === 'error' ? ICON.close : ICON.check} size={12} />
                        </span>
                    )}
                    <span title={item.name} style={{ fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 220, minWidth: 0 }}>{item.name}</span>
                    <span style={{ color: T.dim, flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{formatBytes(item.size)}</span>
                    <span
                        title={item.status === 'uploaded' ? item.path : item.message}
                        style={{ color: item.status === 'error' ? '#fca5a5' : T.muted, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                    >
                        {item.status === 'uploading' ? 'Uploading…' : item.status === 'uploaded' ? `Uploaded to ${item.path ?? '/workspace/uploads/'}` : item.message ?? 'Upload failed'}
                    </span>
                    <button
                        type="button"
                        onClick={() => onRemove(item.id)}
                        aria-label={`Dismiss ${item.name}`}
                        title="Dismiss"
                        className="sai-icon-btn"
                        style={{ width: 20, height: 20, flexShrink: 0, display: 'grid', placeItems: 'center', padding: 0, background: 'transparent', border: 0, borderRadius: 999, color: T.muted, cursor: 'pointer' }}
                    >
                        <Icon path={ICON.close} size={11} />
                    </button>
                </div>
            ))}
        </div>
    );
};

type UseFileUploadsOptions = {
    base: string;
    sandboxAvailable: boolean;
    agentId: AgentId;
    thread: Thread | null;
    groupId?: string | null;
    openThread: (id: string) => Promise<boolean>;
    applyThread: (thread: Thread) => void;
    onThreadUpdated?: (thread: Thread) => void;
    onPendingGroupConsumed?: () => void;
    onUploaded?: () => void;
    setDraft: Dispatch<SetStateAction<string>>;
    setNotice: Dispatch<SetStateAction<UploadNotice | null>>;
};

const useFileUploads = ({
    base, sandboxAvailable, agentId, thread, groupId = null, openThread, applyThread,
    onThreadUpdated, onPendingGroupConsumed, onUploaded, setDraft, setNotice,
}: UseFileUploadsOptions) => {
    const [uploads, setUploads] = useState<UploadChipItem[]>([]);
    const [dragActive, setDragActive] = useState(false);
    const dragDepthRef = useRef(0);
    const uploadSeq = useRef(0);
    const uploadThreadRef = useRef<string | null>(null);
    const creatingRef = useRef<Promise<Thread | null> | null>(null);
    const threadId = thread?.id ?? null;

    // Chips belong to the conversation they were uploaded into: clear them when the user switches or resets threads.
    useEffect(() => {
        if (threadId !== uploadThreadRef.current) {
            uploadThreadRef.current = threadId;
            setUploads([]);
        }
    }, [threadId]);

    // A drag that ends outside the target (cancelled, dropped elsewhere, left the window) must never leave the overlay stuck.
    useEffect(() => {
        const reset = () => { dragDepthRef.current = 0; setDragActive(false); };
        window.addEventListener('dragend', reset);
        window.addEventListener('drop', reset);
        return () => {
            window.removeEventListener('dragend', reset);
            window.removeEventListener('drop', reset);
        };
    }, []);

    const removeUpload = useCallback((id: string) => {
        setUploads(current => current.filter(item => item.id !== id));
    }, []);

    const uploadFiles = useCallback(async (files: File[]) => {
        if (files.length === 0) return;
        setNotice(null);

        if (sandboxAvailable) {
            const errors: string[] = [];
            const valid: File[] = [];
            for (const file of files) {
                if (file.size > MAX_CHAT_UPLOAD_BYTES) {
                    errors.push(`${file.name || 'That file'} is larger than 50 MB and was not uploaded.`);
                } else {
                    valid.push(file);
                }
            }
            if (valid.length === 0) {
                setNotice({ tone: 'error', text: errors.join(' ') });
                return;
            }

            const pairs = valid.map(file => ({
                file,
                item: {
                    id: `upload-${Date.now()}-${++uploadSeq.current}`,
                    name: file.name || 'file',
                    size: file.size,
                    status: 'uploading' as const,
                },
            }));
            const ids = new Set(pairs.map(pair => pair.item.id));
            setUploads(current => [...current, ...pairs.map(pair => pair.item)]);
            const failAll = (message: string) => {
                setUploads(current => current.map(entry => (ids.has(entry.id) && entry.status === 'uploading' ? { ...entry, status: 'error' as const, message } : entry)));
            };

            let currentThread = thread;
            if (!currentThread) {
                // Share one in-flight creation so several drops before the thread state updates never create duplicate threads.
                if (!creatingRef.current) {
                    creatingRef.current = (async (): Promise<Thread | null> => {
                        const created = await api(`${base}/threads`, {
                            method: 'POST',
                            body: {
                                agentId,
                                ...(groupId ? { groupId } : {}),
                            },
                        });
                        const createdThread = created.ok && isRecord(created.body) ? parseThread(created.body.item) : null;
                        if (!createdThread) {
                            setNotice({ tone: 'error', text: `Could not create a conversation for upload: ${errorCopy(errorCode(created))}` });
                            return null;
                        }
                        onPendingGroupConsumed?.();
                        uploadThreadRef.current = createdThread.id;
                        const opened = await openThread(createdThread.id);
                        if (!opened) {
                            setNotice({ tone: 'error', text: 'The conversation was created, but it could not be opened for upload. Try opening it from the sidebar.' });
                            return null;
                        }
                        return createdThread;
                    })().finally(() => { creatingRef.current = null; });
                }
                const ensured = await creatingRef.current;
                if (!ensured) {
                    failAll('Could not start a conversation');
                    return;
                }
                currentThread = ensured;
            }

            if (currentThread.sandbox_enabled !== true) {
                const enabled = await api(`${base}/threads/${enc(currentThread.id)}/sandbox`, { method: 'PUT', body: { enabled: true } });
                if (!enabled.ok) {
                    const message = errorCopy(errorCode(enabled));
                    failAll('Sandbox could not be enabled');
                    setNotice({ tone: 'error', text: `Could not enable Sandbox for this conversation: ${message}` });
                    return;
                }
                const updated = isRecord(enabled.body) && isRecord(enabled.body.thread) ? parseThread(enabled.body.thread) : null;
                const nextThread = updated ?? { ...currentThread, sandbox_enabled: true };
                currentThread = nextThread;
                applyThread(nextThread);
                onThreadUpdated?.(nextThread);
            }

            let successCount = 0;
            const uploadErrors: string[] = [];
            for (const { file, item } of pairs) {
                try {
                    const data = await readFileAsBase64(file);
                    const result = await api(`${base}/threads/${enc(currentThread.id)}/sandbox/uploads`, {
                        method: 'POST',
                        body: { name: file.name || 'file', data },
                    });
                    if (!result.ok) {
                        const code = errorCode(result);
                        const message = code === 'payload_too_large' ? 'That file is too large to upload.' : errorCopy(code);
                        uploadErrors.push(`${file.name || 'That file'}: ${message}`);
                        setUploads(current => current.map(entry => (entry.id === item.id ? { ...entry, status: 'error' as const, message } : entry)));
                        continue;
                    }
                    const body = isRecord(result.body) ? result.body : {};
                    const uploadedPath = fullWorkspacePath(str(body.path) || `uploads/${file.name || 'file'}`);
                    successCount += 1;
                    setUploads(current => current.map(entry => (entry.id === item.id ? { ...entry, status: 'uploaded' as const, path: uploadedPath } : entry)));
                } catch {
                    const message = 'Could not read that file.';
                    uploadErrors.push(`${file.name || 'That file'}: ${message}`);
                    setUploads(current => current.map(entry => (entry.id === item.id ? { ...entry, status: 'error' as const, message } : entry)));
                }
            }
            if (successCount > 0) onUploaded?.();
            const allErrors = [...errors, ...uploadErrors];
            if (allErrors.length > 0) {
                setNotice({ tone: 'error', text: allErrors.join(' ') });
            } else if (successCount > 0) {
                setNotice({ tone: 'ok', text: successCount === 1 ? `Uploaded ${pairs[0].file.name || 'file'} to /workspace/uploads/.` : `Uploaded ${successCount} files to /workspace/uploads/.` });
            }
            return;
        }

        /* Sandbox mode is unavailable: small UTF-8 text/code files are appended into the draft as fenced blocks. */
        const errors: string[] = [];
        const added: string[] = [];
        for (const file of files) {
            const label = file.name || 'That file';
            const kind = textUploadKindOf(file.name || '');
            if (!kind.text) {
                errors.push(`${label}: binary file uploads require Sandbox mode.`);
                continue;
            }
            if (file.size > MAX_TEXT_UPLOAD_BYTES) {
                errors.push(`${label} is larger than 64 KB; binary file uploads require Sandbox mode.`);
                continue;
            }
            try {
                const text = await readFileText(file);
                const block = fencedTextBlock(file.name || 'file', text);
                setDraft(current => {
                    if (!current) return block;
                    const separator = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
                    return `${current}${separator}${block}`;
                });
                added.push(label);
            } catch {
                errors.push(`${label}: could not read that file.`);
            }
        }
        if (errors.length > 0) {
            const appended = added.length > 0 ? ` Added ${added.join(', ')} to your message.` : '';
            setNotice({ tone: 'error', text: `${errors.join(' ')}${appended}` });
        } else if (added.length > 0) {
            setNotice({ tone: 'ok', text: `Added ${added.length === 1 ? added[0] : `${added.length} files`} to your message.` });
        }
    }, [base, sandboxAvailable, agentId, thread, groupId, openThread, applyThread, onThreadUpdated, onPendingGroupConsumed, onUploaded, setDraft, setNotice]);

    const dragHandlers = {
        onDragEnter: (event: ReactDragEvent<HTMLElement>) => {
            if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
            event.preventDefault();
            dragDepthRef.current += 1;
            setDragActive(true);
        },
        onDragOver: (event: ReactDragEvent<HTMLElement>) => {
            if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        },
        onDragLeave: (event: ReactDragEvent<HTMLElement>) => {
            if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setDragActive(false);
        },
        onDrop: (event: ReactDragEvent<HTMLElement>) => {
            if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
            event.preventDefault();
            dragDepthRef.current = 0;
            setDragActive(false);
            const dropped = Array.from(event.dataTransfer?.files ?? []);
            if (dropped.length > 0) void uploadFiles(dropped);
        },
    };

    return { uploads, uploadFiles, removeUpload, dragActive, dragHandlers };
};

type PreviewState =
    | { kind: 'loading' }
    | { kind: 'text'; text: string; truncated: boolean; json: boolean }
    | { kind: 'image'; url: string }
    | { kind: 'other' }
    | { kind: 'error'; message: string };

const SandboxFilePreview = ({ file, fullPath, downloadUrl, onClose }: {
    file: SandboxFileEntry;
    fullPath: string;
    downloadUrl: string;
    onClose: () => void;
}) => {
    const rel = relWorkspacePath(file.path);
    const previewKind = previewKindOf(rel, file.size);
    const [state, setState] = useState<PreviewState>({ kind: 'loading' });
    const [copied, setCopied] = useState(false);
    const timer = useRef<number | undefined>(undefined);
    useEffect(() => () => window.clearTimeout(timer.current), []);
    useEffect(() => { setState({ kind: 'loading' }); }, [downloadUrl]);
    useEffect(() => {
        let cancelled = false;
        let objectUrl: string | null = null;
        if (previewKind === 'other') {
            setState({ kind: 'other' });
            return undefined;
        }
        const load = async () => {
            setState({ kind: 'loading' });
            try {
                const response = await fetch(downloadUrl, { credentials: 'same-origin', cache: 'no-store' });
                if (cancelled) return;
                if (!response.ok) {
                    setState({ kind: 'error', message: errorCopy(response.status === 404 ? 'not_found' : 'unavailable') });
                    return;
                }
                if (previewKind === 'image') {
                    const blob = await response.blob();
                    if (cancelled) return;
                    objectUrl = URL.createObjectURL(blob);
                    setState({ kind: 'image', url: objectUrl });
                    return;
                }
                const raw = await response.text();
                if (cancelled) return;
                if (previewKind === 'json') {
                    try {
                        const pretty = JSON.stringify(JSON.parse(raw), null, 2);
                        const truncated = pretty.length > 200_000;
                        setState({ kind: 'text', text: truncated ? pretty.slice(0, 200_000) : pretty, truncated, json: true });
                    } catch {
                        const truncated = raw.length > 200_000;
                        setState({ kind: 'text', text: truncated ? raw.slice(0, 200_000) : raw, truncated, json: true });
                    }
                    return;
                }
                const truncated = raw.length > 200_000;
                setState({ kind: 'text', text: truncated ? raw.slice(0, 200_000) : raw, truncated, json: false });
            } catch {
                if (!cancelled) setState({ kind: 'error', message: errorCopy('unavailable') });
            }
        };
        void load();
        return () => {
            cancelled = true;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [downloadUrl, previewKind]);

    const copyPath = async () => {
        try {
            await navigator.clipboard.writeText(fullPath);
            setCopied(true);
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setCopied(false), 1500);
        } catch { /* clipboard unavailable */ }
    };

    const actionStyle: CSSProperties = {
        display: 'inline-flex', alignItems: 'center', gap: 4, height: 26, padding: '0 7px', borderRadius: 7,
        border: `1px solid ${T.borderHi}`, background: T.card, color: T.text, textDecoration: 'none',
        fontSize: 11, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0,
    };

    return (
        <div data-testid="sandbox-file-preview" style={{ flexShrink: 0, borderBottom: `1px solid ${T.border}`, background: T.bg, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '8px 9px', background: T.panel, minWidth: 0 }}>
                <span title={fullPath} style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: 600, color: T.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {fileBaseName(file.path)}
                </span>
                <button type="button" className="sai-copy-btn" onClick={() => void copyPath()} title={`Copy ${fullPath}`} style={{ ...actionStyle, color: copied ? T.ok : T.text }}>
                    <Icon path={copied ? ICON.check : ICON.copy} size={11} /> {copied ? 'Copied' : 'Copy path'}
                </button>
                <a href={downloadUrl} download={fileBaseName(file.path)} title={`Download ${fullPath}`} style={actionStyle}>
                    <Icon path={ICON.download} size={12} /> Download
                </a>
                <button type="button" className="sai-icon-btn" onClick={onClose} aria-label="Close preview" title="Close preview" style={{ width: 26, height: 26, display: 'grid', placeItems: 'center', padding: 0, background: 'transparent', border: 0, borderRadius: 7, color: T.muted, cursor: 'pointer', flexShrink: 0 }}>
                    <Icon path={ICON.close} size={13} />
                </button>
            </div>
            <div title={fullPath} style={{ padding: '0 10px 6px', fontSize: 10.5, color: T.dim, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {fullPath}
            </div>
            <div className="sai-scroll" style={{ maxHeight: 250, overflow: 'auto', padding: '0 10px 10px', minHeight: 54 }}>
                {state.kind === 'loading' ? <div style={{ fontSize: 11.5, color: T.muted, padding: '6px 0' }}>Loading preview…</div> : null}
                {state.kind === 'error' ? <div role="alert" style={{ fontSize: 11.5, color: '#fca5a5', padding: '6px 0' }}>{state.message}</div> : null}
                {state.kind === 'other' ? (
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8, padding: '6px 0', fontSize: 11.5, color: T.muted }}>
                        <span>Preview not available for this file type.</span>
                        <a href={downloadUrl} download={fileBaseName(file.path)} style={actionStyle}><Icon path={ICON.download} size={12} /> Download {fileBaseName(file.path)}</a>
                    </div>
                ) : null}
                {state.kind === 'image' ? (
                    <img src={state.url} alt={fileBaseName(file.path)} style={{ display: 'block', maxWidth: '100%', maxHeight: 220, margin: '2px auto 0', objectFit: 'contain', borderRadius: 8, background: T.panel, border: `1px solid ${T.hairline}` }} />
                ) : null}
                {state.kind === 'text' ? (
                    <>
                        <pre className="sai-scroll" aria-label={state.json ? 'Formatted JSON preview' : 'File preview'} style={{
                            margin: 0, padding: 8, borderRadius: 8, background: T.panel, border: `1px solid ${T.hairline}`,
                            whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 11.5, lineHeight: '17px',
                            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', color: T.text,
                        }}>{state.text}</pre>
                        {state.truncated ? <div style={{ marginTop: 4, fontSize: 10.5, color: T.dim }}>Preview truncated · download the file to see everything.</div> : null}
                    </>
                ) : null}
            </div>
        </div>
    );
};

const SandboxFileRow = ({ file, label, fullPath, downloadUrl, active, indent, onSelect }: {
    file: SandboxFileEntry;
    label: string;
    fullPath: string;
    downloadUrl?: string;
    active: boolean;
    indent: number;
    onSelect: (file: SandboxFileEntry) => void;
}) => (
    <div className="sai-row" style={{ display: 'flex', alignItems: 'center', gap: 2, borderRadius: 8, background: active ? 'rgba(255,255,255,.06)' : undefined, minWidth: 0 }}>
        <button
            type="button"
            onClick={() => { if (!file.isDir) onSelect(file); }}
            title={fullPath}
            aria-current={active ? 'true' : undefined}
            aria-label={`${file.isDir ? 'Folder' : 'File'} ${fullPath}`}
            style={{
                flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 7, minHeight: 34,
                padding: `5px 6px 5px ${8 + indent}px`, background: 'transparent', border: 0, borderRadius: 8,
                color: T.text, cursor: file.isDir ? 'default' : 'pointer', textAlign: 'left', fontSize: 12,
            }}
        >
            <span aria-hidden="true" style={{ display: 'inline-flex', flexShrink: 0, color: file.isDir ? T.warn : T.muted }}>
                <Icon path={file.isDir ? ICON.folder : ICON.file} size={13} />
            </span>
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11.5 }}>{label}</span>
            {file.isDir ? null : <span style={{ flexShrink: 0, fontSize: 10.5, color: T.dim, fontVariantNumeric: 'tabular-nums' }}>{formatBytes(file.size)}</span>}
        </button>
        {!file.isDir && downloadUrl ? (
            <a
                href={downloadUrl}
                download={fileBaseName(file.path)}
                title={`Download ${fullPath}`}
                aria-label={`Download ${fileBaseName(file.path)}`}
                className="sai-icon-btn"
                style={{ width: 24, height: 24, display: 'grid', placeItems: 'center', marginRight: 4, borderRadius: 6, color: T.muted, textDecoration: 'none', flexShrink: 0 }}
            >
                <Icon path={ICON.download} size={12} />
            </a>
        ) : null}
    </div>
);

type WorkspaceFilesPanelProps = {
    base: string;
    threadId: string | null;
    refreshKey: string;
    onClose: () => void;
    onChanged?: () => void;
};

const WorkspaceFilesPanel = ({ base, threadId, refreshKey, onClose, onChanged }: WorkspaceFilesPanelProps) => {
    const [listing, setListing] = useState<SandboxFileListing>({ files: [], diskBytes: 0, diskLimitBytes: null });
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
    const [uploading, setUploading] = useState(false);
    const [selected, setSelected] = useState<SandboxFileEntry | null>(null);
    const uploadRef = useRef<HTMLInputElement | null>(null);

    const refresh = useCallback(async () => {
        if (!threadId) {
            setListing({ files: [], diskBytes: 0, diskLimitBytes: null });
            setError(null);
            return;
        }
        setLoading(true);
        const result = await api(`${base}/threads/${enc(threadId)}/sandbox/files`);
        if (result.ok) {
            const parsed = parseSandboxFiles(result.body);
            if (parsed) {
                setListing(parsed);
                setError(null);
            } else {
                setError('unavailable');
            }
        } else {
            const code = errorCode(result);
            if (code === 'not_found') {
                setListing({ files: [], diskBytes: 0, diskLimitBytes: null });
                setError(null);
            } else {
                setError(code);
            }
        }
        setLoading(false);
    }, [base, threadId]);

    useEffect(() => { void refresh(); }, [refresh, refreshKey]);
    useEffect(() => { setSelected(null); setNotice(null); }, [threadId]);

    const entries = useMemo(() => {
        const mapped = listing.files
            .map(file => ({ file, rel: relWorkspacePath(file.path) }))
            .filter(item => item.rel.length > 0)
            .sort((a, b) => a.rel.localeCompare(b.rel));
        return {
            uploads: mapped.filter(item => item.rel === 'uploads' || item.rel.startsWith('uploads/')),
            generated: mapped.filter(item => !(item.rel === 'uploads' || item.rel.startsWith('uploads/'))),
        };
    }, [listing.files]);

    const uploadFile = async (file: File) => {
        if (!threadId || uploading) return;
        setUploading(true);
        setNotice(null);
        try {
            const data = await readFileAsBase64(file);
            const result = await api(`${base}/threads/${enc(threadId)}/sandbox/uploads`, { method: 'POST', body: { name: file.name, data } });
            if (!result.ok) {
                const code = errorCode(result);
                setNotice({ tone: 'error', text: code === 'payload_too_large' ? 'That file is too large to upload.' : errorCopy(code) });
            } else {
                setNotice({ tone: 'ok', text: `Uploaded ${file.name}` });
                await refresh();
                onChanged?.();
            }
        } catch {
            setNotice({ tone: 'error', text: 'Could not read that file.' });
        }
        setUploading(false);
    };

    const iconButton: CSSProperties = {
        width: 26, height: 26, display: 'grid', placeItems: 'center', padding: 0, background: 'transparent',
        border: 0, borderRadius: 7, color: T.muted, cursor: 'pointer', flexShrink: 0,
    };

    return (
        <div role="region" aria-label="Workspace Files" style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, minWidth: 0, background: T.panel, color: T.text, fontFamily: 'inherit' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, height: 46, padding: '0 8px 0 12px', borderBottom: `1px solid ${T.border}`, flexShrink: 0, minWidth: 0 }}>
                <span aria-hidden="true" style={{ display: 'inline-flex', flexShrink: 0, color: T.muted }}><Icon path={ICON.folder} size={15} /></span>
                <h2 style={{ margin: 0, fontSize: 12.5, fontWeight: 650, flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Workspace Files</h2>
                <button type="button" className="sai-icon-btn" onClick={() => void refresh()} aria-label="Refresh files" title="Refresh files" style={iconButton}>
                    <Icon path={ICON.refresh} size={13} />
                </button>
                <button type="button" className="sai-icon-btn" onClick={onClose} aria-label="Close Workspace Files" title="Collapse files panel" style={iconButton}>
                    <Icon path={ICON.chevronRight} size={14} />
                </button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '8px 10px', borderBottom: `1px solid ${T.border}`, flexShrink: 0, minWidth: 0 }}>
                <input
                    ref={uploadRef}
                    type="file"
                    aria-label="Upload file to workspace"
                    style={{ display: 'none' }}
                    onChange={event => {
                        const file = event.target.files?.[0];
                        if (file) void uploadFile(file);
                        event.target.value = '';
                    }}
                />
                <button
                    type="button"
                    onClick={() => uploadRef.current?.click()}
                    disabled={!threadId || uploading}
                    title="Upload a file to /workspace/uploads/"
                    style={{
                        display: 'inline-flex', alignItems: 'center', gap: 5, height: 30, padding: '0 10px', borderRadius: 8,
                        border: `1px solid ${T.borderHi}`, background: T.card, color: T.text, fontSize: 11.5, fontWeight: 600,
                        cursor: !threadId || uploading ? 'not-allowed' : 'pointer', opacity: !threadId || uploading ? 0.65 : 1, flexShrink: 0,
                    }}
                >
                    <Icon path={ICON.upload} size={12} /> {uploading ? 'Uploading…' : 'Upload file'}
                </button>
                <span style={{ fontSize: 10.5, color: T.dim, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    /workspace/uploads/
                </span>
                {listing.diskLimitBytes && listing.diskLimitBytes > 0 ? (
                    <span title="Workspace disk usage" style={{ marginLeft: 'auto', flexShrink: 0, fontSize: 10.5, color: T.dim, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                        {formatBytes(listing.diskBytes)} / {formatBytes(listing.diskLimitBytes)}
                    </span>
                ) : null}
            </div>
            {notice ? (
                <div role="status" style={{
                    margin: '7px 9px 0', padding: '6px 8px', borderRadius: 8, fontSize: 11.5,
                    border: `1px solid ${notice.tone === 'ok' ? '#064e3b' : '#7f1d1d99'}`,
                    background: notice.tone === 'ok' ? '#022c2299' : '#450a0a66', color: notice.tone === 'ok' ? '#6ee7b7' : '#fca5a5',
                }}>{notice.text}</div>
            ) : null}
            {selected && threadId ? (
                <SandboxFilePreview
                    file={selected}
                    fullPath={fullWorkspacePath(selected.path)}
                    downloadUrl={sandboxDownloadUrl(base, threadId, relWorkspacePath(selected.path) || selected.path)}
                    onClose={() => setSelected(null)}
                />
            ) : null}
            <div className="sai-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 6px 10px' }}>
                {!threadId ? (
                    <p style={{ margin: 0, padding: '10px 8px', fontSize: 12, lineHeight: '18px', color: T.muted }}>Open a conversation to see and upload workspace files.</p>
                ) : error ? (
                    <div style={{ padding: '10px 8px', display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
                        <span role="alert" style={{ fontSize: 12, color: '#fca5a5' }}>{errorCopy(error)}</span>
                        <button type="button" className="sai-footer-btn" onClick={() => void refresh()} style={{ padding: '4px 8px', borderRadius: 7, border: `1px solid ${T.borderHi}`, background: 'transparent', color: T.text, fontSize: 11.5, cursor: 'pointer' }}>Retry</button>
                    </div>
                ) : loading && listing.files.length === 0 ? (
                    <p style={{ margin: 0, padding: '10px 8px', fontSize: 12, color: T.muted }}>Loading files…</p>
                ) : entries.uploads.length === 0 && entries.generated.length === 0 ? (
                    <p style={{ margin: 0, padding: '10px 8px', fontSize: 12, lineHeight: '18px', color: T.muted }}>No files yet. Upload a file or ask the assistant to write one.</p>
                ) : (
                    <>
                        {entries.uploads.length > 0 ? (
                            <section aria-label="Uploads" style={{ marginBottom: 10 }}>
                                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 6, padding: '4px 8px' }}>
                                    <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: '.05em', textTransform: 'uppercase', color: T.muted }}>uploads/</span>
                                    <span style={{ fontSize: 10, color: T.dim, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>/workspace/uploads/</span>
                                </div>
                                {entries.uploads.map(item => {
                                    const label = item.rel === 'uploads' ? 'uploads/' : item.rel.slice('uploads/'.length);
                                    const fullPath = fullWorkspacePath(item.file.path);
                                    const depth = Math.min(4, Math.max(0, item.rel.split('/').length - 2));
                                    return (
                                        <SandboxFileRow
                                            key={item.file.path}
                                            file={item.file}
                                            label={label}
                                            fullPath={fullPath}
                                            downloadUrl={item.file.isDir ? undefined : sandboxDownloadUrl(base, threadId, item.rel)}
                                            active={selected ? relWorkspacePath(selected.path) === item.rel : false}
                                            indent={depth * 10}
                                            onSelect={setSelected}
                                        />
                                    );
                                })}
                            </section>
                        ) : null}
                        {entries.generated.length > 0 ? (
                            <section aria-label="Generated files">
                                <div style={{ padding: '4px 8px', fontSize: 10.5, fontWeight: 700, letterSpacing: '.05em', textTransform: 'uppercase', color: T.muted }}>Generated files</div>
                                {entries.generated.map(item => {
                                    const fullPath = fullWorkspacePath(item.file.path);
                                    const depth = Math.min(4, Math.max(0, item.rel.split('/').length - 1));
                                    return (
                                        <SandboxFileRow
                                            key={item.file.path}
                                            file={item.file}
                                            label={item.rel}
                                            fullPath={fullPath}
                                            downloadUrl={item.file.isDir ? undefined : sandboxDownloadUrl(base, threadId, item.rel)}
                                            active={selected ? relWorkspacePath(selected.path) === item.rel : false}
                                            indent={depth * 10}
                                            onSelect={setSelected}
                                        />
                                    );
                                })}
                            </section>
                        ) : null}
                    </>
                )}
            </div>
        </div>
    );
};

export const AiWorkspace = ({ apiBase }: PageProps) => {
    const base = safeBase(apiBase);
    const narrow = useNarrow();
    const [filesOpen, setFilesOpen] = useState<boolean>(() => {
        if (typeof window === 'undefined') return false;
        try {
            const value = new URLSearchParams(window.location.search).get('files');
            return value === '1' || value === 'true';
        } catch {
            return false;
        }
    });
    const [filesWidth, setFilesWidth] = useState(340);
    const [sandboxPanelRefresh, setSandboxPanelRefresh] = useState(0);
    const [chosenId, setChosenId] = useState<AgentId>(() => store.get(AGENT_KEY) ?? FALLBACK_ID);
    const { roster, lookup, refresh: refreshAgents } = useAgents(base);
    const agent = activeAgent(roster, chosenId);
    const agentId = agent.id;
    const [threads, setThreads] = useState<Thread[]>([]);
    const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading');
    const [draft, setDraft] = useState('');
    const [flags, setFlags] = useState<ContextFlags>({ tickets: false, kb: false, contacts: false });
    const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
    const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
    const [config, setConfig] = useState<ConfigView | null>(null);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [importing, setImporting] = useState(false);
    const [search, setSearch] = useState('');
    const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
    const [collapsedCustomGroups, setCollapsedCustomGroups] = useState<Record<string, boolean>>({});
    const [collapsedBranches, setCollapsedBranches] = useState<Record<string, boolean>>({});
    const [groups, setGroups] = useState<ThreadGroup[]>([]);
    const [creatingGroup, setCreatingGroup] = useState(false);
    const [newGroupName, setNewGroupName] = useState('');
    const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
    const [renameGroupName, setRenameGroupName] = useState('');
    const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
    const [renameThreadTitle, setRenameThreadTitle] = useState('');
    const [menu, setMenu] = useState<ContextMenuState | null>(null);
    const [menuNewGroup, setMenuNewGroup] = useState(false);
    const [menuNewGroupName, setMenuNewGroupName] = useState('');
    const [pendingGroupId, setPendingGroupId] = useState<string | null>(null);
    const groupRenameDoneRef = useRef(false);
    const threadRenameDoneRef = useRef(false);
    const [drawerOpen, setDrawerOpen] = useState(false);
    const searchRef = useRef<HTMLInputElement | null>(null);
    const drawerRef = useRef<HTMLElement | null>(null);
    const drawerTrigger = useRef<HTMLButtonElement | null>(null);
    const settingsOpenRef = useRef(false);
    settingsOpenRef.current = settingsOpen;
    const { status, loading, refresh } = useStatus(base);

    const loadThreads = useCallback(async (): Promise<Thread[]> => {
        const result = await api(`${base}/threads`);
        if (!result.ok) {
            setListState('error');
            return [];
        }
        const items = parseThreadList(result.body);
        setThreads(items);
        setListState('ready');
        return items;
    }, [base]);

    const loadGroups = useCallback(async (): Promise<ThreadGroup[]> => {
        const result = await api(`${base}/groups`);
        if (!result.ok) return [];
        const items = parseGroupList(result.body);
        setGroups(items);
        return items;
    }, [base]);

    const conversation = useConversation(base, () => { void loadThreads(); }, id => lookup(id).displayName);
    const { open: openThread, reset, thread, applyThread } = conversation;
    const uploads = useFileUploads({
        base,
        sandboxAvailable: status?.sandboxAvailable === true,
        agentId,
        thread,
        groupId: thread ? null : pendingGroupId,
        openThread,
        applyThread,
        onThreadUpdated: updated => {
            setThreads(prev => prev.map(entry => (entry.id === updated.id ? updated : entry)));
        },
        onPendingGroupConsumed: () => {
            if (pendingGroupId) {
                setCollapsedCustomGroups(prev => (pendingGroupId in prev && prev[pendingGroupId] ? { ...prev, [pendingGroupId]: false } : prev));
                setPendingGroupId(null);
            }
        },
        onUploaded: () => setSandboxPanelRefresh(value => value + 1),
        setDraft,
        setNotice,
    });

    // First paint: the user's conversations with the newest one open, and whether this user may configure the plugin.
    useEffect(() => {
        let cancelled = false;
        void loadGroups();
        void (async () => {
            const items = await loadThreads();
            // `?thread=<id>` deep-links a thread (e.g. a delegated child opened from the floating overlay).
            let wanted: string | null = null;
            try { wanted = new URLSearchParams(window.location.search).get('thread'); } catch { wanted = null; }
            if (wanted && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(wanted)) {
                if (cancelled) return;
                if (await openThread(wanted)) {
                    const known = items.find(item => item.id === wanted);
                    if (known) setChosenId(known.agent_id);
                    return;
                }
            }
            if (cancelled || items.length === 0) return;
            if (await openThread(items[0].id)) setChosenId(items[0].agent_id);
        })();
        void api(`${base}/config`).then(result => {
            if (!cancelled && result.ok) setConfig(parseConfig(result.body));
        });
        return () => { cancelled = true; };
    }, [base, loadThreads, loadGroups, openThread]);

    // A thread created by the first message must show up in the rail straight away.
    const threadId = thread?.id ?? null;
    useEffect(() => { if (threadId) void loadThreads(); }, [threadId, loadThreads]);

    // The narrow layout opens the thread rail as a focus-trapped drawer.
    useEffect(() => { if (!narrow) setDrawerOpen(false); }, [narrow]);
    useEffect(() => {
        if (!narrow || !drawerOpen) return undefined;
        const drawer = drawerRef.current;
        const focusables = () => drawer
            ? Array.from(drawer.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), a[href], textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter(element => element.offsetParent !== null)
            : [];
        focusables()[0]?.focus();
        const onKey = (event: KeyboardEvent) => {
            // Yield to inner handlers (search clear) and to the settings modal stacked above the drawer.
            if (event.defaultPrevented || settingsOpenRef.current) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                setDrawerOpen(false);
                return;
            }
            if (event.key !== 'Tab') return;
            const list = focusables();
            if (list.length === 0) return;
            const head = list[0];
            const tail = list[list.length - 1];
            const active = document.activeElement;
            if (event.shiftKey) {
                if (active === head || !drawer?.contains(active)) { event.preventDefault(); tail.focus(); }
            } else if (active === tail || !drawer?.contains(active)) {
                event.preventDefault();
                head.focus();
            }
        };
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('keydown', onKey);
            drawerTrigger.current?.focus();
        };
    }, [narrow, drawerOpen]);

    const closeMenu = useCallback(() => {
        setMenu(null);
        setMenuNewGroup(false);
        setMenuNewGroupName('');
    }, []);

    // Context menus close on outside click, Escape, or any scroll/resize (except scrolling inside the menu itself).
    useEffect(() => {
        if (!menu) return undefined;
        const onPointerDown = (event: MouseEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest('[data-sai-menu="true"]')) return;
            closeMenu();
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            const target = event.target instanceof Element ? event.target : null;
            // The "new group" input inside the thread menu owns its own Escape (cancel the input only).
            if (target?.closest('[data-sai-menu="true"]') && target.tagName === 'INPUT') return;
            event.preventDefault();
            event.stopPropagation();
            closeMenu();
        };
        const onScrollOrResize = (event: Event) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest('[data-sai-menu="true"]')) return;
            closeMenu();
        };
        document.addEventListener('mousedown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('scroll', onScrollOrResize, true);
        window.addEventListener('resize', onScrollOrResize);
        return () => {
            document.removeEventListener('mousedown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('scroll', onScrollOrResize, true);
            window.removeEventListener('resize', onScrollOrResize);
        };
    }, [menu, closeMenu]);

    const configured = status ? status.mode !== 'unconfigured' : null;
    const { avatarState, presence } = companionPresence(conversation, configured);
    const busy = conversation.phase === 'running' || conversation.phase === 'sending';

    const chooseAgent = (next: AgentId) => {
        setChosenId(next);
        store.set(AGENT_KEY, next);
        if (thread && thread.agent_id !== next) reset();
        if (narrow) setDrawerOpen(false);
    };

    const newThread = () => {
        reset();
        setDraft('');
        setConfirmDelete(null);
        setDrawerOpen(false);
        setPendingGroupId(null);
    };

    const pickThread = (item: Thread) => {
        setConfirmDelete(null);
        setNotice(null);
        setPendingGroupId(null);
        setChosenId(item.agent_id);
        if (roster.some(entry => entry.id === item.agent_id)) store.set(AGENT_KEY, item.agent_id);
        setDrawerOpen(false);
        void openThread(item.id);
    };

    const clearSearch = () => {
        setSearch('');
        searchRef.current?.focus();
    };

    /** Opens a thread by id (a delegation card's "Open thread →", or "← Back to parent"), keeping the character in step. */
    const openById = (id: string) => {
        setConfirmDelete(null);
        setNotice(null);
        setDrawerOpen(false);
        setPendingGroupId(null);
        void (async () => {
            const known = threads.find(item => item.id === id);
            if (known) setChosenId(known.agent_id);
            const opened = await openThread(id);
            if (!opened) return;
            if (!known) void loadThreads().then(items => {
                const found = items.find(item => item.id === id);
                if (found) setChosenId(found.agent_id);
            });
        })();
    };

    // Sidebar tree: top-level threads, each followed by the threads it delegated; a child whose parent is gone stands alone.
    const tree = useMemo(() => {
        const ids = new Set(threads.map(item => item.id));
        const kids = new Map<string, Thread[]>();
        const top: Array<{ thread: Thread; orphan: boolean }> = [];
        for (const item of threads) {
            if (item.parent_thread_id && ids.has(item.parent_thread_id)) {
                const list = kids.get(item.parent_thread_id) ?? [];
                list.push(item);
                kids.set(item.parent_thread_id, list);
            } else {
                top.push({ thread: item, orphan: item.parent_thread_id !== null || item.delegation_status !== null });
            }
        }
        for (const list of kids.values()) list.sort((a, b) => a.created_at.localeCompare(b.created_at));
        // Parent cycles (A→B→A) have no root; surface them instead of dropping the threads.
        const reached = new Set<string>();
        const mark = (id: string) => {
            if (reached.has(id)) return;
            reached.add(id);
            for (const kid of kids.get(id) ?? []) mark(kid.id);
        };
        for (const entry of top) mark(entry.thread.id);
        for (const item of threads) {
            if (reached.has(item.id)) continue;
            top.push({ thread: item, orphan: true });
            mark(item.id);
        }
        return { top, kids };
    }, [threads]);

    // Instant search: keep matching branches and their ancestors, preserving the selected conversation.
    const visibleTree = useMemo(() => {
        const needle = search.trim().toLowerCase();
        if (!needle) return tree;
        const matches = (item: Thread): boolean =>
            item.title.toLowerCase().includes(needle) || lookup(item.agent_id).displayName.toLowerCase().includes(needle);
        const kids = new Map<string, Thread[]>();
        const seen = new Set<string>();
        const filterBranch = (item: Thread, depth: number): boolean => {
            if (seen.has(item.id)) return false;
            seen.add(item.id);
            const descendants = tree.kids.get(item.id) ?? [];
            const kept = descendants.filter(kid => filterBranch(kid, depth + 1));
            if (kept.length > 0) kids.set(item.id, kept);
            return matches(item) || kept.length > 0;
        };
        const top = tree.top.filter(entry => filterBranch(entry.thread, 0));
        return { top, kids };
    }, [tree, search, lookup]);

    // Custom groups own top-level threads whose `group_id` points at a live group; everything else stays in date buckets.
    const sidebarGroups = useMemo(() => {
        const sortEntries = (entries: Array<{ thread: Thread; orphan: boolean }>) => [...entries].sort((a, b) => {
            const ta = Date.parse(a.thread.updated_at);
            const tb = Date.parse(b.thread.updated_at);
            return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
        });
        const knownGroups = new Set(groups.map(group => group.id));
        const byGroup = new Map<string, Array<{ thread: Thread; orphan: boolean }>>();
        const ungrouped: Array<{ thread: Thread; orphan: boolean }> = [];
        for (const entry of visibleTree.top) {
            const groupId = entry.thread.group_id;
            if (groupId && knownGroups.has(groupId)) {
                const list = byGroup.get(groupId);
                if (list) list.push(entry);
                else byGroup.set(groupId, [entry]);
            } else {
                ungrouped.push(entry);
            }
        }
        const custom = groups.map(group => ({ group, entries: sortEntries(byGroup.get(group.id) ?? []) }));
        const buckets = new Map<ThreadGroupLabel, Array<{ thread: Thread; orphan: boolean }>>();
        for (const entry of sortEntries(ungrouped)) {
            const label = threadGroupOf(entry.thread.updated_at);
            const bucket = buckets.get(label);
            if (bucket) bucket.push(entry);
            else buckets.set(label, [entry]);
        }
        const dated = THREAD_GROUPS.flatMap(label => {
            const entries = buckets.get(label);
            return entries && entries.length > 0 ? [{ label, entries }] : [];
        });
        return { custom, dated };
    }, [visibleTree, groups]);

    const deleteThreadNow = async (item: Thread) => {
        setConfirmDelete(null);
        const result = await api(`${base}/threads/${enc(item.id)}`, { method: 'DELETE' });
        if (!result.ok && result.status !== 404) {
            setNotice({ tone: 'error', text: errorCopy(errorCode(result)) });
            return;
        }
        if (thread?.id === item.id) reset();
        setThreads(prev => prev.filter(entry => entry.id !== item.id));
        void loadThreads();
    };

    const removeThread = async (item: Thread) => {
        if (confirmDelete !== item.id) {
            setConfirmDelete(item.id);
            return;
        }
        await deleteThreadNow(item);
    };

    const createGroup = async (rawName: string): Promise<ThreadGroup | null> => {
        const name = rawName.trim().slice(0, 60);
        if (!name) return null;
        const result = await api(`${base}/groups`, { method: 'POST', body: { name } });
        if (!result.ok) {
            setNotice({ tone: 'error', text: errorCopy(errorCode(result)) });
            return null;
        }
        const group = isRecord(result.body) ? parseGroup(result.body.group) : null;
        if (!group) {
            await loadGroups();
            return null;
        }
        setGroups(prev => {
            const next = prev.some(entry => entry.id === group.id)
                ? prev.map(entry => (entry.id === group.id ? group : entry))
                : [...prev, group];
            return next.sort((a, b) => a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at));
        });
        return group;
    };

    const submitNewGroup = async () => {
        const name = newGroupName.trim();
        if (!name) return;
        const created = await createGroup(name);
        if (!created) return;
        setNewGroupName('');
        setCreatingGroup(false);
    };

    const startThreadRename = (item: Thread) => {
        threadRenameDoneRef.current = false;
        closeMenu();
        setRenamingThreadId(item.id);
        setRenameThreadTitle(item.title);
    };

    const finishThreadRename = async (item: Thread, cancel = false) => {
        if (threadRenameDoneRef.current) return;
        threadRenameDoneRef.current = true;
        const title = renameThreadTitle.trim().slice(0, 160);
        setRenamingThreadId(null);
        setRenameThreadTitle('');
        if (cancel || !title || title === item.title) return;
        const result = await api(`${base}/threads/${enc(item.id)}`, { method: 'PATCH', body: { title } });
        if (!result.ok) {
            setNotice({ tone: 'error', text: errorCopy(errorCode(result)) });
            return;
        }
        const updated = isRecord(result.body) ? parseThread(result.body.thread) : null;
        if (updated) {
            setThreads(prev => prev.map(entry => (entry.id === updated.id ? updated : entry)));
            applyThread(updated);
        } else {
            void loadThreads();
        }
    };

    const moveThreadToGroup = async (item: Thread, groupId: string | null) => {
        closeMenu();
        if (item.group_id === groupId) return;
        const result = await api(`${base}/threads/${enc(item.id)}`, { method: 'PATCH', body: { groupId } });
        if (!result.ok) {
            setNotice({ tone: 'error', text: errorCopy(errorCode(result)) });
            return;
        }
        const updated = isRecord(result.body) ? parseThread(result.body.thread) : null;
        if (updated) {
            setThreads(prev => prev.map(entry => (entry.id === updated.id ? updated : entry)));
            applyThread(updated);
        } else {
            void loadThreads();
        }
    };

    const createGroupForThread = async (item: Thread) => {
        const name = menuNewGroupName.trim();
        if (!name) return;
        const created = await createGroup(name);
        if (!created) return;
        setMenuNewGroup(false);
        setMenuNewGroupName('');
        await moveThreadToGroup(item, created.id);
    };

    const startGroupRename = (group: ThreadGroup) => {
        groupRenameDoneRef.current = false;
        closeMenu();
        setRenamingGroupId(group.id);
        setRenameGroupName(group.name);
    };

    const finishGroupRename = async (group: ThreadGroup, cancel = false) => {
        if (groupRenameDoneRef.current) return;
        groupRenameDoneRef.current = true;
        const name = renameGroupName.trim().slice(0, 60);
        setRenamingGroupId(null);
        setRenameGroupName('');
        if (cancel || !name || name === group.name) return;
        const result = await api(`${base}/groups/${enc(group.id)}`, { method: 'PATCH', body: { name } });
        if (!result.ok) {
            setNotice({ tone: 'error', text: errorCopy(errorCode(result)) });
            return;
        }
        const updated = isRecord(result.body) ? parseGroup(result.body.group) : null;
        if (updated) setGroups(prev => prev.map(entry => (entry.id === updated.id ? updated : entry)));
        else void loadGroups();
    };

    const removeGroup = async (group: ThreadGroup) => {
        closeMenu();
        const result = await api(`${base}/groups/${enc(group.id)}`, { method: 'DELETE' });
        if (!result.ok && result.status !== 404) {
            setNotice({ tone: 'error', text: errorCopy(errorCode(result)) });
            return;
        }
        setGroups(prev => prev.filter(entry => entry.id !== group.id));
        if (renamingGroupId === group.id) {
            setRenamingGroupId(null);
            setRenameGroupName('');
        }
        setThreads(prev => prev.map(entry => (entry.group_id === group.id ? { ...entry, group_id: null } : entry)));
        if (thread?.group_id === group.id) applyThread({ ...thread, group_id: null });
        if (pendingGroupId === group.id) setPendingGroupId(null);
    };

    const copyThreadLink = async (item: Thread) => {
        closeMenu();
        const url = `${window.location.origin}/p/plugin.ai?thread=${item.id}`;
        try {
            await navigator.clipboard.writeText(url);
            setNotice({ tone: 'ok', text: 'Link copied to clipboard.' });
        } catch {
            setNotice({ tone: 'error', text: 'Could not copy the link.' });
        }
    };

    const openThreadMenu = (item: Thread, x: number, y: number) => {
        setMenuNewGroup(false);
        setMenuNewGroupName('');
        setMenu({ kind: 'thread', threadId: item.id, x, y });
    };

    const openGroupMenu = (group: ThreadGroup, x: number, y: number) => {
        setMenuNewGroup(false);
        setMenuNewGroupName('');
        setMenu({ kind: 'group', groupId: group.id, x, y });
    };

    const toggleCustomGroup = (id: string) => setCollapsedCustomGroups(prev => ({ ...prev, [id]: !prev[id] }));

    const newChatInGroup = (group: ThreadGroup) => {
        closeMenu();
        reset();
        setDraft('');
        setConfirmDelete(null);
        setNotice(null);
        setDrawerOpen(false);
        setCollapsedCustomGroups(prev => (prev[group.id] ? { ...prev, [group.id]: false } : prev));
        setPendingGroupId(group.id);
    };

    const pendingGroup = pendingGroupId ? groups.find(group => group.id === pendingGroupId) ?? null : null;

    const send = (text: string) => {
        if (!text.trim() || busy) return;
        setDraft('');
        setNotice(null);
        const groupId = thread ? null : pendingGroupId;
        if (pendingGroupId) {
            setCollapsedCustomGroups(prev => (prev[pendingGroupId] ? { ...prev, [pendingGroupId]: false } : prev));
            setPendingGroupId(null);
        }
        void conversation.send(text, { agentId, includeContext: flags, ...(groupId ? { groupId } : {}) });
    };

    const toggleGroup = (label: string) => setCollapsedGroups(prev => ({ ...prev, [label]: !prev[label] }));
    const toggleBranch = (id: string) => setCollapsedBranches(prev => ({ ...prev, [id]: !prev[id] }));

    const renderRow = (item: Thread, depth: number, orphan: boolean, branchMeta?: { childCount: number; collapsed: boolean }) => {
        const child = depth > 0;
        const active = item.id === thread?.id;
        const specialist = lookup(item.agent_id);
        const badge = delegationBadge(item.delegation_status, item.delegation_progress);
        const confirming = confirmDelete === item.id;
        const renaming = renamingThreadId === item.id;
        const menuOpen = menu?.kind === 'thread' && menu.threadId === item.id;
        const spriteState: AvatarState = child
            ? delegationAvatarState(item.delegation_status)
            : item.active_run_id ? 'working' : 'idle';
        return (
            <li
                key={item.id}
                data-thread-depth={depth}
                className="sai-row"
                onContextMenu={event => {
                    event.preventDefault();
                    event.stopPropagation();
                    openThreadMenu(item, event.clientX, event.clientY);
                }}
                style={{
                    position: 'relative', display: 'flex', alignItems: 'center', gap: 2, minHeight: narrow ? 52 : 46, borderRadius: 9,
                    backgroundColor: active ? `${specialist.accentColor}18` : undefined,
                    boxShadow: active ? `inset 2px 0 0 ${specialist.accentColor}` : undefined,
                    ...(child ? { marginLeft: Math.min(12 * depth, 12 * MAX_TREE_DEPTH), borderLeft: `1px solid ${T.borderHi}` } : {}),
                }}
            >
                <span aria-hidden="true" style={{ display: 'inline-flex', flexShrink: 0, marginLeft: child ? 6 : 6 }}>
                    <AgentAvatar agent={specialist} state={spriteState} size={child ? 22 : 26} />
                </span>
                {renaming ? (
                    <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', padding: child ? '4px 4px 4px 6px' : '4px 4px 4px 6px' }}>
                        <input
                            type="text"
                            autoFocus
                            value={renameThreadTitle}
                            maxLength={160}
                            onChange={event => setRenameThreadTitle(event.target.value)}
                            onFocus={event => event.currentTarget.select()}
                            onKeyDown={event => {
                                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    void finishThreadRename(item);
                                } else if (event.key === 'Escape') {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    void finishThreadRename(item, true);
                                }
                            }}
                            onBlur={() => { void finishThreadRename(item); }}
                            aria-label="Thread title"
                            style={{
                                width: '100%', minWidth: 0, height: narrow ? 36 : 28, boxSizing: 'border-box', padding: '0 8px',
                                background: T.bg, color: T.text, border: `1px solid ${T.borderHi}`, borderRadius: 7,
                                fontSize: child ? 12.5 : 13, lineHeight: '18px', outline: 'none', fontFamily: 'inherit',
                            }}
                        />
                    </div>
                ) : (
                    <button
                        type="button"
                        onClick={() => pickThread(item)}
                        aria-current={active ? 'true' : undefined}
                        className="sai-row-btn"
                        style={{
                            flex: 1, minWidth: 0, minHeight: narrow ? 44 : undefined, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 2,
                            padding: child ? '6px 4px 6px 6px' : '7px 4px 7px 6px', background: 'transparent', border: 0,
                            color: T.text, cursor: 'pointer', textAlign: 'left', borderRadius: 8,
                        }}
                    >
                        <span style={{ maxWidth: '100%', fontWeight: active ? 600 : 500, fontSize: child ? 12.5 : 13, lineHeight: '18px', color: T.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.title}</span>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', overflowWrap: 'anywhere', fontSize: 11, lineHeight: '16px', color: T.muted, minWidth: 0 }}>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                                <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: specialist.accentColor, flexShrink: 0 }} />
                                <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{specialist.displayName}</span>
                            </span>
                            {child || orphan ? <StatusPillSmall status={item.delegation_status} progress={item.delegation_progress} /> : null}
                            {orphan ? <span style={{ padding: '0 6px', borderRadius: 999, border: `1px solid ${T.borderHi}`, color: T.dim, fontSize: 10.5, fontWeight: 600 }}>Delegated</span> : null}
                            {item.active_run_id ? <span className="sai-pulse">writing…</span> : badge && child ? null : relativeTime(item.updated_at)}
                        </span>
                    </button>
                )}
                {branchMeta && branchMeta.childCount > 0 ? (
                    <button
                        type="button"
                        onClick={() => toggleBranch(item.id)}
                        aria-expanded={!branchMeta.collapsed}
                        aria-label={branchMeta.collapsed ? `Expand ${branchMeta.childCount} delegated thread${branchMeta.childCount === 1 ? '' : 's'}` : `Collapse delegated threads`}
                        title={branchMeta.collapsed ? `Show ${branchMeta.childCount} delegated` : 'Hide delegated'}
                        className="sai-icon-btn"
                        style={{
                            display: 'inline-flex', alignItems: 'center', gap: 2, height: 24, padding: '0 5px', flexShrink: 0,
                            background: branchMeta.collapsed ? 'rgba(255,255,255,.06)' : 'transparent', border: 0, borderRadius: 6,
                            color: T.muted, cursor: 'pointer', fontSize: 10.5, fontWeight: 600,
                        }}
                    >
                        <Icon path={branchMeta.collapsed ? ICON.chevronRight : ICON.chevronDown} size={12} />
                        {branchMeta.collapsed ? <span>{branchMeta.childCount}</span> : null}
                    </button>
                ) : null}
                <span className="sai-row-actions" data-visible={confirming || menuOpen ? 'true' : undefined} style={{ display: 'inline-flex', justifyContent: 'center', flexShrink: 0, minWidth: 28, paddingRight: 2 }}>
                    <button
                        type="button"
                        onClick={event => {
                            event.stopPropagation();
                            const rect = event.currentTarget.getBoundingClientRect();
                            openThreadMenu(item, rect.right, rect.bottom);
                        }}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen || undefined}
                        aria-label={`More actions for ${item.title}`}
                        title="More actions"
                        className="sai-icon-btn"
                        style={{
                            minWidth: 28, height: narrow ? 44 : 28, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                            background: menuOpen ? 'rgba(255,255,255,.08)' : 'transparent', border: 0, borderRadius: 7,
                            color: T.dim, cursor: 'pointer',
                        }}
                    >
                        <Icon path={ICON.more} size={14} />
                    </button>
                    <button
                        type="button"
                        onClick={() => void removeThread(item)}
                        aria-label={confirming ? `Confirm delete ${item.title}` : `Delete ${item.title}`}
                        title={confirming ? 'Click again to delete' : 'Delete'}
                        className="sai-icon-btn"
                        style={{
                            minWidth: 28, height: narrow ? 44 : 28, padding: confirming ? '0 7px' : 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                            background: confirming ? '#7f1d1d' : 'transparent', border: 0, borderRadius: 7,
                            color: confirming ? '#fecaca' : T.dim, cursor: 'pointer', fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap',
                        }}
                    >
                        {confirming ? 'Delete?' : <Icon path={ICON.trash} size={14} />}
                    </button>
                </span>
            </li>
        );
    };

    /** One thread plus everything it delegated, recursively (children, grandchildren, ...), indent capped at depth 4, with a cycle guard. */
    const renderThreadBranch = (item: Thread, depth: number, orphan: boolean, visited: Set<string> = new Set()): ReactNode => {
        if (visited.has(item.id)) return null;
        visited.add(item.id);
        const descendants = visibleTree.kids.get(item.id) ?? [];
        const searching = search.trim().length > 0;
        const isGroupRoot = depth === 0 && descendants.length > 0;
        const collapsed = isGroupRoot && !searching && Boolean(collapsedBranches[item.id]);
        if (isGroupRoot) {
            return (
                <li key={item.id} style={{ listStyle: 'none', margin: '2px 0', padding: 3, borderRadius: 11, background: 'rgba(255,255,255,.025)', border: `1px solid ${T.hairline}` }}>
                    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                        {renderRow(item, depth, orphan, { childCount: descendants.length, collapsed })}
                        {collapsed ? null : descendants.map(kid => renderThreadBranch(kid, depth + 1, false, visited))}
                    </ul>
                </li>
            );
        }
        return (
            <Fragment key={item.id}>
                {renderRow(item, depth, orphan)}
                {descendants.map(kid => renderThreadBranch(kid, depth + 1, false, visited))}
            </Fragment>
        );
    };

    const importLegacy = async () => {
        setImporting(true);
        setNotice(null);
        const result = await api(`${base}/import-legacy`, { method: 'POST', body: {} });
        setImporting(false);
        if (result.ok && isRecord(result.body)) {
            setNotice({ tone: 'ok', text: `Imported ${Number(result.body.importedThreads) || 0} conversation(s) and ${Number(result.body.importedMessages) || 0} message(s).` });
            void loadThreads();
        } else {
            setNotice({ tone: 'error', text: errorCopy(errorCode(result)) });
        }
    };

    const showEmpty = conversation.messages.length === 0 && conversation.phase !== 'loading' && !busy;

    const sidebar = (
        <>
            <div style={{ padding: '12px 12px 8px', display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <button
                        type="button"
                        className="sai-newchat"
                        onClick={newThread}
                        style={{
                            flex: 1, minWidth: 0, height: narrow ? 44 : 40, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7,
                            borderRadius: 10, border: `1px solid ${agent.accentColor}40`, background: `${agent.accentColor}18`, color: T.text,
                            fontSize: 13, lineHeight: '20px', fontWeight: 600, cursor: 'pointer',
                            ...cssVars({ '--sai-newchat-hover': `${agent.accentColor}26` }),
                        }}
                    >
                        <Icon path={ICON.plus} size={16} /> New Chat
                    </button>
                    <button
                        type="button"
                        className="sai-icon-btn"
                        onClick={() => {
                            setCreatingGroup(prev => !prev);
                            setNewGroupName('');
                        }}
                        aria-label="New group"
                        aria-expanded={creatingGroup}
                        title="New group"
                        style={{
                            width: narrow ? 44 : 40, height: narrow ? 44 : 40, flexShrink: 0, display: 'grid', placeItems: 'center',
                            borderRadius: 10, border: `1px solid ${T.borderHi}`, background: T.panel, color: T.muted, cursor: 'pointer',
                        }}
                    >
                        <Icon path={ICON.folderPlus} size={17} />
                    </button>
                </div>
                {creatingGroup ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <input
                            type="text"
                            autoFocus
                            value={newGroupName}
                            maxLength={60}
                            onChange={event => setNewGroupName(event.target.value)}
                            onKeyDown={event => {
                                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                                    event.preventDefault();
                                    void submitNewGroup();
                                } else if (event.key === 'Escape') {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    setCreatingGroup(false);
                                    setNewGroupName('');
                                }
                            }}
                            aria-label="New group name"
                            placeholder="Group name…"
                            className="sai-search-input"
                            style={{
                                flex: 1, minWidth: 0, height: narrow ? 44 : 36, boxSizing: 'border-box', background: T.panel, color: T.text,
                                border: `1px solid ${T.border}`, borderRadius: 9, padding: '0 10px', fontSize: 13, lineHeight: '18px', fontFamily: 'inherit',
                            }}
                        />
                        <button
                            type="button"
                            className="sai-icon-btn"
                            onClick={() => void submitNewGroup()}
                            disabled={!newGroupName.trim()}
                            aria-label="Create group"
                            title="Create group"
                            style={{
                                width: narrow ? 44 : 36, height: narrow ? 44 : 36, flexShrink: 0, display: 'grid', placeItems: 'center', background: 'transparent',
                                border: `1px solid ${T.border}`, borderRadius: 9, color: newGroupName.trim() ? T.text : T.dim,
                                cursor: newGroupName.trim() ? 'pointer' : 'default',
                            }}
                        >
                            <Icon path={ICON.check} size={15} />
                        </button>
                    </div>
                ) : null}
                <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                    <span aria-hidden="true" style={{ position: 'absolute', left: 10, display: 'inline-flex', color: T.dim, pointerEvents: 'none' }}><Icon path={ICON.search} size={14} /></span>
                    <input
                        ref={searchRef}
                        type="search"
                        value={search}
                        onChange={event => setSearch(event.target.value)}
                        onKeyDown={event => { if (event.key === 'Escape' && search.length > 0) { event.preventDefault(); setSearch(''); } }}
                        aria-label="Search chats"
                        placeholder="Search chats…"
                        className="sai-search-input"
                        style={{
                            width: '100%', height: narrow ? 44 : 36, boxSizing: 'border-box', background: T.panel, color: T.text,
                            border: `1px solid ${T.border}`, borderRadius: 9, padding: '0 32px', fontSize: 13, lineHeight: '18px', fontFamily: 'inherit',
                        }}
                    />
                    {search.length > 0 ? (
                        <button
                            type="button"
                            onClick={clearSearch}
                            aria-label="Clear search"
                            title="Clear search"
                            className="sai-search-clear sai-icon-btn"
                            style={{ position: 'absolute', right: 4, width: narrow ? 36 : 28, height: narrow ? 36 : 28, display: 'grid', placeItems: 'center', background: 'transparent', border: 0, borderRadius: 7, color: T.muted, cursor: 'pointer' }}
                        >
                            <Icon path={ICON.close} size={14} />
                        </button>
                    ) : null}
                </div>
            </div>
            {roster.length > 1 ? (
                <div className="sai-scroll" role="group" aria-label="Characters" style={{ display: 'flex', flexShrink: 0, gap: 6, padding: '0 12px 8px', overflowX: 'auto' }}>
                    {roster.map(item => {
                        const selected = item.id === agentId;
                        return (
                            <button
                                key={item.id}
                                type="button"
                                className="sai-char-chip"
                                aria-pressed={selected}
                                aria-label={item.displayName}
                                title={item.displayName}
                                onClick={() => chooseAgent(item.id)}
                                style={{
                                    flexShrink: 0, width: narrow ? 44 : 38, height: narrow ? 44 : 38, padding: 0, display: 'grid', placeItems: 'center',
                                    borderRadius: 10, cursor: 'pointer', border: `1px solid ${selected ? item.accentColor : 'transparent'}`,
                                    background: selected ? `${item.accentColor}18` : 'transparent',
                                }}
                            >
                                <AgentAvatar agent={item} state={configured === false ? 'offline' : selected ? avatarState : 'idle'} size={30} />
                            </button>
                        );
                    })}
                </div>
            ) : null}
            <div className="sai-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 8px 8px' }}>
                {listState === 'loading' ? <p style={{ padding: 12, margin: 0, fontSize: 13, color: T.muted }}>Loading conversations…</p> : null}
                {listState === 'error' ? <p style={{ padding: 12, margin: 0, fontSize: 13, color: T.danger }}>{errorCopy('unavailable')}</p> : null}
                {listState === 'ready' && threads.length === 0 ? <p style={{ padding: 12, margin: 0, fontSize: 13, color: T.muted }}>No conversations yet. Pick a character and say hello.</p> : null}
                {listState === 'ready' && threads.length > 0 && search.trim().length > 0 && visibleTree.top.length === 0 ? (
                    <div style={{ padding: '20px 10px', display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
                        <p style={{ margin: 0, fontSize: 13, color: T.muted }}>No chats found</p>
                        <button type="button" className="sai-footer-btn" onClick={clearSearch} style={{ padding: '4px 8px', borderRadius: 8, border: 0, background: 'transparent', color: '#7dd3fc', fontSize: 12, fontWeight: 500, cursor: 'pointer' }}>Clear search</button>
                    </div>
                ) : null}
                {(search.trim().length > 0 ? sidebarGroups.custom.filter(entry => entry.entries.length > 0) : sidebarGroups.custom).map(({ group, entries }) => {
                    const collapsed = search.trim().length === 0 && Boolean(collapsedCustomGroups[group.id]);
                    const renamingGroup = renamingGroupId === group.id;
                    return (
                        <div key={group.id} style={{ marginTop: 8 }}>
                            <div
                                className="sai-group-header"
                                onContextMenu={event => {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    if (!renamingGroup) openGroupMenu(group, event.clientX, event.clientY);
                                }}
                                style={{ display: 'flex', alignItems: 'center', gap: 2, borderRadius: 8, padding: '2px 2px 2px 0', marginBottom: 2 }}
                            >
                                {renamingGroup ? (
                                    <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 6, padding: '2px 4px 2px 8px' }}>
                                        <span aria-hidden="true" style={{ display: 'inline-flex', color: T.dim, flexShrink: 0 }}><Icon path={ICON.folder} size={14} /></span>
                                        <input
                                            type="text"
                                            autoFocus
                                            value={renameGroupName}
                                            maxLength={60}
                                            onChange={event => setRenameGroupName(event.target.value)}
                                            onFocus={event => event.currentTarget.select()}
                                            onKeyDown={event => {
                                                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                                                    event.preventDefault();
                                                    event.stopPropagation();
                                                    void finishGroupRename(group);
                                                } else if (event.key === 'Escape') {
                                                    event.preventDefault();
                                                    event.stopPropagation();
                                                    void finishGroupRename(group, true);
                                                }
                                            }}
                                            onBlur={() => { void finishGroupRename(group); }}
                                            aria-label="Group name"
                                            placeholder="Group name…"
                                            style={{
                                                flex: 1, minWidth: 0, height: narrow ? 36 : 28, boxSizing: 'border-box', padding: '0 8px',
                                                background: T.bg, color: T.text, border: `1px solid ${T.borderHi}`, borderRadius: 7,
                                                fontSize: 12, lineHeight: '18px', outline: 'none', fontFamily: 'inherit', fontWeight: 600,
                                            }}
                                        />
                                    </div>
                                ) : (
                                    <>
                                        <button
                                            type="button"
                                            onClick={() => toggleCustomGroup(group.id)}
                                            aria-expanded={!collapsed}
                                            className="sai-footer-btn"
                                            style={{
                                                flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 5, minHeight: narrow ? 40 : 30,
                                                padding: '4px 8px', background: 'transparent', border: 0, borderRadius: 7, fontSize: 11.5,
                                                lineHeight: '16px', fontWeight: 600, color: T.muted, cursor: 'pointer', textAlign: 'left',
                                            }}
                                        >
                                            <Icon path={collapsed ? ICON.chevronRight : ICON.chevronDown} size={12} />
                                            <span aria-hidden="true" style={{ display: 'inline-flex', color: T.dim, flexShrink: 0 }}><Icon path={ICON.folder} size={14} /></span>
                                            <span title={group.name} style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{group.name}</span>
                                            <span style={{ marginLeft: 'auto', flexShrink: 0, fontSize: 10.5, fontWeight: 500, color: T.dim }}>{entries.length}</span>
                                        </button>
                                        <span className="sai-row-actions" style={{ display: 'inline-flex', flexShrink: 0, paddingRight: 2 }}>
                                            <button
                                                type="button"
                                                className="sai-icon-btn"
                                                onClick={event => {
                                                    event.stopPropagation();
                                                    const rect = event.currentTarget.getBoundingClientRect();
                                                    openGroupMenu(group, rect.right, rect.bottom);
                                                }}
                                                aria-haspopup="menu"
                                                aria-expanded={menu?.kind === 'group' && menu.groupId === group.id ? true : undefined}
                                                aria-label={`Group options for ${group.name}`}
                                                title="Group options"
                                                style={{
                                                    minWidth: 28, height: narrow ? 36 : 28, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                                                    background: 'transparent', border: 0, borderRadius: 7, color: T.dim, cursor: 'pointer',
                                                }}
                                            >
                                                <Icon path={ICON.more} size={14} />
                                            </button>
                                        </span>
                                    </>
                                )}
                            </div>
                            {collapsed ? null : entries.length > 0 ? (
                                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                                    {entries.map(entry => renderThreadBranch(entry.thread, 0, entry.orphan))}
                                </ul>
                            ) : null}
                        </div>
                    );
                })}
                {sidebarGroups.dated.map(group => {
                    const collapsed = search.trim().length === 0 && Boolean(collapsedGroups[group.label]);
                    return (
                        <div key={group.label}>
                            <button
                                type="button"
                                onClick={() => toggleGroup(group.label)}
                                aria-expanded={!collapsed}
                                className="sai-footer-btn"
                                style={{
                                    width: '100%', display: 'flex', alignItems: 'center', gap: 5, marginTop: 10, marginBottom: 4, padding: '4px 8px',
                                    background: 'transparent', border: 0, borderRadius: 7, fontSize: 11, lineHeight: '16px', fontWeight: 600,
                                    color: T.muted, cursor: 'pointer', textAlign: 'left',
                                }}
                            >
                                <Icon path={collapsed ? ICON.chevronRight : ICON.chevronDown} size={12} />
                                <span>{group.label}</span>
                                <span style={{ marginLeft: 'auto', fontSize: 10.5, fontWeight: 500, color: T.dim }}>{group.entries.length}</span>
                            </button>
                            {collapsed ? null : (
                                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                                    {group.entries.map(entry => renderThreadBranch(entry.thread, 0, entry.orphan))}
                                </ul>
                            )}
                        </div>
                    );
                })}
            </div>
            <div style={{ flexShrink: 0, padding: 12, display: 'flex', flexDirection: 'column', gap: 8, borderTop: `1px solid ${T.border}` }}>
                <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}><StatusPill status={status} loading={loading} /></div>
                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 2 }}>
                    <button
                        type="button"
                        className="sai-footer-btn"
                        disabled={importing}
                        onClick={() => void importLegacy()}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: narrow ? 44 : 30, padding: '0 8px', background: 'transparent', border: 0, borderRadius: 8, color: T.muted, fontSize: 12, lineHeight: '18px', fontWeight: 500, cursor: importing ? 'default' : 'pointer', opacity: importing ? 0.7 : 1 }}
                    >
                        <Icon path={ICON.import} size={14} /> {importing ? 'Importing…' : 'Legacy import'}
                    </button>
                    {config ? (
                        <button
                            type="button"
                            className="sai-footer-btn"
                            onClick={() => setSettingsOpen(true)}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: narrow ? 44 : 30, padding: '0 8px', background: 'transparent', border: 0, borderRadius: 8, color: T.muted, fontSize: 12, lineHeight: '18px', fontWeight: 500, cursor: 'pointer' }}
                        >
                            <Icon path={ICON.gear} size={14} /> Settings
                        </button>
                    ) : null}
                </div>
            </div>
        </>
    );

    const contextMenu = (() => {
        if (!menu) return null;
        if (menu.kind === 'group') {
            const group = groups.find(entry => entry.id === menu.groupId);
            if (!group) return null;
            return (
                <FloatingMenu x={menu.x} y={menu.y} label={`Group actions for ${group.name}`} resetKey={`group:${group.id}`}>
                    <button type="button" role="menuitem" className="sai-menu-item" style={menuItemStyle} onClick={() => newChatInGroup(group)}>
                        <span style={{ width: 16, display: 'inline-flex', justifyContent: 'center', flexShrink: 0 }}><Icon path={ICON.plus} size={14} /></span>
                        New chat in group
                    </button>
                    <div style={menuDividerStyle} />
                    <button type="button" role="menuitem" className="sai-menu-item" style={menuItemStyle} onClick={() => startGroupRename(group)}>
                        <span style={{ width: 16, display: 'inline-flex', justifyContent: 'center', flexShrink: 0 }}><Icon path={ICON.edit} size={14} /></span>
                        Rename group
                    </button>
                    <button type="button" role="menuitem" data-danger="true" className="sai-menu-item" style={menuItemStyle} onClick={() => void removeGroup(group)}>
                        <span style={{ width: 16, display: 'inline-flex', justifyContent: 'center', flexShrink: 0 }}><Icon path={ICON.trash} size={14} /></span>
                        Delete group
                    </button>
                </FloatingMenu>
            );
        }
        const item = threads.find(entry => entry.id === menu.threadId);
        if (!item) return null;
        const isTopLevel = !item.parent_thread_id || !threads.some(entry => entry.id === item.parent_thread_id);
        return (
            <FloatingMenu
                x={menu.x}
                y={menu.y}
                label={`Chat actions for ${item.title}`}
                resetKey={`thread:${item.id}:${menuNewGroup ? 'input' : 'list'}:${groups.length}`}
            >
                <button type="button" role="menuitem" className="sai-menu-item" style={menuItemStyle} onClick={() => { closeMenu(); pickThread(item); }}>
                    <span style={{ width: 16, display: 'inline-flex', justifyContent: 'center', flexShrink: 0 }}><Icon path={ICON.arrowUpRight} size={14} /></span>
                    Open
                </button>
                <button type="button" role="menuitem" className="sai-menu-item" style={menuItemStyle} onClick={() => startThreadRename(item)}>
                    <span style={{ width: 16, display: 'inline-flex', justifyContent: 'center', flexShrink: 0 }}><Icon path={ICON.edit} size={14} /></span>
                    Rename
                </button>
                {isTopLevel ? (
                    <>
                        <div style={menuDividerStyle} />
                        <div style={menuHeadingStyle}>Move to group</div>
                        {groups.length === 0 && !menuNewGroup ? (
                            <div style={{ padding: '4px 9px 5px 33px', fontSize: 12, lineHeight: '16px', color: T.dim }}>No groups yet</div>
                        ) : null}
                        {groups.map(group => {
                            const current = item.group_id === group.id;
                            return (
                                <button
                                    key={group.id}
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={current}
                                    className="sai-menu-item"
                                    style={{ ...menuItemStyle, color: current ? T.text : T.muted }}
                                    onClick={() => { void moveThreadToGroup(item, group.id); }}
                                >
                                    <span aria-hidden="true" style={{ width: 16, display: 'inline-flex', justifyContent: 'center', flexShrink: 0, color: current ? T.ok : 'transparent' }}>
                                        <Icon path={ICON.check} size={14} />
                                    </span>
                                    <span style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{group.name}</span>
                                </button>
                            );
                        })}
                        {item.group_id ? (
                            <button type="button" role="menuitem" className="sai-menu-item" style={menuItemStyle} onClick={() => { void moveThreadToGroup(item, null); }}>
                                <span style={{ width: 16, display: 'inline-flex', justifyContent: 'center', flexShrink: 0, color: T.dim }}><Icon path={ICON.close} size={13} /></span>
                                Remove from group
                            </button>
                        ) : null}
                        {menuNewGroup ? (
                            <div style={{ padding: '4px 4px 2px' }}>
                                <input
                                    type="text"
                                    autoFocus
                                    data-sai-menu-input="true"
                                    value={menuNewGroupName}
                                    maxLength={60}
                                    onChange={event => setMenuNewGroupName(event.target.value)}
                                    onKeyDown={event => {
                                        event.stopPropagation();
                                        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                                            event.preventDefault();
                                            void createGroupForThread(item);
                                        } else if (event.key === 'Escape') {
                                            event.preventDefault();
                                            setMenuNewGroup(false);
                                            setMenuNewGroupName('');
                                        }
                                    }}
                                    aria-label="New group name"
                                    placeholder="Group name…"
                                    style={menuInputStyle}
                                />
                            </div>
                        ) : (
                            <button type="button" role="menuitem" className="sai-menu-item" style={menuItemStyle} onClick={() => { setMenuNewGroup(true); setMenuNewGroupName(''); }}>
                                <span aria-hidden="true" style={{ width: 16, flexShrink: 0 }} />
                                + New group…
                            </button>
                        )}
                    </>
                ) : null}
                <div style={menuDividerStyle} />
                <button type="button" role="menuitem" className="sai-menu-item" style={menuItemStyle} onClick={() => { void copyThreadLink(item); }}>
                    <span style={{ width: 16, display: 'inline-flex', justifyContent: 'center', flexShrink: 0 }}><Icon path={ICON.link} size={14} /></span>
                    Copy link
                </button>
                <div style={menuDividerStyle} />
                <button type="button" role="menuitem" data-danger="true" className="sai-menu-item" style={menuItemStyle} onClick={() => { closeMenu(); void deleteThreadNow(item); }}>
                    <span style={{ width: 16, display: 'inline-flex', justifyContent: 'center', flexShrink: 0 }}><Icon path={ICON.trash} size={14} /></span>
                    Delete
                </button>
            </FloatingMenu>
        );
    })();

    return (
        <div
            className="sai-app"
            style={{
                color: T.text, position: 'relative', display: 'grid',
                gridTemplateColumns: narrow ? 'minmax(0,1fr)' : filesOpen ? `264px minmax(0,1fr) ${filesWidth}px` : '264px minmax(0,1fr)', gap: 0,
                gridTemplateRows: 'minmax(0,1fr)', minWidth: 0, minHeight: 0,
                // Fill the full host workspace height without triggering an outer page scrollbar.
                height: '100%',
                overflow: 'hidden', background: T.bg, border: `1px solid ${T.border}`, borderRadius: 16, boxSizing: 'border-box',
            }}
        >
            <GlobalStyle />

            {narrow ? (
                <>
                    {drawerOpen ? (
                        <div
                            className="sai-backdrop"
                            aria-hidden="true"
                            onClick={() => setDrawerOpen(false)}
                            style={{ position: 'absolute', inset: 0, zIndex: 40, background: 'rgba(0,0,0,.55)' }}
                        />
                    ) : null}
                    {drawerOpen ? (
                        <aside
                            ref={drawerRef}
                            role="dialog"
                            aria-modal="true"
                            aria-label="Chats"
                            style={{
                                position: 'absolute', top: 0, bottom: 0, left: 0, zIndex: 41, width: 'min(300px, 88vw)',
                                display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden',
                                background: T.bg, borderRight: `1px solid ${T.border}`, boxShadow: '12px 0 40px rgba(0,0,0,.4)',
                            }}
                        >
                            {sidebar}
                        </aside>
                    ) : null}
                </>
            ) : (
                <aside style={{ display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden', background: T.bg, borderRight: `1px solid ${T.border}` }}>
                    {sidebar}
                </aside>
            )}

            <main {...uploads.dragHandlers} style={{ position: 'relative', display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden', background: T.canvas }}>
                {uploads.dragActive ? <DropOverlay accent={agent.accentColor} /> : null}
                <header style={{
                    display: 'flex', alignItems: 'center', gap: 8, height: narrow ? 52 : 56, padding: narrow ? '0 12px' : '0 20px',
                    flexShrink: 0, background: T.canvas, borderBottom: `1px solid ${T.border}`, minWidth: 0, boxSizing: 'border-box',
                }}>
                    {narrow ? (
                        <button
                            ref={drawerTrigger}
                            type="button"
                            className="sai-icon-btn"
                            onClick={() => setDrawerOpen(true)}
                            aria-label="Open chats"
                            aria-expanded={drawerOpen}
                            title="Chats"
                            style={{ width: 44, height: 44, flexShrink: 0, display: 'grid', placeItems: 'center', background: 'transparent', border: 0, borderRadius: 9, color: T.muted, cursor: 'pointer' }}
                        >
                            <Icon path={ICON.menu} size={18} />
                        </button>
                    ) : null}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                        <AgentAvatar agent={agent} state={avatarState} size={32} style={{ flexShrink: 0 }} />
                        <span title={agent.role || agent.displayName} style={{ fontSize: 14, lineHeight: '20px', fontWeight: 600, color: T.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flexShrink: 1, minWidth: 0 }}>{agent.displayName}</span>
                        <Presence label={presence} accent={agent.accentColor} />
                        {!narrow ? <ModelBadge model={agent.model} /> : null}
                        {!narrow && thread ? (
                            <>
                                <span aria-hidden="true" style={{ color: T.dim, fontSize: 14, lineHeight: '20px', flexShrink: 0 }}>/</span>
                                <span style={{ fontSize: 13, lineHeight: '18px', fontWeight: 500, color: T.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{thread.title}</span>
                            </>
                        ) : null}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                        <SandboxPill
                            base={base}
                            thread={thread}
                            available={status?.sandboxAvailable === true}
                            refreshKey={`${conversation.sandboxRefresh}:${conversation.phase}:${sandboxPanelRefresh}`}
                            onThreadUpdated={updated => {
                                applyThread(updated);
                                setThreads(prev => prev.map(entry => (entry.id === updated.id ? updated : entry)));
                            }}
                            onChanged={() => setSandboxPanelRefresh(value => value + 1)}
                        />
                        <button
                            type="button"
                            className="sai-icon-btn"
                            onClick={() => setFilesOpen(value => !value)}
                            aria-label={filesOpen ? 'Collapse Workspace Files' : 'Open Workspace Files'}
                            aria-expanded={filesOpen}
                            aria-pressed={filesOpen}
                            title="Workspace Files"
                            style={{
                                height: narrow ? 44 : 32, minWidth: narrow ? 44 : 32, padding: narrow ? 0 : '0 8px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                                background: filesOpen ? 'rgba(255,255,255,.07)' : 'transparent', border: 0, borderRadius: 8,
                                color: filesOpen ? T.text : T.muted, cursor: 'pointer', fontSize: 12, fontWeight: 600, flexShrink: 0,
                            }}
                        >
                            <Icon path={ICON.folder} size={15} />
                            {!narrow ? <span>Files</span> : null}
                        </button>
                        {config && !narrow ? (
                            <button
                                type="button"
                                className="sai-icon-btn"
                                onClick={() => setSettingsOpen(true)}
                                aria-label="Settings"
                                title="Settings"
                                style={{ width: 32, height: 32, display: 'grid', placeItems: 'center', background: 'transparent', border: 0, borderRadius: 8, color: T.muted, cursor: 'pointer' }}
                            >
                                <Icon path={ICON.gear} size={15} />
                            </button>
                        ) : null}
                        <button
                            type="button"
                            className="sai-icon-btn"
                            onClick={newThread}
                            aria-label="New chat"
                            title="New chat"
                            style={{ width: narrow ? 44 : 32, height: narrow ? 44 : 32, display: 'grid', placeItems: 'center', background: 'transparent', border: 0, borderRadius: 8, color: T.muted, cursor: 'pointer' }}
                        >
                            <Icon path={ICON.plus} size={16} />
                        </button>
                    </div>
                </header>

                {notice ? (
                    <div role="status" style={{ flexShrink: 0, margin: narrow ? '8px 12px 0' : '10px 20px 0', padding: '8px 12px', borderRadius: 10, fontSize: 13, border: `1px solid ${notice.tone === 'ok' ? '#064e3b' : '#7f1d1d99'}`, background: notice.tone === 'ok' ? '#022c2299' : '#450a0a66', color: notice.tone === 'ok' ? '#6ee7b7' : '#fca5a5' }}>
                        {notice.text}
                    </div>
                ) : null}

                <div className="sai-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', padding: narrow ? '18px 14px 14px' : '28px 24px 24px' }}>
                    <div style={{ width: '100%', maxWidth: 760, margin: '0 auto', flex: '1 0 auto', display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                        {conversation.phase === 'loading' ? <p style={{ margin: 0, fontSize: 13, color: T.muted }}>Loading conversation…</p> : null}
                        {thread ? <ChildBanner thread={thread} parent={conversation.parent} lookup={lookup} onBack={openById} /> : null}
                        {showEmpty && conversation.delegations.length === 0 ? (
                            <div style={{ flex: '1 0 auto', width: '100%', maxWidth: 720, margin: '0 auto', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '24px 0', textAlign: 'center', minWidth: 0 }}>
                                <div style={{ width: 'min(100%, 540px)', display: 'flex', flexDirection: 'column', alignItems: 'center', minWidth: 0 }}>
                                    <div key={agent.id} className="sai-pop" style={{ position: 'relative', width: '100%', display: 'grid', placeItems: 'center', minHeight: narrow ? 88 : 112, marginBottom: 16 }}>
                                        <div aria-hidden="true" className="sai-glow" style={{ position: 'absolute', left: '50%', top: '50%', width: 220, height: 160, pointerEvents: 'none', background: `radial-gradient(ellipse at center, ${agent.accentColor}26, transparent 70%)`, transform: 'translate(-50%,-50%)', filter: 'blur(2px)' }} />
                                        <AgentAvatar agent={agent} state={avatarState === 'idle' && agent.availableAssets.includes('excited') ? 'excited' : avatarState} size={narrow ? 88 : 112} style={{ position: 'relative' }} />
                                    </div>
                                    <div style={{ fontSize: narrow ? 21 : 26, lineHeight: narrow ? '29px' : '34px', fontWeight: 600, letterSpacing: '-.025em', color: T.text, maxWidth: 500, overflowWrap: 'anywhere', marginBottom: 28 }}>{agent.greeting}</div>
                                    <div style={{ width: '100%', minWidth: 0 }}><PromptChips agent={agent} onPick={send} /></div>
                                </div>
                            </div>
                        ) : (
                            <Transcript agent={agent} lookup={lookup} messages={conversation.messages} stream={conversation.stream} activity={conversation.activity} phase={conversation.phase} delegations={conversation.delegations} sandboxCards={conversation.sandboxCards} base={base} threadId={thread?.id ?? null} onOpenThread={openById} />
                        )}
                    </div>
                </div>

                <div className="sai-composer-dock" style={{ padding: narrow ? '0 14px max(12px, env(safe-area-inset-bottom))' : '0 24px 20px' }}>
                    <div style={{ width: '100%', maxWidth: 760, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
                        {pendingGroup && !thread ? (
                            <div style={{ display: 'flex', justifyContent: 'flex-start', minWidth: 0 }}>
                                <span
                                    role="status"
                                    style={{
                                        display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', minWidth: 0,
                                        padding: '4px 6px 4px 9px', borderRadius: 999, border: `1px solid ${T.borderHi}`,
                                        background: T.panel, color: T.muted, fontSize: 12, lineHeight: '16px',
                                    }}
                                >
                                    <span aria-hidden="true" style={{ display: 'inline-flex', flexShrink: 0, color: T.dim }}><Icon path={ICON.folder} size={13} /></span>
                                    <span style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                        In <strong style={{ color: T.text, fontWeight: 600 }}>{pendingGroup.name}</strong>
                                    </span>
                                    <button
                                        type="button"
                                        onClick={() => setPendingGroupId(null)}
                                        aria-label={`Remove from ${pendingGroup.name}`}
                                        title="Not in a group"
                                        className="sai-icon-btn"
                                        style={{ width: 20, height: 20, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, background: 'transparent', border: 0, borderRadius: 999, color: T.muted, cursor: 'pointer' }}
                                    >
                                        <Icon path={ICON.close} size={12} />
                                    </button>
                                </span>
                            </div>
                        ) : null}
                        {conversation.error ? <ErrorBanner code={conversation.error} onClose={() => conversation.setError(null)} /> : null}
                        <UploadChipBar items={uploads.uploads} onRemove={uploads.removeUpload} />
                        <Composer
                            value={draft}
                            onChange={setDraft}
                            onSend={() => send(draft)}
                            onCancel={() => void conversation.cancel()}
                            phase={conversation.phase}
                            accent={agent.accentColor}
                            placeholder={`Message ${agent.displayName}…`}
                            flags={flags}
                            onFlags={setFlags}
                            onFiles={files => { void uploads.uploadFiles(files); }}
                        />
                    </div>
                </div>
            </main>

            {filesOpen && !narrow ? (
                <aside aria-label="Workspace Files" style={{ position: 'relative', display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden', borderLeft: `1px solid ${T.border}`, background: T.panel }}>
                    <div
                        role="separator"
                        aria-orientation="vertical"
                        aria-label="Resize Workspace Files"
                        onMouseDown={event => {
                            event.preventDefault();
                            const startX = event.clientX;
                            const startWidth = filesWidth;
                            const onMove = (moveEvent: MouseEvent) => {
                                setFilesWidth(Math.max(280, Math.min(480, startWidth + (startX - moveEvent.clientX))));
                            };
                            const onUp = () => {
                                document.removeEventListener('mousemove', onMove);
                                document.removeEventListener('mouseup', onUp);
                                document.body.style.cursor = '';
                            };
                            document.body.style.cursor = 'col-resize';
                            document.addEventListener('mousemove', onMove);
                            document.addEventListener('mouseup', onUp);
                        }}
                        style={{ position: 'absolute', top: 0, bottom: 0, left: -3, width: 6, cursor: 'col-resize', zIndex: 3 }}
                    />
                    <WorkspaceFilesPanel
                        base={base}
                        threadId={thread?.id ?? null}
                        refreshKey={`${conversation.sandboxRefresh}:${conversation.phase}:${sandboxPanelRefresh}`}
                        onChanged={() => setSandboxPanelRefresh(value => value + 1)}
                        onClose={() => setFilesOpen(false)}
                    />
                </aside>
            ) : null}

            {filesOpen && narrow ? (
                <aside aria-label="Workspace Files" style={{
                    position: 'absolute', top: 0, bottom: 0, right: 0, zIndex: 45, width: 'min(340px, 92vw)',
                    display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden',
                    background: T.panel, borderLeft: `1px solid ${T.border}`, boxShadow: '-12px 0 40px rgba(0,0,0,.45)',
                }}>
                    <WorkspaceFilesPanel
                        base={base}
                        threadId={thread?.id ?? null}
                        refreshKey={`${conversation.sandboxRefresh}:${conversation.phase}:${sandboxPanelRefresh}`}
                        onChanged={() => setSandboxPanelRefresh(value => value + 1)}
                        onClose={() => setFilesOpen(false)}
                    />
                </aside>
            ) : null}

            {contextMenu}

            {settingsOpen && config ? (
                <SettingsModal
                    base={base}
                    config={config}
                    status={status}
                    onClose={() => setSettingsOpen(false)}
                    onSaved={setConfig}
                    onRefresh={refresh}
                    onAgentsChanged={refreshAgents}
                />
            ) : null}
        </div>
    );
};

/* -------------------------------------------------------------------------- */
/* dashboardWidgets — recent conversations                                    */
/* -------------------------------------------------------------------------- */

type WidgetProps = { accountDisplayName?: string; apiBase?: string };

export const AiDashboardWidget = ({ apiBase }: WidgetProps) => {
    const base = safeBase(apiBase);
    const { roster, lookup } = useAgents(base);
    const remembered = useMemo(() => store.get(AGENT_KEY), []);
    const agent = activeAgent(roster, remembered);
    const { status, loading } = useStatus(base);
    const [threads, setThreads] = useState<Thread[] | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void api(`${base}/threads`).then(result => {
            if (cancelled) return;
            if (!result.ok) setFailed(true);
            else setThreads(parseThreadList(result.body).slice(0, 4));
        });
        return () => { cancelled = true; };
    }, [base]);

    const configured = status ? status.mode !== 'unconfigured' : null;

    return (
        <section className="app-panel" data-ai-summary style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16, color: T.text }}>
            <GlobalStyle />
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 12, borderRadius: 16, border: `1px solid ${agent.accentColor}33`, background: `linear-gradient(125deg, ${agent.accentColor}20, transparent), ${T.panel}` }}>
                <AgentAvatar preload agent={agent} state={configured === false ? 'offline' : 'idle'} size={82} />
                <div style={{ minWidth: 0, flex: 1, overflowWrap: 'anywhere' }}>
                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, fontSize: 11, color: T.muted }}>Sidecar AI <StatusPill status={status} loading={loading} /></div>
                    <div style={{ fontSize: 17, marginTop: 4, fontWeight: 650 }}>{agent.displayName}</div>
                    <div style={{ fontSize: 12, color: T.muted }}>{agent.role}</div>
                </div>
            </div>

            {failed ? (
                <p style={{ margin: 0, fontSize: 13, color: T.danger }}>{errorCopy('unavailable')}</p>
            ) : threads === null ? (
                <p style={{ margin: 0, fontSize: 13, color: T.muted }}>Loading…</p>
            ) : threads.length === 0 ? (
                <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, color: T.muted }} data-ai-summary-empty>No conversations yet. {agent.greeting || 'Ask a question to get started.'}</p>
            ) : (
                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                    {threads.map(item => (
                        <li key={item.id}>
                            <a className="sai-touch" href={threadHref(item.id)} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 8px', borderRadius: 10, color: T.text, textDecoration: 'none' }}>
                                <AgentFace agent={lookup(item.agent_id)} size={22} />
                                <span style={{ flex: 1, minWidth: 0, fontSize: 13.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.title}</span>
                                <span style={{ fontSize: 11, color: T.muted, flexShrink: 0 }}>{relativeTime(item.updated_at)}</span>
                            </a>
                        </li>
                    ))}
                </ul>
            )}

            <a href={PAGE_HREF} className="app-primary-button app-touch-target" style={{ marginTop: 'auto', justifyContent: 'center', textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Icon path={ICON.expand} size={14} /> Open Sidecar AI
            </a>
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* Runtime bundle export                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The documented runtime bundle shape: `export default { extensions: { <kind>: [{ id, component }] } }`. Ids match
 * `sidecar.plugin.json` (`pages[].id`, `extensions.dashboardWidgets[].id`, `extensions.overlays[].id`); the host
 * resolves the component for the matched id and mounts it inside its own error boundary.
 */
export const extensions = {
    pages: [{ id: 'ai-home', component: AiWorkspace }],
    dashboardWidgets: [{ id: 'ai-summary', component: AiDashboardWidget }],
    overlays: [{ id: 'ai-overlay', component: AiOverlay }],
};

export default { extensions };
