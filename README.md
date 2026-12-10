# Sidecar plugin — "Sidecar AI" (`plugin.ai`)

A standalone **SDK 1.1 runtime plugin**: no app rebuild, no restart, no registry entry. Install the folder and Sidecar
bundles both halves itself.

It turns your workspace into a personal AI assistant: **multi-thread conversations**, a **model picker** for OpenRouter
models, a full transcript with user/assistant bubbles, and a one-click **import** of the conversations stored by the old
built-in AI module. Since `v1.1.0` the plugin is **self-contained**: it stores its own OpenRouter API key in `ctx.secrets`
and calls `https://openrouter.ai/api/v1/chat/completions` itself — no dependency on the host's settings bridge. The key is read
server-side only and never reaches the browser.

| File | Purpose |
| --- | --- |
| `sidecar.plugin.json` | The declarative manifest: id, version, `sidecarCompat`, `permissions`, `storage`, `pages`, `apiRoutes` and the declarative `extensions` (`nav`, `dashboardWidgets`). It also DECLARES the `ai-threads-context` provider (implemented in `server.ts`). |
| `index.tsx` | The CLIENT half, bundled to `dist/client.mjs` at install time: the full-screen workspace (`ai-home`) and the dashboard widget (`ai-summary`). Imports **only `react`** — icons are inline SVG. |
| `server.ts` | The SERVER half, bundled to `dist/server.mjs`: the eight `apiRoutes` handlers plus the `ai-threads-context` AI context provider. Imports **only `zod`**. |
| `migrations/0001_init.sql` | The plugin's schema, applied by the host inside the plugin's own private schema (`plg_ai_<hash>`) — unqualified names only. |

## Install

1. Sign in as an administrator and open **Settings → Modules**.
2. **Install Plugin → Local folder**, pointing at this directory. The manifest `id` identifies the plugin; the folder name
   does not have to match it.
3. Both halves are compiled (`index.tsx` → `dist/client.mjs`, `server.ts` → `dist/server.mjs`), `migrations/*.sql` is
   validated, and the plugin is seeded **disabled**. Nothing executes at install time.
4. Enable it in the plugin's lifecycle card. The tables are created by `0001_init.sql` the first time the plugin's database
   is opened.
5. Open **Sidecar AI** in the navigation, or go straight to `/p/plugin.ai`.
6. Open **AI settings** on the page and save an OpenRouter API key (`https://openrouter.ai/keys`). The key is stored by
   this plugin alone, in its own server-only `ctx.secrets` entry (`openrouter_api_key`) — it is independent of the key
   used by the built-in AI module and never shared with it.

## Conversations

- **New thread** creates a conversation with the selected model — `openai/gpt-4o-mini`, `anthropic/claude-3.5-sonnet`,
  `google/gemini-2.5-flash`, or **any custom `vendor/model` id** accepted by OpenRouter.
- The composer sends with `Enter` (`Shift+Enter` for a new line). Your message is stored first, then the recent transcript
  (last 40 turns, bounded) is sent to the model, and the assistant reply is stored next to it.
- The first message of an unnamed conversation names it from the prompt.
- **Delete** removes the conversation; its messages cascade with it. The confirmation is inline, never a browser dialog.
- If no key is configured (`ai_not_configured`) the page says so and keeps your stored message visible instead of
  inventing a reply.
- Completions are sent straight from this plugin's server half with the key from `ctx.secrets` — the browser never sees
  the key, and no host settings bridge is involved.

## Permissions and privacy

`permissions: ["read", "write_personal", "manage_settings"]`. The manifest is review metadata (it is not a sandbox); the
real gates are:

- every `apiRoutes` entry declares `requiresPermission` — `read` for the two GETs, `write_personal` for every conversation
  write, `manage_settings` (administrator) for `config`;
- every thread and message query/mutation is filtered by `ctx.actor.userId`, established by the host from the session
  cookie, never from request input;
