-- Sidecar AI 2.1.0: inter-character delegation. A delegated task becomes a real child thread linked to its parent. Additive and idempotent;
-- names are UNQUALIFIED (the host applies this inside the plugin's private schema). 0001-0003 are never edited.
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS parent_thread_id TEXT REFERENCES ai_threads(id) ON DELETE SET NULL;
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS delegation_id TEXT;
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS delegated_by_agent_id TEXT;
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS delegation_status TEXT;
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS delegation_progress INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS delegation_summary TEXT;
CREATE INDEX IF NOT EXISTS ai_threads_parent_idx
    ON ai_threads (parent_thread_id, created_at ASC) WHERE parent_thread_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ai_threads_user_delegation_uidx
    ON ai_threads (user_id, delegation_id) WHERE delegation_id IS NOT NULL;
