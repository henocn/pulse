-- Passkeys (WebAuthn) that unlock the app with the device's fingerprint or screen lock.
-- Only public keys are stored: they cannot be used to sign in on their own.
CREATE TABLE passkeys (
  id INTEGER PRIMARY KEY,
  credential_id TEXT NOT NULL UNIQUE,   -- base64url
  public_key TEXT NOT NULL,             -- base64url, COSE format
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,                      -- JSON array, as reported by the browser
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
