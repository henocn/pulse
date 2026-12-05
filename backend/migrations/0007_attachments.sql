-- Files the user sends (photos, PDF, text). The bytes and the name are encrypted (AES-256-GCM).
-- An upload stays unlinked (message_id NULL) until the message that carries it is sent.
CREATE TABLE attachments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('image', 'pdf', 'text')),
  mime       TEXT NOT NULL,
  name       TEXT,                                           -- (enc)
  data       BLOB NOT NULL,                                  -- (enc, binary: iv | tag | ciphertext)
  size       INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_attachments_message ON attachments (message_id);
