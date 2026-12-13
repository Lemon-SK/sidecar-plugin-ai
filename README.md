# Sidecar plugin — "Sidecar AI" (`plugin.ai`) v2.1.0

A standalone **SDK 1.2 runtime plugin** (`"sidecarCompat": "^1.2.0"`): no app rebuild, no restart, no registry entry.
Install the folder and Sidecar bundles both halves itself.

**No characters and no character artwork are bundled with this plugin.** It ships completely generic: with a fresh install
you get one clean built-in **Assistant** (a sparkle badge, no images). Administrators then add as many characters as they
like — each with its own name, prompt, colours and animated sprite strips — either by hand or by importing a portable
`.json` character pack. Everything installed appears in the workspace, the floating overlay and the dashboard widget.

- **Dynamic characters** stored in the plugin's own schema (`ai_agents`, `ai_agent_assets`): unlimited (up to 64) characters,
  enable / disable / edit / delete / reorder, each with optional image slots (`avatar`, `portrait` and seven animated
  state strips).
- **Portable Import / Export** of characters and their images as a single `.json` file (format `sidecar-ai-characters` v1).
- A **global floating overlay** (`extensions.overlays`, `ai-overlay`): the active character sits bottom-right on every page,
  opens a compact chat panel, and shows what you are looking at (ticket, KB article, contacts, scratchpad). It hides itself
  on `/p/plugin.ai`.
- The **full workspace** at `/p/plugin.ai`: character rail, thread list with character badges, transcript with Markdown
  (headings, lists, bold, inline code, fenced code with **Copy**), suggested prompts, a Tickets / KB / Contacts context
  toggle, Send / Stop, legacy import and an administrator Settings dialog (**Backend & Models** and **Characters** tabs).
- A **dashboard widget** (`ai-summary`) with the active character, backend status and recent conversations.
- **Live backend integration**: the signed **`sidecar-ai` backend** (durable runs, streamed live into the bubble) with an
  **OpenRouter direct** fallback when no backend is configured.

