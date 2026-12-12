-- Sidecar AI 2.0.1: optional per-character model. NULL = use the backend / configured default model. Additive and idempotent.
ALTER TABLE ai_agents ADD COLUMN IF NOT EXISTS model TEXT;
