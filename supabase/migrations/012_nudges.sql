-- Nudges: a per-plan "stop" for reminders, and when the organizer last nudged.
alter table plan_members add column if not exists muted boolean not null default false;
alter table plans add column if not exists last_nudged_at timestamptz;
