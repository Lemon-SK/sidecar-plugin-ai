/**
 * "Sidecar AI" — SERVER HALF (`server.ts`) of a standalone SDK 1.1 runtime plugin.
 *
 * Bundled to `dist/server.mjs` at install time and imported ONLY by the host's runtime server loader, and only while the
 * plugin is enabled. The import rules of the runtime server bundler are strict on purpose: this file may import ONLY
 * `zod` (no `node:*`, no app modules, no npm packages, no dynamic `import()`, no `require`).
 *
 * What the host provides (SDK 1.1 runtime server contract):
 *  - `ctx.db.query(text, params)` / `ctx.db.transaction(work)` — parameterized SQL against THIS plugin's private schema.
 *    The host sets `search_path` to `plg_ai_<hash>` inside a transaction that holds the plugin's lifecycle row, so every
 *    statement here uses UNQUALIFIED table names (`ai_threads`, never `public.ai_threads`), one statement per call.
 *  - `ctx.actor` (`{ userId, securityLevel, displayName }`, established by the host — NEVER by request input).
 *  - `ctx.params` / `ctx.query` / `ctx.body` / `ctx.method` / `ctx.path` / `ctx.signal`.
 *  - `ctx.secrets` — this plugin's own server-only secret store (`get`/`has`/`set`/`delete`): the OpenRouter API key is
 *    owned entirely by this plugin (`openrouter_api_key`). No other storage or settings bridge is consulted.
 *  - `ctx.host` — the read-only host bridges used below:
 *      - `host.legacy.readAi()` — the host's legacy AI module export, already scoped to `actor.userId`.
 *
 * PRIVACY MODEL: every thread and every message read/write below is filtered by `ctx.actor.userId`. A thread that
 * belongs to another user is indistinguishable from a missing one (`404 not_found`), and a message can only be written
 * into a thread the actor owns.
 *
 * Failures always answer a fixed `{ error: '<code>' }`: no SQL text, no driver message, no row dump, no secret, and the
 * OpenRouter key never leaves the server (it is only ever placed in the outbound `authorization` header).
 */
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Host-provided context (documented shape, narrowed defensively)             */
/* -------------------------------------------------------------------------- */

type SqlExecutor = {
    query<Row extends Record<string, unknown> = Record<string, unknown>>(
        text: string,
        params?: readonly unknown[],
    ): Promise<Row[]>;
};

type SqlDatabase = SqlExecutor & {
    transaction?: <T>(work: (tx: SqlExecutor) => Promise<T>) => Promise<T>;
};

/** The host-established actor: `{ userId, securityLevel, displayName }`. */
type Actor = { userId?: string; id?: string; displayName?: string; securityLevel?: string } | null | undefined;

type ChatRole = 'system' | 'user' | 'assistant';

type PluginHost = {
    /** The host's legacy AI module, scoped to the signed-in user by the host itself. */
    legacy?: { readAi?: () => Promise<unknown> };
};

/**
 * `ctx.secrets` — this plugin's own secret scope. `get`/`has` need `read`; `set`/`delete` are administrator-only
 * (`manage_settings`), checked by the host. Values are never returned to a browser by this file.
 */
type PluginSecrets = {
    get?: (key: string) => Promise<unknown>;
    has?: (key: string) => Promise<unknown>;
    set?: (key: string, value: string) => Promise<unknown>;
    delete?: (key: string) => Promise<unknown>;
};

type RouteContext = {
    readonly pluginId?: string;
    readonly method?: string;
    readonly path?: string;
    readonly params?: Record<string, string | undefined>;
    readonly query?: Record<string, string | undefined>;
    readonly body?: unknown;
    readonly actor?: Actor;
    readonly db?: SqlDatabase;
    readonly secrets?: PluginSecrets;
    readonly signal?: AbortSignal;
    readonly host?: PluginHost;
};

