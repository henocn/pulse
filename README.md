# Pulse

A proactive, memory-driven AI companion that texts like a person: it writes first, remembers what
matters, follows up on what you postpone, and does not always answer instantly (or at all).
Self-hosted, single user, encrypted at rest.

> Status: **0.1.0 skeleton**. The engine runs end to end and is covered by tests. Real model calls and
> real push notifications need your own API key and an HTTPS domain; try the UI first with `PULSE_LLM=fake`.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design and [CHANGELOG.md](CHANGELOG.md).

## Requirements

- Node.js 24 or newer (uses the built-in `node:sqlite` and runs TypeScript directly).
- For real use: an Anthropic API key (a dedicated one), and an HTTPS domain for web push.

## Quick start (no API key)

```sh
cd backend
npm install
node scripts/init-secrets.ts ./secrets.env     # keys, never overwritten
PULSE_NEW_PASSWORD='a long passphrase' node scripts/set-password.ts ./secrets.env
PULSE_SECRETS_FILE=./secrets.env PULSE_LLM=fake npm start
# open http://127.0.0.1:3010
```

Back up `PULSE_ENCRYPTION_KEY` offline: without it the database cannot be read.

## Make it yours

Nothing personal lives in the code. Copy `backend/.env.example`, set your name, language, time zone,
quiet hours and caps, then write your character sheet from `personnage.example.md` and point
`PULSE_PERSONA_FILE` at it. Keep personal files out of git (they are already in `.gitignore`).

## Scripts (in `backend/`)

| Command | What it does |
|---|---|
| `npm start` / `npm run dev` | Run the server (with the heartbeat). |
| `npm test` | Run the test suite (uses a fake model, no network). |
| `npm run typecheck` | Type-check with `tsc`. |
| `npm run init` | Generate the secrets file. |
| `npm run set-password` | Set the login password (stores a scrypt hash). |
| `npm run check:personal` | Pre-commit guard: forbidden words (kept outside the repo) and secret patterns. |

## Deployment sketch

Run `npm start` as a service under a dedicated, unprivileged user (systemd or pm2) behind a reverse
proxy that terminates HTTPS. Set `PULSE_SECURE_COOKIES=true` and `PULSE_TRUST_PROXY=true`. Keep the
data folder `700` and the secrets file `600`, in different places. No Docker required.

## License

Not chosen yet.
