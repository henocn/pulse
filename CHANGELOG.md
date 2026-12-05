# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/)
and the project follows [Semantic Versioning](https://semver.org/). Commits use Conventional Commits.

## [Unreleased]

Lessons from the first conversation with the real model, and fingerprint unlock.

### Added
- Fingerprint unlock with passkeys (WebAuthn): enable it in Settings; the server stores only public
  keys (migration `0004`). Once enabled, the app locks after `PULSE_LOCK_MINUTES` idle minutes
  (default 1) and opens again with the fingerprint, or the password as a fallback. Requires
  `PULSE_PUBLIC_ORIGIN`.
- Check marks on the user's messages: one when stored, two when the character is available
  ("online"), blue when it actually read them (a delayed reply leaves them unread until then).
  Migration `0005` adds `delivered_at` and starts filling `read_at`.
- Day separators in the conversation (Today, Yesterday, weekday, date).
- `PULSE_NOTIFY_PREVIEW`: show the start of the message in the notification (off by default).
- Photos, PDF and plain text files can be sent to the character (migration `0007`, encrypted at rest,
  type checked from the content; photos are shrunk on the device, which also drops their metadata).
  The model sees the three most recent files.
- Presence in the header: typing, online, or "last seen" (migration `0006`).

### Changed
- Reading takes a few seconds before typing starts: blue check marks mean the reply is coming.
- Initiative checks happen at random moments, and the decision is nudged toward writing first one to
  three times a day with a specific reason (it almost never wrote first).
- Shorter messages by default, fewer questions in a row, no repeated "sorry, I was busy".
- At most one memorable episode every two hours, never about the conversation itself.
- Signing in again from a device ends the session that device carried.
- With a working passkey the lock screen only offers the fingerprint (`/#password` shows the password).

### Fixed
- A reply written next to a tool call was lost when nothing followed the tool results.
- Two replies written at the same time could end the request with the character's own message (400).
- A correction ("no, 8:45 instead") created a second reminder instead of moving the first one.
- The character could claim a web search it never ran.
- Messages sometimes appeared twice (overlapping loads).
- The notification icon showed as a white square on Android (it needs a transparent silhouette).
- `.env` can point to the secrets file (it had to be set in the shell at every launch).
- Answers to Pulse's own questions were taken for acknowledgements and left unanswered; almost every
  message counted as a question, so delayed replies never happened.
- Pulse ended most messages with a question, reused openers and announced every saved fact.
- Memory stored passing states as facts and used the user's name as a subject.
- The fake model always answered "hey, just checking in".

## [0.1.0] - 2026-12-04

First skeleton of the brain: a working engine you can run end to end without an API key (`PULSE_LLM=fake`).

### Added
- `db`: SQLite (built-in `node:sqlite`), numbered migrations with checksum verification, field-level
  AES-256-GCM encryption (context-bound), scrypt password hashing, signed session cookies.
- `brain/memory`: facts, people, commitments, episodes; conservative extraction after each exchange;
  nightly rule-based decay (no deletion).
- `brain/state`: internal mood, energy and availability that evolve with time.
- `brain/decision`: reply now / later / never policy, with guaranteed fast answers for questions,
  urgency and distress; initiative decision.
- `brain/tools`: schedule_message, create_reminder, list/update/cancel_scheduled, remember_fact,
  update_fact, forget_fact, add_person, add_commitment, with guardrails (no secrets, caps, quiet hours).
- `brain/scheduler`: heartbeat (answers missed messages, runs due actions, takes the initiative within
  quiet hours / daily cap / minimum gap / "calm down" rule, nightly housekeeping).
- `brain/persona`: character sheet loaded at runtime with `{{variables}}`; stable/volatile prompt split
  for prompt caching.
- `llm`: provider-neutral interface, Anthropic adapter (structured outputs, strict tools, web search),
  deterministic fake model.
- `channels/webpush`: Web Push with a neutral notification body.
- `api`: login with rate limit, chat, memory transparency (read and delete), scheduled items, push
  subscription; strict security headers.
- `frontend`: installable PWA (vanilla JS), English and French strings.
- Tooling: `init` (secrets), `set-password`, `check:personal` (pre-commit guard), icon generator.
- `brain/tools`: `close_commitment`, so Pulse stops chasing what is already done.
- `brain/conversation`: the user's messages carry their local time; a delayed reply knows it is late.
- Settings `PULSE_DECISION_EFFORT` and `PULSE_CHAT_MAX_TOKENS`.

### Changed
- People no longer have a phone number (migration `0002` drops the column).

### Fixed
- Token caps left no room for the thinking these models do by default (decisions and replies were cut).
- A burst of messages got several replies; a delayed reply could go out after Pulse had already answered.
- Background extraction could store a fact already saved under another label.
- "Forget this" left older versions of the fact and deleted ciphertext in the database file.
- Migration checksums depended on line endings (Windows checkout vs Linux server).
- A missing persona file silently fell back to the generic character.
- Logging out did not revoke the session cookie (migration `0003` adds `revoked_sessions`).
- A notification popped up while the app was on screen; the app now refreshes instead.
- A recurring action that failed three times was lost for good; a reminder was lost when the model was down.
