-- Sidecar AI 2.2.0: user-named custom thread groups. Additive and idempotent; names are UNQUALIFIED
-- (the host applies this inside the plugin's private schema). 0001-0004 are never edited.
CREATE TABLE IF NOT EXISTS ai_thread_groups (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ai_thread_groups_user_idx
    ON ai_thread_groups (user_id, sort_order, created_at);

ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS group_id TEXT REFERENCES ai_thread_groups(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS ai_threads_group_idx
    ON ai_threads (user_id, group_id);
