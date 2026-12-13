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
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';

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
    return { mode, backend, openrouter };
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
        setPhase('sending');

        let current = threadRef.current;
        if (!current) {
            const created = await api(`${base}/threads`, { method: 'POST', body: { agentId: options.agentId } });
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

    const delegations = useMemo(() => mergeDelegations(children, live), [children, live]);
    return { thread, messages, phase, stream, activity, error, flash, children, parent, delegations, setError, open, reset, send, cancel };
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
    bg: '#09090b', panel: '#111113', card: '#18181b', raised: '#27272a', border: '#27272a', borderHi: '#3f3f46',
    text: '#f4f4f5', muted: '#a1a1aa', dim: '#71717a', ok: '#34d399', warn: '#fbbf24', danger: '#f87171',
};

const GLOBAL_CSS = `
@keyframes sai-pulse{0%,100%{opacity:.45}50%{opacity:1}}
@keyframes sai-pop{from{opacity:0;transform:translateY(8px) scale(.98)}to{opacity:1;transform:none}}
.sai-pulse{animation:sai-pulse 1.4s ease-in-out infinite}
.sai-pop{animation:sai-pop .16s ease-out}
@keyframes sai-breathe{50%{transform:translateY(-2%) scale(1.018)}}
@keyframes sai-halo{0%,100%{opacity:.55}50%{transform:scale(1.15)}}
@keyframes sai-ring{from{opacity:1;transform:scale(.78)}to{opacity:0;transform:scale(1.22)}}
@keyframes sai-shimmer{to{background-position:-200% 0}}
@keyframes sai-drawer{from{opacity:0;transform:translateY(18px)}}
.sai-breathe{animation:sai-breathe 2.8s ease-in-out infinite}
.sai-halo{animation:sai-halo 2s ease-in-out infinite}
.sai-ring{animation:sai-ring 1.1s ease-out both}
.sai-drawer{animation:sai-drawer .24s ease-out;bottom:104px;max-height:min(38rem,calc(100dvh - 7.5rem))}
@media (max-height: 500px){
.sai-drawer{bottom:8px;max-height:calc(100dvh - 16px)}
.sai-drawer + button{display:none!important}
}
.sai-progress{transition:width .4s ease}
.sai-shimmer{background-image:linear-gradient(105deg,transparent 35%,#ffffff88 50%,transparent 65%);background-size:200% 100%;animation:sai-shimmer 1.65s linear infinite}
.sai-touch{transition:transform .18s ease,filter .18s ease,background-color .18s ease}
.sai-touch:hover,.sai-touch:focus-visible{transform:translateY(-2px);filter:brightness(1.18);background-color:#ffffff0d}
.sai-touch:active{transform:scale(.98)}
.sai-touch:focus-visible{outline:2px solid #bae6fd;outline-offset:1px}
@media (prefers-reduced-motion: reduce){
.sai-pulse,.sai-pop,.sai-breathe,.sai-halo,.sai-ring,.sai-drawer,.sai-shimmer{animation:none}
.sai-progress,.sai-touch{transition:none}
.sai-touch:is(:hover,:focus-visible,:active){transform:none}
}
.sai-scroll{scrollbar-width:thin;scrollbar-color:#3f3f46 transparent}
.sai-md p{margin:0 0 .6em}.sai-md p:last-child{margin-bottom:0}
.sai-md ul,.sai-md ol{margin:0 0 .6em;padding-left:1.25em}
.sai-md li{margin:.15em 0}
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
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '3px 8px', borderRadius: 999, background: `${accent}20`, color: T.text, fontSize: 11, fontWeight: 600 }}>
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
    close: 'M18 6 6 18M6 6l12 12',
    plus: 'M12 5v14M5 12h14',
    trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6',
    gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
    stop: 'M6 6h12v12H6z',
    copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
    expand: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
    paperclip: 'M21 12.5 12.5 21a5.5 5.5 0 0 1-8-8l9-9a3.7 3.7 0 0 1 5.3 5.3l-9 9a1.8 1.8 0 0 1-2.6-2.6l8-8',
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

/* ---- Markdown (headings, lists, bold, inline code, fenced code with Copy) ---- */

type Block =
    | { kind: 'p'; text: string }
    | { kind: 'h'; level: number; text: string }
    | { kind: 'ul' | 'ol'; items: string[] }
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
            return <code key={index} style={{ background: T.raised, borderRadius: 5, padding: '1px 5px', fontSize: '0.88em', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>{part.slice(1, -1)}</code>;
        }
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={index}>{part.slice(2, -2)}</strong>;
        if (index % 2 === 1 && part.startsWith('*')) return <em key={index}>{part.slice(1, -1)}</em>;
        const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(part);
        if (link) return <a key={index} href={link[2]} target="_blank" rel="noopener noreferrer" style={{ color: '#7dd3fc' }}>{link[1]}</a>;
        return part;
    });

const CodeBlock = ({ lang, text }: { lang: string; text: string }) => {
    const [copied, setCopied] = useState(false);
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
        } catch { /* clipboard unavailable */ }
    };
    return (
        <div style={{ margin: '0 0 .6em', border: `1px solid ${T.borderHi}`, borderRadius: 10, overflow: 'hidden', background: T.bg }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 8px 4px 10px', background: T.card, fontSize: 11, color: T.muted }}>
                <span>{lang || 'code'}</span>
                <button type="button" onClick={() => void copy()} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: 'transparent', border: 0, color: copied ? T.ok : T.muted, cursor: 'pointer', fontSize: 11 }}>
                    <Icon path={ICON.copy} size={12} /> {copied ? 'Copied' : 'Copy'}
                </button>
            </div>
            <pre className="sai-scroll" style={{ margin: 0, padding: '8px 10px', overflowX: 'auto', fontSize: 12.5, lineHeight: 1.5, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', color: T.text }}>{text}</pre>
        </div>
    );
};

const Markdown = ({ text }: { text: string }) => {
    const blocks = useMemo(() => parseBlocks(text), [text]);
    return (
        <div className="sai-md" style={{ fontSize: 14, lineHeight: 1.55, color: T.text, overflowWrap: 'anywhere' }}>
            {blocks.map((block, index) => {
                if (block.kind === 'code') return <CodeBlock key={index} lang={block.lang} text={block.text} />;
                if (block.kind === 'h') {
                    return <div key={index} style={{ fontWeight: 600, fontSize: block.level <= 1 ? 17 : block.level === 2 ? 15.5 : 14.5, margin: '.4em 0 .35em' }}>{renderInline(block.text)}</div>;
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
    onOpenThread?: (threadId: string) => void;
};

const Transcript = ({ agent, lookup, messages, stream, activity, phase, compact = false, delegations = [], onOpenThread }: TranscriptProps) => {
    const endRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        const viewport = endRef.current?.closest('.sai-scroll');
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
    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? 10 : 14 }}>
            <DelegationCards items={beforeMessages} lookup={lookup} onOpen={onOpenThread} compact={compact} />
            {messages.map((message, index) => {
                const anchored = afterMessage.get(index) ?? [];
                if (message.role === 'user') {
                    return (
                        <Fragment key={message.id}>
                            <div className="sai-pop" style={{ alignSelf: 'flex-end', maxWidth: '86%', background: `linear-gradient(115deg, ${agent.accentColor}22, transparent), ${T.raised}`, border: `1px solid ${agent.accentColor}30`, borderRadius: '14px 14px 4px 14px', padding: '8px 12px', opacity: message.local ? 0.7 : 1 }}>
                                <div style={{ fontSize: 14, lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: T.text }}>{message.content}</div>
                            </div>
                            <DelegationCards items={anchored} lookup={lookup} onOpen={onOpenThread} compact={compact} />
                        </Fragment>
                    );
                }
                const speaker = message.agent_id ? lookup(message.agent_id) : agent;
                return (
                    <Fragment key={message.id}>
                        <div className="sai-pop" style={{ display: 'flex', gap: 11, alignItems: 'flex-start', padding: '6px 0' }}>
                            <AgentFace agent={speaker} size={compact ? 26 : 30} />
                            <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ fontSize: 11, color: speaker.accentColor, fontWeight: 600, marginBottom: 2 }}>{speaker.displayName}</div>
                                <Markdown text={message.content} />
                            </div>
                        </div>
                        <DelegationCards items={anchored} lookup={lookup} onOpen={onOpenThread} compact={compact} />
                    </Fragment>
                );
            })}
            <DelegationCards items={trailingDelegations} lookup={lookup} onOpen={onOpenThread} compact={compact} />
            {busy ? (
                <div className="sai-pop" style={{ display: 'flex', gap: 12, alignItems: 'flex-start', padding: 12, background: `${agent.accentColor}0d`, borderRadius: '4px 16px 16px', border: `1px solid ${agent.accentColor}22` }}>
                    <AgentAvatar agent={agent} state={activity || stream ? 'working' : 'thinking'} size={compact ? 36 : 48} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: 11, color: agent.accentColor, fontWeight: 600, marginBottom: 2 }}>{agent.displayName}</div>
                        {stream ? <Markdown text={stream} /> : null}
                        <div className="sai-pulse" style={{ fontSize: 12, color: T.muted, marginTop: stream ? 6 : 0 }}>{activity ?? (stream ? 'Writing…' : 'Thinking…')}</div>
                        {runningLink ? <a href={threadHref(runningLink)} style={{ fontSize: 12, color: '#7dd3fc', textDecoration: 'none' }}>Open delegated thread →</a> : null}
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
    compact?: boolean;
};

const Composer = ({ value, onChange, onSend, onCancel, phase, accent, placeholder, flags, onFlags, compact = false }: ComposerProps) => {
    const busy = phase === 'running' || phase === 'sending';
    const disabled = phase === 'loading';
    const flagButton = (key: keyof ContextFlags, label: string) => (
        <button
            key={key}
            type="button"
            aria-pressed={flags?.[key] === true}
            onClick={() => flags && onFlags?.({ ...flags, [key]: !flags[key] })}
            style={{
                display: 'inline-flex', alignItems: 'center', gap: 4, padding: '3px 9px', borderRadius: 999, fontSize: 12, cursor: 'pointer',
                border: `1px solid ${flags?.[key] ? accent : T.borderHi}`, background: flags?.[key] ? `${accent}26` : 'transparent', color: flags?.[key] ? T.text : T.muted,
            }}
        >
            {label}
        </button>
    );
    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {flags && onFlags ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: T.dim }}><Icon path={ICON.paperclip} size={12} /> Context</span>
                    {flagButton('tickets', 'Tickets')}
                    {flagButton('kb', 'KB')}
                    {flagButton('contacts', 'Contacts')}
                </div>
            ) : null}
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
                <textarea
                    value={value}
                    disabled={disabled}
                    rows={compact ? 2 : 3}
                    maxLength={16000}
                    placeholder={placeholder}
                    aria-label="Message"
                    onChange={event => onChange(event.target.value)}
                    onKeyDown={event => {
                        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                            event.preventDefault();
                            if (!busy && value.trim().length > 0) onSend();
                        }
                    }}
                    style={{ ...inputStyle, resize: 'none', flex: 1, minWidth: 0 }}
                />
                {busy ? (
                    <button type="button" className="app-danger-button app-touch-target" onClick={onCancel} aria-label="Stop" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <Icon path={ICON.stop} size={14} /> {compact ? null : 'Stop'}
                    </button>
                ) : (
                    <button
                        type="button"
                        className="app-primary-button app-touch-target"
                        disabled={disabled || value.trim().length === 0}
                        onClick={onSend}
                        aria-label="Send"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                    >
                        <Icon path={ICON.send} size={14} /> {compact ? null : 'Send'}
                    </button>
                )}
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

const PromptChips = ({ agent, onPick, compact = false }: { agent: AgentInfo; onPick: (prompt: string) => void; compact?: boolean }) => (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {agent.suggestedPrompts.slice(0, compact ? 2 : 3).map(prompt => (
            <button
                key={prompt} className="sai-touch"
                type="button"
                onClick={() => onPick(prompt)}
                style={{ flex: compact ? '1 1 100%' : '1 1 155px', display: 'flex', justifyContent: 'space-between', gap: 8, overflowWrap: 'anywhere', textAlign: 'left', padding: compact ? 10 : 14, borderRadius: 13, border: `1px solid ${agent.accentColor}44`, background: `linear-gradient(145deg, ${agent.accentColor}14, transparent), ${T.card}`, color: T.text, fontSize: 12.5, cursor: 'pointer', lineHeight: 1.35 }}
            >
                {prompt}<span aria-hidden="true" style={{ color: agent.accentColor }}>↗</span>
            </button>
        ))}
    </div>
);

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
    const [usePage, setUsePage] = useState(true);
    const { status, loading, refresh } = useStatus(base);
    const { roster, lookup } = useAgents(base);
    const agent = activeAgent(roster, chosenId);
    const agentId = agent.id;
    const conversation = useConversation(base, undefined, id => lookup(id).displayName);
    const { open: openThread, reset, thread } = conversation;
    const loadedFor = useRef<AgentId | null>(null);
    const pageContext = useMemo(() => parsePageContext(currentPath), [currentPath]);
    const configured = status ? status.mode !== 'unconfigured' : null;
    const { avatarState, presence } = companionPresence(conversation, configured);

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
                    className="sai-drawer"
                    aria-label="Sidecar AI"
                    style={{
                        position: 'fixed', right: 16, zIndex: 70, width: 'min(26rem, calc(100vw - 2rem))',
                        height: '38rem', minHeight: 0, boxSizing: 'border-box',
                        display: 'flex', flexDirection: 'column', background: T.card, color: T.text, border: `1px solid ${T.borderHi}`,
                        borderRadius: 18, boxShadow: '0 24px 60px rgba(0,0,0,.55)', overflow: 'hidden',
                    }}
                >
                    <header style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderBottom: `1px solid ${T.border}`, background: `linear-gradient(135deg, ${agent.accentColor}22, transparent)` }}>
                        <AgentAvatar agent={agent} state={avatarState} size={44} />
                        <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontWeight: 600, fontSize: 15, display: 'flex', alignItems: 'center', gap: 5, overflowWrap: 'anywhere' }}>{agent.displayName} <ModelBadge model={agent.model} /></div>
                            <div style={{ fontSize: 11.5, color: T.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{agent.role}</div>
                        </div>
                        <button type="button" onClick={newChat} aria-label="New chat" title="New chat" style={{ background: 'transparent', border: 0, color: T.muted, cursor: 'pointer', padding: 4 }}><Icon path={ICON.plus} /></button>
                        <button type="button" onClick={toggle} aria-label="Close" title="Close" style={{ background: 'transparent', border: 0, color: T.muted, cursor: 'pointer', padding: 4 }}><Icon path={ICON.close} /></button>
                    </header>

                    {roster.length > 1 && (
                        <div className="sai-scroll" role="tablist" aria-label="Characters" style={{ display: 'flex', flexShrink: 0, minWidth: 0, gap: 6, padding: '7px 12px', overflowX: 'auto' }}>
                            {roster.map(item => (
                                <button
                                    key={item.id}
                                    type="button"
                                    role="tab" className="sai-touch"
                                    aria-selected={item.id === agentId}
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

                    <div style={{ display: 'flex', flexShrink: 0, alignItems: 'center', gap: 6, padding: '5px 12px', borderBottom: `1px solid ${T.border}` }}>
                        <StatusPill status={status} loading={loading} />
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
                            <Transcript agent={agent} lookup={lookup} messages={conversation.messages} stream={conversation.stream} activity={conversation.activity} phase={conversation.phase} compact delegations={conversation.delegations} />
                        )}
                    </div>

                    <div style={{ padding: '4px 12px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {conversation.error ? <ErrorBanner code={conversation.error} onClose={() => conversation.setError(null)} /> : null}
                        <Composer
                            compact
                            value={draft}
                            onChange={setDraft}
                            onSend={() => send(draft)}
                            onCancel={() => void conversation.cancel()}
                            phase={conversation.phase}
                            accent={agent.accentColor}
                            placeholder={`Message ${agent.displayName}…`}
                        />
                        <a href={PAGE_HREF} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#7dd3fc', textDecoration: 'none' }}>
                            <Icon path={ICON.expand} size={12} /> Open full workspace
                        </a>
                    </div>
                </section>
            ) : null}

            <button
                type="button"
                onClick={toggle}
                aria-label={open ? 'Close Sidecar AI' : `Open Sidecar AI with ${agent.displayName}`}
                aria-expanded={open} className="sai-touch"
                style={{
                    position: 'fixed', right: 16, bottom: 16, zIndex: 70, display: 'flex', alignItems: 'center', gap: 8, padding: '5px 16px 5px 6px', maxWidth: 'calc(100vw - 32px)', cursor: 'pointer',
                    background: `linear-gradient(115deg, ${agent.accentColor}33, transparent 75%), ${T.card}`, color: T.text, border: `1px solid ${agent.accentColor}99`, borderRadius: 999, boxShadow: `0 8px 24px rgba(0,0,0,.45), 0 0 0 3px ${agent.accentColor}1f`,
                }}
            >
                <AgentAvatar preload agent={agent} state={avatarState} size={64} style={{ borderRadius: '50%', boxShadow: `0 0 0 1px ${agent.accentColor}66` }} />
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

export const AiWorkspace = ({ apiBase }: PageProps) => {
    const base = safeBase(apiBase);
    const narrow = useNarrow();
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

    const conversation = useConversation(base, () => { void loadThreads(); }, id => lookup(id).displayName);
    const { open: openThread, reset, thread } = conversation;

    // First paint: the user's conversations with the newest one open, and whether this user may configure the plugin.
    useEffect(() => {
        let cancelled = false;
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
    }, [base, loadThreads, openThread]);

    // A thread created by the first message must show up in the rail straight away.
    const threadId = thread?.id ?? null;
    useEffect(() => { if (threadId) void loadThreads(); }, [threadId, loadThreads]);

    const configured = status ? status.mode !== 'unconfigured' : null;
    const { avatarState, presence } = companionPresence(conversation, configured);
    const busy = conversation.phase === 'running' || conversation.phase === 'sending';

    const chooseAgent = (next: AgentId) => {
        setChosenId(next);
        store.set(AGENT_KEY, next);
        if (thread && thread.agent_id !== next) reset();
    };

    const newThread = () => {
        reset();
        setDraft('');
        setConfirmDelete(null);
    };

    const pickThread = (item: Thread) => {
        setConfirmDelete(null);
        setNotice(null);
        setChosenId(item.agent_id);
        if (roster.some(entry => entry.id === item.agent_id)) store.set(AGENT_KEY, item.agent_id);
        void openThread(item.id);
    };

    /** Opens a thread by id (a delegation card's "Open thread →", or "← Back to parent"), keeping the character in step. */
    const openById = (id: string) => {
        setConfirmDelete(null);
        setNotice(null);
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
        return { top, kids };
    }, [threads]);

    const removeThread = async (item: Thread) => {
        if (confirmDelete !== item.id) {
            setConfirmDelete(item.id);
            return;
        }
        setConfirmDelete(null);
        const result = await api(`${base}/threads/${enc(item.id)}`, { method: 'DELETE' });
        if (!result.ok && result.status !== 404) {
            setNotice({ tone: 'error', text: errorCopy(errorCode(result)) });
            return;
        }
        if (thread?.id === item.id) reset();
        void loadThreads();
    };

    const send = (text: string) => {
        if (!text.trim() || busy) return;
        setDraft('');
        setNotice(null);
        void conversation.send(text, { agentId, includeContext: flags });
    };

    const renderRow = (item: Thread, depth: number, orphan: boolean) => {
        const child = depth > 0;
        const active = item.id === thread?.id;
        const specialist = lookup(item.agent_id);
        const badge = delegationBadge(item.delegation_status, item.delegation_progress);
        return (
            <li
                key={item.id}
                data-thread-depth={depth} className="sai-touch"
                style={{ display: 'flex', alignItems: 'center', gap: 2, borderRadius: 10, backgroundColor: active ? `${specialist.accentColor}20` : undefined, ...(child ? { marginLeft: Math.min(12 * depth, 60), borderLeft: `2px solid ${specialist.accentColor}88`, borderRadius: '2px 10px 10px 2px' } : {}) }}
            >
                {child ? <span aria-hidden="true" style={{ width: 12, height: 1, background: `${specialist.accentColor}aa`, marginLeft: -2, flexShrink: 0 }} /> : null}
                {child ? <span style={{ flexShrink: 0, marginLeft: 4 }}><AgentAvatar agent={specialist} state={delegationAvatarState(item.delegation_status)} size={22} /></span> : null}
                <button
                    type="button"
                    onClick={() => pickThread(item)}
                    aria-current={active ? 'true' : undefined}
                    style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2, padding: child ? '5px 6px' : '7px 8px', background: 'transparent', border: 0, color: T.text, cursor: 'pointer', textAlign: 'left' }}
                >
                    <span style={{ maxWidth: '100%', fontWeight: active ? 650 : 500, fontSize: child ? 12.5 : 13.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.title}</span>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', overflowWrap: 'anywhere', fontSize: 11, color: T.muted }}>
                        <span style={{ padding: '0 7px', borderRadius: 999, border: `1px solid ${specialist.accentColor}88`, color: specialist.accentColor, fontWeight: 600 }}>{specialist.displayName}</span>
                        {child || orphan ? <StatusPillSmall status={item.delegation_status} progress={item.delegation_progress} /> : null}
                        {orphan ? <span style={{ padding: '0 6px', borderRadius: 999, border: `1px solid ${T.borderHi}`, color: T.dim }}>Delegated</span> : null}
                        {item.active_run_id ? <span className="sai-pulse">writing…</span> : badge && child ? null : relativeTime(item.updated_at)}
                    </span>
                </button>
                <button
                    type="button"
                    onClick={() => void removeThread(item)}
                    aria-label={confirmDelete === item.id ? `Confirm delete ${item.title}` : `Delete ${item.title}`}
                    title={confirmDelete === item.id ? 'Click again to delete' : 'Delete'}
                    style={{ flexShrink: 0, margin: 2, padding: confirmDelete === item.id ? '4px 8px' : 6, background: confirmDelete === item.id ? '#7f1d1d' : 'transparent', border: 0, borderRadius: 8, color: confirmDelete === item.id ? '#fecaca' : T.dim, cursor: 'pointer', fontSize: 12 }}
                >
                    {confirmDelete === item.id ? 'Delete?' : <Icon path={ICON.trash} size={14} />}
                </button>
            </li>
        );
    };

    /** One thread plus everything it delegated, recursively (children, grandchildren, ...), capped at depth 4 with a cycle guard. */
    const MAX_TREE_DEPTH = 4;
    const renderThreadBranch = (item: Thread, depth: number, orphan: boolean, visited: Set<string> = new Set()): ReactNode => {
        if (visited.has(item.id)) return null;
        visited.add(item.id);
        const descendants = depth < MAX_TREE_DEPTH ? tree.kids.get(item.id) ?? [] : [];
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

    return (
        <div style={{ color: T.text, display: 'grid', gridTemplateColumns: narrow ? 'minmax(0,1fr)' : 'minmax(230px, 290px) minmax(0,1fr)', gap: 16,
            gridTemplateRows: narrow ? 'auto auto' : 'minmax(0, 1fr)', minWidth: 0, minHeight: 0,
            // Reserve the host's page padding, title, subtitle and header margin.
            height: narrow ? 'auto' : 'calc(100dvh - 13.25rem)', overflow: 'hidden',
        }}>
            <GlobalStyle />

            {/* Left rail: characters + threads */}
            <aside className="app-panel" style={{ display: 'flex', flexDirection: 'column', minWidth: 0, height: narrow ? '23rem' : 'auto', minHeight: 0, overflow: 'hidden' }}>
                <div style={{ padding: '8px 10px', borderBottom: `1px solid ${T.border}`, display: 'flex', flexDirection: 'column', gap: 4, minHeight: 0, maxHeight: narrow ? '58%' : 'clamp(42%, 21rem, 60%)' }}>
                    <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: '.06em', textTransform: 'uppercase', color: T.muted }}>Characters</div>
                    <div className="sai-scroll" style={{ display: 'grid', gridTemplateColumns: narrow ? 'repeat(3, minmax(0,1fr))' : 'minmax(0,1fr)', gap: 2, minHeight: 0, overflowY: 'auto', padding: 3 }}>
                        {roster.map(item => (
                            <button
                                key={item.id}
                                type="button"
                                aria-pressed={item.id === agentId} className="sai-touch"
                                onClick={() => chooseAgent(item.id)}
                                style={{
                                    display: 'flex', alignItems: 'center', flexDirection: narrow ? 'column' : 'row', gap: 8, padding: '6px 8px', minWidth: 0, lineHeight: 1.25, overflowWrap: 'anywhere', borderRadius: 12, cursor: 'pointer', textAlign: 'left', color: T.text,
                                    background: item.id === agentId ? `linear-gradient(110deg, ${item.accentColor}33, ${item.accentColor}09)` : T.panel, border: `1px solid ${item.id === agentId ? item.accentColor : 'transparent'}`,
                                }}
                            >
                                <AgentAvatar agent={item} state={configured === false ? 'offline' : item.id === agentId ? avatarState : 'idle'} size={32} />
                                <span style={{ minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5, fontWeight: 600 }}>
                                        <span style={{ width: 8, height: 8, borderRadius: '50%', background: item.accentColor, flexShrink: 0 }} />
                                        {item.displayName}
                                    </span>
                                    {narrow ? null : <span style={{ fontSize: 11, color: T.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.role}</span>}
                                </span>
                            </button>
                        ))}
                    </div>
                </div>

                <div style={{ padding: '10px 12px 6px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: '.06em', textTransform: 'uppercase', color: T.muted }}>Threads</div>
                    <button type="button" className="app-primary-button app-touch-target" onClick={newThread} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Icon path={ICON.plus} size={14} /> New thread
                    </button>
                </div>

                <div className="sai-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 8px 8px' }}>
                    {listState === 'loading' ? <p style={{ padding: 12, fontSize: 13, color: T.muted }}>Loading conversations…</p> : null}
                    {listState === 'error' ? <p style={{ padding: 12, fontSize: 13, color: T.danger }}>{errorCopy('unavailable')}</p> : null}
                    {listState === 'ready' && threads.length === 0 ? <p style={{ padding: 12, fontSize: 13, color: T.muted }}>No conversations yet. Pick a character and say hello.</p> : null}
                    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                        {tree.top.map(entry => renderThreadBranch(entry.thread, 0, entry.orphan))}
                    </ul>
                </div>
            </aside>

            {/* Main pane */}
            <main className="app-panel" style={{ display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, height: narrow ? 'max(34rem, 85dvh)' : 'auto', overflow: 'hidden' }}>
                <header style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', padding: '12px 16px', borderBottom: `1px solid ${T.border}`, background: `linear-gradient(135deg, ${agent.accentColor}1f, transparent 60%)` }}>
                    <AgentAvatar agent={agent} state={avatarState} preload size={narrow ? 60 : 80} style={{ borderRadius: 22, background: `${agent.accentColor}12`, boxShadow: `inset 0 0 0 1px ${agent.accentColor}33` }} />
                    <div style={{ minWidth: 0, flex: '1 1 12rem', overflowWrap: 'anywhere' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <h1 style={{ margin: 0, fontSize: 19, fontWeight: 600 }}>{agent.displayName}</h1>
                            <Presence label={presence} accent={agent.accentColor} />
                            <StatusPill status={status} loading={loading} />
                        </div>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 5 }}>
                            {agent.role && <span style={{ padding: '2px 8px', borderRadius: 8, background: `${agent.accentColor}18`, fontSize: 12, color: T.text }}>{agent.role}</span>}
                            <ModelBadge model={agent.model} />
                        </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <button type="button" className="app-secondary-button app-touch-target" disabled={importing} onClick={() => void importLegacy()}>
                            {importing ? 'Importing…' : 'Legacy import'}
                        </button>
                        {config ? (
                            <button type="button" className="app-secondary-button app-touch-target" onClick={() => setSettingsOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                <Icon path={ICON.gear} size={14} /> Settings
                            </button>
                        ) : null}
                    </div>
                </header>

                {notice ? (
                    <div role="status" style={{ margin: '10px 16px 0', padding: '8px 12px', borderRadius: 10, fontSize: 13, border: `1px solid ${notice.tone === 'ok' ? '#064e3b' : '#7f1d1d99'}`, background: notice.tone === 'ok' ? '#022c2299' : '#450a0a66', color: notice.tone === 'ok' ? '#6ee7b7' : '#fca5a5' }}>
                        {notice.text}
                    </div>
                ) : null}

                <div className="sai-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 16 }}>
                    {conversation.phase === 'loading' ? <p style={{ fontSize: 13, color: T.muted }}>Loading conversation…</p> : null}
                    {thread ? <ChildBanner thread={thread} parent={conversation.parent} lookup={lookup} onBack={openById} /> : null}
                    {showEmpty && conversation.delegations.length === 0 ? (
                        <div style={{ maxWidth: 640, margin: '10px auto', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14, textAlign: 'center' }}>
                            <div key={agent.id} className="sai-pop" style={{ width: '100%', display: 'grid', justifyItems: 'center', padding: '10px 0', background: `radial-gradient(ellipse closest-side, ${agent.accentColor}26, transparent)` }}>
                                <AgentAvatar agent={agent} state={avatarState === 'idle' && agent.availableAssets.includes('excited') ? 'excited' : avatarState} size={narrow ? 144 : 188} />
                            </div>
                            <div style={{ fontSize: narrow ? 18 : 21, fontWeight: 600, lineHeight: 1.4, maxWidth: 510, overflowWrap: 'anywhere' }}>{agent.greeting}</div>
                            <div style={{ display: 'flex', justifyContent: 'center' }}><PromptChips agent={agent} onPick={send} /></div>
                        </div>
                    ) : (
                        <Transcript agent={agent} lookup={lookup} messages={conversation.messages} stream={conversation.stream} activity={conversation.activity} phase={conversation.phase} delegations={conversation.delegations} onOpenThread={openById} />
                    )}
                </div>

                <div style={{ padding: '8px 16px 14px', borderTop: `1px solid ${T.border}`, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {conversation.error ? <ErrorBanner code={conversation.error} onClose={() => conversation.setError(null)} /> : null}
                    <Composer
                        value={draft}
                        onChange={setDraft}
                        onSend={() => send(draft)}
                        onCancel={() => void conversation.cancel()}
                        phase={conversation.phase}
                        accent={agent.accentColor}
                        placeholder={`Message ${agent.displayName}… (Enter to send, Shift+Enter for a new line)`}
                        flags={flags}
                        onFlags={setFlags}
                    />
                </div>
            </main>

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
