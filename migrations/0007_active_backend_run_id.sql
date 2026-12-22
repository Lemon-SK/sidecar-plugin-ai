-- Sidecar AI 2.3.2: keep the backend `run.id` separate from the host-facing `active_run_id` (the `ref.runId`
-- that `sidecar-ai` sends as `x-sidecar-ai-run`). Additive and idempotent; names are UNQUALIFIED
-- (the host applies this inside the plugin's private schema). 0001-0006 are never edited.
ALTER TABLE ai_threads ADD COLUMN IF NOT EXISTS active_backend_run_id TEXT;
