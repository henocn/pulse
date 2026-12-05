# Architecture

Pulse is a single-user, self-hosted companion that writes to you on its own, remembers what matters,
and behaves like a person texting rather than an assistant. It is a *simulation of human-like behaviour*,
not a claim of consciousness.

## Modules (`backend/src`)

| Module | Responsibility |
|---|---|
| `config.ts` | Every setting comes from environment variables; nothing personal in code. |
| `db/` | SQLite access (`store.ts`), numbered migrations, field-level encryption (`crypto.ts`). |
| `llm/` | The only layer that talks to a model provider. `types.ts` is provider-neutral; `anthropic.ts` and `fake.ts` implement it. |
| `brain/persona.ts` | Engine rules + your character sheet, with `{{variables}}`. |
| `brain/memory.ts` | Renders memory into context, extracts new facts after each exchange, nightly decay. |
| `brain/state.ts` | Internal state (mood, energy, availability) that explains delays and tone. |
| `brain/decision.ts` | Reply now / later / never; whether to take the initiative. |
| `brain/tools.ts` | Tools the model can call, with guardrails. |
| `brain/conversation.ts` | Receives messages, composes replies (tool loop), sends, learns. |
| `brain/heartbeat.ts` | One tick: missed messages, due actions, initiative, housekeeping. |
| `channels/` | Delivery channels (web push with a neutral body; console for development). |
| `api/` | HTTP API and static frontend. |

Dependencies point one way: `api` → `brain` → `db`/`llm`; no cycles. The frontend only contains the interface.

## Cognitive mapping

| Human function | Implementation |
|---|---|
| Perception | Time, silence length and rhythm injected in every call |
| Working memory | Last messages |
| Episodic memory | `episodes` |
| Semantic memory | `facts`, `people` |
| Prospective memory | `commitments`, `scheduled_actions` |
| Internal state | `pulse_state` |
| Attention and decision | Fast classifier call per message and per initiative check |
| Sleep / reflection | Nightly housekeeping (rule-based in 0.1; model-assisted consolidation planned) |
| Forgetting | Importance decay; stale low-importance facts are archived, never silently deleted. "Forget this" erases every version of a fact (secure_delete, WAL truncated) |
| Stable personality | Character sheet at the top of the cached prompt |

## Data model

Single user: there is no `user_id` anywhere. Sensitive columns are AES-256-GCM ciphertext
(`enc1:` + base64, authenticated with `table.column` as additional data); category and status labels
and timestamps stay in clear for filtering. Tables: `messages`, `facts`, `people`, `commitments`,
`episodes`, `scheduled_actions`, `pulse_state`, `agent_log`, `push_subscriptions`, `revoked_sessions`,
`passkeys` (public keys only), `attachments` (files sent by the user; the bytes are encrypted as a
whole with `attachments.data` as additional data).
Migrations are numbered and never edited once applied (checksums, insensitive to line endings, are
verified at startup). No phone numbers are stored: the character never contacts anyone.

## Message flow

1. The user sends a message; it is stored (unhandled) and the API returns immediately.
2. If the user keeps typing, only the latest message of the burst is answered, and the decision covers
   the whole burst. A small model classifies it (needs an answer? urgent? distress? acknowledgement?).
3. A policy decides: answer now (short typing delay), answer later (a `reply` action for the heartbeat),
   or stay silent (acknowledgements only). Questions, urgency and distress are always answered quickly.
   A new decision replaces a delayed reply not sent yet; a delayed reply knows how late it is.
4. The main model answers with the memory in context (the user's messages carry their local time) and
   may call tools; the answer is split into at most three short messages, or `[silence]`. A reply cut
   by the output cap is never sent: it is retried. These models think by default and thinking counts
   toward the cap, so decision calls run at low effort with generous caps.
5. A notification is sent (neutral text, or the start of the message with `PULSE_NOTIFY_PREVIEW`);
   extraction updates memory in the background.

Read receipts follow the same fiction: a user message is *delivered* when the character is available
(at once, or at the next heartbeat where it is free) and *read* when it actually reads it (before
typing an immediate reply, when a delayed reply is written, or when an acknowledgement is just seen).
Reading takes a few seconds (`readDelaySeconds`), then typing starts. The header shows the
character's presence: *typing* while a reply is being written, *online* when it is available, else the
last time it was online (`pulse_state.last_online_at`).

Compositions are serialized: two replies are never written at once, and a reply is not written when
the conversation already ends with the character's own message. Text written next to a tool call is
kept and sent even if nothing follows the tool results. A reply that comes back empty gets one second
chance; a bare acknowledgement may still stay unanswered.

Files: the user can send photos (JPEG, PNG, GIF, WebP; the app shrinks them and drops their metadata),
PDF documents and plain text files. Their type is checked from their content. Only the three most
recent files are sent to the model in full; older ones become a short note. The character cannot send
photos, voice or files. Files never attached to a message are purged after a day.

## Heartbeat

Runs every few seconds in-process (cheap when idle): evolve state, answer messages missed after a
restart, run due actions (the text is written at send time with fresh context, and may be dropped if
the situation changed), maybe take the initiative, nightly housekeeping.

Initiative is irregular on purpose: no check before half of `PULSE_INITIATIVE_CHECK_MINUTES`, then a
small chance at each heartbeat, and always after twice that interval. The decision is told how many
times the character already wrote first today (a friend writes first one to three times a day) and
needs a specific reason; a pending reminder is not a reason to stay quiet.

## Guardrails

- Acts only on the user's own data: no contact with third parties, no purchases, no external actions.
- Quiet hours and a daily cap for spontaneous messages; a minimum gap; it calms down after two
  unanswered messages. Explicit reminders are delivered on time, even during quiet hours.
- Cap on pending actions; autonomous runs cannot create new scheduled items (no loops).
- Secrets (passwords, keys, card numbers) are refused by the memory tools.
- Every autonomous action is written to `agent_log` and visible to the user.
- Transparency: the user can read and delete what is known, and cancel what is planned.

## Security model

- Encryption key in a secrets file separate from the database; it cannot derive from the login
  password because the heartbeat must decrypt while the user is logged out. Protects against copies
  of the database, backups and direct reads; **not** against someone who can read the secrets file.
- Login: scrypt hash, rate limit (per client and global), HMAC-signed `HttpOnly` / `SameSite=Strict`
  cookie, origin check on writes, strict CSP, no inline scripts. Logging out revokes the session.
- Fingerprint unlock (passkeys, WebAuthn, `api/passkeys.ts`): the device checks the fingerprint and
  signs a single-use challenge; the server keeps only public keys (`passkeys`) and requires user
  verification. Needs `PULSE_PUBLIC_ORIGIN` (passkeys are bound to that domain). Once a passkey exists,
  a session left idle for `PULSE_LOCK_MINUTES` is locked by the server (not just hidden by the app)
  and opens again with the fingerprint or the password. Idle times live in memory, so a restart locks
  every session. Notifications and the heartbeat keep running while locked.
- Model provider calls go through the `llm` layer only; the API key never reaches the browser.

## Model constraints worth knowing

Current Claude models reject `temperature`/`top_p` and forced `tool_choice`, so variety comes from the
prompt and recent history, and JSON reliability from structured outputs and strict tools.
