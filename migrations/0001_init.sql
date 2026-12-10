-- Sidecar AI plugin schema. Applied by the host INSIDE this plugin's private schema
-- (`plg_ai_<hash>`), so every name here is UNQUALIFIED: no `public.`, no `CREATE EXTENSION`,
-- no reference to Sidecar's own tables (`app_users` included).
CREATE TABLE IF NOT EXISTS ai_threads (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT 'openai/gpt-4o-mini',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES ai_threads(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The thread list is always "this user's conversations, newest activity first".
CREATE INDEX IF NOT EXISTS ai_threads_user_updated_idx
    ON ai_threads (user_id, updated_at DESC);

-- The transcript is always "this thread, oldest first".
CREATE INDEX IF NOT EXISTS ai_messages_thread_created_idx
    ON ai_messages (thread_id, created_at);