/** A handler answers plain JSON (200) or `{ status, body }`. */
const ok = (body: unknown, status = 200) => ({ status, body });
const fail = (status: number, code: string) => ({ status, body: { error: code } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** `ctx` is typed `unknown` by the host, so every field is narrowed instead of assumed. */
const asContext = (value: unknown): RouteContext => (isRecord(value) ? (value as RouteContext) : {});

/** The acting user as the host established it — never from request input. `null` means: unauthenticated, refuse. */
const actorUserId = (actor: Actor): string | null => {
    const id = actor?.userId ?? actor?.id;
    return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : null;
};

/** Ids are opaque TEXT: legacy ids are UUIDs, new rows use `gen_random_uuid()::text`. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const safeId = (value: unknown): string | null => (typeof value === 'string' && SAFE_ID.test(value) ? value : null);

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '');

/** An ISO timestamp from the host export, or `null` when missing/unparseable (the column then defaults to now()). */
const timestamp = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
};

/* -------------------------------------------------------------------------- */
/* Allowlists and limits                                                      */
/* -------------------------------------------------------------------------- */

const DEFAULT_MODEL = 'openai/gpt-4o-mini';
const MAX_TITLE = 200;
const MAX_PROMPT = 16_000;
const MAX_REPLY = 16_000;
const MAX_LIST = 200;
/** How much of the conversation is sent back to the model: bounded so one message can never balloon the request. */
const MAX_HISTORY = 40;
const MAX_IMPORT_THREADS = 500;
const MAX_IMPORT_MESSAGES = 5000;
const IMPORT_BATCH = 100;

/** An OpenRouter model id such as `openai/gpt-4o-mini`; also allows a custom `vendor/model[:tag]` id. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** The one secret this plugin owns: `ctx.secrets` key holding the OpenRouter API key (never read from host settings). */
const API_KEY_SECRET = 'openrouter_api_key';
/** A key is 16..256 printable ASCII characters with no whitespace (`sk-or-v1-…` matches comfortably). */
const API_KEY = /^[!-~]{16,256}$/;

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const NOT_CONFIGURED_MESSAGE = 'Configure an OpenRouter API key in Sidecar AI settings first.';

const ROLES = ['system', 'user', 'assistant'] as const;
type StoredRole = (typeof ROLES)[number];
const asRole = (value: unknown): StoredRole | null =>
    typeof value === 'string' && (ROLES as readonly string[]).includes(value) ? (value as StoredRole) : null;

/** The legacy import carries `system` rows from the old app's delegation plumbing; a conversation is user/assistant only. */
const CONVERSATION_ROLES = ['user', 'assistant'] as const;
const asConversationRole = (value: unknown): 'user' | 'assistant' | null =>
    typeof value === 'string' && (CONVERSATION_ROLES as readonly string[]).includes(value)
        ? (value as 'user' | 'assistant')
        : null;

const SYSTEM_PROMPT = [
    'You are Sidecar AI, the personal assistant inside the Sidecar workspace.',
    'Answer concisely and practically, in the language the user writes in.',
    'Prefer concrete steps over generalities. If you are unsure, say so instead of inventing details.',
    'Never claim to have run a command, opened a ticket or changed data you cannot actually change.',
].join(' ');

/** Titles that mean "the user has not named this conversation yet". */
const UNTITLED_TITLES = ['new conversation', 'new thread', 'untitled'];

/* -------------------------------------------------------------------------- */
/* Column projections (never `SELECT *`)                                      */
/* -------------------------------------------------------------------------- */

/** Timestamps are rendered as UTC ISO-8601 strings so the bundle and the UI agree on the format. */
const iso = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

const THREAD_COLUMNS = `t.id, t.title, t.model, t.status,
    ${iso('t.created_at')} AS created_at, ${iso('t.updated_at')} AS updated_at`;

const MESSAGE_COLUMNS = `m.id, m.thread_id, m.role, m.content, ${iso('m.created_at')} AS created_at`;

/* -------------------------------------------------------------------------- */
/* Request shapes                                                             */
/* -------------------------------------------------------------------------- */

const createThreadSchema = z.object({
    title: z.string().trim().max(MAX_TITLE).optional(),
    model: z.string().trim().max(128).refine(value => MODEL_ID.test(value), 'Unknown model id.').optional(),
}).strict();

const messageSchema = z.object({ content: z.string().trim().min(1).max(MAX_PROMPT) }).strict();

/** `PUT config` accepts a new key, or `apiKey: '' | null` / `clearApiKey: true` to remove the stored one. */
const configSchema = z.object({
    apiKey: z.string().max(512).nullish(),
    clearApiKey: z.boolean().optional(),
}).strict();

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** `ctx.db.transaction` when the host offers it, otherwise the same statements run on the plain executor. */
const inTransaction = async <T>(database: SqlDatabase, work: (tx: SqlExecutor) => Promise<T>): Promise<T> =>
    (typeof database.transaction === 'function' ? database.transaction(work) : work(database));

/** Ownership is the ONLY authorisation this plugin has: no row of another user is ever reachable. */
const findThread = async (tx: SqlExecutor, threadId: string, userId: string) => {
    const rows = await tx.query(
        `SELECT ${THREAD_COLUMNS} FROM ai_threads t WHERE t.id = $1 AND t.user_id = $2 LIMIT 1`,
        [threadId, userId],
    );
    return rows[0] ?? null;
};

const findMessage = async (tx: SqlExecutor, messageId: unknown, userId: string) => {
    const id = typeof messageId === 'string' && messageId.length > 0 ? messageId : null;
    if (!id) return null;
    // Joined on the thread owner, so even a guessed id can never read another user's row.
    const rows = await tx.query(
        `SELECT ${MESSAGE_COLUMNS}
           FROM ai_messages m
           JOIN ai_threads t ON t.id = m.thread_id
          WHERE m.id = $1 AND t.user_id = $2
          LIMIT 1`,
        [id, userId],
    );
    return rows[0] ?? null;
};

/** The first prompt names an unnamed conversation (kept short, single line). */
const derivedTitle = (currentTitle: unknown, prompt: string): string | null => {
    const current = typeof currentTitle === 'string' ? currentTitle.trim() : '';
    if (current.length > 0 && !UNTITLED_TITLES.includes(current.toLowerCase())) return null;
    const line = prompt.replace(/\s+/g, ' ').trim().slice(0, 80);
    return line.length > 0 ? line : null;
};

const chunk = <T>(items: readonly T[], size: number): T[][] => {
    const out: T[][] = [];
    for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
    return out;
};

/**
 * One OpenRouter chat completion, called directly with this plugin's own key (`ctx.secrets`).
 *
 * The key is only ever placed in the outbound `authorization` header: it is not logged, not returned and not included in
 * any error. Upstream failures collapse to fixed codes so no provider text reaches the browser.
 */
const completeChat = async (
    apiKey: string,
    model: string,
    messages: ReadonlyArray<{ role: ChatRole; content: string }>,
    signal?: AbortSignal,
): Promise<{ ok: true; content: string } | { ok: false; error: string }> => {
    let response: Response;
    try {
        response = await fetch(OPENROUTER_CHAT_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({ model, messages }),
            signal,
        });
    } catch {
        return { ok: false, error: 'ai_upstream_error' };
    }
    if (!response.ok) return { ok: false, error: 'ai_upstream_error' };

    const data: unknown = await response.json().catch(() => null);
    const choices = isRecord(data) && Array.isArray(data.choices) ? data.choices : [];
    const first = choices.length > 0 && isRecord(choices[0]) ? choices[0] : null;
    const message = first && isRecord(first.message) ? first.message : null;
    const content = message && typeof message.content === 'string' ? message.content : null;
    if (content === null) return { ok: false, error: 'ai_empty_response' };
    return { ok: true, content };
};

