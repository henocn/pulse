-- Pulse schema v1. Single-user application: no user_id columns.
-- Columns marked (enc) hold AES-256-GCM ciphertext ("enc1:...") written by the application.
-- Timestamps are ISO 8601 UTC strings.

CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  role       TEXT NOT NULL CHECK (role IN ('user', 'pulse')),
  content    TEXT NOT NULL,                                  -- (enc)
  source     TEXT NOT NULL DEFAULT 'chat'
             CHECK (source IN ('chat', 'reply', 'spontaneous', 'scheduled', 'reminder', 'system')),
  created_at TEXT NOT NULL,
  handled    INTEGER NOT NULL DEFAULT 1,                     -- user messages: 0 until a reply decision was made
  read_at    TEXT
);
CREATE INDEX idx_messages_created ON messages (created_at);
CREATE INDEX idx_messages_unhandled ON messages (handled, created_at);

-- Semantic memory: what Pulse knows about the user.
CREATE TABLE facts (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  category          TEXT NOT NULL,                           -- plaintext label, used for filtering
  subject           TEXT NOT NULL,                           -- (enc)
  value             TEXT NOT NULL,                           -- (enc)
  confidence        REAL NOT NULL DEFAULT 0.7,
  importance        REAL NOT NULL DEFAULT 0.5,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'outdated', 'contradicted')),
  first_seen        TEXT NOT NULL,
  last_confirmed    TEXT NOT NULL,
  last_used         TEXT,
  source_message_id INTEGER,
  superseded_by     INTEGER
);
CREATE INDEX idx_facts_status ON facts (status, category);

CREATE TABLE people (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL,                              -- (enc)
  relation       TEXT,                                       -- (enc)
  phone          TEXT,                                       -- (enc)
  notes          TEXT,                                       -- (enc)
  mention_count  INTEGER NOT NULL DEFAULT 0,
  last_mentioned TEXT,
  trusted        INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL
);

-- Prospective memory.
CREATE TABLE commitments (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  text              TEXT NOT NULL,                           -- (enc)
  due_at            TEXT,
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dropped')),
  created_at        TEXT NOT NULL,
  source_message_id INTEGER
);
CREATE INDEX idx_commitments_status ON commitments (status, due_at);

-- Episodic memory.
CREATE TABLE episodes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  summary     TEXT NOT NULL,                                 -- (enc)
  mood        REAL,
  importance  REAL NOT NULL DEFAULT 0.5,
  occurred_at TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_episodes_occurred ON episodes (occurred_at);

-- Pulse's own agenda: messages, reminders, checks and delayed replies.
CREATE TABLE scheduled_actions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL CHECK (kind IN ('message', 'reminder', 'check', 'reply')),
  due_at         TEXT NOT NULL,
  recurrence     TEXT,                                       -- 'daily@HH:MM' or 'weekly@mon@HH:MM' (local time)
  intent         TEXT NOT NULL,                              -- (enc) what Pulse wants to say or check
  reason         TEXT,                                       -- (enc) why the action exists
  created_by     TEXT NOT NULL CHECK (created_by IN ('user', 'pulse', 'system')),
  status         TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'done', 'cancelled', 'skipped', 'failed')),
  attempts       INTEGER NOT NULL DEFAULT 0,
  ref_message_id INTEGER,
  created_at     TEXT NOT NULL,
  last_run_at    TEXT
);
CREATE INDEX idx_scheduled_due ON scheduled_actions (status, due_at);

-- Internal state of the character (single row).
CREATE TABLE pulse_state (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  mood                     REAL NOT NULL,
  energy                   REAL NOT NULL,
  availability             TEXT NOT NULL CHECK (availability IN ('free', 'busy')),
  updated_at               TEXT NOT NULL,
  last_user_message_at     TEXT,
  last_spontaneous_at      TEXT,
  last_initiative_check_at TEXT,
  last_consolidation_day   TEXT
);

-- Audit trail of everything Pulse decides on its own.
CREATE TABLE agent_log (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     TEXT NOT NULL,
  kind   TEXT NOT NULL,
  detail TEXT,                                               -- (enc)
  reason TEXT                                                -- (enc)
);
CREATE INDEX idx_agent_log_at ON agent_log (at);

CREATE TABLE push_subscriptions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint_hash TEXT NOT NULL UNIQUE,
  subscription  TEXT NOT NULL,                               -- (enc) full subscription JSON
  created_at    TEXT NOT NULL
);