- a thread owned by somebody else answers exactly like a missing one — `404 not_found`, never `403`;
- messages are only ever written into a thread the actor owns (`WHERE EXISTS` guard and a `user_id` join on import);
- the OpenRouter key is OWNED by this plugin: it lives in the plugin's own `ctx.secrets` scope (key
  `openrouter_api_key`), which the host keeps server-only. `GET config` returns only `{ hasApiKey }`; `PUT config` saves
  (`secrets.set`) or clears (`secrets.delete`). The key is never echoed, logged or sent to the page, and it is never read
  from the host's settings bridge.

## HTTP API — `/api/p/plugin.ai/...`

| Route | Method | Permission | Purpose |
| --- | --- | --- | --- |
| `threads` | GET | `read` | The caller's conversations, most recently active first (`{ items }`). |
| `threads` | POST | `write_personal` | `{ title?, model? }` → `201 { item }`. Default title `New conversation`, default model `openai/gpt-4o-mini`. |
| `threads/:id` | GET | `read` | `{ item, messages }` — ownership-checked, messages oldest first. |
| `threads/:id` | DELETE | `write_personal` | Deletes an owned conversation (messages cascade). |
| `threads/:id/messages` | POST | `write_personal` | `{ content }` → `201 { userMessage, assistantMessage, thread }`. On a model failure: `{ error, userMessage }`. |
| `import-legacy` | POST | `write_personal` | One-time copy of the host's legacy AI conversations → `{ importedThreads, importedMessages }`. |
| `config` | GET | `manage_settings` | `{ hasApiKey }` — never the key itself. |
| `config` | PUT | `manage_settings` | `{ apiKey }` (16–256 printable characters, no whitespace) → `{ hasApiKey }`; `{ apiKey: '' \| null }` or `{ clearApiKey: true }` deletes the stored key. |

Failures answer a fixed `{ error: '<code>' }` (`invalid_request`, `not_found`, `unavailable`, `forbidden`,
`unauthenticated`, `legacy_unavailable`, `ai_not_configured`, `ai_upstream_error`, `ai_empty_response`, `ai_unavailable`)
— never driver text, SQL, row dumps or secrets. `POST threads/:id/messages` answers
`503 { error: 'ai_not_configured', message }` (with the stored `userMessage`) when no key is configured — nothing is sent
upstream in that case.

## Importing legacy conversations

`import-legacy` calls `ctx.host.legacy.readAi()`, which the host has already scoped to `ctx.actor.userId` (read-only: it
never modifies the host's own tables). The export is normalised and written in batches:

- ids are kept, so the operation is **idempotent** (`ON CONFLICT (id) DO NOTHING`) and never overwrites a row you edited;
- every imported thread gets the default model — the legacy schema stores an agent, not a model;
- only `user` and `assistant` messages are imported: legacy `system` rows are the old delegation plumbing, not
  conversation turns;
- messages whose thread was not imported (or whose content is empty) are skipped, and the message insert joins on
  `user_id`, so a row can never be attached to another user's thread;
- bounded to 500 threads and 5000 messages, in batches of 100 rows per statement.

Run it more than once — the second run imports nothing and says so.

## AI context

`server.ts` exports `aiContextProviders` with `ai-threads-context` (declared in `extensionPoints.aiContextProviders`). It
returns a bounded projection — the count and up to 15 recent thread titles (id, title, model, updated) — for the
host-established actor only, and degrades to `{ available: false, reason }` on any failure. A disabled plugin executes zero
provider code.

## Data model (plugin's own schema)

```sql
ai_threads  (id text pk, user_id text, title, model, status, created_at, updated_at)
ai_messages (id text pk, thread_id → ai_threads(id) on delete cascade, role, content, created_at)

ai_threads_user_updated_idx  (user_id, updated_at desc)
ai_messages_thread_created_idx (thread_id, created_at)
```

No foreign key points outside the plugin's schema, and no migration uses a schema prefix, `CREATE EXTENSION` or a
reference to `app_users`.

## UI surfaces

- **Page** `ai-home` at `/p/plugin.ai`: thread sidebar with model picker, transcript, composer, inline delete, legacy
  import, and the collapsible administrator **AI settings** panel.
- **Nav item** `ai-nav` — "Sidecar AI".
- **Dashboard widget** `ai-summary` (`main`, span 1, `read`): conversation count, the four most recent titles, and a link
  to the page.
