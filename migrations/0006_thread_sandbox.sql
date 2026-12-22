-- Sidecar AI 2.5.0: per-thread opt-in persistent sandbox workspace flag. Additive and idempotent; names are UNQUALIFIED
-- (the host applies this inside the plugin's private schema). 0001-0005 are never edited.
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS sandbox_enabled BOOLEAN NOT NULL DEFAULT FALSE;
