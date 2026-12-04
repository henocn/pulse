-- Phone numbers are not needed: Pulse never calls or texts anyone. Drop the column and its data.
ALTER TABLE people DROP COLUMN phone;
