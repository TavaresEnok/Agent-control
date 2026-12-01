-- Every requester of a capacity wait asks again within seconds while it still waits (stage loops, exam waits, the manager
-- tick). A wait nobody asked about for a while belongs to a stage that stopped waiting (its plan failed or was replanned,
-- its task intent kept its state), and it must not stay at the head of the queue and hold every live request in
-- CAPACITY_QUEUED until a restart changes the manager epoch. Additive: existing waits count as just asked.
ALTER TABLE ac_capacity_waits ADD COLUMN polled_at timestamptz NOT NULL DEFAULT clock_timestamp();
