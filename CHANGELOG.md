# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/)
and the project follows [Semantic Versioning](https://semver.org/). Commits use Conventional Commits.

## [0.1.0] - Unreleased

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