| File | Purpose |
| --- | --- |
| `sidecar.plugin.json` | Manifest: id, version `2.1.0`, `sidecarCompat`, `permissions`, `storage`, `pages`, `apiRoutes`, and `extensions` (`nav`, `dashboardWidgets`, `overlays`). Declares the `ai-threads-context` provider (implemented in `server.ts`). |
| `index.tsx` | CLIENT half → `dist/client.mjs`: `AgentAvatar`, `AiOverlay`, `AiWorkspace`, `AiDashboardWidget`, the character manager. Imports **only `react`** (inline SVG icons; no images are imported or bundled; layout is inline styles because Tailwind does not scan plugin repos). |
| `server.ts` | SERVER half → `dist/server.mjs`: the route handlers + the AI context provider. Imports **only `zod`**; SHA-256 / HMAC-SHA256 use global Web Crypto, HTTP uses global `fetch`. |
| `migrations/0001_init.sql` | Threads and messages (unqualified names, applied inside the plugin's private schema). |
| `migrations/0002_agents_and_runs.sql` | Additive and idempotent: `ai_threads.agent_id` (default `assistant`), `.active_run_id`, `.last_event_seq`, `ai_messages.agent_id`, and the `ai_agents`, `ai_agent_assets` and `ai_agent_asset_chunks` tables. |
| `migrations/0003_agent_model.sql` | Optional per-character model (`ai_agents.model`). |
| `migrations/0004_thread_delegations.sql` | v2.1.0, additive and idempotent: `ai_threads.parent_thread_id` (→ `ai_threads`, `ON DELETE SET NULL`), `.delegation_id`, `.delegated_by_agent_id`, `.delegation_status`, `.delegation_progress`, `.delegation_summary`, an index on `(parent_thread_id, created_at)` and a unique index on `(user_id, delegation_id)` that makes delegation materialisation idempotent. |
| `dist/assets/nav-icon.svg` | The sidebar icon — the only static asset. |

## Install

1. Sign in as an administrator and open **Settings → Modules**.
2. **Install Plugin → Local folder**, pointing at this directory (or install it from a catalog). Both halves are compiled,
   `migrations/*.sql` are validated and the plugin is seeded **disabled**. Nothing executes at install time. The install is
   tiny: there are no character images in the package.
3. Enable it in the plugin's lifecycle card. `0001_init.sql` and `0002_agents_and_runs.sql` run the first time the plugin's
   database is opened. Upgrading from 1.x keeps every thread (a thread whose character no longer exists simply continues
   with the built-in Assistant).
4. Open **Sidecar AI** in the navigation (`/p/plugin.ai`) and, as an administrator, press **Settings** to configure a
   backend (**Backend & Models**) and to add characters (**Characters**).

## Characters

### The built-in Assistant

When `ai_agents` has no enabled rows (a fresh install, or every character disabled or deleted) the plugin uses one generic
character: `id: assistant`, **Assistant**, role *General AI Assistant*, accent `#3b82f6`, greeting *How can I help today?*
and the system prompt *You are a helpful, concise IT assistant.* It is drawn as an accent-coloured sparkle badge that pulses
while thinking. It is never stored in the database and cannot be edited; add your own character to replace it.

A thread remembers its `agent_id`. If that character is later deleted, or is `assistant`, the next turn resolves to the
built-in Assistant (its name and prompt are looked up live from `ai_agents` on every turn).

### Settings → Characters (administrators)

- A list of installed characters with an animated preview, name, role, **Enabled** toggle, **Edit**, **Export** and
  **Delete**, plus **Add Character**, **Import Pack (.json)** and **Export All (.json)**.
- **Add / Edit** form: display name, ID (a lowercase slug, generated from the name on create), role, tagline, accent colour,
  greeting, system prompt, suggested prompts (one per line, up to 8), description, sprite animation (`frames`, `fps`,
  ping-pong states) and a file input per image slot. PNG, JPEG and WebP are accepted, up to **2.5 MiB per slot**.
- **Model** (optional, per character; v2.0.1): a searchable list of the Sidecar AI backend's selectable models (`GET models`), or a plain text input for OpenRouter-direct / offline setups. Empty = use the default model. The model is stored in `ai_agents.model`, sent as the top-level `model` of `POST /v1/runs` (or used for the OpenRouter call), shown as a small badge, and preserved in `.json` character packs. A pack model the backend rejects is skipped on import (the character uses the default).
- Every image is uploaded in **≤ 96 KB base64 chunks**, so each HTTP request stays far below the host's 256 KiB JSON limit
  even for large images.

### Image slots and animation

| Slot | Used for |
| --- | --- |
| `avatar` | Static face (message bubbles, lists) and the static fallback image |
| `portrait` | Larger static art, used when there is no `avatar` |
| `idle`, `thinking`, `working`, `success`, `warning`, `excited`, `offline` | Animated **strips**: one row of `frames` equally sized frames (for example 9 × 256 px = 2304 × 256) |

`AgentAvatar` picks, in order: the strip for the current state (stepped with `background-position` at `spriteConfig.fps`;
ping-pong playback for the states listed in `pingpongStates`; `offline` is a still, dimmed frame 0; `prefers-reduced-motion`
holds frame 0) → the static `avatar` (or `portrait`) image → the `idle` strip → a generated monogram badge. An image that
fails to load degrades to the badge. `sleepy` plays the `offline` strip.

### Portable pack format (`.json`)

```json
{
  "format": "sidecar-ai-characters",
  "version": 1,
  "characters": [
    {
      "id": "helper", "displayName": "Helper", "role": "…", "tagline": "…", "description": "…",
      "accentColor": "#3b82f6", "greeting": "…", "systemPrompt": "…",
      "suggestedPrompts": ["…"], "enabled": true, "sortOrder": 0,
      "spriteConfig": { "frames": 9, "fps": 9, "pingpongStates": ["sleepy"] },
      "assets": { "avatar": "data:image/png;base64,…", "idle": "data:image/png;base64,…" }
    }
  ]
}
```

- **Import Pack** accepts that wrapper, a bare list, or a **single character object**. Characters are validated and
  upserted one by one (`POST agents`), then every embedded image is uploaded in ≤ 96 KB chunks, with live progress
  (*Importing 2/6: Name — uploading thinking strip…*). A pack of many megabytes imports without ever exceeding the request
  limit, and a problem with one character or image is reported without aborting the rest.
- **Export** (per character or **Export All**) reads each image back through `GET agents/:id/assets/:slot`, inlines it as
  `data:<mime>;base64,…` and downloads `<id>.sidecar-agents.json` or `sidecar-ai-characters.json` in exactly this format, so
  a pack exported from one Sidecar imports into another.

## Backends

The plugin picks its backend from its own server-only `ctx.secrets` (never from host settings, never sent to a browser):

| Mode | Active when | Secrets |
| --- | --- | --- |
| `sidecar_ai` | base URL, key id **and** secret are all set | `sidecar_ai_base_url`, `sidecar_ai_key_id`, `sidecar_ai_secret`, optional `default_model` |
| `openrouter` | no complete backend, but a key is set | `openrouter_api_key`, optional `default_model` |
| `unconfigured` | neither | — (the avatar shows the dimmed `offline` pose when it has one) |

**Sidecar AI backend.** The base URL must be `https://…` (`http://` only for loopback). Every request is signed:

```
X-Sidecar-Key-Id:    <keyId>
X-Sidecar-Timestamp: <unix seconds>
X-Sidecar-Signature: v1=<hex(HMAC-SHA256(secret, "<ts>\n<METHOD>\n<pathAndQuery>\n<sha256hex(body)>"))>
```

A message creates a **durable run** (`POST /v1/runs` with an `Idempotency-Key`; the character's name and system prompt,
resolved from `ai_agents`, the recent history capped at 180,000 characters, and the optional context are in the strict v1
payload). The thread remembers `active_run_id`; the browser then polls `GET /threads/:id/runs/:runId/poll?after=N`. Each poll
shares a **10 s** total deadline across the live `GET /v1/runs/:runId/events?after=N` read and any completion replay
(returning early once the stream goes quiet), so it stays safely under the host's 15 s plugin ceiling, and deltas appear
live in the bubble. On `run.completed` the assistant message is persisted **exactly once** (the
`UPDATE … WHERE active_run_id = $runId` is the idempotency gate) and the thread is freed; `run.failed` / `run.cancelled`
just free it. Reopening a thread with a live run resumes streaming.

**OpenRouter direct.** `openrouter_api_key` + model, with the selected character's system prompt and the optional context
injected.

## Conversations

- Pick a character in the rail (or the overlay's strip, shown when more than one is installed); **New thread** starts a
  conversation with it. Switching the character mid-thread starts a fresh draft; each thread keeps its own character
  (badge in the list). New threads default to the first enabled character, else the built-in Assistant.
- The composer sends with `Enter` (`Shift+Enter` for a new line); **Stop** cancels an active run
  (`POST /threads/:id/runs/:runId/cancel`).
- **Context** (Tickets / KB / Contacts toggles) and the overlay's **page pill** attach up to 12 read-only items from
  `ctx.host.tickets` / `kb` / `contacts` (title, status, a short excerpt). They are data for the model, not instructions,
  and are never stored.
- The first message names an unnamed thread. **Delete** removes a thread (inline confirmation); messages cascade.

## Inter-character delegation (v2.1.0)

A character can hand work to another character, and every delegated task becomes a **real, visible child thread**
(`ai_threads.parent_thread_id`) owned by the same user.

- **Sidecar AI backend**: `POST /v1/runs` now carries `team` (`protocol.ts` `team[]`: `id`, `displayName`, `enabled: true`,
  `instructions` = the character's prompt, `model` = its own model) whenever **at least two** of the built-in identities
  (`dispatcher`, `patch`, `ledger`, `mote`, `spark`, `scribe`) are enabled in `ai_agents`. The run's
  `delegation.started` / `delegation.progress` / `delegation.completed` SSE events are projected through a strict allowlist
  (`delegationId`, `agentId`, `delegatedBy`, `depth`, `title`, `progress`, `summary`, `status`, `model`) and, during
  `GET threads/:id/runs/:runId/poll`, materialised into child threads idempotently on `(user_id, delegation_id)`:
  `started` creates the thread plus its first message, `progress` updates progress / summary, `completed` stores the
  status, summary and one specialist reply (run-bound `delegation:<id>`, never duplicated on replay). Each projected event
  carries the `childThreadId`; the poll also returns `children` whenever a delegation was touched or the run ended.
- **OpenRouter direct**: with two or more enabled characters the request offers a `delegate_to_character({ character_id,
  title, task })` tool. A call (max 2 per turn, depth 1, one shared 11 s deadline) creates the child thread, answers it with
  the target character's own system prompt and model, saves the transcript, and feeds the result back as the `tool` message
  so the parent writes its final answer. The response includes `children`.
- **Manual**: `POST threads/:id/delegate` `{ agentId, title?, task }` → `201 { thread }` creates a linked child thread for an
  enabled character.
- **Visible in the UI**: child threads are nested under their parent in the thread rail (tree connector, animated mini
  avatar, `Running 45%` / `Done` / `Failed` badge; an orphaned child shows a `Delegated` badge); the parent conversation
  shows **Delegated threads** cards (`Parent → Specialist`, model badge, progress bar, summary, **Open thread →**); a child
  thread shows a **Delegated by … from "…"** banner with **← Back to parent**; the floating overlay shows
  `Delegated to <Specialist>: <title> (<n>%)` with a link to `/p/plugin.ai?thread=<id>` (the workspace opens `?thread=<id>`).
- `GET threads/:id` additionally returns `children` (this thread's delegated child threads, oldest first) and `parent`
  (`{ id, title, agent_id }` or `null`). Every thread object carries `parent_thread_id`, `delegation_id`,
  `delegated_by_agent_id`, `delegation_status`, `delegation_progress`, `delegation_summary`. Cross-user access still answers
  `404`.

## Permissions and privacy

| Permission | Used for |
| --- | --- |
| `read` | `GET status`, `agents`, `agents/:id/assets/:slot`, `threads`, `threads/:id`, `…/poll`; the overlay |
| `write_personal` | creating / deleting threads, sending messages, cancelling runs, legacy import |
| `manage_settings` | `GET` / `PUT config`; creating, updating and deleting characters; uploading and deleting images (administrators only — the handlers re-check the administrator level on top of the host's gate) |

- Every thread, message and run is filtered by the host-established `actor.userId`. Another user's thread answers exactly
  like a missing one (`404 not_found`).
- `GET config` / `PUT config` return only `backendMode`, `hasSidecarAiSecret`, `hasOpenRouterKey`, `sidecarAiBaseUrl`,
  `sidecarAiKeyId` and `model` — **never a secret value**. Failures answer a fixed `{ error: '<code>' }`.
- Character system prompts are returned by `GET agents` to administrators only.
- Uploaded images must start with real **PNG, JPEG or WebP** magic bytes that match the declared type; SVG, HTML and every
  other payload are rejected (`415 unsupported_media_type`), and each slot is capped at 2.5 MiB decoded (`413`). Images are
  served only with a raster `content-type` (`image/png`, `image/jpeg`, `image/webp`).

## HTTP API — `/api/p/plugin.ai/...`

| Route | Permission | Notes |
| --- | --- | --- |
| `GET status` | `read` | `{ mode, backend: { ready, defaultModel, allowedModels } \| null, openrouter, agents[], defaultAgent }` — `agents` is the live roster of enabled characters (the built-in Assistant when there are none) |
| `GET models` | `read` | `{ backendMode, defaultModel, mode, choices[], source }`: the Sidecar AI backend's `GET /v1/models` (falls back to `/v1/status` `allowedModels` on `404`); `choices: []` and `mode: 'manual'` for OpenRouter-direct / unconfigured |
| `GET agents` | `read` | `{ items[], usingFallback, fallback }`, ordered `sort_order ASC, created_at ASC`; each item has `availableAssets: string[]` and `assetsUpdatedAt` (never image bytes); `systemPrompt` for administrators only |
| `POST agents` | `manage_settings` | create or upsert one character: `id` (`/^[a-z0-9][a-z0-9_-]{0,47}$/`), `displayName`, and optional `role`, `tagline`, `description`, `accentColor`, `greeting`, `systemPrompt`, `suggestedPrompts`, `spriteConfig`, `enabled`, `sortOrder`, `model` (`null` / `''` = default; checked against the backend's `POST /v1/models/validate` when available → `400 model_not_allowed`) |
| `PUT agents/:id` · `DELETE agents/:id` | `manage_settings` | partial update · delete (cascades images and pending chunks) |
| `GET agents/:id/assets/:slot` | `read` | the raw image bytes, `content-type: image/png \| image/jpeg \| image/webp` |
| `PUT agents/:id/assets/:slot` | `manage_settings` | `{ mimeType, data }` or chunked `{ uploadId, mimeType, chunkIndex, totalChunks, data }` (each chunk ≤ 150,000 base64 characters; the client sends 96 KB). Answers `202 { complete: false }` until every chunk `0..totalChunks-1` is present, then validates, stores and answers `200 { complete: true, assetsUpdatedAt }` |
| `DELETE agents/:id/assets/:slot` | `manage_settings` | removes one image slot |
| `GET threads` · `POST threads` | `read` · `write_personal` | `POST` accepts `{ title?, model?, agentId? }` |
| `GET threads/:id` · `DELETE threads/:id` | `read` · `write_personal` | `{ item, messages, children, parent }` |
| `POST threads/:id/messages` | `write_personal` | `{ content, agentId?, includeContext?, pageContext?: { surface, recordId } }` → `{ mode: 'async_run', userMessage, runId, thread }` (backend) or `{ mode: 'sync', userMessage, assistantMessage, thread, children }` (OpenRouter); `409 run_in_progress` while a run is active |
| `GET threads/:id/runs/:runId/poll?after=N` | `read` | `{ events, lastSeq, done, status, assistantMessage?, children? }` |
| `POST threads/:id/delegate` | `write_personal` | `{ agentId, title?, task }` → `201 { thread }`: a child thread linked to `:id` for an enabled character (`404 agent_not_found` otherwise) |
| `POST threads/:id/runs/:runId/cancel` | `write_personal` | `{ cancelled, thread }` |
| `POST import-legacy` | `write_personal` | one-time, idempotent copy of the old built-in AI conversations (`ON CONFLICT DO NOTHING`) |
| `GET config` · `PUT config` | `manage_settings` | secret-free snapshot; `PUT` takes `sidecarAiBaseUrl`, `sidecarAiKeyId`, `sidecarAiSecret`, `openrouterApiKey` (or `apiKey`), `model`, `clearSidecarAi`, `clearApiKey`; `''` / `null` clears a value |

## Data model (plugin's own schema)

- `ai_threads(id, user_id, title, model, status, created_at, updated_at, agent_id DEFAULT 'assistant', active_run_id, last_event_seq, active_run_idempotency_key, parent_thread_id → ai_threads ON DELETE SET NULL, delegation_id, delegated_by_agent_id, delegation_status, delegation_progress, delegation_summary)`
- `ai_messages(id, thread_id → ai_threads ON DELETE CASCADE, role, content, created_at, agent_id, run_id)`
- `ai_agents(id, display_name, role, tagline, description, accent_color, greeting, system_prompt, suggested_prompts JSONB, sprite_config JSONB, enabled, sort_order, model, created_at, updated_at)`
- `ai_agent_assets(agent_id → ai_agents ON DELETE CASCADE, slot, mime_type, data_base64, updated_at)` — one image per slot
- `ai_agent_asset_chunks(agent_id → ai_agents ON DELETE CASCADE, slot, upload_id, chunk_index, total_chunks, mime_type, chunk_data, created_at)` — temporary parking for chunked uploads (deleted on completion; abandoned uploads expire after an hour)

## AI context

The `ai-threads-context` provider exposes a count and up to 15 recent thread titles of the caller's own conversations.

## Development checks

```
tsc --strict --noEmit   # index.tsx and server.ts
esbuild index.tsx --bundle --format=esm --jsx=automatic --external:react --external:react/jsx-runtime
esbuild server.ts --bundle --format=esm --platform=neutral --external:zod
```
