-- Read receipts on the user's messages: delivered (the character is available) and read (it actually
-- read them). read_at already exists since 0001 but was never filled.
ALTER TABLE messages ADD COLUMN delivered_at TEXT;

-- Messages from before this migration count as delivered and read when they were sent.
UPDATE messages SET delivered_at = created_at, read_at = COALESCE(read_at, created_at)
 WHERE role = 'user' AND handled = 1;
