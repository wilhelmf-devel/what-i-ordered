-- "The money is back" and "this is settled", answered by the user. Like cleared_event_id, each holds the
-- latest event of the order at that time, so that later mails can open the matter again.
ALTER TABLE orders ADD COLUMN refunded_event_id INTEGER;
ALTER TABLE orders ADD COLUMN user_refunded_at TEXT;
ALTER TABLE orders ADD COLUMN resolved_event_id INTEGER;
ALTER TABLE orders ADD COLUMN user_resolved_at TEXT;
