-- Last time the character was "online" (available), for the "last seen" line of the app.
ALTER TABLE pulse_state ADD COLUMN last_online_at TEXT;