/* -------------------------------------------------------------------------- */
/* Routes (ids match `apiRoutes[].id` in sidecar.plugin.json, exactly)         */
/* -------------------------------------------------------------------------- */

/** GET threads — the actor's own conversations, most recently active first. */
const listThreads = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthenticated');

    try {
        const rows = await database.query(
            `SELECT ${THREAD_COLUMNS} FROM ai_threads t
              WHERE t.user_id = $1 ORDER BY t.updated_at DESC, t.id DESC LIMIT ${MAX_LIST}`,
            [userId],
        );
        return ok({ items: rows });
    } catch {
        return fail(503, 'unavailable');
    }
};

/** POST threads — create one conversation for the acting user, with a chosen model. */
const createThread = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthenticated');

    const parsed = createThreadSchema.safeParse(ctx.body ?? {});
    if (!parsed.success) return fail(400, 'invalid_request');

    const title = (parsed.data.title ?? '').trim().slice(0, MAX_TITLE) || 'New conversation';
    const model = parsed.data.model ?? DEFAULT_MODEL;

    try {
        const inserted = await database.query(
            'INSERT INTO ai_threads (id, user_id, title, model) VALUES (gen_random_uuid()::text, $1, $2, $3) RETURNING id',
            [userId, title, model],
        );
        const id = safeId(inserted[0]?.id);
        if (!id) return fail(503, 'unavailable');
        const item = await findThread(database, id, userId);
        return item ? ok({ item }, 201) : fail(503, 'unavailable');
    } catch {
        return fail(503, 'unavailable');
    }
};

