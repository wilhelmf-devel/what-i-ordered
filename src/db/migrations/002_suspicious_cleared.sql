-- Latest event of the order when the user answered "yes, I ordered this". Suspicious events up to
-- this one are settled; later ones warn again. Event ids instead of dates, because the date of a mail
-- is set by its sender.
ALTER TABLE orders ADD COLUMN cleared_event_id INTEGER;
