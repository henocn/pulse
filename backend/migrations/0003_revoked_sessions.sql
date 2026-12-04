-- Sessions closed with "log out": their signed cookie stops working before it expires.
-- sid is a random identifier (no personal data); rows are purged once the session would have expired.
CREATE TABLE revoked_sessions (
  sid        TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