/** GET threads/:id — one owned conversation plus its transcript, oldest message first. */
const getThread = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthenticated');

    const id = safeId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');

    try {
        const item = await findThread(database, id, userId);
        // Another user's thread answers exactly like a missing one.
        if (!item) return fail(404, 'not_found');

        // A user row sorts before its assistant reply when both share the transaction timestamp.
        const messages = await database.query(
            `SELECT ${MESSAGE_COLUMNS}
               FROM ai_messages m
               JOIN ai_threads t ON t.id = m.thread_id
              WHERE m.thread_id = $1 AND t.user_id = $2
              ORDER BY m.created_at ASC, (m.role = 'assistant') ASC, m.id ASC
              LIMIT 500`,
            [id, userId],
        );
        return ok({ item, messages });
    } catch {
        return fail(503, 'unavailable');
    }
};

/** DELETE threads/:id — its messages go with it (`ON DELETE CASCADE`). */
const deleteThread = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthenticated');

    const id = safeId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');

    try {
        const rows = await database.query(
            'DELETE FROM ai_threads WHERE id = $1 AND user_id = $2 RETURNING id',
            [id, userId],
        );
        return rows[0] ? ok({ deleted: String(rows[0].id ?? id) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/**
 * POST threads/:id/messages — one turn of a conversation.
 *
 * 1. verify the actor owns the thread (else `404`, exactly like a missing one);
 * 2. store the user's message;
 * 3. load the recent transcript (bounded to `MAX_HISTORY` turns);
 * 4. read this plugin's own `openrouter_api_key` from `ctx.secrets` and call OpenRouter directly — the key never reaches
 *    the browser and is never read from, or written to, any host settings bridge;
 * 5. store the assistant reply and bump `updated_at` (the first prompt also names an unnamed thread).
 *
 * If no key is stored (`ai_not_configured`) or the upstream call fails, the stored user message is returned in the error
 * body so the UI can keep it visible without inventing a reply.
 */
const postMessage = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthenticated');

    const threadId = safeId(ctx.params?.id);
    if (!threadId) return fail(400, 'invalid_request');

    const parsed = messageSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    const content = parsed.data.content;

    try {
        const thread = await findThread(database, threadId, userId);
        if (!thread) return fail(404, 'not_found');

        const counted = await database.query(
            `SELECT count(*)::int AS total
               FROM ai_messages m
               JOIN ai_threads t ON t.id = m.thread_id
              WHERE m.thread_id = $1 AND t.user_id = $2`,
            [threadId, userId],
        );
        const isFirstMessage = Number(counted[0]?.total ?? 0) === 0;

        // `WHERE EXISTS` keeps the ownership check and the write atomic even if the thread is deleted right now.
        const inserted = await database.query(
            `INSERT INTO ai_messages (id, thread_id, role, content)
             SELECT gen_random_uuid()::text, $1, 'user', $3
              WHERE EXISTS (SELECT 1 FROM ai_threads t WHERE t.id = $1 AND t.user_id = $2)
             RETURNING id`,
            [threadId, userId, content],
        );
        const userMessage = await findMessage(database, inserted[0]?.id, userId);
        if (!userMessage) return fail(404, 'not_found');

        await database.query('UPDATE ai_threads SET updated_at = now() WHERE id = $1 AND user_id = $2', [threadId, userId]);

        const recent = await database.query(
            `SELECT m.role, m.content
               FROM ai_messages m
               JOIN ai_threads t ON t.id = m.thread_id
              WHERE m.thread_id = $1 AND t.user_id = $2
              ORDER BY m.created_at DESC, (m.role = 'assistant') DESC, m.id DESC
              LIMIT ${MAX_HISTORY}`,
            [threadId, userId],
        );
        const history = recent.slice().reverse();

        const messages: Array<{ role: ChatRole; content: string }> = [{ role: 'system', content: SYSTEM_PROMPT }];
        for (const row of history) {
            const role = asRole(row.role);
            const body = text(row.content, MAX_PROMPT);
            if (role && body.trim().length > 0) messages.push({ role, content: body });
        }

        // The key is this plugin's own secret: no host settings bridge is consulted anywhere in this file.
        const secrets = ctx.secrets;
        if (!secrets || typeof secrets.get !== 'function') return { status: 503, body: { error: 'unavailable', userMessage } };

        let apiKey: string | null;
        try {
            const stored = await secrets.get(API_KEY_SECRET);
            apiKey = typeof stored === 'string' && stored.trim().length > 0 ? stored.trim() : null;
        } catch {
            return { status: 503, body: { error: 'unavailable', userMessage } };
        }
        if (!apiKey) {
            // The user's turn stays stored: the UI keeps it visible and asks for a key instead of inventing a reply.
            return {
                status: 503,
                body: { error: 'ai_not_configured', message: NOT_CONFIGURED_MESSAGE, userMessage },
            };
        }

        const completion = await completeChat(
            apiKey,
            typeof thread.model === 'string' ? thread.model : DEFAULT_MODEL,
            messages,
            ctx.signal,
        );
        if (!completion.ok) return { status: 503, body: { error: completion.error, userMessage } };

        const reply = text(completion.content, MAX_REPLY).trim();
        if (reply.length === 0) return { status: 503, body: { error: 'ai_empty_response', userMessage } };

        const saved = await inTransaction(database, async tx => {
            const insertedReply = await tx.query(
                `INSERT INTO ai_messages (id, thread_id, role, content)
                 SELECT gen_random_uuid()::text, $1, 'assistant', $3
                  WHERE EXISTS (SELECT 1 FROM ai_threads t WHERE t.id = $1 AND t.user_id = $2)
                 RETURNING id`,
                [threadId, userId, reply],
            );
            const replyId = insertedReply[0]?.id;
            if (typeof replyId !== 'string') return null;

            const nextTitle = isFirstMessage ? derivedTitle(thread.title, content) : null;
            await tx.query(
                `UPDATE ai_threads
                    SET updated_at = now(), title = COALESCE($3::text, title)
                  WHERE id = $1 AND user_id = $2`,
                [threadId, userId, nextTitle],
            );

            const assistantMessage = await findMessage(tx, replyId, userId);
            const latest = await findThread(tx, threadId, userId);
            return assistantMessage ? { assistantMessage, latest } : null;
        });

        if (!saved) return { status: 503, body: { error: 'unavailable', userMessage } };
        return ok({ userMessage, assistantMessage: saved.assistantMessage, thread: saved.latest }, 201);
    } catch {
        return fail(503, 'unavailable');
    }
};

/* -------------------------------------------------------------------------- */
/* import-legacy                                                              */
/* -------------------------------------------------------------------------- */

type LegacyThreadRow = {
    id: string;
    title: string;
    status: 'active' | 'archived';
    createdAt: string | null;
    updatedAt: string | null;
};

type LegacyMessageRow = {
    id: string;
    threadId: string;
    role: 'user' | 'assistant';
    content: string;
    createdAt: string | null;
};

const legacyThread = (value: unknown): LegacyThreadRow | null => {
    if (!isRecord(value)) return null;
    const id = safeId(value.id);
    if (!id) return null;
    const title = text(value.title, MAX_TITLE).trim();
    return {
        id,
        title: title.length > 0 ? title : 'Imported conversation',
        status: value.status === 'archived' ? 'archived' : 'active',
        createdAt: timestamp(value.createdAt),
        updatedAt: timestamp(value.updatedAt),
    };
};

const legacyMessage = (value: unknown, threadIds: ReadonlySet<string>): LegacyMessageRow | null => {
    if (!isRecord(value)) return null;
    const id = safeId(value.id);
    const threadId = safeId(value.threadId);
    // A message whose thread was not imported has nothing to point at (the FK would refuse it anyway).
    if (!id || !threadId || !threadIds.has(threadId)) return null;
    const role = asConversationRole(value.role);
    const content = text(value.content, MAX_PROMPT);
    if (!role || content.trim().length === 0) return null;
    return { id, threadId, role, content, createdAt: timestamp(value.createdAt) };
};

/**
 * POST import-legacy — a ONE-TIME copy of the host's legacy AI conversations into this plugin's schema.
 *
 * Read-only on the host side (`ctx.host.legacy.readAi()` is already scoped to `actor.userId`), idempotent on ours:
 * `ON CONFLICT (id) DO NOTHING`, so running it twice imports nothing the second time and never overwrites an edited row.
 * Legacy `system` messages (the old app's delegation plumbing) are skipped: a conversation is user/assistant turns.
 */
const importLegacy = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthenticated');

    const legacy = ctx.host?.legacy;
    if (!legacy || typeof legacy.readAi !== 'function') return fail(503, 'legacy_unavailable');

    let exported: unknown;
    try {
        exported = await legacy.readAi();
    } catch {
        // `forbidden`, a disabled module or a database failure: one fixed reason, never the driver text.
        return fail(503, 'legacy_unavailable');
    }
    if (!isRecord(exported)) return fail(503, 'legacy_unavailable');

    const rawThreads = Array.isArray(exported.threads) ? exported.threads.slice(0, MAX_IMPORT_THREADS) : [];
    const threads = rawThreads.map(legacyThread).filter((row): row is LegacyThreadRow => row !== null);
    const threadIds = new Set(threads.map(row => row.id));

    const rawMessages = Array.isArray(exported.messages) ? exported.messages.slice(0, MAX_IMPORT_MESSAGES) : [];
    const messages = rawMessages
        .map(row => legacyMessage(row, threadIds))
        .filter((row): row is LegacyMessageRow => row !== null);

    try {
        return await inTransaction(database, async tx => {
            let importedThreads = 0;
            for (const batch of chunk(threads, IMPORT_BATCH)) {
                const values: string[] = [];
                const params: unknown[] = [];
                for (const row of batch) {
                    const base = params.length;
                    values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5},
                        COALESCE($${base + 6}::timestamptz, now()), COALESCE($${base + 7}::timestamptz, now()))`);
                    params.push(row.id, userId, row.title, DEFAULT_MODEL, row.status, row.createdAt, row.updatedAt);
                }
                const inserted = await tx.query(
                    `INSERT INTO ai_threads (id, user_id, title, model, status, created_at, updated_at)
                     VALUES ${values.join(', ')}
                     ON CONFLICT (id) DO NOTHING
                     RETURNING id`,
                    params,
                );
                importedThreads += inserted.length;
            }

            let importedMessages = 0;
            for (const batch of chunk(messages, IMPORT_BATCH)) {
                const values: string[] = [];
                const params: unknown[] = [];
                for (const row of batch) {
                    const base = params.length;
                    values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, COALESCE($${base + 5}::timestamptz, now()))`);
                    params.push(row.id, row.threadId, row.role, row.content, row.createdAt);
                }
                // The owner id is the last parameter and is enforced by the JOIN, so a message can only ever be attached to
                // a thread this actor owns — even if the legacy export were to name someone else's thread.
                const userIdParam = `$${params.length + 1}`;
                params.push(userId);
                const inserted = await tx.query(
                    `INSERT INTO ai_messages (id, thread_id, role, content, created_at)
                     SELECT v.id, v.thread_id, v.role, v.content, v.created_at
                       FROM (VALUES ${values.join(', ')}) AS v(id, thread_id, role, content, created_at)
                       JOIN ai_threads t ON t.id = v.thread_id AND t.user_id = ${userIdParam}
                     ON CONFLICT (id) DO NOTHING
                     RETURNING id`,
                    params,
                );
                importedMessages += inserted.length;
            }

            return ok({ importedThreads, importedMessages });
        });
    } catch {
        return fail(503, 'unavailable');
    }
};

