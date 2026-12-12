-- Sidecar AI 2.0: per-thread character, dynamic characters + image assets, and durable backend run tracking. Additive and idempotent; names are UNQUALIFIED
-- (the host applies this inside the plugin's private schema). 0001_init.sql is never edited.
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS agent_id TEXT NOT NULL DEFAULT 'assistant';
ALTER TABLE ai_threads ALTER COLUMN agent_id SET DEFAULT 'assistant';
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS active_run_id TEXT;
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS last_event_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_messages ADD COLUMN IF NOT EXISTS agent_id TEXT;
-- Atomic run reservation: the turn's backend Idempotency-Key is persisted with the reservation.
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS active_run_idempotency_key TEXT;
-- A persisted assistant message is bound to the backend run that produced it (replay-safe, at most one per run).
ALTER TABLE ai_messages ADD COLUMN IF NOT EXISTS run_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ai_messages_thread_run_uidx
    ON ai_messages (thread_id, run_id) WHERE run_id IS NOT NULL;

-- Characters are DATA, never bundled: an empty ai_agents table means the plugin shows its single generic "Assistant".
CREATE TABLE IF NOT EXISTS ai_agents (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT '',
    tagline TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    accent_color TEXT NOT NULL DEFAULT '#3b82f6',
    greeting TEXT NOT NULL DEFAULT '',
    system_prompt TEXT NOT NULL DEFAULT '',
    suggested_prompts JSONB NOT NULL DEFAULT '[]'::jsonb,
    sprite_config JSONB NOT NULL DEFAULT '{"frames":9,"fps":9,"pingpongStates":["sleepy"]}'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One finished image (base64) per character slot: avatar, portrait and the animated state strips.
CREATE TABLE IF NOT EXISTS ai_agent_assets (
    agent_id TEXT NOT NULL REFERENCES ai_agents(id) ON DELETE CASCADE,
    slot TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    data_base64 TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (agent_id, slot)
);

-- Temporary parking for chunked uploads (each HTTP request stays well under the host's 256 KiB body limit).
CREATE TABLE IF NOT EXISTS ai_agent_asset_chunks (
    agent_id TEXT NOT NULL REFERENCES ai_agents(id) ON DELETE CASCADE,
    slot TEXT NOT NULL,
    upload_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    total_chunks INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    chunk_data TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (agent_id, slot, upload_id, chunk_index)
);