/* -------------------------------------------------------------------------- */
/* config — this plugin's own OpenRouter key, in `ctx.secrets`                */
/* -------------------------------------------------------------------------- */

/**
 * `ctx.secrets` failures: a missing `manage_settings` grant is `forbidden` (403), a malformed key or value is
 * `invalid_request` (400), anything else a fixed 503. A lifecycle refusal (`ModuleTxBlockedError`) is rethrown so the
 * host answers exactly like its own gate instead of a generic 503. The secret is never part of any of these answers.
 */
const secretsFailure = (error: unknown) => {
    if (error instanceof Error && error.name === 'ModuleTxBlockedError') throw error;
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
    if (code === 'forbidden') return fail(403, 'forbidden');
    if (code === 'invalid_key' || code === 'invalid_value' || code === 'limit_exceeded') return fail(400, 'invalid_request');
    return fail(503, 'unavailable');
};

/** GET config — `{ hasApiKey }` only: the stored key itself is never sent back to a browser. */
const getConfig = async (raw: unknown) => {
    const ctx = asContext(raw);
    const secrets = ctx.secrets;
    if (!secrets || typeof secrets.has !== 'function') return fail(503, 'unavailable');

    try {
        const hasApiKey = (await secrets.has(API_KEY_SECRET)) === true;
        return ok({ hasApiKey });
    } catch (error) {
        return secretsFailure(error);
    }
};

/**
 * PUT config — save or clear this plugin's OWN OpenRouter key in `ctx.secrets` (`openrouter_api_key`).
 *
 * `apiKey: '' | null` or `clearApiKey: true` deletes the stored secret; a valid 16..256 printable-character key
 * (`/^[!-~]{16,256}$/`, so no whitespace) replaces it. The answer is only ever `{ hasApiKey }`.
 */
const putConfig = async (raw: unknown) => {
    const ctx = asContext(raw);
    const secrets = ctx.secrets;
    if (!secrets || typeof secrets.has !== 'function') return fail(503, 'unavailable');

    const parsed = configSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');

    // Neither a key nor an explicit clear: nothing to save and nothing to remove.
    if (parsed.data.apiKey === undefined && parsed.data.clearApiKey !== true) return fail(400, 'invalid_request');

    const submitted = typeof parsed.data.apiKey === 'string' ? parsed.data.apiKey.trim() : parsed.data.apiKey;
    // `''` and `null` both mean "remove the stored key", exactly like `clearApiKey: true`.
    const clear = parsed.data.clearApiKey === true || submitted === null || submitted === '';
    if (!clear && !API_KEY.test(submitted as string)) return fail(400, 'invalid_request');

    try {
        if (clear) {
            if (typeof secrets.delete !== 'function') return fail(503, 'unavailable');
            await secrets.delete(API_KEY_SECRET);
        } else {
            if (typeof secrets.set !== 'function') return fail(503, 'unavailable');
            await secrets.set(API_KEY_SECRET, submitted as string);
        }
        return ok({ hasApiKey: (await secrets.has(API_KEY_SECRET)) === true });
    } catch (error) {
        return secretsFailure(error);
    }
};

/* -------------------------------------------------------------------------- */
/* AI context provider                                                        */
/* -------------------------------------------------------------------------- */

const aiThreadsContextProvider = {
    id: 'ai-threads-context',
    label: 'Sidecar AI',
    scope: 'custom' as const,
    description: 'Count and titles of the AI conversations stored by the Sidecar AI plugin.',
    /** Validated by the host BEFORE `read` runs; this provider takes no input. */
    inputSchema: z.object({}).strict(),
    /**
     * A bounded, non-secret projection: a count and up to 15 recent thread titles of the caller's conversations.
     * Authorisation comes from the host-established actor only, and any failure degrades to a fixed reason.
     */
    async read(actor: Actor, _input: unknown, ctx?: { db?: SqlDatabase }) {
        const userId = actorUserId(actor);
        if (!userId) return { data: { available: false, reason: 'unauthenticated' } };
        const database = ctx?.db;
        if (!database) return { data: { available: false, reason: 'unavailable' } };
        try {
            const rows = await database.query(
                `SELECT t.id, t.title, t.model, ${iso('t.updated_at')} AS updated_at
                   FROM ai_threads t
                  WHERE t.user_id = $1
                  ORDER BY t.updated_at DESC, t.id DESC
                  LIMIT 15`,
                [userId],
            );
            const counted = await database.query(
                'SELECT count(*)::int AS total FROM ai_threads t WHERE t.user_id = $1',
                [userId],
            );
            return {
                data: {
                    available: true,
                    threadCount: Number(counted[0]?.total ?? 0),
                    threads: rows.map(row => ({
                        id: String(row.id ?? '').slice(0, 64),
                        title: String(row.title ?? '').slice(0, 200),
                        model: String(row.model ?? '').slice(0, 128),
                        updatedAt: typeof row.updated_at === 'string' ? row.updated_at : '',
                    })).filter(row => row.title.length > 0),
                },
                sources: [{ type: 'plugin', label: 'Sidecar AI', ref: 'plugin.ai' }],
            };
        } catch {
            return { data: { available: false, reason: 'unavailable' } };
        }
    },
};

/* -------------------------------------------------------------------------- */
/* SDK 1.1 server entry                                                       */
/* -------------------------------------------------------------------------- */

/** Route ids MUST match `apiRoutes[].id`; method, path and permission come from the manifest only. */
export const routes = [
    { id: 'list-threads', handler: listThreads },
    { id: 'create-thread', handler: createThread },
    { id: 'get-thread', handler: getThread },
    { id: 'delete-thread', handler: deleteThread },
    { id: 'post-message', handler: postMessage },
    { id: 'import-legacy', handler: importLegacy },
    { id: 'get-config', handler: getConfig },
    { id: 'put-config', handler: putConfig },
];

export const aiContextProviders = [aiThreadsContextProvider];

export default { routes, aiContextProviders };
